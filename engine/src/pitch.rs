//! The tuner's ear: which note a string rings at (YIN, de Cheveigné & Kawahara 2002).

/// Below a 7-string's low B or a 5-string bass's (30.9 Hz), above a guitar's highest fret.
const LOW_HZ: f32 = 27.0;
const HIGH_HZ: f32 = 1400.0;
/// How unlike itself one period later a sound may be and still count as a note.
const CLEAR: f32 = 0.12;
const GIVE_UP: f32 = 0.35;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pitch {
    pub hz: f32,
    /// 1 = a clean tone, 0 = noise.
    pub clarity: f32,
}

/// Samples `detect` wants to look at.
pub fn wanted(sample_rate: u32) -> usize {
    (sample_rate as f32 / LOW_HZ) as usize * 2 + sample_rate as usize / 40
}

/// The pitch of the newest part of `x`, or nothing when there's no clear note (or no sound).
pub fn detect(x: &[f32], sample_rate: u32) -> Option<Pitch> {
    let sr = sample_rate as f32;
    let max_lag = (sr / LOW_HZ) as usize;
    let min_lag = ((sr / HIGH_HZ) as usize).max(2);
    let x = &x[x.len().saturating_sub(wanted(sample_rate))..];
    if x.len() < max_lag * 2 {
        return None;
    }
    let len = x.len() - max_lag - 1;
    let mean = x.iter().sum::<f32>() / x.len() as f32;
    let x: Vec<f32> = x.iter().map(|v| v - mean).collect();
    if x.iter().map(|v| v * v).sum::<f32>() / (x.len() as f32) < 1e-8 {
        return None; // under -80 dB
    }
    // Difference function, divided by its running mean.
    let mut d = vec![1.0f32; max_lag + 1];
    let mut sum = 0.0f32;
    for lag in 1..=max_lag {
        let v: f32 = x[..len]
            .iter()
            .zip(&x[lag..lag + len])
            .map(|(a, b)| (a - b) * (a - b))
            .sum();
        sum += v;
        d[lag] = if sum > 0.0 { v * lag as f32 / sum } else { 1.0 };
    }
    // The first clear dip, else the deepest one.
    let mut lag = (min_lag..max_lag).find(|&l| d[l] < CLEAR);
    if let Some(l) = &mut lag {
        while *l + 1 < max_lag && d[*l + 1] < d[*l] {
            *l += 1;
        }
    }
    let lag = lag.unwrap_or_else(|| {
        (min_lag..max_lag)
            .min_by(|a, b| d[*a].total_cmp(&d[*b]))
            .unwrap_or(min_lag)
    });
    if d[lag] > GIVE_UP {
        return None;
    }
    // Between samples: the bottom of a parabola through the dip.
    let (a, b, c) = (d[lag - 1], d[lag], d[lag + 1]);
    let curve = a - 2.0 * b + c;
    let shift = if curve.abs() > 1e-9 {
        (0.5 * (a - c) / curve).clamp(-0.5, 0.5)
    } else {
        0.0
    };
    Some(Pitch {
        hz: sr / (lag as f32 + shift),
        clarity: (1.0 - b).clamp(0.0, 1.0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A plucked-string-like tone: strong harmonics, some noise.
    fn string(hz: f32, sr: u32) -> Vec<f32> {
        let mut seed = 1u32;
        (0..wanted(sr) + 500)
            .map(|i| {
                let t = i as f32 / sr as f32;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let noise = (seed >> 8) as f32 / (1 << 24) as f32 - 0.5;
                (1..=8)
                    .map(|k| {
                        let a = if k == 1 { 0.35 } else { 1.0 / k as f32 };
                        a * (std::f32::consts::TAU * hz * k as f32 * t).sin()
                    })
                    .sum::<f32>()
                    * 0.05
                    + noise * 0.002
            })
            .collect()
    }

    #[test]
    fn hears_every_string_within_two_cents() {
        // Low B of a 5-string bass, bass E, 7-string B, then a guitar's E A D G B E.
        for sr in [44_100, 48_000, 96_000] {
            for hz in [
                30.868, 41.203, 61.735, 82.407, 110.0, 146.83, 196.0, 246.94, 329.63,
            ] {
                let p = detect(&string(hz, sr), sr).unwrap();
                let cents = 1200.0 * (p.hz / hz).log2();
                assert!(cents.abs() < 2.0, "{hz} Hz at {sr}: {cents} cents");
                assert!(p.clarity > 0.8);
            }
        }
    }

    #[test]
    fn silence_and_noise_are_no_note() {
        assert_eq!(detect(&vec![0.0; 9600], 48_000), None);
        let mut s = 7u32;
        let noise: Vec<f32> = (0..9600)
            .map(|_| {
                s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                (s >> 8) as f32 / (1 << 24) as f32 - 0.5
            })
            .collect();
        assert_eq!(detect(&noise, 48_000), None);
        assert_eq!(detect(&[0.1; 10], 48_000), None);
    }
}
