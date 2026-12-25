//! Audio files in memory (planar f32) and the project's media pool.

use anyhow::{Context, Result, bail};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub struct AudioBuffer {
    pub sample_rate: u32,
    /// One Vec per channel, all the same length.
    pub channels: Vec<Vec<f32>>,
}

impl AudioBuffer {
    pub fn new(sample_rate: u32, channels: usize, frames: usize) -> Self {
        Self {
            sample_rate,
            channels: vec![vec![0.0; frames]; channels],
        }
    }

    pub fn frames(&self) -> usize {
        self.channels.first().map_or(0, Vec::len)
    }

    pub fn channel_count(&self) -> usize {
        self.channels.len()
    }

    pub fn load_wav(path: &Path) -> Result<Self> {
        let r =
            hound::WavReader::open(path).with_context(|| format!("opening {}", path.display()))?;
        Self::read_wav(r).with_context(|| format!("{}", path.display()))
    }

    /// A WAV file already in memory (the browser build keeps media this way).
    pub fn from_wav_bytes(bytes: &[u8]) -> Result<Self> {
        Self::read_wav(hound::WavReader::new(std::io::Cursor::new(bytes))?)
    }

    fn read_wav<R: std::io::Read>(mut r: hound::WavReader<R>) -> Result<Self> {
        let spec = r.spec();
        let ch = spec.channels as usize;
        if ch == 0 {
            bail!("no channels");
        }
        let interleaved: Vec<f32> = match spec.sample_format {
            hound::SampleFormat::Float => r.samples::<f32>().collect::<Result<_, _>>()?,
            hound::SampleFormat::Int => {
                let scale = 1.0 / (1u64 << (spec.bits_per_sample - 1)) as f32;
                r.samples::<i32>()
                    .map(|s| s.map(|v| v as f32 * scale))
                    .collect::<Result<_, _>>()?
            }
        };
        let frames = interleaved.len() / ch;
        let mut buf = AudioBuffer::new(spec.sample_rate, ch, frames);
        for (i, frame) in interleaved.chunks_exact(ch).enumerate() {
            for (c, s) in frame.iter().enumerate() {
                buf.channels[c][i] = *s;
            }
        }
        Ok(buf)
    }

    /// Writes 32-bit float WAV.
    pub fn write_wav(&self, path: &Path) -> Result<()> {
        let spec = hound::WavSpec {
            channels: self.channel_count() as u16,
            sample_rate: self.sample_rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut w = hound::WavWriter::create(path, spec)?;
        for i in 0..self.frames() {
            for c in &self.channels {
                w.write_sample(c[i])?;
            }
        }
        w.finalize()?;
        Ok(())
    }

    /// The same 32-bit float WAV, in memory.
    pub fn wav_bytes(&self) -> Result<Vec<u8>> {
        let spec = hound::WavSpec {
            channels: self.channel_count() as u16,
            sample_rate: self.sample_rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut out = std::io::Cursor::new(Vec::with_capacity(
            44 + self.frames() * self.channel_count() * 4,
        ));
        let mut w = hound::WavWriter::new(&mut out, spec)?;
        for i in 0..self.frames() {
            for c in &self.channels {
                w.write_sample(c[i])?;
            }
        }
        w.finalize()?;
        Ok(out.into_inner())
    }
}

/// `buf` at another speed and pitch: its media name, WAV file and audio.
pub fn stretched(
    buf: &AudioBuffer,
    speed: f64,
    semitones: f64,
) -> Result<(String, Vec<u8>, AudioBuffer)> {
    let out = crate::stretch::stretch(buf, speed, semitones);
    let bytes = out.wav_bytes()?;
    Ok((content_name_bytes(&bytes, "wav"), bytes, out))
}

/// Media files of one project, shared with the audio thread: audio (`.wav`) and amp models
/// (`.nam`).
#[derive(Default, Clone)]
pub struct MediaPool {
    files: HashMap<String, Arc<AudioBuffer>>,
    models: HashMap<String, Arc<crate::nam::ModelSpec>>,
}

impl MediaPool {
    /// Loads every file the project uses that isn't loaded yet; drops ones it no longer uses.
    pub fn sync(&mut self, project: &crate::project::Project, media_dir: &Path) -> Result<()> {
        let names = project.media_names();
        self.files.retain(|k, _| names.contains(k));
        self.models.retain(|k, _| names.contains(k));
        for name in names {
            if self.files.contains_key(&name) || self.models.contains_key(&name) {
                continue;
            }
            if name.ends_with(".nam") {
                let text = std::fs::read_to_string(media_dir.join(&name))
                    .with_context(|| format!("reading {name}"))?;
                let spec = crate::nam::ModelSpec::parse(&text)
                    .with_context(|| format!("loading {name}"))?;
                if let Some(sr) = spec.sample_rate {
                    if (sr - project.sample_rate as f32).abs() > 0.5 {
                        bail!(
                            "{name} was trained at {sr} Hz but the project is {} Hz",
                            project.sample_rate
                        );
                    }
                }
                self.models.insert(name, Arc::new(spec));
                continue;
            }
            let buf = AudioBuffer::load_wav(&media_dir.join(&name))?;
            if buf.sample_rate != project.sample_rate {
                bail!(
                    "{name} is {} Hz but the project is {} Hz (resampling isn't supported yet)",
                    buf.sample_rate,
                    project.sample_rate
                );
            }
            self.files.insert(name, Arc::new(buf));
        }
        Ok(())
    }

    /// Forgets media the project no longer uses.
    pub fn retain_used(&mut self, project: &crate::project::Project) {
        let names = project.media_names();
        self.files.retain(|k, _| names.contains(k));
        self.models.retain(|k, _| names.contains(k));
    }

    /// Media the project uses that isn't loaded.
    pub fn missing(&self, project: &crate::project::Project) -> Vec<String> {
        let mut m: Vec<String> = project
            .media_names()
            .into_iter()
            .filter(|n| !self.files.contains_key(n) && !self.models.contains_key(n))
            .collect();
        m.sort();
        m
    }

    pub fn insert(&mut self, name: &str, buf: AudioBuffer) {
        self.files.insert(name.to_string(), Arc::new(buf));
    }

    pub fn get(&self, name: &str) -> Option<&Arc<AudioBuffer>> {
        self.files.get(name)
    }

    pub fn model(&self, name: &str) -> Option<&Arc<crate::nam::ModelSpec>> {
        self.models.get(name)
    }

    pub fn insert_model(&mut self, name: &str, spec: crate::nam::ModelSpec) {
        self.models.insert(name.to_string(), Arc::new(spec));
    }
}

/// Names a finished recording by its content so the same take is stored (and synced) once.
pub fn content_name(path: &Path) -> Result<String> {
    content_name_ext(path, "wav")
}

/// Media name from bytes in memory (same naming as files: 16 hex digits of BLAKE3).
pub fn content_name_bytes(bytes: &[u8], ext: &str) -> String {
    format!("{}.{ext}", &blake3::hash(bytes).to_hex()[..16])
}

pub fn content_name_ext(path: &Path, ext: &str) -> Result<String> {
    let mut h = blake3::Hasher::new();
    h.update_reader(std::fs::File::open(path)?)?;
    Ok(format!("{}.{ext}", &h.finalize().to_hex()[..16]))
}

/// Copies a WAV (see `import_wav`) or a `.nam` amp model into `media/`. Returns the media name
/// and its length in frames (0 for models).
pub fn import_file(src: &Path, media_dir: &Path, project_rate: u32) -> Result<(String, u64)> {
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "wav" | "wave" => import_wav(src, media_dir, project_rate),
        "nam" => {
            let spec = crate::nam::ModelSpec::parse(&std::fs::read_to_string(src)?)?;
            if let Some(sr) = spec.sample_rate {
                if (sr - project_rate as f32).abs() > 0.5 {
                    bail!("this model was trained at {sr} Hz but the project is {project_rate} Hz");
                }
            }
            std::fs::create_dir_all(media_dir)?;
            let name = content_name_ext(src, "nam")?;
            let dst = media_dir.join(&name);
            if !dst.exists() {
                std::fs::copy(src, &dst)?;
            }
            Ok((name, 0))
        }
        _ => bail!("only .wav and .nam files can be added"),
    }
}

/// Band-limited resampling (windowed sinc, Blackman–Harris, 32 zero crossings each side).
/// Offline only: used when importing files at another sample rate.
pub fn resample(buf: &AudioBuffer, to: u32) -> AudioBuffer {
    if buf.sample_rate == to || buf.frames() == 0 {
        let mut b = buf.clone();
        b.sample_rate = to;
        return b;
    }
    let mut out = resample_by(buf, to as f64 / buf.sample_rate as f64);
    out.sample_rate = to;
    out
}

/// The same filter by any ratio (output frames per input frame); the rate tag stays.
pub fn resample_by(buf: &AudioBuffer, ratio: f64) -> AudioBuffer {
    let cutoff = ratio.min(1.0) * 0.97; // a little below Nyquist of the lower rate
    let zeros = 32.0;
    let half = zeros / cutoff; // filter half-width in input samples
    let out_frames = (buf.frames() as f64 * ratio).round() as usize;
    let window = |x: f64| {
        // Blackman–Harris over [-half, half]
        let t = (x / half + 1.0) * 0.5;
        if !(0.0..=1.0).contains(&t) {
            return 0.0;
        }
        let w = std::f64::consts::TAU * t;
        0.35875 - 0.48829 * w.cos() + 0.14128 * (2.0 * w).cos() - 0.01168 * (3.0 * w).cos()
    };
    let sinc = |x: f64| {
        if x.abs() < 1e-12 {
            1.0
        } else {
            (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x)
        }
    };
    // The filter at 1024 places between two input samples; a straight line between neighbours is
    // exact to about -120 dB.
    const PHASES: usize = 1024;
    let reach = half.ceil() as i64;
    let taps = 2 * reach as usize;
    let table: Vec<f32> = (0..=PHASES)
        .flat_map(|p| {
            let frac = p as f64 / PHASES as f64;
            (0..taps as i64).map(move |k| frac - (k - reach + 1) as f64)
        })
        .map(|d| (cutoff * sinc(cutoff * d) * window(d)) as f32)
        .collect();
    let channels = buf
        .channels
        .iter()
        .map(|src| {
            (0..out_frames)
                .map(|n| {
                    let t = n as f64 / ratio;
                    let whole = t.floor();
                    let at = (t - whole) * PHASES as f64;
                    let p = (at as usize).min(PHASES - 1);
                    let mix = (at - p as f64) as f32;
                    let a = &table[p * taps..(p + 1) * taps];
                    let b = &table[(p + 1) * taps..(p + 2) * taps];
                    let first = whole as i64 - reach + 1;
                    let skip = (-first).max(0) as usize;
                    let from = first.max(0) as usize;
                    let used = src.len().saturating_sub(from).min(taps - skip.min(taps));
                    src[from.min(src.len())..][..used]
                        .iter()
                        .zip(&a[skip.min(taps)..])
                        .zip(&b[skip.min(taps)..])
                        .map(|((x, a), b)| x * (a + (b - a) * mix))
                        .sum::<f32>()
                })
                .collect()
        })
        .collect();
    AudioBuffer {
        sample_rate: buf.sample_rate,
        channels,
    }
}

/// Copies an outside WAV into `media/` under its content name and returns the name and length.
/// A file at another sample rate is resampled to the project's rate first.
pub fn import_wav(src: &Path, media_dir: &Path, project_rate: u32) -> Result<(String, u64)> {
    let buf = AudioBuffer::load_wav(src)?;
    std::fs::create_dir_all(media_dir)?;
    if buf.sample_rate != project_rate {
        let out = resample(&buf, project_rate);
        let tmp = media_dir.join(format!(".import-{}.wav", std::process::id()));
        out.write_wav(&tmp)?;
        let name = content_name(&tmp)?;
        let dst = media_dir.join(&name);
        if dst.exists() {
            std::fs::remove_file(&tmp)?;
        } else {
            std::fs::rename(&tmp, &dst)?;
        }
        return Ok((name, out.frames() as u64));
    }
    let name = content_name(src)?;
    let dst = media_dir.join(&name);
    if !dst.exists() {
        std::fs::copy(src, &dst)?;
    }
    Ok((name, buf.frames() as u64))
}

/// Min/max pairs per block of `frames_per_peak` frames, interleaved by channel:
/// `[c0min, c0max, c1min, c1max, …]` per block, for frames `[from, to)`.
pub fn peaks(buf: &AudioBuffer, frames_per_peak: usize, from: usize, to: usize) -> Vec<f32> {
    let to = to.min(buf.frames());
    let fpp = frames_per_peak.max(1);
    let mut out = Vec::new();
    let mut start = from;
    while start < to {
        let end = (start + fpp).min(to);
        for c in &buf.channels {
            let (mn, mx) = c[start..end]
                .iter()
                .fold((f32::MAX, f32::MIN), |(a, b), &v| (a.min(v), b.max(v)));
            out.push(mn);
            out.push(mx);
        }
        start = end;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_bytes_round_trip() {
        let mut b = AudioBuffer::new(44_100, 2, 3);
        b.channels[0] = vec![0.5, -0.25, 1.0];
        b.channels[1] = vec![0.0, 0.125, -1.0];
        let bytes = b.wav_bytes().unwrap();
        let back = AudioBuffer::from_wav_bytes(&bytes).unwrap();
        assert_eq!(back.sample_rate, 44_100);
        assert_eq!(back.channels, b.channels);
        assert_eq!(content_name_bytes(&bytes, "wav").len(), 20);
    }

    #[test]
    fn wav_roundtrip_float_and_int() {
        let dir = std::env::temp_dir().join(format!("daw-media-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut b = AudioBuffer::new(48_000, 2, 4);
        b.channels[0] = vec![0.0, 0.5, -0.5, 1.0];
        b.channels[1] = vec![0.25, 0.0, 0.0, -1.0];
        let f = dir.join("f.wav");
        b.write_wav(&f).unwrap();
        assert_eq!(AudioBuffer::load_wav(&f).unwrap(), b);

        let i = dir.join("i.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&i, spec).unwrap();
        for s in [0i16, 16384, -32768] {
            w.write_sample(s).unwrap();
        }
        w.finalize().unwrap();
        let l = AudioBuffer::load_wav(&i).unwrap();
        assert_eq!(l.channels[0], vec![0.0, 0.5, -1.0]);
        assert_eq!(content_name(&f).unwrap(), content_name(&f).unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn resample_keeps_a_sine_clean() {
        let sine = |sr: u32, n: usize| -> Vec<f32> {
            (0..n)
                .map(|i| (std::f64::consts::TAU * 1000.0 * i as f64 / sr as f64).sin() as f32 * 0.5)
                .collect()
        };
        let src = AudioBuffer {
            sample_rate: 44_100,
            channels: vec![sine(44_100, 4410)],
        };
        let up = resample(&src, 48_000);
        assert_eq!(up.frames(), 4800);
        let want = sine(48_000, 4800);
        let err = (1000..3800)
            .map(|i| (up.channels[0][i] - want[i]).abs())
            .fold(0.0f32, f32::max);
        assert!(err < 2e-3, "max error {err}");
        let down = resample(&up, 44_100);
        let err = (1000..3400)
            .map(|i| (down.channels[0][i] - src.channels[0][i]).abs())
            .fold(0.0f32, f32::max);
        assert!(err < 3e-3, "round trip error {err}");
    }

    #[test]
    fn peaks_are_min_max_per_block() {
        let b = AudioBuffer {
            sample_rate: 48_000,
            channels: vec![vec![0.0, 1.0, -0.5, 0.25, 0.1]],
        };
        assert_eq!(peaks(&b, 2, 0, 5), vec![0.0, 1.0, -0.5, 0.25, 0.1, 0.1]);
    }
}
