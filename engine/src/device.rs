//! Audio interface I/O via cpal: ASIO / WASAPI on Windows, CoreAudio on macOS, ALSA (or JACK /
//! PipeWire) on Linux.
//!
//! Input and output are two streams. The input callback pushes samples into a lock-free queue;
//! the output callback pulls exactly one buffer's worth, runs the [`Renderer`] and writes the
//! result. The queue holds about one buffer, which is the only latency monitoring adds on top
//! of the driver's own.
//
// ASIO builds come from CI (decided 2026-12-13): cpal's build script downloads Steinberg's SDK
// during the build; LLVM is on the Windows runner. See .github/workflows/engine.yml.

use crate::renderer::{Renderer, Shared, pop_slice, push_slice};
use anyhow::{Context, Result, anyhow, bail};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{
    FromSample, Sample, SampleFormat, SizedSample, StreamConfig, SupportedBufferSize,
    SupportedStreamConfig,
};
use rtrb::RingBuffer;
use serde::Serialize;
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

#[derive(Debug, Clone, Serialize)]
pub struct DeviceInfo {
    /// Stable id, `host:device` (pass it back to choose the device).
    pub id: String,
    pub name: String,
    pub host: String,
    pub input_channels: u16,
    pub output_channels: u16,
    pub default_input: bool,
    pub default_output: bool,
}

fn max_channels(configs: impl Iterator<Item = cpal::SupportedStreamConfigRange>) -> u16 {
    configs.map(|c| c.channels()).max().unwrap_or(0)
}

/// Every device on every available host.
pub fn list_devices() -> Vec<DeviceInfo> {
    let mut out = Vec::new();
    for host_id in cpal::available_hosts() {
        let Ok(host) = cpal::host_from_id(host_id) else {
            continue;
        };
        let def_in = host.default_input_device().and_then(|d| d.id().ok());
        let def_out = host.default_output_device().and_then(|d| d.id().ok());
        let Ok(devices) = host.devices() else {
            continue;
        };
        for d in devices {
            let Ok(id) = d.id() else { continue };
            let name = d
                .description()
                .map(|x| x.name().to_string())
                .unwrap_or_else(|_| id.to_string());
            out.push(DeviceInfo {
                id: id.to_string(),
                name,
                host: host_id.name().to_string(),
                input_channels: d.supported_input_configs().map(max_channels).unwrap_or(0),
                output_channels: d.supported_output_configs().map(max_channels).unwrap_or(0),
                default_input: def_in.as_ref() == Some(&id),
                default_output: def_out.as_ref() == Some(&id),
            });
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct IoConfig {
    /// Host name (`asio`, `wasapi`, `coreaudio`, `alsa`, `jack`, …); default host if empty.
    pub host: Option<String>,
    /// Device ids from [`list_devices`]; the host's defaults if empty.
    pub input: Option<String>,
    pub output: Option<String>,
    /// Open no input at all (playback only).
    pub no_input: bool,
    pub sample_rate: u32,
    /// Frames per callback; the driver's default if empty.
    pub buffer_frames: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IoInfo {
    pub input: Option<String>,
    pub output: String,
    pub in_channels: usize,
    pub out_channels: usize,
    pub sample_rate: u32,
    pub buffer_frames: Option<u32>,
    pub input_format: Option<String>,
    pub output_format: String,
}

/// Running streams. Dropping it stops audio.
pub struct AudioIo {
    _input: Option<cpal::Stream>,
    output: cpal::Stream,
    pub info: IoInfo,
}

fn pick_host(cfg: &IoConfig) -> Result<cpal::Host> {
    if let Some(id) = cfg.output.as_deref().or(cfg.input.as_deref()) {
        let id: cpal::DeviceId = id.parse().map_err(|e| anyhow!("device id {id}: {e}"))?;
        return cpal::host_from_id(id.host()).map_err(|e| anyhow!("{e}"));
    }
    if let Some(name) = cfg.host.as_deref() {
        let hid = cpal::available_hosts()
            .into_iter()
            .find(|h| h.name().eq_ignore_ascii_case(name))
            .ok_or_else(|| anyhow!("audio host {name} isn't available in this build"))?;
        return cpal::host_from_id(hid).map_err(|e| anyhow!("{e}"));
    }
    // An ASIO build prefers ASIO when a driver is installed (lowest latency for interfaces).
    #[cfg(all(windows, feature = "asio"))]
    if let Ok(h) = cpal::host_from_id(cpal::HostId::Asio) {
        if h.default_output_device().is_some() {
            return Ok(h);
        }
    }
    Ok(cpal::default_host())
}

fn find_device(host: &cpal::Host, id: Option<&str>, input: bool) -> Result<Option<cpal::Device>> {
    match id {
        Some(s) => {
            let id: cpal::DeviceId = s.parse().map_err(|e| anyhow!("device id {s}: {e}"))?;
            host.device_by_id(&id)
                .map(Some)
                .ok_or_else(|| anyhow!("device {s} not found"))
        }
        None if input => Ok(host.default_input_device()),
        None => Ok(host.default_output_device()),
    }
}

/// The best config at `rate`: float if possible, then the most (input) or ≥2 (output) channels.
fn pick_config(
    configs: impl Iterator<Item = cpal::SupportedStreamConfigRange>,
    rate: u32,
    want_many: bool,
) -> Option<SupportedStreamConfig> {
    let mut best: Option<(i64, SupportedStreamConfig)> = None;
    for range in configs {
        let Some(c) = range.try_with_sample_rate(rate) else {
            continue;
        };
        let fmt = match c.sample_format() {
            SampleFormat::F32 => 40,
            SampleFormat::I32 => 30,
            SampleFormat::I24 => 25,
            SampleFormat::I16 => 20,
            SampleFormat::F64 => 15,
            SampleFormat::U16 => 10,
            _ => 0,
        };
        let ch = c.channels() as i64;
        let ch_score = if want_many {
            ch
        } else if ch >= 2 {
            100 - ch
        } else {
            0
        };
        let score = fmt * 1000 + ch_score;
        if best.as_ref().is_none_or(|(s, _)| score > *s) {
            best = Some((score, c));
        }
    }
    best.map(|(_, c)| c)
}

fn stream_config(c: &SupportedStreamConfig, buffer: Option<u32>) -> StreamConfig {
    let mut sc = c.config();
    if let Some(b) = buffer {
        let ok = match c.buffer_size() {
            SupportedBufferSize::Range { min, max } => (*min..=*max).contains(&b),
            SupportedBufferSize::Unknown => true,
        };
        if ok {
            sc.buffer_size = cpal::BufferSize::Fixed(b);
        }
    }
    sc
}

fn on_error(err: cpal::Error) {
    eprintln!("audio: {err}");
}

/// Upper bound on frames per callback the preallocated scratch buffers handle in one piece.
const SCRATCH_FRAMES: usize = 16_384;

fn build_input<T>(
    dev: &cpal::Device,
    sc: StreamConfig,
    mut tx: rtrb::Producer<f32>,
    shared: Arc<Shared>,
) -> Result<cpal::Stream>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let mut scratch = vec![0.0f32; SCRATCH_FRAMES * sc.channels as usize];
    let s = dev.build_input_stream(
        sc,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            for chunk in data.chunks(scratch.len()) {
                for (d, s) in scratch.iter_mut().zip(chunk) {
                    *d = f32::from_sample(*s);
                }
                if push_slice(&mut tx, &scratch[..chunk.len()]) < chunk.len() {
                    shared.input_xruns.fetch_add(1, Relaxed);
                }
            }
        },
        on_error,
        None,
    )?;
    Ok(s)
}

fn build_output<T>(
    dev: &cpal::Device,
    sc: StreamConfig,
    mut renderer: Renderer,
    mut rx: Option<rtrb::Consumer<f32>>,
    in_ch: usize,
    backlog_frames: usize,
    shared: Arc<Shared>,
) -> Result<cpal::Stream>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let out_ch = sc.channels as usize;
    let mut inp = vec![0.0f32; SCRATCH_FRAMES * in_ch.max(1)];
    let mut out = vec![0.0f32; SCRATCH_FRAMES * out_ch];
    let s = dev.build_output_stream(
        sc,
        move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
            for chunk in data.chunks_mut(out.len()) {
                let frames = chunk.len() / out_ch;
                let need = frames * in_ch;
                let input: &[f32] = match rx.as_mut() {
                    Some(rx) => {
                        // Drift between two clocks: drop what piles up past the backlog.
                        let excess = rx.slots().saturating_sub(need + backlog_frames * in_ch);
                        let excess = excess - excess % in_ch.max(1);
                        if excess > 0 {
                            if let Ok(c) = rx.read_chunk(excess) {
                                c.commit_all();
                            }
                            shared.input_xruns.fetch_add(1, Relaxed);
                        }
                        let got = pop_slice(rx, &mut inp[..need]);
                        if got < need {
                            inp[got..need].fill(0.0);
                            shared.input_xruns.fetch_add(1, Relaxed);
                        }
                        &inp[..need]
                    }
                    None => &[],
                };
                let o = &mut out[..frames * out_ch];
                renderer.process(input, in_ch, o, out_ch);
                for (d, s) in chunk.iter_mut().zip(o.iter()) {
                    *d = T::from_sample(*s);
                }
            }
        },
        on_error,
        None,
    )?;
    Ok(s)
}

macro_rules! by_format {
    ($fmt:expr, $f:ident, $($arg:expr),*) => {
        match $fmt {
            SampleFormat::F32 => $f::<f32>($($arg),*),
            SampleFormat::F64 => $f::<f64>($($arg),*),
            SampleFormat::I16 => $f::<i16>($($arg),*),
            SampleFormat::I24 => $f::<cpal::I24>($($arg),*),
            SampleFormat::I32 => $f::<i32>($($arg),*),
            SampleFormat::U16 => $f::<u16>($($arg),*),
            other => bail!("sample format {other} isn't supported"),
        }
    };
}

impl AudioIo {
    pub fn start(cfg: &IoConfig, renderer: Renderer, shared: Arc<Shared>) -> Result<Self> {
        let rate = cfg.sample_rate;
        if renderer.sample_rate() != rate {
            bail!(
                "the project is {} Hz but the device was asked for {rate} Hz",
                renderer.sample_rate()
            );
        }
        let host = pick_host(cfg)?;
        let out_dev = find_device(&host, cfg.output.as_deref(), false)?
            .ok_or_else(|| anyhow!("no output device"))?;
        let in_dev = if cfg.no_input {
            None
        } else {
            find_device(&host, cfg.input.as_deref(), true)?
        };

        let out_cfg = pick_config(out_dev.supported_output_configs()?, rate, false)
            .ok_or_else(|| anyhow!("the output device can't run at {rate} Hz"))?;
        let out_sc = stream_config(&out_cfg, cfg.buffer_frames);

        let mut input_stream = None;
        let mut rx = None;
        let mut in_ch = 0;
        let mut input_format = None;
        let mut input_name = None;
        if let Some(dev) = &in_dev {
            let in_cfg = pick_config(dev.supported_input_configs()?, rate, true)
                .ok_or_else(|| anyhow!("the input device can't run at {rate} Hz"))?;
            let in_sc = stream_config(&in_cfg, cfg.buffer_frames);
            in_ch = in_sc.channels as usize;
            let buffer = cfg.buffer_frames.unwrap_or(512) as usize;
            let (mut tx, r) = RingBuffer::<f32>::new((buffer * 8).max(8192) * in_ch);
            // One buffer of silence absorbs callback jitter between the two streams.
            push_slice(&mut tx, &vec![0.0; buffer * in_ch]);
            rx = Some(r);
            input_format = Some(in_cfg.sample_format().to_string());
            input_name = dev.id().ok().map(|i| i.to_string());
            let s = by_format!(
                in_cfg.sample_format(),
                build_input,
                dev,
                in_sc,
                tx,
                shared.clone()
            )
            .context("opening the input")?;
            input_stream = Some(s);
        }
        let backlog = cfg.buffer_frames.unwrap_or(512) as usize * 2;
        let output = by_format!(
            out_cfg.sample_format(),
            build_output,
            &out_dev,
            out_sc,
            renderer,
            rx,
            in_ch,
            backlog,
            shared
        )
        .context("opening the output")?;
        if let Some(s) = &input_stream {
            s.play()?;
        }
        output.play()?;
        let info = IoInfo {
            input: input_name,
            output: out_dev.id().map(|i| i.to_string()).unwrap_or_default(),
            in_channels: in_ch,
            out_channels: out_sc.channels as usize,
            sample_rate: rate,
            buffer_frames: output.buffer_size().ok(),
            input_format,
            output_format: out_cfg.sample_format().to_string(),
        };
        Ok(Self {
            _input: input_stream,
            output,
            info,
        })
    }

    /// Output buffer size the driver is actually using, in frames.
    pub fn buffer_frames(&self) -> Option<u32> {
        self.output.buffer_size().ok()
    }
}
