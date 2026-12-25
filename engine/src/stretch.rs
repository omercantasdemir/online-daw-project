//! Speed and pitch, each on its own. Offline: a clip gets a new media file made from the
//! original recording, so nothing extra runs while playing.
//!
//! Time stretching is WSOLA: short overlapping pieces are taken from the recording at the new
//! speed, each moved a little to where it continues the previous one best, so waves line up.
//! Pitch is a stretch followed by resampling back to the wanted length.

use crate::media::{AudioBuffer, resample_by};
use anyhow::{Result, bail};

pub const SPEED: std::ops::RangeInclusive<f64> = 0.5..=2.0;
pub const SEMITONES: std::ops::RangeInclusive<f64> = -12.0..=12.0;

pub fn check(speed: f64, semitones: f64) -> Result<()> {
    if !SPEED.contains(&speed) || !SEMITONES.contains(&semitones) {
        bail!("speed goes from 0.5 to 2 and pitch from -12 to 12 semitones");
    }
    Ok(())
}

/// Nothing to do: play the recording itself.
pub fn is_plain(speed: f64, semitones: f64) -> bool {
    (speed - 1.0).abs() < 1e-6 && semitones.abs() < 1e-6
}

/// `buf` at `speed` (2 = twice as fast) and `semitones` higher.
pub fn stretch(buf: &AudioBuffer, speed: f64, semitones: f64) -> AudioBuffer {
    let pitch = 2f64.powf(semitones / 12.0);
    let long = wsola(buf, pitch / speed);
    let mut out = if (pitch - 1.0).abs() < 1e-9 {
        long
    } else {
        resample_by(&long, 1.0 / pitch)
    };
    let frames = ((buf.frames() as f64 / speed).round() as usize).max(1);
    for c in &mut out.channels {
        c.resize(frames, 0.0);
    }
    out
}

const COARSE: usize = 4;

/// `factor` times as long, same pitch.
fn wsola(buf: &AudioBuffer, factor: f64) -> AudioBuffer {
    let n = buf.frames();
    if n == 0 || (factor - 1.0).abs() < 1e-9 {
        return buf.clone();
    }
    let sr = buf.sample_rate as f64;
    // 60 ms pieces, half overlapping: long enough for a low B, short enough for picking.
    let hop = ((sr * 0.03) as usize).max(COARSE * 8) / COARSE * COARSE;
    let win = hop * 2;
    let reach = (sr * 0.012) as usize / COARSE * COARSE;
    let window: Vec<f32> = (0..win)
        .map(|i| {
            let s = (std::f32::consts::PI * (i as f32 + 0.5) / win as f32).sin();
            s * s
        })
        .collect();

    // All channels move together, found on their sum (and first on a 4× coarser copy of it).
    let mono: Vec<f32> = (0..n)
        .map(|i| buf.channels.iter().map(|c| c[i]).sum())
        .collect();
    let low: Vec<f32> = mono
        .chunks(COARSE)
        .map(|c| c.iter().sum::<f32>() / COARSE as f32)
        .collect();

    let out_n = (n as f64 * factor).round() as usize;
    let mut channels = vec![vec![0.0f32; out_n + win]; buf.channel_count()];
    let mut add = |from: i64, at: usize, fade_in: bool| {
        for (src, dst) in buf.channels.iter().zip(&mut channels) {
            for i in 0..win {
                let k = from + i as i64;
                if k >= 0 && (k as usize) < n {
                    let w = if i < hop && !fade_in { 1.0 } else { window[i] };
                    dst[at + i] += src[k as usize] * w;
                }
            }
        }
    };
    let mut from = 0i64;
    add(from, 0, false);
    let mut at = hop;
    while at < out_n {
        let want = (at as f64 / factor).round() as i64;
        let next = from + hop as i64; // what would follow on without a seam
        from = if (want - next).abs() <= COARSE as i64 {
            next
        } else {
            let c = COARSE as i64;
            let coarse = best(&low, next / c, want / c, reach / COARSE, hop / COARSE) * c;
            best(&mono, next, coarse, COARSE, hop)
        };
        add(from, at, true);
        at += hop;
    }
    for c in &mut channels {
        c.truncate(out_n);
    }
    AudioBuffer {
        sample_rate: buf.sample_rate,
        channels,
    }
}

/// The position within `reach` of `around` whose next `len` samples look most like the ones at
/// `target`.
fn best(x: &[f32], target: i64, around: i64, reach: usize, len: usize) -> i64 {
    let get = |k: i64| {
        if k >= 0 {
            x.get(k as usize).copied().unwrap_or(0.0)
        } else {
            0.0
        }
    };
    let goal: Vec<f32> = (0..len as i64).map(|i| get(target + i)).collect();
    let first = around - reach as i64;
    let area: Vec<f32> = (0..(2 * reach + len) as i64)
        .map(|i| get(first + i))
        .collect();
    let mut energy: f32 = area[..len].iter().map(|v| v * v).sum();
    let mut top = (f32::MIN, reach);
    for s in 0..=2 * reach {
        let dot: f32 = area[s..s + len].iter().zip(&goal).map(|(a, b)| a * b).sum();
        // Silence scores 0 everywhere: stay close to where we should be.
        let score = dot / (energy.max(0.0) + 1e-9).sqrt()
            - 1e-6 * (s as f32 - reach as f32).abs() / reach.max(1) as f32;
        if score > top.0 {
            top = (score, s);
        }
        if s < 2 * reach {
            energy += area[s + len] * area[s + len] - area[s] * area[s];
        }
    }
    first + top.1 as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f64, secs: f64) -> AudioBuffer {
        let n = (48_000.0 * secs) as usize;
        AudioBuffer {
            sample_rate: 48_000,
            channels: vec![
                (0..n)
                    .map(|i| (std::f64::consts::TAU * hz * i as f64 / 48_000.0).sin() as f32 * 0.5)
                    .collect(),
            ],
        }
    }

    fn hz(b: &AudioBuffer) -> f32 {
        let mid = b.frames() / 2;
        crate::pitch::detect(&b.channels[0][mid - 4096..mid + 4096], 48_000)
            .unwrap()
            .hz
    }

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
    }

    #[test]
    fn speed_keeps_the_pitch_and_pitch_keeps_the_length() {
        for f in [61.74, 110.0, 329.63] {
            let t = tone(f, 1.5);
            let slow = stretch(&t, 0.7, 0.0);
            assert_eq!(slow.frames(), (72_000.0f64 / 0.7).round() as usize);
            assert!(
                (hz(&slow) / f as f32 - 1.0).abs() < 0.004,
                "{} {f}",
                hz(&slow)
            );
            let up = stretch(&t, 1.0, 3.0);
            assert_eq!(up.frames(), 72_000);
            let want = f as f32 * 2f32.powf(3.0 / 12.0);
            assert!((hz(&up) / want - 1.0).abs() < 0.004, "{} {want}", hz(&up));
            // Same loudness, no holes: every 20 ms in the middle.
            for w in slow.channels[0][9600..slow.frames() - 9600].chunks_exact(1920) {
                assert!(
                    (rms(w) / rms(&t.channels[0]) - 1.0).abs() < 0.12,
                    "{}",
                    rms(w)
                );
            }
        }
    }

    #[test]
    fn hits_stay_where_they_belong() {
        let mut t = AudioBuffer::new(48_000, 1, 96_000);
        for k in 0..4 {
            for i in 0..400 {
                t.channels[0][k * 24_000 + i] = 0.9 * (1.0 - i as f32 / 400.0);
            }
        }
        let s = stretch(&t, 0.5, 0.0);
        for k in 1..4 {
            let at = k * 48_000;
            let near = &s.channels[0][at - 1500..at + 1500];
            assert!(near.iter().any(|v| *v > 0.4), "hit {k} moved");
        }
        assert!(rms(&s.channels[0][20_000..40_000]) < 1e-3);
    }

    #[test]
    fn limits() {
        assert!(check(0.4, 0.0).is_err());
        assert!(check(1.0, 13.0).is_err());
        assert!(check(f64::NAN, 0.0).is_err());
        assert!(is_plain(1.0, 0.0));
    }
}
