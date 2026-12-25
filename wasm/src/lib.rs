//! The DAW's audio core in the browser: the engine's own project commands, mixer, effects, NAM
//! amps, drums and WAV bounce, built to WebAssembly. The page keeps the files (project.json and
//! media in the browser's storage) and plays the blocks `render` gives it; live input
//! (recording, monitoring) stays with the installed engine.
//!
//! Everything goes in and out as JSON text or plain arrays, so the JS side stays small.

use anyhow::{Context, Result, anyhow, bail};
use daw_engine::api::{self, Host};
use daw_engine::drums::Kit;
use daw_engine::edit::History;
use daw_engine::fx::FxParams;
use daw_engine::media::{AudioBuffer, MediaPool, content_name_bytes, peaks, resample};
use daw_engine::nam::ModelSpec;
use daw_engine::project::{Clip, Fx, Project, Range};
use daw_engine::renderer::{Command, ControlEnds, Renderer};
use daw_engine::session::Session;
use serde_json::{Value, json};
use std::sync::atomic::Ordering::Relaxed;
use wasm_bindgen::prelude::*;

fn js(e: anyhow::Error) -> JsError {
    JsError::new(&format!("{e:#}"))
}

/// One open project.
#[wasm_bindgen]
pub struct Studio {
    project: Project,
    history: History,
    pool: MediaPool,
    kit: Kit,
    renderer: Option<(Renderer, ControlEnds)>,
    rev: u64,
    position: u64,
}

impl Studio {
    fn send(&mut self, c: Command) {
        if let Some((_, ends)) = &mut self.renderer {
            let _ = ends.commands.push(c);
        }
    }

    fn track_idx(&self, id: u32) -> Result<usize> {
        self.project
            .tracks
            .iter()
            .position(|t| t.id == id)
            .ok_or_else(|| anyhow!("no track {id}"))
    }

    /// Rebuilds what plays after an edit (the first time, once all media is in).
    fn resync(&mut self) -> Result<()> {
        self.rev += 1;
        self.pool.retain_used(&self.project);
        if !self.pool.missing(&self.project).is_empty() {
            return Ok(()); // still loading
        }
        let s = Session::compile(&self.project, &self.pool, &self.kit)?;
        match &mut self.renderer {
            Some((_, ends)) => {
                let _ = ends.commands.push(Command::Swap(Box::new(s)));
            }
            None => {
                let (r, ends) = Renderer::new(s, 1);
                self.renderer = Some((r, ends));
                self.send(Command::Locate(self.position));
            }
        }
        Ok(())
    }

    /// Hands waiting commands to the renderer now. While stopped nothing calls `render`, so
    /// without this they'd pile up (the queue is finite) and `status` would lag behind.
    fn pump(&mut self) {
        if let Some((r, ends)) = &mut self.renderer {
            r.process(&[], 0, &mut [], 2);
            while ends.retired.pop().is_ok() {}
            self.position = ends.shared.position.load(Relaxed);
        }
    }

    fn transport(&mut self, cmd: &str, a: &Value) -> Result<Option<Value>> {
        Ok(Some(match cmd {
            "transport.play" => {
                self.send(Command::Play);
                Value::Null
            }
            "transport.stop" => {
                self.send(Command::Stop);
                Value::Null
            }
            "transport.locate" => {
                let f = api::u64_(a, "frame")?;
                self.position = f;
                self.send(Command::Locate(f));
                Value::Null
            }
            "transport.metronome" => {
                let on = api::bool_(a, "on")?;
                self.project.metronome = on;
                self.send(Command::SetMetronome(on));
                self.rev += 1;
                Value::Null
            }
            "transport.loop" => {
                let range = match (
                    api::opt(a, "start", api::u64_)?,
                    api::opt(a, "end", api::u64_)?,
                ) {
                    (Some(s), Some(e)) if e > s => Some((s, e)),
                    (None, None) => None,
                    _ => bail!("loop needs start < end"),
                };
                let enabled = api::opt(a, "enabled", api::bool_)?.unwrap_or(range.is_some());
                self.project.loop_range = range.map(|(start, end)| Range { start, end });
                self.project.loop_enabled = enabled;
                self.send(Command::SetLoop { range, enabled });
                self.rev += 1;
                Value::Null
            }
            "transport.record" => bail!("recording needs the engine on this computer"),
            "project.get" => json!({"project": self.project, "rev": self.rev}),
            "media.info" => {
                let name = api::str_(a, "media")?;
                let b = self
                    .pool
                    .get(&name)
                    .ok_or_else(|| anyhow!("no media {name} in this project"))?;
                json!({"media": name, "frames": b.frames(), "channels": b.channel_count(), "sample_rate": b.sample_rate})
            }
            _ => return Ok(None),
        }))
    }

    /// Takes a decoded file (planar channels) to the project rate; returns its media name.
    fn add_audio(&mut self, sample_rate: u32, channels: Vec<Vec<f32>>) -> Result<(String, u64)> {
        if channels.is_empty() || channels[0].is_empty() {
            bail!("the file has no audio");
        }
        let frames = channels[0].len();
        let mut buf = AudioBuffer::new(sample_rate, channels.len(), frames);
        for (dst, src) in buf.channels.iter_mut().zip(channels) {
            dst.copy_from_slice(&src[..frames.min(src.len())]);
        }
        let buf = resample(&buf, self.project.sample_rate);
        let bytes = buf.wav_bytes()?;
        let name = content_name_bytes(&bytes, "wav");
        let len = buf.frames() as u64;
        self.pool.insert(&name, buf);
        Ok((name, len))
    }
}

impl Studio {
    fn run_command(&mut self, cmd: &str, args_json: &str) -> Result<Value> {
        let a: Value = if args_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(args_json)?
        };
        let r = match self.transport(cmd, &a) {
            Ok(Some(v)) => Ok(v),
            Ok(None) => match api::command(self, cmd, &a) {
                Some(r) => r,
                None => bail!("`{cmd}` needs the engine on this computer"),
            },
            Err(e) => Err(e),
        };
        self.pump();
        r
    }
}

impl Host for Studio {
    fn project(&self) -> &Project {
        &self.project
    }
    fn edit_project(&mut self, f: &mut dyn FnMut(&mut Project) -> Result<()>) -> Result<()> {
        let before = self.project.clone();
        let r = f(&mut self.project)
            .and_then(|_| self.project.validate())
            .and_then(|_| self.resync());
        match r {
            Ok(()) => {
                self.history.push(before);
                Ok(())
            }
            Err(e) => {
                self.project = before;
                Err(e)
            }
        }
    }
    fn undo(&mut self) -> Result<bool> {
        let did = self.history.undo(&mut self.project);
        if did {
            self.resync()?;
        }
        Ok(did)
    }
    fn redo(&mut self) -> Result<bool> {
        let did = self.history.redo(&mut self.project);
        if did {
            self.resync()?;
        }
        Ok(did)
    }
    fn media_frames(&self, name: &str) -> Option<u64> {
        self.pool.get(name).map(|b| b.frames() as u64)
    }
    fn stretch_media(&mut self, source: &str, speed: f64, semitones: f64) -> Result<(String, u64)> {
        let buf = self
            .pool
            .get(source)
            .ok_or_else(|| anyhow!("no media {source} in this project"))?;
        let (name, _, out) = daw_engine::media::stretched(buf, speed, semitones)?;
        let frames = out.frames() as u64;
        self.pool.insert(&name, out);
        Ok((name, frames))
    }
    fn set_track_volume(&mut self, id: u32, db: f32) -> Result<()> {
        let i = self.track_idx(id)?;
        let db = db.clamp(-96.0, 12.0);
        self.project.tracks[i].volume_db = db;
        self.send(Command::SetTrackGain {
            index: i,
            gain: daw_engine::session::db_to_gain(db),
        });
        self.rev += 1;
        Ok(())
    }
    fn set_track_pan(&mut self, id: u32, pan: f32) -> Result<()> {
        let i = self.track_idx(id)?;
        let pan = pan.clamp(-1.0, 1.0);
        self.project.tracks[i].pan = pan;
        self.send(Command::SetTrackPan { index: i, pan });
        self.rev += 1;
        Ok(())
    }
    fn set_track_mute(&mut self, id: u32, on: bool) -> Result<()> {
        let i = self.track_idx(id)?;
        self.project.tracks[i].mute = on;
        self.send(Command::SetTrackMute { index: i, on });
        self.rev += 1;
        Ok(())
    }
    fn set_track_solo(&mut self, id: u32, on: bool) -> Result<()> {
        let i = self.track_idx(id)?;
        self.project.tracks[i].solo = on;
        self.send(Command::SetTrackSolo { index: i, on });
        self.rev += 1;
        Ok(())
    }
    fn set_track_monitor(&mut self, _id: u32, _on: bool) -> Result<()> {
        bail!("monitoring needs the engine on this computer")
    }
    fn set_track_armed(&mut self, _id: u32, _on: bool) -> Result<()> {
        bail!("recording needs the engine on this computer")
    }
    fn set_master_volume(&mut self, db: f32) {
        let db = db.clamp(-96.0, 12.0);
        self.project.master.volume_db = db;
        self.send(Command::SetMasterGain(daw_engine::session::db_to_gain(db)));
        self.rev += 1;
    }
    fn set_track_fx(&mut self, id: u32, slot: usize, fx: Fx) -> Result<()> {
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
            self.rev += 1;
            Ok(())
        } else {
            self.edit_project(&mut |p| {
                p.tracks[i].fx[slot] = fx.clone();
                Ok(())
            })
        }
    }
}

#[wasm_bindgen]
impl Studio {
    /// Opens a project from its project.json text. Load its media next (see `missing`).
    #[wasm_bindgen(constructor)]
    pub fn new(project_json: &str) -> Result<Studio, JsError> {
        let project: Project = serde_json::from_str(project_json)
            .context("project.json")
            .map_err(js)?;
        project.validate().map_err(js)?;
        let kit = Kit::synth(project.sample_rate);
        let mut s = Studio {
            project,
            history: History::default(),
            pool: MediaPool::default(),
            kit,
            renderer: None,
            rev: 0,
            position: 0,
        };
        s.resync().map_err(js)?;
        Ok(s)
    }

    /// A new, empty project.
    pub fn create(name: &str, sample_rate: u32) -> Result<Studio, JsError> {
        let p = Project::new(name, sample_rate);
        Studio::new(&serde_json::to_string(&p).map_err(|e| js(e.into()))?)
    }

    /// Runs a command from docs/protocol.md (the project, transport and media ones); returns
    /// its answer as JSON text. Errors come back as exceptions with the engine's message.
    pub fn command(&mut self, cmd: &str, args_json: &str) -> Result<String, JsError> {
        self.run_command(cmd, args_json)
            .map(|v| v.to_string())
            .map_err(js)
    }

    /// project.json text, for saving.
    pub fn project_json(&self) -> String {
        serde_json::to_string_pretty(&self.project).unwrap_or_default()
    }

    /// Goes up by one on every change: save when it moved.
    pub fn rev(&self) -> u64 {
        self.rev
    }

    /// Media the project needs that isn't loaded yet (JSON list of names).
    pub fn missing(&self) -> String {
        json!(self.pool.missing(&self.project)).to_string()
    }

    /// Loads a stored media file: a WAV (as `media_wav` gave it) or a .nam model's text bytes.
    pub fn load_media(&mut self, name: &str, bytes: &[u8]) -> Result<(), JsError> {
        if name.ends_with(".nam") {
            let text = std::str::from_utf8(bytes).map_err(|e| js(e.into()))?;
            self.pool
                .insert_model(name, ModelSpec::parse(text).map_err(js)?);
        } else {
            let b = AudioBuffer::from_wav_bytes(bytes).map_err(js)?;
            if b.sample_rate != self.project.sample_rate {
                return Err(JsError::new(&format!(
                    "{name} is {} Hz but the project is {} Hz",
                    b.sample_rate, self.project.sample_rate
                )));
            }
            self.pool.insert(name, b);
        }
        self.resync().map_err(js)
    }

    /// Imports decoded audio (channels one after the other, `channels` of them) as a new clip
    /// at `start` on the track (a new track named `name` when `track_id` is negative).
    /// Returns JSON `{media, track_id, clip_id, frames}`; store `media_wav(media)` under that name.
    pub fn import_audio(
        &mut self,
        name: &str,
        sample_rate: u32,
        channels: usize,
        planar: &[f32],
        track_id: i64,
        start: u64,
    ) -> Result<String, JsError> {
        let ch = channels.max(1);
        let n = planar.len() / ch;
        let chans: Vec<Vec<f32>> = (0..ch)
            .map(|c| planar[c * n..(c + 1) * n].to_vec())
            .collect();
        let (media, len) = self.add_audio(sample_rate, chans).map_err(js)?;
        let stem = name
            .rsplit_once('.')
            .map(|x| x.0)
            .unwrap_or(name)
            .to_string();
        let (mut t_out, mut c_out) = (0, 0);
        let m = media.clone();
        self.edit_project(&mut |p| {
            let t = if track_id >= 0 {
                let t = track_id as u32;
                p.track(t).ok_or_else(|| anyhow!("no track {t}"))?;
                t
            } else {
                p.add_track(&stem, None)
            };
            let id = p.alloc_id();
            p.track_mut(t).unwrap().clips.push(Clip {
                id,
                name: stem.clone(),
                media: m.clone(),
                start,
                offset: 0,
                length: len,
                gain_db: 0.0,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
                ..Default::default()
            });
            (t_out, c_out) = (t, id);
            Ok(())
        })
        .map_err(js)?;
        Ok(json!({"media": media, "track_id": t_out, "clip_id": c_out, "frames": len}).to_string())
    }

    /// Adds a file an effect uses: a cab IR (decoded audio, like `import_audio`) → `{media, frames}`.
    pub fn add_ir(
        &mut self,
        sample_rate: u32,
        channels: usize,
        planar: &[f32],
    ) -> Result<String, JsError> {
        let ch = channels.max(1);
        let n = planar.len() / ch;
        let chans: Vec<Vec<f32>> = (0..ch)
            .map(|c| planar[c * n..(c + 1) * n].to_vec())
            .collect();
        let (media, frames) = self.add_audio(sample_rate, chans).map_err(js)?;
        Ok(json!({"media": media, "frames": frames}).to_string())
    }

    /// Adds a .nam model from its text → its media name (store the text under it).
    pub fn add_model(&mut self, text: &str) -> Result<String, JsError> {
        let spec = ModelSpec::parse(text).map_err(js)?;
        if let Some(sr) = spec.sample_rate
            && (sr - self.project.sample_rate as f32).abs() > 0.5
        {
            return Err(JsError::new(&format!(
                "this model was trained at {sr} Hz but the project is {} Hz",
                self.project.sample_rate
            )));
        }
        let name = content_name_bytes(text.as_bytes(), "nam");
        self.pool.insert_model(&name, spec);
        Ok(name)
    }

    /// A loaded audio file as WAV bytes (32-bit float), for storing.
    pub fn media_wav(&self, name: &str) -> Result<Vec<u8>, JsError> {
        self.pool
            .get(name)
            .ok_or_else(|| JsError::new(&format!("no media {name}")))?
            .wav_bytes()
            .map_err(js)
    }

    /// Waveform peaks, like the engine's `media.peaks`.
    pub fn peaks(
        &self,
        name: &str,
        frames_per_peak: usize,
        from: usize,
        to: usize,
    ) -> Result<Vec<f32>, JsError> {
        let b = self
            .pool
            .get(name)
            .ok_or_else(|| JsError::new(&format!("no media {name}")))?;
        Ok(peaks(b, frames_per_peak, from, to))
    }

    /// Plays: fills `out` with interleaved stereo (frames = out.len() / 2). Silence until all
    /// media is loaded.
    pub fn render(&mut self, out: &mut [f32]) {
        match &mut self.renderer {
            Some((r, ends)) => {
                r.process(&[], 0, out, 2);
                while ends.retired.pop().is_ok() {}
                self.position = ends.shared.position.load(Relaxed);
            }
            None => out.fill(0.0),
        }
    }

    /// `{position, playing, can_undo, can_redo}` as JSON.
    pub fn status(&self) -> String {
        let playing = self
            .renderer
            .as_ref()
            .is_some_and(|(_, e)| e.shared.playing.load(Relaxed));
        json!({
            "position": self.position,
            "playing": playing,
            "can_undo": self.history.can_undo(),
            "can_redo": self.history.can_redo(),
        })
        .to_string()
    }

    /// Peak levels since the last call: `{master: [l, r], tracks: [...]}`.
    pub fn meters(&self) -> String {
        match &self.renderer {
            Some((_, e)) => json!({
                "master": [e.shared.master[0].take(), e.shared.master[1].take()],
                "tracks": e.shared.tracks.iter().map(|p| p.take()).collect::<Vec<_>>(),
            })
            .to_string(),
            None => json!({"master": [0.0, 0.0], "tracks": []}).to_string(),
        }
    }

    /// The note in the newest part of a microphone recording: `{hz, clarity}` or `null`.
    pub fn pitch(&self, samples: &[f32], sample_rate: u32) -> String {
        match daw_engine::pitch::detect(samples, sample_rate) {
            Some(p) => json!({"hz": p.hz, "clarity": p.clarity}).to_string(),
            None => "null".into(),
        }
    }

    /// The whole song to a WAV (32-bit float), plus `tail_seconds` for reverb / delay tails.
    pub fn bounce_wav(&self, tail_seconds: f32) -> Result<Vec<u8>, JsError> {
        let missing = self.pool.missing(&self.project);
        if !missing.is_empty() {
            return Err(JsError::new(&format!(
                "media not loaded yet: {}",
                missing.join(", ")
            )));
        }
        let end =
            self.project.end() + (tail_seconds.max(0.0) * self.project.sample_rate as f32) as u64;
        let buf =
            daw_engine::render::render_range(&self.project, &self.pool, 0, end).map_err(js)?;
        buf.wav_bytes().map_err(js)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(s: &mut Studio, c: &str, a: Value) -> Value {
        serde_json::from_str(
            &s.command(c, &a.to_string())
                .unwrap_or_else(|_| panic!("{c} failed")),
        )
        .unwrap()
    }

    #[test]
    fn edits_play_and_bounce_without_files() {
        let mut s = Studio::create("Song", 48_000).unwrap();
        // one second of a 0.5 square wave, stereo, at 44.1 kHz: resampled to 48 kHz
        let n = 44_100;
        let planar: Vec<f32> = (0..2 * n)
            .map(|i| if (i % n) % 100 < 50 { 0.5 } else { -0.5 })
            .collect();
        let r: Value = serde_json::from_str(
            &s.import_audio("riff.wav", 44_100, 2, &planar, -1, 0)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(r["frames"], 48_000);
        let media = r["media"].as_str().unwrap().to_string();
        assert_eq!(s.project.tracks[0].name, "riff");

        // the same commands as the engine
        let t = cmd(&mut s, "track.add", json!({"name": "Drums"}))["track_id"]
            .as_u64()
            .unwrap();
        cmd(&mut s, "drums.add", json!({"track_id": t, "start": 0}));
        let split = cmd(
            &mut s,
            "clip.split",
            json!({"clip_id": r["clip_id"], "at": 24_000}),
        );
        assert!(split["clip_id"].is_u64());
        assert_eq!(cmd(&mut s, "edit.undo", json!({}))["done"], true);
        cmd(
            &mut s,
            "track.set",
            json!({"track_id": r["track_id"], "volume_db": -6.0}),
        );
        assert!(s.run_command("transport.record", "{}").is_err());
        assert!(
            s.run_command("devices.list", "{}")
                .unwrap_err()
                .to_string()
                .contains("engine")
        );

        // play: sound comes out, the position moves
        cmd(&mut s, "transport.play", json!({}));
        let mut out = vec![0.0f32; 2 * 4800];
        s.render(&mut out);
        assert!(out.iter().any(|v| v.abs() > 0.05));
        let st: Value = serde_json::from_str(&s.status()).unwrap();
        assert_eq!(st["playing"], true);
        assert!(st["position"].as_u64().unwrap() >= 4800);

        // stopping, the loop and the click take hold without a render call, and survive an edit
        cmd(&mut s, "transport.stop", json!({}));
        let st: Value = serde_json::from_str(&s.status()).unwrap();
        assert_eq!(
            (&st["playing"], &st["can_undo"]),
            (&json!(false), &json!(true))
        );
        cmd(
            &mut s,
            "transport.loop",
            json!({"start": 1000, "end": 9000}),
        );
        cmd(&mut s, "transport.metronome", json!({"on": true}));
        cmd(&mut s, "project.set", json!({"tempo_bpm": 90.0}));
        assert!(s.project.loop_enabled && s.project.metronome);
        assert_eq!(
            s.project.loop_range,
            Some(Range {
                start: 1000,
                end: 9000
            })
        );
        cmd(&mut s, "transport.locate", json!({"frame": 8000}));
        cmd(&mut s, "transport.play", json!({}));
        s.render(&mut vec![0.0f32; 2 * 2000]);
        let st: Value = serde_json::from_str(&s.status()).unwrap();
        assert_eq!(st["position"], 2000, "wrapped at the loop's end");
        cmd(&mut s, "transport.stop", json!({}));
        for i in 0..5000 {
            // far more than the command queue holds, with nothing playing
            let v = -((i % 60) as f32);
            cmd(
                &mut s,
                "track.set",
                json!({"track_id": r["track_id"], "volume_db": v}),
            );
        }

        // deleting the clip and undoing it asks for its media again
        cmd(&mut s, "clip.delete", json!({"clip_id": r["clip_id"]}));
        assert_eq!(s.missing(), "[]");
        cmd(&mut s, "edit.undo", json!({}));
        assert!(s.missing().contains(&media));
        let wav = {
            let planar44: Vec<f32> = planar.clone();
            let mut tmp = Studio::create("t", 48_000).unwrap();
            tmp.import_audio("riff.wav", 44_100, 2, &planar44, -1, 0)
                .unwrap();
            tmp.media_wav(&media).unwrap()
        };
        s.load_media(&media, &wav).unwrap();
        assert_eq!(s.missing(), "[]");

        // store → reopen: the same project and media, nothing missing after loading
        assert_eq!(s.media_wav(&media).unwrap(), wav);
        let mut again = Studio::new(&s.project_json()).unwrap();
        assert!(again.missing().contains(&media));
        again.load_media(&media, &wav).unwrap();
        assert_eq!(again.missing(), "[]");

        // bounce: a WAV of the song plus the tail
        let b = AudioBuffer::from_wav_bytes(&again.bounce_wav(0.5).unwrap()).unwrap();
        assert_eq!(b.frames() as u64, again.project.end() + 24_000);
        assert!(!s.peaks(&media, 480, 0, 48_000).unwrap().is_empty());
    }
}
