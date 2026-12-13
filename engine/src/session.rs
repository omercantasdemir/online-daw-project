//! What the audio thread plays: a project compiled into plain numbers and shared buffers.
//!
//! A [`Session`] is built on the control thread whenever the project changes and handed to the
//! audio thread whole; the old one comes back to be dropped off the audio thread.

use crate::drums::{Kit, SessionDrums};
use crate::fx::FxChain;
use crate::media::{AudioBuffer, MediaPool};
use crate::project::Project;
use anyhow::{Result, anyhow};
use std::f32::consts::FRAC_PI_4;
use std::sync::Arc;

pub fn db_to_gain(db: f32) -> f32 {
    if db <= -96.0 {
        0.0
    } else {
        10f32.powf(db / 20.0)
    }
}

/// Equal-power pan for a mono source: centre is -3 dB per side, hard left is (1, 0).
pub fn pan_mono(pan: f32) -> (f32, f32) {
    let a = (pan.clamp(-1.0, 1.0) + 1.0) * FRAC_PI_4;
    (a.cos(), a.sin())
}

/// Balance for a stereo source: centre leaves both sides alone.
pub fn pan_stereo(pan: f32) -> (f32, f32) {
    let p = pan.clamp(-1.0, 1.0);
    ((1.0 - p).min(1.0), (1.0 + p).min(1.0))
}

#[derive(Clone)]
pub struct SessionClip {
    pub media: Arc<AudioBuffer>,
    pub start: u64,
    pub offset: u64,
    pub length: u64,
    pub gain: f32,
    pub reverse: bool,
    pub fade_in: u64,
    pub fade_out: u64,
}

impl SessionClip {
    pub fn end(&self) -> u64 {
        self.start + self.length
    }

    /// Gain of the fades at clip-relative frame `i`.
    #[inline]
    fn fade(&self, i: u64) -> f32 {
        let mut g = 1.0;
        if i < self.fade_in {
            g *= i as f32 / self.fade_in as f32;
        }
        let from_end = self.length - 1 - i;
        if from_end < self.fade_out {
            g *= from_end as f32 / self.fade_out as f32;
        }
        g
    }

    /// Adds this clip's audio for timeline frames `[pos, pos + out_l.len())`.
    pub fn render(
        &self,
        pos: u64,
        track_pan: f32,
        track_gain: f32,
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        let n = out_l.len() as u64;
        let from = pos.max(self.start);
        let to = (pos + n).min(self.end());
        if from >= to {
            return;
        }
        let media_frames = self.media.frames() as u64;
        let stereo = self.media.channel_count() >= 2;
        let (gl, gr) = if stereo {
            pan_stereo(track_pan)
        } else {
            pan_mono(track_pan)
        };
        let g = self.gain * track_gain;
        let src_l = &self.media.channels[0];
        let src_r = if stereo {
            &self.media.channels[1]
        } else {
            src_l
        };
        for t in from..to {
            let i = t - self.start;
            let m = if self.reverse {
                self.offset + self.length - 1 - i
            } else {
                self.offset + i
            };
            if m >= media_frames {
                continue; // media shorter than the clip says: silence
            }
            let f = g * self.fade(i);
            let o = (t - pos) as usize;
            out_l[o] += src_l[m as usize] * f * gl;
            out_r[o] += src_r[m as usize] * f * gr;
        }
    }
}

#[derive(Clone)]
pub struct SessionTrack {
    pub id: u32,
    pub gain: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub armed: bool,
    pub monitor: bool,
    pub input: Option<usize>,
    /// Sorted by start.
    pub clips: Vec<SessionClip>,
    pub drums: Vec<SessionDrums>,
    pub fx: FxChain,
}

#[derive(Clone)]
pub struct Session {
    pub sample_rate: u32,
    pub master_gain: f32,
    pub tracks: Vec<SessionTrack>,
    pub loop_range: Option<(u64, u64)>,
    pub loop_enabled: bool,
    pub metronome: bool,
    pub frames_per_beat: f64,
    pub beats_per_bar: u32,
}

impl Session {
    pub fn empty(sample_rate: u32) -> Self {
        Self {
            sample_rate,
            master_gain: 1.0,
            tracks: Vec::new(),
            loop_range: None,
            loop_enabled: false,
            metronome: false,
            frames_per_beat: sample_rate as f64 / 2.0,
            beats_per_bar: 4,
        }
    }

    pub fn compile(p: &Project, pool: &MediaPool, kit: &Kit) -> Result<Self> {
        let mut tracks = Vec::with_capacity(p.tracks.len());
        for t in &p.tracks {
            let mut clips = Vec::with_capacity(t.clips.len());
            for c in &t.clips {
                let media = pool
                    .get(&c.media)
                    .ok_or_else(|| anyhow!("media {} isn't loaded", c.media))?;
                clips.push(SessionClip {
                    media: media.clone(),
                    start: c.start,
                    offset: c.offset,
                    length: c.length,
                    gain: db_to_gain(c.gain_db),
                    reverse: c.reverse,
                    fade_in: c.fade_in,
                    fade_out: c.fade_out,
                });
            }
            clips.sort_by_key(|c| c.start);
            let drums = t
                .drums
                .iter()
                .map(|d| SessionDrums::compile(p, d, kit, pool))
                .collect::<Result<Vec<_>>>()?;
            let fx = FxChain::build(
                &t.fx,
                p.sample_rate,
                |name| pool.get(name).cloned(),
                |name| pool.model(name).cloned(),
            )?;
            tracks.push(SessionTrack {
                id: t.id,
                gain: db_to_gain(t.volume_db),
                pan: t.pan,
                mute: t.mute,
                solo: t.solo,
                armed: t.armed,
                monitor: t.monitor,
                input: t.input.map(usize::from),
                clips,
                drums,
                fx,
            });
        }
        Ok(Self {
            sample_rate: p.sample_rate,
            master_gain: db_to_gain(p.master.volume_db),
            tracks,
            loop_range: p
                .loop_range
                .filter(|r| r.end > r.start)
                .map(|r| (r.start, r.end)),
            loop_enabled: p.loop_enabled,
            metronome: p.metronome,
            frames_per_beat: p.frames_per_bar() / p.time_signature[0].max(1) as f64,
            beats_per_bar: p.time_signature[0].max(1),
        })
    }

    pub fn any_solo(&self) -> bool {
        self.tracks.iter().any(|t| t.solo)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(data: Vec<f32>, start: u64, reverse: bool) -> SessionClip {
        let n = data.len() as u64;
        SessionClip {
            media: Arc::new(AudioBuffer {
                sample_rate: 48_000,
                channels: vec![data],
            }),
            start,
            offset: 0,
            length: n,
            gain: 1.0,
            reverse,
            fade_in: 0,
            fade_out: 0,
        }
    }

    #[test]
    fn pan_laws() {
        let (l, r) = pan_mono(0.0);
        assert!((l - r).abs() < 1e-6 && (l * l + r * r - 1.0).abs() < 1e-6);
        let (l, r) = pan_mono(-1.0);
        assert!((l - 1.0).abs() < 1e-6 && r.abs() < 1e-6);
        assert_eq!(pan_stereo(0.0), (1.0, 1.0));
        assert_eq!(pan_stereo(1.0), (0.0, 1.0));
    }

    #[test]
    fn renders_window_and_reverse() {
        let c = clip(vec![1.0, 2.0, 3.0, 4.0], 2, false);
        let (mut l, mut r) = (vec![0.0; 4], vec![0.0; 4]);
        // Hard-left pan: L gets the plain signal.
        c.render(0, -1.0, 1.0, &mut l, &mut r);
        assert_eq!(
            l.iter().map(|v| v.round()).collect::<Vec<_>>(),
            vec![0.0, 0.0, 1.0, 2.0]
        );
        let rc = clip(vec![1.0, 2.0, 3.0, 4.0], 0, true);
        let (mut l, mut r) = (vec![0.0; 4], vec![0.0; 4]);
        rc.render(0, -1.0, 1.0, &mut l, &mut r);
        assert_eq!(
            l.iter().map(|v| v.round()).collect::<Vec<_>>(),
            vec![4.0, 3.0, 2.0, 1.0]
        );
    }

    #[test]
    fn fades_reach_zero_at_edges() {
        let mut c = clip(vec![1.0; 10], 0, false);
        c.fade_in = 5;
        c.fade_out = 5;
        let (mut l, mut r) = (vec![0.0; 10], vec![0.0; 10]);
        c.render(0, -1.0, 1.0, &mut l, &mut r);
        assert_eq!(l[0], 0.0);
        assert!((l[2] - 0.4).abs() < 1e-6);
        assert_eq!(l[9], 0.0);
        assert!(l[5] > 0.7);
    }
}
