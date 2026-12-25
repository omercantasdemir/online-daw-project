//! Drum grid: a built-in synthesized kit and step patterns compiled into timed hits.

use crate::media::{AudioBuffer, MediaPool};
use crate::project::{DrumClip, Project};
use crate::session::db_to_gain;
use anyhow::{Result, anyhow};
use std::collections::HashMap;
use std::f32::consts::TAU;
use std::sync::Arc;

/// Built-in kit sounds, in the order a new pattern lists them.
pub const KIT: &[&str] = &[
    "kick", "snare", "hat", "open_hat", "clap", "tom_low", "tom_high", "ride",
];

/// The synthesized kit at one sample rate (built once per engine).
#[derive(Clone)]
pub struct Kit {
    sounds: HashMap<&'static str, Arc<AudioBuffer>>,
}

struct Noise(u32);

impl Noise {
    fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.0 >> 8) as f32 / (1u32 << 23) as f32 - 1.0
    }
}

/// One-pole high-pass, run in place.
fn highpass(x: &mut [f32], sr: f32, hz: f32) {
    let a = (-TAU * hz / sr).exp();
    let (mut px, mut py) = (0.0, 0.0);
    for v in x.iter_mut() {
        let y = a * (py + *v - px);
        px = *v;
        py = y;
        *v = y;
    }
}

fn normalise(mut x: Vec<f32>, peak: f32) -> Vec<f32> {
    let m = x.iter().fold(0.0f32, |a, v| a.max(v.abs()));
    if m > 0.0 {
        x.iter_mut().for_each(|v| *v *= peak / m);
    }
    x
}

/// Pitch sweep from `f0` to `f1` with an exponential glide and decay.
fn swept_sine(sr: f32, secs: f32, f0: f32, f1: f32, glide: f32, decay: f32) -> Vec<f32> {
    let n = (secs * sr) as usize;
    let mut phase = 0.0f32;
    (0..n)
        .map(|i| {
            let t = i as f32 / sr;
            let f = f1 + (f0 - f1) * (-t * glide).exp();
            phase += TAU * f / sr;
            phase.sin() * (-t * decay).exp()
        })
        .collect()
}

fn noise_burst(sr: f32, secs: f32, decay: f32, hp: f32, seed: u32) -> Vec<f32> {
    let mut rng = Noise(seed);
    let n = (secs * sr) as usize;
    let mut x: Vec<f32> = (0..n)
        .map(|i| rng.next() * (-(i as f32 / sr) * decay).exp())
        .collect();
    highpass(&mut x, sr, hp);
    highpass(&mut x, sr, hp);
    x
}

impl Kit {
    pub fn synth(sample_rate: u32) -> Self {
        let sr = sample_rate as f32;
        let mut sounds = HashMap::new();
        let mut add = |name: &'static str, x: Vec<f32>| {
            sounds.insert(
                name,
                Arc::new(AudioBuffer {
                    sample_rate,
                    channels: vec![normalise(x, 0.8)],
                }),
            );
        };

        let mut kick = swept_sine(sr, 0.5, 160.0, 48.0, 28.0, 6.0);
        let click = noise_burst(sr, 0.004, 900.0, 2000.0, 7);
        for (k, c) in kick.iter_mut().zip(click) {
            *k += c * 0.3;
        }
        add("kick", kick);

        let tone = swept_sine(sr, 0.22, 200.0, 180.0, 40.0, 22.0);
        let noise = noise_burst(sr, 0.22, 15.0, 1500.0, 11);
        add(
            "snare",
            tone.iter()
                .zip(&noise)
                .map(|(t, n)| t * 0.45 + n * 0.75)
                .collect(),
        );

        add("hat", noise_burst(sr, 0.07, 70.0, 7000.0, 13));
        add("open_hat", noise_burst(sr, 0.45, 7.5, 6500.0, 17));

        let mut clap = vec![0.0; (0.25 * sr) as usize];
        for (j, off) in [0.0f32, 0.011, 0.022].iter().enumerate() {
            let burst = noise_burst(
                sr,
                if j == 2 { 0.2 } else { 0.012 },
                if j == 2 { 18.0 } else { 120.0 },
                900.0,
                19 + j as u32,
            );
            let o = (off * sr) as usize;
            for (i, v) in burst.into_iter().enumerate() {
                if let Some(c) = clap.get_mut(o + i) {
                    *c += v;
                }
            }
        }
        add("clap", clap);

        add("tom_low", swept_sine(sr, 0.45, 115.0, 80.0, 12.0, 7.0));
        add("tom_high", swept_sine(sr, 0.35, 175.0, 130.0, 12.0, 9.0));

        let n = (1.6 * sr) as usize;
        let partials = [
            (372.0, 1.0),
            (531.0, 0.7),
            (772.0, 0.6),
            (1043.0, 0.5),
            (1401.0, 0.4),
            (2033.0, 0.35),
            (3087.0, 0.3),
        ];
        let shimmer = noise_burst(sr, 1.6, 3.5, 5000.0, 23);
        let ride: Vec<f32> = (0..n)
            .map(|i| {
                let t = i as f32 / sr;
                let ring: f32 = partials.iter().map(|(f, a)| (TAU * f * t).sin() * a).sum();
                ring * 0.18 * (-t * 2.2).exp()
                    + shimmer[i] * 0.35
                    + (TAU * 6200.0 * t).sin() * 0.05 * (-t * 40.0).exp()
            })
            .collect();
        add("ride", ride);
        Self { sounds }
    }

    pub fn get(&self, name: &str) -> Option<&Arc<AudioBuffer>> {
        self.sounds.get(name)
    }
}

#[derive(Clone)]
pub struct Hit {
    pub at: u64,
    pub sample: Arc<AudioBuffer>,
    pub gain: f32,
}

/// A drum clip as the audio thread plays it: hits sorted by time (relative to `start`).
#[derive(Clone)]
pub struct SessionDrums {
    pub start: u64,
    pub length: u64,
    pub hits: Vec<Hit>,
    longest: u64,
}

impl SessionDrums {
    pub fn compile(p: &Project, d: &DrumClip, kit: &Kit, pool: &MediaPool) -> Result<Self> {
        let length = p.drum_length(d);
        let steps = (d.bars * d.steps_per_bar) as usize;
        let step_len = p.frames_per_bar() / d.steps_per_bar as f64;
        let clip_gain = db_to_gain(d.gain_db);
        let mut hits = Vec::new();
        for lane in &d.lanes {
            let sample = if lane.is_media() {
                pool.get(&lane.sound)
            } else {
                kit.get(&lane.sound)
            }
            .ok_or_else(|| anyhow!("drum sound {} isn't available", lane.sound))?
            .clone();
            let g = clip_gain * db_to_gain(lane.gain_db);
            for (i, &v) in lane.steps.iter().enumerate().take(steps) {
                if v > 0 {
                    // Velocity curve: squared, so 64 is about -12 dB.
                    let vel = (v as f32 / 127.0).powi(2);
                    hits.push(Hit {
                        at: (i as f64 * step_len).round() as u64,
                        sample: sample.clone(),
                        gain: g * vel,
                    });
                }
            }
        }
        hits.sort_by_key(|h| h.at);
        let longest = hits
            .iter()
            .map(|h| h.sample.frames() as u64)
            .max()
            .unwrap_or(0);
        Ok(Self {
            start: d.start,
            length,
            hits,
            longest,
        })
    }

    pub fn end(&self) -> u64 {
        self.start + self.length + self.longest
    }

    pub fn is_stereo(&self) -> bool {
        self.hits.iter().any(|h| h.sample.channel_count() >= 2)
    }

    /// Adds the hits sounding in timeline frames `[pos, pos + out_l.len())`. Tails ring past the
    /// clip's end.
    pub fn render(&self, pos: u64, out_l: &mut [f32], out_r: &mut [f32]) {
        let n = out_l.len() as u64;
        if pos + n <= self.start || pos >= self.end() {
            return;
        }
        // First hit whose sound could still reach `pos`.
        let earliest = pos.saturating_sub(self.start + self.longest);
        let first = self.hits.partition_point(|h| h.at < earliest);
        for h in &self.hits[first..] {
            let hs = self.start + h.at;
            if hs >= pos + n {
                break;
            }
            let len = h.sample.frames() as u64;
            let from = pos.max(hs);
            let to = (pos + n).min(hs + len);
            if from >= to {
                continue;
            }
            let stereo = h.sample.channel_count() >= 2;
            let g = if stereo {
                h.gain
            } else {
                h.gain * std::f32::consts::FRAC_1_SQRT_2
            };
            let sl = &h.sample.channels[0];
            let sr = if stereo { &h.sample.channels[1] } else { sl };
            for t in from..to {
                let i = (t - hs) as usize;
                let o = (t - pos) as usize;
                out_l[o] += sl[i] * g;
                out_r[o] += sr[i] * g;
            }
        }
    }
}

/// An empty pattern with the usual lanes.
pub fn empty_lanes(bars: u32, steps_per_bar: u32) -> Vec<crate::project::DrumLane> {
    ["kick", "snare", "hat"]
        .iter()
        .map(|s| crate::project::DrumLane {
            sound: s.to_string(),
            gain_db: 0.0,
            steps: vec![0; (bars * steps_per_bar) as usize],
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::DrumLane;

    #[test]
    fn kit_sounds_exist_and_are_sane() {
        let kit = Kit::synth(48_000);
        for name in KIT {
            let s = kit.get(name).unwrap();
            let peak = s.channels[0].iter().fold(0.0f32, |a, v| a.max(v.abs()));
            assert!((peak - 0.8).abs() < 1e-3, "{name}");
            assert!(s.frames() > 1000);
        }
    }

    #[test]
    fn hits_land_on_steps_at_tempo() {
        let mut p = Project::new("d", 48_000);
        p.tempo_bpm = 120.0; // 0.5 s per beat, 2 s per 4/4 bar
        let mut steps = vec![0u8; 16];
        steps[0] = 127;
        steps[4] = 127; // beat 2
        let d = DrumClip {
            id: 1,
            start: 1000,
            bars: 1,
            steps_per_bar: 16,
            gain_db: 0.0,
            lanes: vec![DrumLane {
                sound: "kick".into(),
                gain_db: 0.0,
                steps,
            }],
        };
        let kit = Kit::synth(48_000);
        let s = SessionDrums::compile(&p, &d, &kit, &MediaPool::default()).unwrap();
        assert_eq!(s.length, 96_000);
        assert_eq!(
            s.hits.iter().map(|h| h.at).collect::<Vec<_>>(),
            vec![0, 24_000]
        );
        // Render around the second hit: silence before, sound from exactly its frame.
        let (mut l, mut r) = (vec![0.0; 100], vec![0.0; 100]);
        s.render(1000 + 24_000 - 50, &mut l, &mut r);
        let tail_of_first = l[0];
        assert!(tail_of_first.abs() < 0.05, "first kick has died down");
        let kick = &kit.get("kick").unwrap().channels[0];
        assert_eq!(
            kick.len(),
            24_000,
            "first kick is over when the second starts"
        );
        assert!((l[50] - kick[0] * std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
        assert!((l[60] - kick[10] * std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
    }
}
