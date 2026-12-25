//! Clip edits as plain functions on a [`Project`]. None of them touch media files.

use crate::project::{Clip, DrumClip, DrumLane, Fx, Point, Project, Stretch, Take};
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

/// Puts a track at another place in the list (0 = top).
pub fn move_track(p: &mut Project, track_id: u32, index: usize) -> Result<()> {
    let i = p
        .track_index(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    let t = p.tracks.remove(i);
    p.tracks.insert(index.min(p.tracks.len()), t);
    Ok(())
}

/// Replaces a track's automation line(s); `None` leaves one as it is.
pub fn set_automation(
    p: &mut Project,
    track_id: u32,
    volume: Option<Vec<Point>>,
    pan: Option<Vec<Point>>,
) -> Result<()> {
    let t = p
        .track_mut(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    if let Some(v) = volume {
        t.automation.volume = v;
    }
    if let Some(v) = pan {
        t.automation.pan = v;
    }
    Ok(())
}

/// "Guitar 3" for the third recording on "Guitar": one above the highest number used there.
fn recording_name(track: &str, clips: &[Clip]) -> String {
    let last = clips
        .iter()
        .filter_map(|c| c.name.strip_prefix(track)?.trim().parse::<u32>().ok())
        .max()
        .unwrap_or(0);
    format!("{track} {}", last + 1)
}

/// What a finished recording left behind.
pub struct Recording {
    pub track_id: u32,
    pub media: String,
    /// Timeline frame of the first recorded frame (latency already taken off, except in a loop).
    pub start: u64,
    pub length: u64,
    /// Went round this loop, with this many frames of latency at the front of the file.
    pub looped: Option<(u64, u64)>,
    pub lag: u64,
}

/// Puts a recording on its track. A loop recording becomes one clip over the loop holding every
/// pass (the last whole one plays); clips already there from the same loop get the new passes too.
pub fn add_recording(p: &mut Project, r: &Recording) -> Result<()> {
    let beat = p.frames_per_beat() as u64;
    let id = p.next_id;
    let t = p
        .track_mut(r.track_id)
        .ok_or_else(|| anyhow!("track {} is gone", r.track_id))?;
    let mut clip = Clip {
        id,
        name: recording_name(&t.name, &t.clips),
        media: r.media.clone(),
        start: r.start,
        length: r.length,
        ..Default::default()
    };
    if let Some((a, b)) = r.looped {
        let len = b - a;
        // Where each pass starts in the file and how much of it there is.
        let mut passes: Vec<(u64, u64)> = (0..)
            .map(|i| i * len + r.lag)
            .take_while(|&at| at < r.length)
            .map(|at| (at, (r.length - at).min(len)))
            .collect();
        // Stopping just after the loop came round isn't another pass.
        if passes.len() > 1 && passes.last().is_some_and(|p| p.1 < beat.min(len / 4)) {
            passes.pop();
        }
        if passes.is_empty() {
            passes.push((0, r.length)); // shorter than the latency
        }
        let new: Vec<Take> = passes
            .iter()
            .map(|&(offset, _)| Take {
                media: r.media.clone(),
                offset,
            })
            .collect();
        let pick = passes.iter().rposition(|p| p.1 == len).unwrap_or(0);
        clip.start = a;
        clip.length = passes[pick].1;
        clip.offset = passes[pick].0;

        let mut joined = false;
        for c in &mut t.clips {
            if c.stretch.is_some() || c.reverse || c.start < a || c.end() > b {
                continue;
            }
            if c.takes.is_empty() {
                if c.start != a || c.end() != b {
                    continue;
                }
                c.takes.push(Take {
                    media: c.media.clone(),
                    offset: c.offset,
                });
                c.take = 0;
            } else if c.start as i64 - c.offset as i64 + c.takes[c.take].offset as i64 != a as i64 {
                continue; // passes of another loop
            }
            let into = c.start - a;
            c.take = c.takes.len() + pick;
            c.takes.extend(new.iter().cloned());
            c.media = r.media.clone();
            c.offset = new[pick].offset + into;
            joined = true;
        }
        if joined {
            return Ok(());
        }
        if new.len() > 1 {
            clip.takes = new;
            clip.take = pick;
        }
    }
    t.clips.push(clip);
    p.next_id += 1;
    Ok(())
}

/// Plays another pass of a loop recording. `media` is that pass's file as the clip plays it (made
/// anew when the clip is stretched).
pub fn choose_take(p: &mut Project, clip_id: u32, take: usize, media: String) -> Result<()> {
    let c = clip_mut(p, clip_id)?;
    let to = c
        .takes
        .get(take)
        .ok_or_else(|| anyhow!("no take {take} in clip {clip_id}"))?;
    let by = (to.offset as i64 - c.takes[c.take].offset as i64) as f64 / c.speed();
    c.offset = (c.offset as i64 + by.round() as i64).max(0) as u64;
    if let Some(s) = &mut c.stretch {
        s.source = to.media.clone();
    }
    c.media = media;
    c.take = take;
    Ok(())
}

/// Gives a clip another speed and pitch. `media` is `source` made that way, `frames` long.
pub fn set_stretch(
    p: &mut Project,
    clip_id: u32,
    stretch: Stretch,
    media: String,
    frames: u64,
) -> Result<()> {
    let c = clip_mut(p, clip_id)?;
    let k = c.speed() / stretch.speed;
    let scale = |v: u64| (v as f64 * k).round() as u64;
    c.offset = scale(c.offset).min(frames.saturating_sub(1));
    c.length = scale(c.length).clamp(1, (frames - c.offset).max(1));
    c.fade_in = scale(c.fade_in);
    c.fade_out = scale(c.fade_out);
    clamp_fades(c);
    c.media = media;
    c.stretch = if crate::stretch::is_plain(stretch.speed, stretch.semitones) {
        None
    } else {
        Some(stretch)
    };
    Ok(())
}

pub fn set_clip_name(p: &mut Project, clip_id: u32, name: &str) -> Result<()> {
    clip_mut(p, clip_id)?.name = name.trim().to_string();
    Ok(())
}

// Drum clips

/// Adds an empty pattern (kick / snare / hat lanes). Returns its id.
pub fn add_drum_clip(
    p: &mut Project,
    track_id: u32,
    start: u64,
    bars: u32,
    steps_per_bar: u32,
) -> Result<u32> {
    let id = p.next_id;
    let t = p
        .track_mut(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    t.drums.push(DrumClip {
        id,
        start,
        bars,
        steps_per_bar,
        gain_db: 0.0,
        lanes: crate::drums::empty_lanes(bars, steps_per_bar),
    });
    p.next_id += 1;
    Ok(id)
}

fn drum_mut(p: &mut Project, clip_id: u32) -> Result<&mut DrumClip> {
    let (t, c) = p
        .find_drum(clip_id)
        .ok_or_else(|| anyhow!("no drum clip {clip_id}"))?;
    Ok(&mut p.tracks[t].drums[c])
}

/// Replaces a pattern's shape and/or lanes. Changing bars or steps without new lanes resizes the
/// existing lanes: steps keep their musical position where it still exists.
pub fn set_drum_clip(
    p: &mut Project,
    clip_id: u32,
    bars: Option<u32>,
    steps_per_bar: Option<u32>,
    lanes: Option<Vec<DrumLane>>,
    gain_db: Option<f32>,
) -> Result<()> {
    let d = drum_mut(p, clip_id)?;
    let (ob, os) = (d.bars, d.steps_per_bar);
    let nb = bars.unwrap_or(ob);
    let ns = steps_per_bar.unwrap_or(os);
    match lanes {
        Some(l) => d.lanes = l,
        None if (nb, ns) != (ob, os) => {
            for lane in &mut d.lanes {
                let mut steps = vec![0u8; (nb * ns) as usize];
                for (i, &v) in lane.steps.iter().enumerate() {
                    // position in bars of the old step → nearest new step
                    let at = i as f64 / os as f64;
                    let j = (at * ns as f64).round() as usize;
                    if v > 0 && (at * ns as f64 - j as f64).abs() < 1e-9 && j < steps.len() {
                        steps[j] = steps[j].max(v);
                    }
                }
                lane.steps = steps;
            }
        }
        None => {}
    }
    d.bars = nb;
    d.steps_per_bar = ns;
    if let Some(g) = gain_db {
        d.gain_db = g.clamp(-96.0, 12.0);
    }
    Ok(())
}

pub fn move_drum_clip(
    p: &mut Project,
    clip_id: u32,
    start: u64,
    to_track: Option<u32>,
) -> Result<()> {
    let (ti, ci) = p
        .find_drum(clip_id)
        .ok_or_else(|| anyhow!("no drum clip {clip_id}"))?;
    match to_track {
        Some(dst) if dst != p.tracks[ti].id => {
            let di = p
                .track_index(dst)
                .ok_or_else(|| anyhow!("no track {dst}"))?;
            let mut d = p.tracks[ti].drums.remove(ci);
            d.start = start;
            p.tracks[di].drums.push(d);
        }
        _ => p.tracks[ti].drums[ci].start = start,
    }
    Ok(())
}

pub fn delete_drum_clip(p: &mut Project, clip_id: u32) -> Result<()> {
    let (t, c) = p
        .find_drum(clip_id)
        .ok_or_else(|| anyhow!("no drum clip {clip_id}"))?;
    p.tracks[t].drums.remove(c);
    Ok(())
}

// Effects

pub fn add_fx(p: &mut Project, track_id: u32, fx: Fx, index: Option<usize>) -> Result<usize> {
    fx.effect.validate()?;
    let t = p
        .track_mut(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    let i = index.unwrap_or(t.fx.len()).min(t.fx.len());
    t.fx.insert(i, fx);
    Ok(i)
}

/// Swaps the whole effect chain (a saved tone).
pub fn replace_fx(p: &mut Project, track_id: u32, fx: Vec<Fx>) -> Result<()> {
    let t = p
        .track_mut(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    t.fx = fx;
    Ok(())
}

pub fn remove_fx(p: &mut Project, track_id: u32, index: usize) -> Result<()> {
    let t = p
        .track_mut(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    if index >= t.fx.len() {
        bail!("no effect {index} on track {track_id}");
    }
    t.fx.remove(index);
    Ok(())
}

pub fn move_fx(p: &mut Project, track_id: u32, from: usize, to: usize) -> Result<()> {
    let t = p
        .track_mut(track_id)
        .ok_or_else(|| anyhow!("no track {track_id}"))?;
    if from >= t.fx.len() || to >= t.fx.len() {
        bail!("effect index out of range");
    }
    let f = t.fx.remove(from);
    t.fx.insert(to, f);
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
            ..Default::default()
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
    fn drum_pattern_resize_keeps_positions() {
        let mut p = Project::new("d", 48_000);
        let t = p.add_track("Drums", None);
        let id = add_drum_clip(&mut p, t, 0, 1, 16).unwrap();
        let (ti, ci) = p.find_drum(id).unwrap();
        p.tracks[ti].drums[ci].lanes[0].steps[4] = 100; // beat 2
        p.tracks[ti].drums[ci].lanes[0].steps[2] = 90; // the second 8th
        set_drum_clip(&mut p, id, Some(2), Some(8), None, None).unwrap();
        let d = &p.tracks[ti].drums[ci];
        assert_eq!(d.lanes[0].steps.len(), 16);
        assert_eq!(d.lanes[0].steps[2], 100, "beat 2 in 8ths is step 2");
        assert_eq!(
            d.lanes[0].steps.iter().filter(|&&v| v > 0).count(),
            2,
            "the second 8th moves to step 1"
        );
        p.validate().unwrap();
    }

    #[test]
    fn fx_add_move_remove() {
        use crate::project::Effect;
        let mut p = Project::new("f", 48_000);
        let t = p.add_track("G", None);
        add_fx(
            &mut p,
            t,
            Fx {
                effect: Effect::Gain { db: -3.0 },
                bypass: false,
            },
            None,
        )
        .unwrap();
        add_fx(
            &mut p,
            t,
            Fx {
                effect: Effect::Reverb {
                    size: 0.5,
                    damping: 0.5,
                    mix: 0.2,
                },
                bypass: false,
            },
            Some(0),
        )
        .unwrap();
        assert!(matches!(p.tracks[0].fx[0].effect, Effect::Reverb { .. }));
        move_fx(&mut p, t, 0, 1).unwrap();
        assert!(matches!(p.tracks[0].fx[1].effect, Effect::Reverb { .. }));
        remove_fx(&mut p, t, 0).unwrap();
        assert_eq!(p.tracks[0].fx.len(), 1);
        assert!(
            add_fx(
                &mut p,
                t,
                Fx {
                    effect: Effect::Gain { db: 99.0 },
                    bypass: false
                },
                None
            )
            .is_err()
        );
        let json = serde_json::to_string(&p.tracks[0].fx[0]).unwrap();
        assert!(
            json.contains("\"type\":\"reverb\"") && json.contains("\"bypass\":false"),
            "{json}"
        );
    }

    #[test]
    fn fades_are_clamped() {
        let (mut p, id) = project_with_clip(false);
        set_fades(&mut p, id, 400, 400).unwrap();
        let c = p.clip(id).unwrap();
        assert_eq!((c.fade_in, c.fade_out), (400, 100));
    }

    fn looped(track_id: u32, media: &str, length: u64) -> Recording {
        Recording {
            track_id,
            media: media.into(),
            start: 1000,
            length,
            looped: Some((96_000, 192_000)),
            lag: 300,
        }
    }

    #[test]
    fn loop_passes_become_takes_of_one_clip() {
        let mut p = Project::new("t", 48_000);
        let t = p.add_track("Guitar", Some(0));
        // Two whole passes, a half one, all shifted by the latency.
        add_recording(&mut p, &looped(t, "a.wav", 96_000 * 2 + 50_300)).unwrap();
        let c = p.tracks[0].clips[0].clone();
        assert_eq!((c.start, c.length), (96_000, 96_000));
        assert_eq!(c.name, "Guitar 1");
        assert_eq!(
            c.takes.iter().map(|t| t.offset).collect::<Vec<_>>(),
            vec![300, 96_300, 192_300]
        );
        assert_eq!((c.take, c.offset), (1, 96_300), "the last whole pass plays");

        // Each half can play another pass, still in time.
        let r = split_clip(&mut p, c.id, 120_000).unwrap();
        choose_take(&mut p, r, 0, "a.wav".into()).unwrap();
        assert_eq!(p.clip(r).unwrap().offset, 300 + 24_000);
        assert_eq!(p.clip(c.id).unwrap().offset, 96_300);
        assert!(choose_take(&mut p, r, 9, "a.wav".into()).is_err());

        // Recording the same loop again adds to what's there, in every piece.
        add_recording(&mut p, &looped(t, "b.wav", 96_300)).unwrap();
        assert_eq!(p.tracks[0].clips.len(), 2);
        let right = p.clip(r).unwrap();
        assert_eq!((right.takes.len(), right.take), (4, 3));
        assert_eq!((right.media.as_str(), right.offset), ("b.wav", 24_300));
        choose_take(&mut p, r, 0, "a.wav".into()).unwrap();
        assert_eq!(p.clip(r).unwrap().offset, 24_300);
        p.validate().unwrap();
        assert_eq!(p.media_names(), vec!["a.wav", "b.wav"]);
    }

    #[test]
    fn a_loop_stopped_early_is_a_plain_clip() {
        let mut p = Project::new("t", 48_000);
        let t = p.add_track("Guitar", Some(0));
        // One pass and a few milliseconds of the next.
        add_recording(&mut p, &looped(t, "a.wav", 96_000 + 1300)).unwrap();
        let c = &p.tracks[0].clips[0];
        assert!(c.takes.is_empty());
        assert_eq!((c.start, c.offset, c.length), (96_000, 300, 96_000));
        // Not even one pass.
        add_recording(&mut p, &looped(t, "b.wav", 40_300)).unwrap();
        let c = &p.tracks[0].clips[0];
        assert_eq!(c.takes.len(), 2, "joined the clip over the same loop");
        assert_eq!(c.length, 96_000);
        // A plain recording is numbered after the others.
        let r = Recording {
            looped: None,
            ..looped(t, "c.wav", 5000)
        };
        add_recording(&mut p, &r).unwrap();
        let c = &p.tracks[0].clips[1];
        assert_eq!((c.start, c.offset, c.name.as_str()), (1000, 0, "Guitar 2"));
        p.validate().unwrap();
    }

    #[test]
    fn stretch_follows_the_window_and_back() {
        let (mut p, id) = project_with_clip(false);
        let s = |speed| Stretch {
            source: "m.wav".into(),
            speed,
            semitones: 0.0,
        };
        set_stretch(&mut p, id, s(0.5), "slow.wav".into(), 2000).unwrap();
        let c = p.clip(id).unwrap();
        assert_eq!((c.offset, c.length, c.fade_in), (200, 1000, 100));
        assert_eq!(p.media_names(), vec!["m.wav", "slow.wav"]);
        set_stretch(&mut p, id, s(1.0), "m.wav".into(), 1000).unwrap();
        let c = p.clip(id).unwrap();
        assert_eq!((c.offset, c.length, c.stretch.is_none()), (100, 500, true));
        p.validate().unwrap();
    }

    #[test]
    fn tracks_move_and_lines_are_checked() {
        let mut p = Project::new("t", 48_000);
        let ids: Vec<u32> = ["a", "b", "c"]
            .iter()
            .map(|n| p.add_track(n, None))
            .collect();
        move_track(&mut p, ids[0], 9).unwrap();
        move_track(&mut p, ids[2], 0).unwrap();
        let names: Vec<_> = p.tracks.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["c", "b", "a"]);
        let pt = |at, value| Point { at, value };
        set_automation(&mut p, ids[1], Some(vec![pt(5, -3.0), pt(9, 0.0)]), None).unwrap();
        p.validate().unwrap();
        set_automation(&mut p, ids[1], None, Some(vec![pt(5, 0.5), pt(5, 0.0)])).unwrap();
        assert!(p.validate().is_err());
        set_automation(&mut p, ids[1], None, Some(vec![pt(5, 1.5)])).unwrap();
        assert!(p.validate().is_err());
    }
}
