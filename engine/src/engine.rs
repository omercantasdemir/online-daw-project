//! Control side: owns the project, applies edits, talks to the audio thread, saves.
//!
//! The engine is the source of truth: the web UI sends it commands and mirrors what it reports.
//
use crate::drums::Kit;
use crate::edit::{History, Recording};
use crate::fx::FxParams;
use crate::media::MediaPool;
use crate::project::{Clip, Fx, Project, media_dir};
use crate::recorder::{Recorder, TakePlan};
use crate::renderer::{Command, ControlEnds, Renderer, Shared};
use crate::session::{Session, db_to_gain};
use anyhow::{Result, anyhow, bail};
use rtrb::{Consumer, Producer};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::{Duration, Instant};

pub struct Engine {
    pub dir: PathBuf,
    project: Project,
    pool: MediaPool,
    history: History,
    commands: Producer<Command>,
    retired: Consumer<Box<Session>>,
    shared: Arc<Shared>,
    recorder: Recorder,
    tuner: Tuner,
    dirty_since: Option<Instant>,
    kit: Kit,
    /// Bumped on every project change (the UI resends the project when it moves).
    rev: u64,
    /// Problems worth showing (failed takes, save errors), drained by `take_notices`.
    notices: Vec<String>,
}

/// The newest sound on the tuner's input.
struct Tuner {
    input: Consumer<f32>,
    on: bool,
    heard: Vec<f32>,
    fresh: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Meters {
    pub master: [f32; 2],
    /// Same order as the project's tracks.
    pub tracks: Vec<f32>,
    pub inputs: Vec<f32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub position: u64,
    pub playing: bool,
    pub recording: bool,
    /// Beats of click left before recording starts (0 = not counting).
    pub count_in: u32,
    pub can_undo: bool,
    pub can_redo: bool,
    pub input_xruns: u64,
    pub record_dropped: u64,
}

impl Engine {
    /// Opens (or creates) the project in `dir` and builds the audio-thread renderer for it.
    pub fn open(dir: &Path, new_rate: u32) -> Result<(Self, Renderer)> {
        let project = if dir.join(crate::project::PROJECT_FILE).exists() {
            Project::load(dir)?
        } else {
            let name = dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("Untitled")
                .to_string();
            let p = Project::new(&name, new_rate);
            p.save(dir)?;
            p
        };
        let mut pool = MediaPool::default();
        pool.sync(&project, &media_dir(dir))?;
        let kit = Kit::synth(project.sample_rate);
        let session = Session::compile(&project, &pool, &kit)?;
        let (renderer, ends) = Renderer::new(session, 20);
        let ControlEnds {
            commands,
            retired,
            rec_samples,
            rec_events,
            tuner,
            shared,
        } = ends;
        let recorder = Recorder::spawn(rec_samples, rec_events, project.sample_rate);
        let engine = Self {
            dir: dir.to_path_buf(),
            project,
            pool,
            history: History::default(),
            commands,
            retired,
            shared,
            recorder,
            tuner: Tuner {
                input: tuner,
                on: false,
                heard: Vec::new(),
                fresh: 0,
            },
            dirty_since: None,
            kit,
            rev: 1,
            notices: Vec::new(),
        };
        Ok((engine, renderer))
    }

    pub fn project(&self) -> &Project {
        &self.project
    }

    fn send(&mut self, c: Command) {
        // The queue holds 1024 commands; the audio thread drains it every block.
        if self.commands.push(c).is_err() {
            self.notices
                .push("command queue full: is the audio device running?".into());
        }
    }

    fn mark_dirty(&mut self) {
        self.dirty_since.get_or_insert_with(Instant::now);
        self.rev += 1;
    }

    pub fn rev(&self) -> u64 {
        self.rev
    }

    fn resync(&mut self) -> Result<()> {
        self.pool.sync(&self.project, &media_dir(&self.dir))?;
        let s = Session::compile(&self.project, &self.pool, &self.kit)?;
        self.send(Command::Swap(Box::new(s)));
        self.mark_dirty();
        Ok(())
    }

    /// Applies an undoable edit. The project is rolled back if the edit fails.
    pub fn edit<T>(&mut self, f: impl FnOnce(&mut Project) -> Result<T>) -> Result<T> {
        let before = self.project.clone();
        match f(&mut self.project).and_then(|v| self.project.validate().map(|_| v)) {
            Ok(v) => {
                if let Err(e) = self.resync() {
                    self.project = before;
                    return Err(e);
                }
                self.history.push(before);
                Ok(v)
            }
            Err(e) => {
                self.project = before;
                Err(e)
            }
        }
    }

    pub fn undo(&mut self) -> Result<bool> {
        let did = self.history.undo(&mut self.project);
        if did {
            self.resync()?;
        }
        Ok(did)
    }

    pub fn redo(&mut self) -> Result<bool> {
        let did = self.history.redo(&mut self.project);
        if did {
            self.resync()?;
        }
        Ok(did)
    }

    // Transport

    pub fn play(&mut self) {
        self.send(Command::Play);
    }

    pub fn stop(&mut self) {
        self.send(Command::Stop);
    }

    pub fn locate(&mut self, frame: u64) {
        self.send(Command::Locate(frame));
    }

    /// Records every armed track that has an input: from the current position, or round the loop
    /// when it's on and the position is in it. `count_in` = bars of click first (when stopped).
    pub fn record(&mut self, count_in: u32) -> Result<()> {
        let tracks: Vec<(u32, usize)> = self
            .project
            .tracks
            .iter()
            .filter(|t| t.armed)
            .filter_map(|t| t.input.map(|c| (t.id, c as usize)))
            .collect();
        if tracks.is_empty() {
            bail!("arm a track with an input first");
        }
        let looped = self
            .project
            .loop_range
            .filter(|_| self.project.loop_enabled)
            .map(|r| (r.start, r.end));
        self.recorder.plan(TakePlan {
            media_dir: media_dir(&self.dir),
            tracks,
            offset_frames: self.project.record_offset_frames,
        });
        self.send(Command::Record {
            count_in: (self.project.frames_per_bar() * count_in.min(4) as f64).round() as u64,
            looped,
        });
        Ok(())
    }

    /// Turns the tuner on for an input channel, or off.
    pub fn set_tuner(&mut self, input: Option<u16>) {
        self.tuner.on = input.is_some();
        self.tuner.heard.clear();
        self.tuner.fresh = 0;
        self.send(Command::Tuner(input.map(usize::from)));
    }

    /// What the tuner hears: (pitch, peak level). `None` when it's off or there's nothing new.
    pub fn tuner(&mut self) -> Option<(Option<crate::pitch::Pitch>, f32)> {
        let t = &mut self.tuner;
        while let Ok(v) = t.input.pop() {
            if t.on {
                t.heard.push(v);
                t.fresh += 1;
            }
        }
        let rate = self.project.sample_rate;
        if !t.on || t.fresh < rate as usize / 20 {
            return None;
        }
        t.fresh = 0;
        let keep = crate::pitch::wanted(rate);
        let extra = t.heard.len().saturating_sub(keep);
        t.heard.drain(..extra);
        let level = t.heard.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        Some((crate::pitch::detect(&t.heard, rate), level))
    }

    // Mixer (not undoable: faders would flood the history)

    fn track_idx(&self, id: u32) -> Result<usize> {
        self.project
            .track_index(id)
            .ok_or_else(|| anyhow!("no track {id}"))
    }

    pub fn set_track_volume(&mut self, id: u32, db: f32) -> Result<()> {
        let i = self.track_idx(id)?;
        let db = db.clamp(-96.0, 12.0);
        self.project.tracks[i].volume_db = db;
        self.send(Command::SetTrackGain {
            index: i,
            gain: db_to_gain(db),
        });
        self.mark_dirty();
        Ok(())
    }

    pub fn set_track_pan(&mut self, id: u32, pan: f32) -> Result<()> {
        let i = self.track_idx(id)?;
        let pan = pan.clamp(-1.0, 1.0);
        self.project.tracks[i].pan = pan;
        self.send(Command::SetTrackPan { index: i, pan });
        self.mark_dirty();
        Ok(())
    }

    pub fn set_track_mute(&mut self, id: u32, on: bool) -> Result<()> {
        let i = self.track_idx(id)?;
        self.project.tracks[i].mute = on;
        self.send(Command::SetTrackMute { index: i, on });
        self.mark_dirty();
        Ok(())
    }

    pub fn set_track_solo(&mut self, id: u32, on: bool) -> Result<()> {
        let i = self.track_idx(id)?;
        self.project.tracks[i].solo = on;
        self.send(Command::SetTrackSolo { index: i, on });
        self.mark_dirty();
        Ok(())
    }

    pub fn set_track_monitor(&mut self, id: u32, on: bool) -> Result<()> {
        let i = self.track_idx(id)?;
        self.project.tracks[i].monitor = on;
        self.send(Command::SetTrackMonitor { index: i, on });
        self.mark_dirty();
        Ok(())
    }

    pub fn set_track_armed(&mut self, id: u32, on: bool) -> Result<()> {
        let i = self.track_idx(id)?;
        self.project.tracks[i].armed = on;
        self.resync()
    }

    pub fn set_master_volume(&mut self, db: f32) {
        let db = db.clamp(-96.0, 12.0);
        self.project.master.volume_db = db;
        self.send(Command::SetMasterGain(db_to_gain(db)));
        self.mark_dirty();
    }

    pub fn set_metronome(&mut self, on: bool) {
        self.project.metronome = on;
        self.send(Command::SetMetronome(on));
        self.mark_dirty();
    }

    pub fn set_loop(&mut self, range: Option<(u64, u64)>, enabled: bool) {
        self.project.loop_range = range.map(|(start, end)| crate::project::Range { start, end });
        self.project.loop_enabled = enabled;
        self.send(Command::SetLoop { range, enabled });
        self.mark_dirty();
    }

    /// Retunes an effect. Same kind (and same IR file) applies live and isn't undoable, like a
    /// fader; anything else replaces the slot as an undoable edit.
    pub fn set_track_fx(&mut self, id: u32, slot: usize, fx: Fx) -> Result<()> {
        fx.effect.validate()?;
        let i = self.track_idx(id)?;
        let cur = self.project.tracks[i]
            .fx
            .get(slot)
            .ok_or_else(|| anyhow!("no effect {slot} on track {id}"))?;
        if cur.effect.same_shape(&fx.effect) {
            let params = FxParams::from(&fx.effect);
            let bypass = fx.bypass;
            self.project.tracks[i].fx[slot] = fx;
            self.send(Command::SetFx {
                index: i,
                slot,
                params,
                bypass,
            });
            self.mark_dirty();
            Ok(())
        } else {
            self.edit(|p| {
                p.tracks[i].fx[slot] = fx;
                Ok(())
            })
        }
    }

    /// Length in frames of a loaded media file.
    pub fn media_frames(&self, name: &str) -> Option<u64> {
        self.pool.get(name).map(|b| b.frames() as u64)
    }

    /// A loaded file at another speed and pitch, as a new file in `media/`.
    pub fn stretch_media(
        &mut self,
        source: &str,
        speed: f64,
        semitones: f64,
    ) -> Result<(String, u64)> {
        let buf = self
            .pool
            .get(source)
            .ok_or_else(|| anyhow!("no media {source} in this project"))?;
        let (name, bytes, out) = crate::media::stretched(buf, speed, semitones)?;
        let dst = media_dir(&self.dir).join(&name);
        if !dst.exists() {
            let tmp = dst.with_extension("tmp");
            std::fs::write(&tmp, bytes)?;
            std::fs::rename(&tmp, &dst)?;
        }
        let frames = out.frames() as u64;
        self.pool.insert(&name, out);
        Ok((name, frames))
    }

    /// Frames, channels and rate of a loaded media file.
    pub fn media_info(&self, name: &str) -> Result<serde_json::Value> {
        let b = self
            .pool
            .get(name)
            .ok_or_else(|| anyhow!("no media {name} in this project"))?;
        Ok(
            serde_json::json!({"media": name, "frames": b.frames(), "channels": b.channel_count(), "sample_rate": b.sample_rate}),
        )
    }

    /// Copies a WAV (resampled if needed) or a `.nam` model into `media/` without placing it
    /// anywhere, e.g. a cab IR, an amp model or a drum sample. Returns its media name and length.
    pub fn add_media(&self, path: &Path) -> Result<(String, u64)> {
        crate::media::import_file(path, &media_dir(&self.dir), self.project.sample_rate)
    }

    /// Waveform peaks of a media file (see `media::peaks`).
    pub fn peaks(
        &self,
        name: &str,
        frames_per_peak: usize,
        from: u64,
        to: Option<u64>,
    ) -> Result<serde_json::Value> {
        let buf = self
            .pool
            .get(name)
            .ok_or_else(|| anyhow!("no media {name} in this project"))?;
        let fpp = frames_per_peak.clamp(16, 1 << 20);
        let to = to.unwrap_or(buf.frames() as u64) as usize;
        let p = crate::media::peaks(buf, fpp, from as usize, to);
        Ok(serde_json::json!({
            "media": name, "frames_per_peak": fpp, "from": from, "channels": buf.channel_count(), "peaks": p,
        }))
    }

    /// Imports a WAV (resampled if needed) as a clip, on `track_id` or a new track named after
    /// the file. Returns (track id, clip id).
    pub fn import(&mut self, path: &Path, track_id: Option<u32>, start: u64) -> Result<(u32, u32)> {
        let (media, len) =
            crate::media::import_wav(path, &media_dir(&self.dir), self.project.sample_rate)?;
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Audio")
            .to_string();
        self.edit(|p| {
            let t = match track_id {
                Some(t) if p.track(t).is_some() => t,
                Some(t) => bail!("no track {t}"),
                None => p.add_track(&stem, None),
            };
            let id = p.alloc_id();
            p.track_mut(t).unwrap().clips.push(Clip {
                id,
                name: stem.clone(),
                media,
                start,
                offset: 0,
                length: len,
                gain_db: 0.0,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
                ..Default::default()
            });
            Ok((t, id))
        })
    }

    /// Bounces the current project to a stereo WAV (or MP3 for `.mp3` paths). Returns its length
    /// in frames.
    pub fn bounce(&self, out: &Path, tail_seconds: f32, mp3_kbps: u32) -> Result<u64> {
        let end =
            self.project.end() + (tail_seconds.max(0.0) * self.project.sample_rate as f32) as u64;
        let buf = crate::render::render_range(&self.project, &self.pool, 0, end)?;
        crate::render::write_audio(&buf, out, mp3_kbps)?;
        Ok(buf.frames() as u64)
    }

    /// Call often (every ~20 ms): frees retired sessions, adds finished takes, saves when idle.
    pub fn poll(&mut self) {
        while self.retired.pop().is_ok() {}
        let done = self.recorder.finished();
        self.add_takes(done);
        if self
            .dirty_since
            .is_some_and(|t| t.elapsed() > Duration::from_millis(500))
        {
            self.save_now();
        }
    }

    fn add_takes(&mut self, done: Vec<Result<crate::recorder::TakeDone, String>>) {
        let ok: Vec<_> = done
            .into_iter()
            .filter_map(|d| d.map_err(|e| self.notices.push(e)).ok())
            .collect();
        if ok.is_empty() {
            return;
        }
        let r = self.edit(|p| {
            for t in &ok {
                let r = Recording {
                    track_id: t.track_id,
                    media: t.media.clone(),
                    start: t.start,
                    length: t.length,
                    looped: t.looped,
                    lag: (-p.record_offset_frames).max(0) as u64,
                };
                crate::edit::add_recording(p, &r)?;
            }
            Ok(())
        });
        if let Err(e) = r {
            self.notices.push(format!("adding take: {e}"));
        }
    }

    /// Blocks until the recorder has written the last take (used by the CLI after stopping).
    pub fn wait_for_takes(&mut self, timeout: Duration) {
        let done = self.recorder.wait_finished(timeout);
        self.add_takes(done);
    }

    pub fn save_now(&mut self) {
        match self.project.save(&self.dir) {
            Ok(()) => self.dirty_since = None,
            Err(e) => self.notices.push(format!("saving: {e}")),
        }
    }

    pub fn take_notices(&mut self) -> Vec<String> {
        std::mem::take(&mut self.notices)
    }

    pub fn status(&self) -> Status {
        Status {
            position: self.shared.position.load(Relaxed),
            playing: self.shared.playing.load(Relaxed),
            recording: self.shared.recording.load(Relaxed),
            count_in: (self.shared.count_in.load(Relaxed) as f64
                / (self.project.frames_per_bar() / self.project.time_signature[0].max(1) as f64))
                .ceil() as u32,
            can_undo: self.history.can_undo(),
            can_redo: self.history.can_redo(),
            input_xruns: self.shared.input_xruns.load(Relaxed),
            record_dropped: self.shared.record_dropped.load(Relaxed),
        }
    }

    /// Peaks since the last call.
    pub fn meters(&self, inputs: usize) -> Meters {
        Meters {
            master: [self.shared.master[0].take(), self.shared.master[1].take()],
            tracks: self
                .shared
                .tracks
                .iter()
                .take(self.project.tracks.len())
                .map(|p| p.take())
                .collect(),
            inputs: self
                .shared
                .inputs
                .iter()
                .take(inputs)
                .map(|p| p.take())
                .collect(),
        }
    }

    /// Shared counters for the device layer (xruns).
    pub fn shared(&self) -> Arc<Shared> {
        self.shared.clone()
    }
}

impl crate::api::Host for Engine {
    fn project(&self) -> &Project {
        Engine::project(self)
    }
    fn edit_project(&mut self, f: &mut dyn FnMut(&mut Project) -> Result<()>) -> Result<()> {
        self.edit(|p| f(p))
    }
    fn undo(&mut self) -> Result<bool> {
        Engine::undo(self)
    }
    fn redo(&mut self) -> Result<bool> {
        Engine::redo(self)
    }
    fn media_frames(&self, name: &str) -> Option<u64> {
        Engine::media_frames(self, name)
    }
    fn stretch_media(&mut self, source: &str, speed: f64, semitones: f64) -> Result<(String, u64)> {
        Engine::stretch_media(self, source, speed, semitones)
    }
    fn set_track_volume(&mut self, id: u32, db: f32) -> Result<()> {
        Engine::set_track_volume(self, id, db)
    }
    fn set_track_pan(&mut self, id: u32, pan: f32) -> Result<()> {
        Engine::set_track_pan(self, id, pan)
    }
    fn set_track_mute(&mut self, id: u32, on: bool) -> Result<()> {
        Engine::set_track_mute(self, id, on)
    }
    fn set_track_solo(&mut self, id: u32, on: bool) -> Result<()> {
        Engine::set_track_solo(self, id, on)
    }
    fn set_track_monitor(&mut self, id: u32, on: bool) -> Result<()> {
        Engine::set_track_monitor(self, id, on)
    }
    fn set_track_armed(&mut self, id: u32, on: bool) -> Result<()> {
        Engine::set_track_armed(self, id, on)
    }
    fn set_master_volume(&mut self, db: f32) {
        Engine::set_master_volume(self, db)
    }
    fn set_track_fx(&mut self, id: u32, slot: usize, fx: crate::project::Fx) -> Result<()> {
        Engine::set_track_fx(self, id, slot, fx)
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        if self.dirty_since.is_some() {
            self.save_now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_take_lands_on_the_armed_track() {
        let dir = std::env::temp_dir().join(format!("daw-engine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (mut e, mut r) = Engine::open(&dir, 48_000).unwrap();
        let t = e.edit(|p| Ok(p.add_track("Guitar", Some(0)))).unwrap();
        e.set_track_armed(t, true).unwrap();
        e.locate(480);
        e.record(0).unwrap();
        let input = vec![0.5f32; 256];
        let mut out = vec![0.0; 256];
        std::thread::sleep(Duration::from_millis(20));
        for _ in 0..10 {
            r.process(&input, 1, &mut out, 2);
        }
        e.stop();
        r.process(&[], 1, &mut out, 2);
        e.wait_for_takes(Duration::from_secs(5));
        let clip = &e.project().tracks[0].clips[0];
        assert_eq!((clip.start, clip.length), (480, 1280));
        e.undo().unwrap();
        assert!(e.project().tracks[0].clips.is_empty());
        e.redo().unwrap();
        e.save_now();
        let again = Project::load(&dir).unwrap();
        assert_eq!(again.tracks[0].clips.len(), 1);
        drop(e);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn loop_recording_takes_stretch_and_tuner() {
        let dir = std::env::temp_dir().join(format!("daw-engine-loop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (mut e, mut r) = Engine::open(&dir, 48_000).unwrap();
        let t = e.edit(|p| Ok(p.add_track("Guitar", Some(0)))).unwrap();
        e.set_track_armed(t, true).unwrap();
        e.set_loop(Some((48_000, 72_000)), true);
        e.locate(50_000);
        e.set_tuner(Some(0));
        e.record(1).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        // A bar of click at 120 BPM is 96 000 frames; then two and a half passes.
        let mut out = vec![0.0; 960];
        let mut n = 0u32;
        let mut heard = None;
        for b in 0..(96_000 + 60_000) / 480 {
            let input: Vec<f32> = (0..480)
                .map(|_| {
                    n += 1;
                    (std::f32::consts::TAU * 110.0 * n as f32 / 48_000.0).sin() * 0.5
                })
                .collect();
            r.process(&input, 1, &mut out, 2);
            if b == 100 {
                assert_eq!(e.status().count_in, 2);
                assert!(!e.status().recording);
            }
            heard = e.tuner().or(heard);
        }
        assert!(e.status().recording);
        let (pitch, level) = heard.unwrap();
        assert!((pitch.unwrap().hz - 110.0).abs() < 0.2);
        assert!((level - 0.5).abs() < 0.01);
        e.stop();
        r.process(&[], 1, &mut out, 2);
        e.wait_for_takes(Duration::from_secs(5));
        let c = e.project().tracks[0].clips[0].clone();
        assert_eq!((c.start, c.length, c.takes.len()), (48_000, 24_000, 3));

        let cmd = |e: &mut Engine, name: &str, a: serde_json::Value| {
            crate::api::command(e, name, &a).unwrap()
        };
        use serde_json::json;
        cmd(
            &mut e,
            "clip.stretch",
            json!({"clip_id": c.id, "speed": 0.5}),
        )
        .unwrap();
        let s = e.project().clip(c.id).unwrap().clone();
        assert_eq!(s.length, 48_000);
        assert!(media_dir(&dir).join(&s.media).exists());
        cmd(&mut e, "clip.take", json!({"clip_id": c.id, "take": 0})).unwrap();
        let s2 = e.project().clip(c.id).unwrap().clone();
        assert_eq!((s2.offset, s2.media == s.media), (0, true));
        assert!(cmd(&mut e, "clip.stretch", json!({"clip_id": c.id, "speed": 9})).is_err());
        e.undo().unwrap();
        e.undo().unwrap();
        assert_eq!(e.project().clip(c.id).unwrap(), &c);
        e.redo().unwrap();
        assert_eq!(e.project().clip(c.id).unwrap(), &s);
        cmd(
            &mut e,
            "clip.stretch",
            json!({"clip_id": c.id, "speed": 1, "semitones": 0}),
        )
        .unwrap();
        assert_eq!(e.project().clip(c.id).unwrap(), &c);
        drop(e);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
