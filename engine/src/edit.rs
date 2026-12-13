//! Clip edits as plain functions on a [`Project`]. None of them touch media files.

use crate::project::{Clip, Project};
use anyhow::{Result, anyhow, bail};

fn clip_mut(p: &mut Project, clip_id: u32) -> Result<&mut Clip> {
    let (t, c) = p
        .find_clip(clip_id)
        .ok_or_else(|| anyhow!("no clip {clip_id}"))?;
    Ok(&mut p.tracks[t].clips[c])
}

fn clamp_fades(c: &mut Clip) {
    c.fade_in = c.fade_in.min(c.length);
    c.fade_out = c.fade_out.min(c.length - c.fade_in);
}

/// Moves a clip to a new timeline position, optionally onto another track.
pub fn move_clip(p: &mut Project, clip_id: u32, start: u64, to_track: Option<u32>) -> Result<()> {
    let (ti, ci) = p
        .find_clip(clip_id)
        .ok_or_else(|| anyhow!("no clip {clip_id}"))?;
    match to_track {
        Some(dst) if dst != p.tracks[ti].id => {
            let di = p
                .track_index(dst)
                .ok_or_else(|| anyhow!("no track {dst}"))?;
            let mut clip = p.tracks[ti].clips.remove(ci);
            clip.start = start;
            p.tracks[di].clips.push(clip);
        }
        _ => p.tracks[ti].clips[ci].start = start,
    }
    Ok(())
}

/// Splits a clip at a timeline frame. Returns the id of the new right-hand clip.
pub fn split_clip(p: &mut Project, clip_id: u32, at: u64) -> Result<u32> {
    let new_id = p.next_id;
    let (ti, ci) = p
        .find_clip(clip_id)
        .ok_or_else(|| anyhow!("no clip {clip_id}"))?;
    let left = &p.tracks[ti].clips[ci];
    if at <= left.start || at >= left.end() {
        bail!("split point is outside the clip");
    }
    let cut = at - left.start;
    let mut right = left.clone();
    right.id = new_id;
    right.start = at;
    right.length = left.length - cut;
    // Reversed clips play the media backwards, so the right half is the start of the region.
    if left.reverse {
        right.offset = left.offset;
    } else {
        right.offset = left.offset + cut;
    }
    right.fade_in = 0;
    let left = &mut p.tracks[ti].clips[ci];
    if left.reverse {
        left.offset += right.length;
    }
    left.length = cut;
    left.fade_out = 0;
    clamp_fades(left);
    clamp_fades(&mut right);
    p.tracks[ti].clips.insert(ci + 1, right);
    p.next_id += 1;
    Ok(new_id)
}

/// Trims a clip's edges. `start`/`end` are the new timeline edges; the media window follows.
/// `media_frames` is the length of the media file, so a clip can't grow past it.
pub fn trim_clip(
    p: &mut Project,
    clip_id: u32,
    start: u64,
    end: u64,
    media_frames: u64,
) -> Result<()> {
    let c = clip_mut(p, clip_id)?;
    if end <= start {
        bail!("trim would leave nothing");
    }
    // Media frame at the clip's timeline start and the one just past its end (forward order).
    let (m0, m1) = (c.offset as i64, (c.offset + c.length) as i64);
    let ds = start as i64 - c.start as i64;
    let de = end as i64 - c.end() as i64;
    let (n0, n1) = if c.reverse {
        (m0 - de, m1 - ds)
    } else {
        (m0 + ds, m1 + de)
    };
    if n0 < 0 || n1 as u64 > media_frames {
        bail!("trim goes past the recording");
    }
    c.start = start;
    c.offset = n0 as u64;
    c.length = (n1 - n0) as u64;
    clamp_fades(c);
    Ok(())
}

/// Copies a clip to a timeline position on the same track. Returns the new id.
pub fn duplicate_clip(p: &mut Project, clip_id: u32, start: u64) -> Result<u32> {
    let new_id = p.next_id;
    let (ti, ci) = p
        .find_clip(clip_id)
        .ok_or_else(|| anyhow!("no clip {clip_id}"))?;
    let mut c = p.tracks[ti].clips[ci].clone();
    c.id = new_id;
    c.start = start;
    p.tracks[ti].clips.push(c);
    p.next_id += 1;
    Ok(new_id)
}

pub fn set_reverse(p: &mut Project, clip_id: u32, on: bool) -> Result<()> {
    clip_mut(p, clip_id)?.reverse = on;
    Ok(())
}

pub fn set_fades(p: &mut Project, clip_id: u32, fade_in: u64, fade_out: u64) -> Result<()> {
    let c = clip_mut(p, clip_id)?;
    c.fade_in = fade_in;
    c.fade_out = fade_out;
    clamp_fades(c);
    Ok(())
}

pub fn set_clip_gain(p: &mut Project, clip_id: u32, gain_db: f32) -> Result<()> {
    clip_mut(p, clip_id)?.gain_db = gain_db.clamp(-96.0, 24.0);
    Ok(())
}

pub fn delete_clip(p: &mut Project, clip_id: u32) -> Result<()> {
    let (t, c) = p
        .find_clip(clip_id)
        .ok_or_else(|| anyhow!("no clip {clip_id}"))?;
    p.tracks[t].clips.remove(c);
    Ok(())
}

pub fn delete_track(p: &mut Project, track_id: u32) -> Result<()> {
    let i = p
        .track_index(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    p.tracks.remove(i);
    Ok(())
}

/// Undo history of whole-project snapshots (projects are small: clips, not audio).
#[derive(Default)]
pub struct History {
    undo: Vec<Project>,
    redo: Vec<Project>,
}

impl History {
    const LIMIT: usize = 200;

    /// Call with the state before an edit.
    pub fn push(&mut self, before: Project) {
        self.undo.push(before);
        if self.undo.len() > Self::LIMIT {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    pub fn undo(&mut self, current: &mut Project) -> bool {
        match self.undo.pop() {
            Some(prev) => {
                self.redo.push(std::mem::replace(current, prev));
                true
            }
            None => false,
        }
    }

    pub fn redo(&mut self, current: &mut Project) -> bool {
        match self.redo.pop() {
            Some(next) => {
                self.undo.push(std::mem::replace(current, next));
                true
            }
            None => false,
        }
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_with_clip(reverse: bool) -> (Project, u32) {
        let mut p = Project::new("t", 48_000);
        let t = p.add_track("a", None);
        let id = p.alloc_id();
        p.track_mut(t).unwrap().clips.push(Clip {
            id,
            media: "m.wav".into(),
            start: 1000,
            offset: 100,
            length: 500,
            gain_db: 0.0,
            reverse,
            fade_in: 50,
            fade_out: 50,
        });
        (p, id)
    }

    #[test]
    fn split_forward_keeps_media_continuous() {
        let (mut p, id) = project_with_clip(false);
        let r = split_clip(&mut p, id, 1200).unwrap();
        let (a, b) = (p.clip(id).unwrap().clone(), p.clip(r).unwrap().clone());
        assert_eq!((a.start, a.offset, a.length), (1000, 100, 200));
        assert_eq!((b.start, b.offset, b.length), (1200, 300, 300));
        assert_eq!(
            (a.fade_in, a.fade_out, b.fade_in, b.fade_out),
            (50, 0, 0, 50)
        );
        p.validate().unwrap();
    }

    #[test]
    fn split_reversed() {
        // Region 100..600 played backwards: timeline 1000 plays media 599, timeline 1199 plays 400.
        let (mut p, id) = project_with_clip(true);
        let r = split_clip(&mut p, id, 1200).unwrap();
        let (a, b) = (p.clip(id).unwrap().clone(), p.clip(r).unwrap().clone());
        // Left: media 400..600 backwards; right: media 100..400 backwards.
        assert_eq!((a.offset, a.length), (400, 200));
        assert_eq!((b.offset, b.length), (100, 300));
    }

    #[test]
    fn split_outside_fails() {
        let (mut p, id) = project_with_clip(false);
        assert!(split_clip(&mut p, id, 1000).is_err());
        assert!(split_clip(&mut p, id, 1500).is_err());
    }

    #[test]
    fn trim_forward_and_limits() {
        let (mut p, id) = project_with_clip(false);
        trim_clip(&mut p, id, 1050, 1400, 10_000).unwrap();
        let c = p.clip(id).unwrap();
        assert_eq!((c.start, c.offset, c.length), (1050, 150, 350));
        // Can't extend before media frame 0.
        assert!(trim_clip(&mut p, id, 800, 1400, 10_000).is_err());
        // Can't extend past the media's end.
        assert!(trim_clip(&mut p, id, 1050, 1400, 400).is_err());
    }

    #[test]
    fn trim_reversed_moves_the_other_media_edge() {
        let (mut p, id) = project_with_clip(true);
        // Cutting 100 frames from the timeline start of a reversed clip drops the media's end.
        trim_clip(&mut p, id, 1100, 1500, 10_000).unwrap();
        let c = p.clip(id).unwrap();
        assert_eq!((c.start, c.offset, c.length), (1100, 100, 400));
    }

    #[test]
    fn move_between_tracks_and_undo() {
        let (mut p, id) = project_with_clip(false);
        let t2 = p.add_track("b", None);
        let mut h = History::default();
        h.push(p.clone());
        move_clip(&mut p, id, 0, Some(t2)).unwrap();
        assert_eq!(p.tracks[1].clips.len(), 1);
        assert!(h.undo(&mut p));
        assert_eq!(p.tracks[0].clips[0].start, 1000);
        assert!(h.redo(&mut p));
        assert_eq!(p.tracks[1].clips[0].start, 0);
    }

    #[test]
    fn fades_are_clamped() {
        let (mut p, id) = project_with_clip(false);
        set_fades(&mut p, id, 400, 400).unwrap();
        let c = p.clip(id).unwrap();
        assert_eq!((c.fade_in, c.fade_out), (400, 100));
    }
}
