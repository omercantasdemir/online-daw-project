//! Project model: what is saved to `project.json`.
//!
//! A project lives in a folder:
//!
//! ```text
//! my-song/
//!   project.json
//!   media/<hash>.wav     recordings and imports, never modified
//! ```
//!
//! All positions and lengths are in frames at the project's sample rate.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const PROJECT_VERSION: u32 = 1;
pub const PROJECT_FILE: &str = "project.json";
pub const MEDIA_DIR: &str = "media";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Project {
    pub version: u32,
    pub name: String,
    pub sample_rate: u32,
    pub tempo_bpm: f64,
    /// Beats per bar, beat unit.
    pub time_signature: [u32; 2],
    #[serde(default)]
    pub master: Master,
    #[serde(default)]
    pub tracks: Vec<Track>,
    /// Loop region on the timeline, `[start, end)`.
    #[serde(default)]
    pub loop_range: Option<Range>,
    #[serde(default)]
    pub loop_enabled: bool,
    #[serde(default)]
    pub metronome: bool,
    /// Shifts new recordings on the timeline to make up for the interface's round-trip latency.
    /// Negative moves them earlier.
    #[serde(default)]
    pub record_offset_frames: i64,
    /// Next free id for tracks and clips.
    #[serde(default = "one")]
    pub next_id: u32,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Range {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Master {
    pub volume_db: f32,
}

impl Default for Master {
    fn default() -> Self {
        Self { volume_db: 0.0 }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Track {
    pub id: u32,
    pub name: String,
    #[serde(default)]
    pub volume_db: f32,
    /// -1 = hard left, 0 = centre, 1 = hard right.
    #[serde(default)]
    pub pan: f32,
    #[serde(default)]
    pub mute: bool,
    #[serde(default)]
    pub solo: bool,
    /// Armed tracks record their input when recording starts.
    #[serde(default)]
    pub armed: bool,
    /// Play the live input through this track (with its volume and pan).
    #[serde(default)]
    pub monitor: bool,
    /// Input channel of the interface this track records and monitors (0-based).
    #[serde(default)]
    pub input: Option<u16>,
    #[serde(default)]
    pub clips: Vec<Clip>,
    /// Drum-grid clips (step patterns played with the built-in kit or samples).
    #[serde(default)]
    pub drums: Vec<DrumClip>,
    /// Insert effects, in order, on the track's playback and live input.
    #[serde(default)]
    pub fx: Vec<Fx>,
    /// Volume and pan that change along the song.
    #[serde(default, skip_serializing_if = "Automation::is_empty")]
    pub automation: Automation,
}

/// Lines over the timeline, on top of the track's fader and pan knob: `volume` in dB (0 = as the
/// fader says, −96 = silent), `pan` added to the knob. Empty = no change.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Automation {
    #[serde(default)]
    pub volume: Vec<Point>,
    #[serde(default)]
    pub pan: Vec<Point>,
}

impl Automation {
    pub const MAX_POINTS: usize = 2000;

    pub fn is_empty(&self) -> bool {
        self.volume.is_empty() && self.pan.is_empty()
    }

    fn validate(&self) -> Result<()> {
        for (what, points, range) in [
            ("volume", &self.volume, -96.0..=12.0),
            ("pan", &self.pan, -1.0..=1.0),
        ] {
            if points.len() > Self::MAX_POINTS {
                bail!("more than {} {what} points", Self::MAX_POINTS);
            }
            if points.windows(2).any(|w| w[1].at <= w[0].at) {
                bail!("{what} points must be in time order");
            }
            if points.iter().any(|p| !range.contains(&p.value)) {
                bail!("{what} point out of range");
            }
        }
        Ok(())
    }
}

/// One automation point: straight lines run between them.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Point {
    pub at: u64,
    pub value: f32,
}

/// One insert effect. Serialized flat: `{"type": "eq", "low_db": 0, …, "bypass": false}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Fx {
    #[serde(flatten)]
    pub effect: Effect,
    #[serde(default)]
    pub bypass: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Effect {
    Gain {
        db: f32,
    },
    /// Low shelf at 120 Hz, a bell at `mid_hz`, high shelf at 5 kHz.
    Eq {
        low_db: f32,
        mid_db: f32,
        mid_hz: f32,
        high_db: f32,
    },
    Gate {
        threshold_db: f32,
        release_ms: f32,
    },
    Delay {
        ms: f32,
        feedback: f32,
        mix: f32,
    },
    Reverb {
        size: f32,
        damping: f32,
        mix: f32,
    },
    /// Speaker cabinet impulse response (a WAV in `media/`), up to 250 ms.
    Cab {
        media: String,
        mix: f32,
    },
    /// Neural Amp Modeler model (a `.nam` in `media/`); levelled by its measured loudness.
    Nam {
        media: String,
        input_db: f32,
        output_db: f32,
    },
}

impl Effect {
    /// Same kind of effect with the same file: can be retuned live without rebuilding.
    pub fn same_shape(&self, other: &Effect) -> bool {
        match (self, other) {
            (Effect::Cab { media: a, .. }, Effect::Cab { media: b, .. }) => a == b,
            (Effect::Nam { media: a, .. }, Effect::Nam { media: b, .. }) => a == b,
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }

    pub fn validate(&self) -> Result<()> {
        let ok = match *self {
            Effect::Gain { db } => (-96.0..=24.0).contains(&db),
            Effect::Eq {
                low_db,
                mid_db,
                mid_hz,
                high_db,
            } => {
                [low_db, mid_db, high_db]
                    .iter()
                    .all(|d| (-24.0..=24.0).contains(d))
                    && (100.0..=8000.0).contains(&mid_hz)
            }
            Effect::Gate {
                threshold_db,
                release_ms,
            } => (-96.0..=0.0).contains(&threshold_db) && (1.0..=2000.0).contains(&release_ms),
            Effect::Delay { ms, feedback, mix } => {
                (1.0..=2000.0).contains(&ms)
                    && (0.0..=0.95).contains(&feedback)
                    && (0.0..=1.0).contains(&mix)
            }
            Effect::Reverb { size, damping, mix } => {
                [size, damping, mix].iter().all(|v| (0.0..=1.0).contains(v))
            }
            Effect::Cab { ref media, mix } => {
                is_safe_media_name(media) && (0.0..=1.0).contains(&mix)
            }
            Effect::Nam {
                ref media,
                input_db,
                output_db,
            } => {
                is_safe_media_name(media)
                    && media.ends_with(".nam")
                    && (-24.0..=24.0).contains(&input_db)
                    && (-24.0..=24.0).contains(&output_db)
            }
        };
        if ok {
            Ok(())
        } else {
            bail!("effect settings out of range: {self:?}")
        }
    }
}

/// A step pattern on the timeline. Steps hold velocities (0 = off, 1–127).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DrumClip {
    pub id: u32,
    pub start: u64,
    pub bars: u32,
    pub steps_per_bar: u32,
    #[serde(default)]
    pub gain_db: f32,
    pub lanes: Vec<DrumLane>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DrumLane {
    /// A built-in kit sound (`kick`, `snare`, `hat`, …) or a WAV in `media/`.
    pub sound: String,
    #[serde(default)]
    pub gain_db: f32,
    /// `bars * steps_per_bar` velocities.
    pub steps: Vec<u8>,
}

impl DrumLane {
    pub fn is_media(&self) -> bool {
        self.sound.ends_with(".wav")
    }
}

/// A window onto a media file placed on the timeline. Clip edits never touch the media.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Clip {
    pub id: u32,
    /// What people read on it (the imported file's name, "Guitar 3" for a recording).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    /// File name inside `media/`.
    pub media: String,
    /// Timeline position of the clip's first frame.
    pub start: u64,
    /// First frame of the media used.
    #[serde(default)]
    pub offset: u64,
    pub length: u64,
    #[serde(default)]
    pub gain_db: f32,
    /// Play the used region backwards.
    #[serde(default)]
    pub reverse: bool,
    #[serde(default)]
    pub fade_in: u64,
    #[serde(default)]
    pub fade_out: u64,
    /// Every pass of a loop recording; the clip plays number `take`. Splitting keeps them all in
    /// both halves, so each part of a phrase can use another pass.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub takes: Vec<Take>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub take: usize,
    /// Set while the clip plays at another speed or pitch: `media` is then made from `source`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stretch: Option<Stretch>,
}

fn is_zero(v: &usize) -> bool {
    *v == 0
}

/// One pass: `offset` is the media frame at the start of the loop (before any stretching).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Take {
    pub media: String,
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Stretch {
    /// The untouched recording.
    pub source: String,
    /// 1 = as recorded, 0.5 = half speed. Keeps the pitch.
    pub speed: f64,
    /// Keeps the length.
    pub semitones: f64,
}

impl Clip {
    pub fn end(&self) -> u64 {
        self.start + self.length
    }

    pub fn speed(&self) -> f64 {
        self.stretch.as_ref().map_or(1.0, |s| s.speed)
    }
}

impl Project {
    pub fn new(name: &str, sample_rate: u32) -> Self {
        Self {
            version: PROJECT_VERSION,
            name: name.to_string(),
            sample_rate,
            tempo_bpm: 120.0,
            time_signature: [4, 4],
            master: Master::default(),
            tracks: Vec::new(),
            loop_range: None,
            loop_enabled: false,
            metronome: false,
            record_offset_frames: 0,
            next_id: 1,
        }
    }

    pub fn alloc_id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    /// Adds an empty track and returns its id.
    pub fn add_track(&mut self, name: &str, input: Option<u16>) -> u32 {
        let id = self.alloc_id();
        self.tracks.push(Track {
            id,
            name: name.to_string(),
            input,
            ..Default::default()
        });
        id
    }

    pub fn track(&self, id: u32) -> Option<&Track> {
        self.tracks.iter().find(|t| t.id == id)
    }

    pub fn track_mut(&mut self, id: u32) -> Option<&mut Track> {
        self.tracks.iter_mut().find(|t| t.id == id)
    }

    pub fn track_index(&self, id: u32) -> Option<usize> {
        self.tracks.iter().position(|t| t.id == id)
    }

    /// Track id and clip index of a clip.
    pub fn find_clip(&self, clip_id: u32) -> Option<(usize, usize)> {
        self.tracks.iter().enumerate().find_map(|(ti, t)| {
            t.clips
                .iter()
                .position(|c| c.id == clip_id)
                .map(|ci| (ti, ci))
        })
    }

    pub fn clip(&self, clip_id: u32) -> Option<&Clip> {
        self.find_clip(clip_id)
            .map(|(t, c)| &self.tracks[t].clips[c])
    }

    /// Last frame any clip reaches.
    pub fn end(&self) -> u64 {
        let audio = self
            .tracks
            .iter()
            .flat_map(|t| t.clips.iter().map(Clip::end));
        let drums = self
            .tracks
            .iter()
            .flat_map(|t| t.drums.iter().map(|d| d.start + self.drum_length(d)));
        audio.chain(drums).max().unwrap_or(0)
    }

    pub fn frames_per_beat(&self) -> f64 {
        self.sample_rate as f64 * 60.0 / self.tempo_bpm
    }

    pub fn frames_per_bar(&self) -> f64 {
        self.frames_per_beat() * self.time_signature[0].max(1) as f64 * 4.0
            / self.time_signature[1].max(1) as f64
    }

    pub fn drum_length(&self, d: &DrumClip) -> u64 {
        (self.frames_per_bar() * d.bars as f64).round() as u64
    }

    pub fn find_drum(&self, clip_id: u32) -> Option<(usize, usize)> {
        self.tracks.iter().enumerate().find_map(|(ti, t)| {
            t.drums
                .iter()
                .position(|c| c.id == clip_id)
                .map(|ci| (ti, ci))
        })
    }

    /// Every media file the project uses (clips and their other takes, cab IRs, drum samples).
    pub fn media_names(&self) -> Vec<String> {
        let mut v: Vec<String> = Vec::new();
        for t in &self.tracks {
            for c in &t.clips {
                v.push(c.media.clone());
                v.extend(c.takes.iter().map(|t| t.media.clone()));
                v.extend(c.stretch.iter().map(|s| s.source.clone()));
            }
            v.extend(t.fx.iter().filter_map(|f| match &f.effect {
                Effect::Cab { media, .. } | Effect::Nam { media, .. } => Some(media.clone()),
                _ => None,
            }));
            v.extend(t.drums.iter().flat_map(|d| {
                d.lanes
                    .iter()
                    .filter(|l| l.is_media())
                    .map(|l| l.sound.clone())
            }));
        }
        v.sort();
        v.dedup();
        v
    }

    pub fn validate(&self) -> Result<()> {
        if self.version > PROJECT_VERSION {
            bail!(
                "project version {} is newer than this engine ({PROJECT_VERSION})",
                self.version
            );
        }
        if !(8000..=384_000).contains(&self.sample_rate) {
            bail!("sample rate {} is out of range", self.sample_rate);
        }
        if !(20.0..=400.0).contains(&self.tempo_bpm) {
            bail!("tempo {} is out of range", self.tempo_bpm);
        }
        let mut ids: Vec<u32> = self.tracks.iter().map(|t| t.id).collect();
        ids.extend(
            self.tracks
                .iter()
                .flat_map(|t| t.clips.iter().map(|c| c.id)),
        );
        let n = ids.len();
        ids.sort();
        ids.dedup();
        if ids.len() != n {
            bail!("duplicate track or clip id");
        }
        if ids.last().is_some_and(|&m| m >= self.next_id) {
            bail!("next_id must be above every id");
        }
        for t in &self.tracks {
            for c in &t.clips {
                if c.length == 0 {
                    bail!("clip {} has zero length", c.id);
                }
                if !is_safe_media_name(&c.media) {
                    bail!("clip {} has a bad media name", c.id);
                }
                if c.name.chars().count() > 200 {
                    bail!("clip {} has a very long name", c.id);
                }
                if c.takes.iter().any(|t| !is_safe_media_name(&t.media))
                    || (!c.takes.is_empty() && c.take >= c.takes.len())
                {
                    bail!("clip {} has a bad take", c.id);
                }
                if let Some(s) = &c.stretch {
                    if !is_safe_media_name(&s.source) {
                        bail!("clip {} has a bad media name", c.id);
                    }
                    crate::stretch::check(s.speed, s.semitones)?;
                }
            }
            t.automation.validate()?;
            for f in &t.fx {
                f.effect.validate()?;
            }
            if t.fx.len() > 16 {
                bail!("track {} has more than 16 effects", t.id);
            }
            for d in &t.drums {
                if !(1..=64).contains(&d.bars) || ![4, 8, 12, 16, 24, 32].contains(&d.steps_per_bar)
                {
                    bail!(
                        "drum clip {}: 1–64 bars and 4/8/12/16/24/32 steps per bar",
                        d.id
                    );
                }
                if d.lanes.len() > 16 {
                    bail!("drum clip {} has more than 16 lanes", d.id);
                }
                for l in &d.lanes {
                    if l.steps.len() != (d.bars * d.steps_per_bar) as usize {
                        bail!(
                            "drum clip {}: lane {} needs {} steps",
                            d.id,
                            l.sound,
                            d.bars * d.steps_per_bar
                        );
                    }
                    let known = crate::drums::KIT.contains(&l.sound.as_str())
                        || (l.is_media() && is_safe_media_name(&l.sound));
                    if !known || l.steps.iter().any(|&v| v > 127) {
                        bail!("drum clip {}: bad lane {}", d.id, l.sound);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn load(dir: &Path) -> Result<Self> {
        let path = dir.join(PROJECT_FILE);
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("reading {}", path.display()))?;
        let p: Project =
            serde_json::from_str(&text).with_context(|| format!("parsing {}", path.display()))?;
        p.validate()?;
        Ok(p)
    }

    /// Writes `project.json` atomically (temp file + rename) and makes sure `media/` exists.
    pub fn save(&self, dir: &Path) -> Result<()> {
        self.validate()?;
        std::fs::create_dir_all(dir.join(MEDIA_DIR))?;
        let tmp = dir.join(format!("{PROJECT_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_string_pretty(self)?)?;
        std::fs::rename(&tmp, dir.join(PROJECT_FILE))?;
        Ok(())
    }
}

pub fn media_dir(project_dir: &Path) -> PathBuf {
    project_dir.join(MEDIA_DIR)
}

/// Media names are plain file names: no folders, no `..`, no hidden files.
pub fn is_safe_media_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_validate() {
        let dir = std::env::temp_dir().join(format!("daw-proj-{}", std::process::id()));
        let mut p = Project::new("song", 48_000);
        let t = p.add_track("Guitar", Some(0));
        let cid = p.alloc_id();
        p.track_mut(t).unwrap().clips.push(Clip {
            id: cid,
            media: "abc.wav".into(),
            start: 10,
            offset: 0,
            length: 100,
            gain_db: 0.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
            ..Default::default()
        });
        p.save(&dir).unwrap();
        let q = Project::load(&dir).unwrap();
        assert_eq!(p, q);
        assert_eq!(q.end(), 110);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rejects_bad_media_names() {
        assert!(is_safe_media_name("a1b2.wav"));
        assert!(!is_safe_media_name("../x.wav"));
        assert!(!is_safe_media_name("a/b.wav"));
        assert!(!is_safe_media_name(".hidden"));
    }

    #[test]
    fn rejects_duplicate_ids() {
        let mut p = Project::new("x", 48_000);
        p.add_track("a", None);
        p.add_track("b", None);
        p.tracks[1].id = p.tracks[0].id;
        assert!(p.validate().is_err());
    }
}
