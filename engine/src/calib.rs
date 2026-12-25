//! Round-trip latency measurement: play chirps out of the interface, record them back through a
//! loopback cable (output → input), and find how late they arrive. The result goes into the
//! project's `record_offset_frames` so new takes line up with what was playing.

use crate::device::{AudioIo, IoConfig};
use crate::engine::Engine;
use crate::media::AudioBuffer;
use crate::project::{Clip, Project, media_dir};
use anyhow::{Result, anyhow, bail};
use std::f32::consts::TAU;
use std::path::Path;
use std::time::{Duration, Instant};

pub const CHIRPS: usize = 4;
const FIRST_AT: f32 = 0.1;
const SPACING: f32 = 0.5;
const CHIRP_SECONDS: f32 = 0.02;

/// Hann-windowed 300 Hz → 8 kHz chirps, `CHIRPS` of them, `SPACING` s apart.
pub fn test_signal(sr: u32) -> AudioBuffer {
    let srf = sr as f32;
    let total = ((FIRST_AT + SPACING * CHIRPS as f32 + 0.2) * srf) as usize;
    let mut x = vec![0.0f32; total];
    let c = chirp(sr);
    for k in 0..CHIRPS {
        let at = ((FIRST_AT + SPACING * k as f32) * srf) as usize;
        x[at..at + c.len()].copy_from_slice(&c);
    }
    AudioBuffer {
        sample_rate: sr,
        channels: vec![x],
    }
}

fn chirp(sr: u32) -> Vec<f32> {
    let srf = sr as f32;
    let n = (CHIRP_SECONDS * srf) as usize;
    let (f0, f1) = (300.0f32, 8000.0f32.min(srf * 0.45));
    let k = (f1 - f0) / CHIRP_SECONDS;
    (0..n)
        .map(|i| {
            let t = i as f32 / srf;
            let w = 0.5 - 0.5 * (TAU * i as f32 / (n - 1) as f32).cos();
            (TAU * (f0 * t + 0.5 * k * t * t)).sin() * w * 0.5
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Lag {
    pub frames: u64,
    /// 0…1: normalised correlation of the agreeing chirps.
    pub confidence: f32,
}

/// Finds how many frames later than in `test_signal` the chirps appear in `recorded`.
pub fn find_lag(recorded: &[f32], sr: u32, max_lag: usize) -> Option<Lag> {
    let c = chirp(sr);
    let ce = c.iter().map(|v| v * v).sum::<f32>().sqrt();
    let mut found = Vec::new();
    for k in 0..CHIRPS {
        let at = ((FIRST_AT + SPACING * k as f32) * sr as f32) as usize;
        let mut best = (0usize, 0.0f32);
        for lag in 0..max_lag {
            let s = at + lag;
            let Some(seg) = recorded.get(s..s + c.len()) else {
                break;
            };
            let se = seg.iter().map(|v| v * v).sum::<f32>().sqrt();
            if se <= 1e-9 {
                continue;
            }
            let dot: f32 = seg.iter().zip(&c).map(|(a, b)| a * b).sum();
            let r = dot / (ce * se);
            if r > best.1 {
                best = (lag, r);
            }
        }
        if best.1 > 0.3 {
            found.push(best);
        }
    }
    if found.len() < CHIRPS / 2 {
        return None;
    }
    let mut lags: Vec<usize> = found.iter().map(|f| f.0).collect();
    lags.sort();
    let median = lags[lags.len() / 2];
    let agree: Vec<f32> = found
        .iter()
        .filter(|f| f.0.abs_diff(median) <= 2)
        .map(|f| f.1)
        .collect();
    if agree.len() < CHIRPS / 2 {
        return None;
    }
    Some(Lag {
        frames: median as u64,
        confidence: agree.iter().sum::<f32>() / agree.len() as f32,
    })
}

/// Runs the measurement through the interface. Needs a cable from an output to `input`.
/// Writes nothing; the caller stores `-lag` as the project's record offset.
pub fn measure(project_dir: &Path, io: &IoConfig, input: u16) -> Result<Lag> {
    let rate = Project::load(project_dir)?.sample_rate;
    let tmp = std::env::temp_dir().join(format!("daw-calibrate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let result = (|| {
        let mut p = Project::new("calibrate", rate);
        std::fs::create_dir_all(media_dir(&tmp))?;
        let sig = test_signal(rate);
        sig.write_wav(&media_dir(&tmp).join("signal.wav"))?;
        let out = p.add_track("Signal", None);
        let id = p.alloc_id();
        p.track_mut(out).unwrap().clips.push(Clip {
            id,
            media: "signal.wav".into(),
            start: 0,
            offset: 0,
            length: sig.frames() as u64,
            gain_db: 0.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
            ..Default::default()
        });
        let back = p.add_track("Return", Some(input));
        p.track_mut(back).unwrap().armed = true;
        p.save(&tmp)?;

        let (mut e, r) = Engine::open(&tmp, rate)?;
        let mut cfg = io.clone();
        cfg.no_input = false;
        cfg.sample_rate = rate;
        let audio = AudioIo::start(&cfg, r, e.shared())?;
        if input as usize >= audio.info.in_channels {
            bail!(
                "input {input} doesn't exist: the device has {} channel(s)",
                audio.info.in_channels
            );
        }
        e.locate(0);
        e.record(0)?;
        let until =
            Instant::now() + Duration::from_secs_f64(sig.frames() as f64 / rate as f64 + 0.3);
        while Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
            e.poll();
        }
        e.stop();
        std::thread::sleep(Duration::from_millis(100));
        drop(audio);
        e.wait_for_takes(Duration::from_secs(10));
        let take = e
            .project()
            .track(back)
            .and_then(|t| t.clips.last())
            .ok_or_else(|| anyhow!("nothing was recorded"))?
            .media
            .clone();
        let rec = AudioBuffer::load_wav(&media_dir(&tmp).join(take))?;
        find_lag(&rec.channels[0], rate, rate as usize / 4)
            .ok_or_else(|| anyhow!("the chirps didn't come back: check the loopback cable, the input number and its gain"))
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_known_delay_through_noise_and_gain() {
        let sr = 48_000;
        let sig = test_signal(sr);
        let delay = 517;
        let mut seed = 5u32;
        let mut rec = vec![0.0f32; sig.frames() + 2000];
        for (i, v) in sig.channels[0].iter().enumerate() {
            rec[i + delay] = v * 0.3;
        }
        for v in rec.iter_mut() {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *v += ((seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * 0.01;
        }
        let lag = find_lag(&rec, sr, sr as usize / 4).unwrap();
        assert_eq!(lag.frames, delay as u64);
        assert!(lag.confidence > 0.9);
    }

    #[test]
    fn silence_gives_nothing() {
        assert!(find_lag(&vec![0.0; 120_000], 48_000, 12_000).is_none());
    }
}
