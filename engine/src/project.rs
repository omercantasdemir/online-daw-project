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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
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
}

/// A window onto a media file placed on the timeline. Clip edits never touch the media.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Clip {
    pub id: u32,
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
}

impl Clip {
    pub fn end(&self) -> u64 {
        self.start + self.length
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
            volume_db: 0.0,
            pan: 0.0,
            mute: false,
            solo: false,
            armed: false,
            monitor: false,
            input,
            clips: Vec::new(),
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
        self.tracks
            .iter()
            .flat_map(|t| t.clips.iter().map(Clip::end))
            .max()
            .unwrap_or(0)
    }

    pub fn frames_per_beat(&self) -> f64 {
        self.sample_rate as f64 * 60.0 / self.tempo_bpm
    }

    /// Every media file the project uses.
    pub fn media_names(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .tracks
            .iter()
            .flat_map(|t| t.clips.iter().map(|c| c.media.clone()))
            .collect();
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
