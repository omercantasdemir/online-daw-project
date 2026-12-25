//! Project commands shared by the WebSocket server and the WebAssembly build: the same names,
//! arguments and answers wherever the project lives (see docs/protocol.md).

use crate::edit;
use crate::project::{DrumLane, Fx, Point, Project, Stretch};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};

/// What the commands need from whoever holds the project.
pub trait Host {
    fn project(&self) -> &Project;
    /// One undoable change (a failed one changes nothing).
    fn edit_project(&mut self, f: &mut dyn FnMut(&mut Project) -> Result<()>) -> Result<()>;
    fn undo(&mut self) -> Result<bool>;
    fn redo(&mut self) -> Result<bool>;
    /// Frames in a media file, if it's loaded.
    fn media_frames(&self, name: &str) -> Option<u64>;
    /// Makes `source` at another speed and pitch as a new media file → its name and frames.
    fn stretch_media(&mut self, source: &str, speed: f64, semitones: f64) -> Result<(String, u64)>;
    // Live settings: apply at once, not undoable.
    fn set_track_volume(&mut self, id: u32, db: f32) -> Result<()>;
    fn set_track_pan(&mut self, id: u32, pan: f32) -> Result<()>;
    fn set_track_mute(&mut self, id: u32, on: bool) -> Result<()>;
    fn set_track_solo(&mut self, id: u32, on: bool) -> Result<()>;
    fn set_track_monitor(&mut self, id: u32, on: bool) -> Result<()>;
    fn set_track_armed(&mut self, id: u32, on: bool) -> Result<()>;
    fn set_master_volume(&mut self, db: f32);
    fn set_track_fx(&mut self, id: u32, slot: usize, fx: Fx) -> Result<()>;
}

/// Runs `f` as one edit and hands back what it returned.
fn ed<T>(h: &mut dyn Host, f: impl FnOnce(&mut Project) -> Result<T>) -> Result<T> {
    let mut f = Some(f);
    let mut out = None;
    h.edit_project(&mut |p| {
        out = Some((f.take().expect("edit runs once"))(p)?);
        Ok(())
    })?;
    out.ok_or_else(|| anyhow!("edit didn't run"))
}

/// Runs a project command. `None`: not one of these (transport, devices, files … are the host's).
pub fn command(h: &mut dyn Host, cmd: &str, a: &Value) -> Option<Result<Value>> {
    run(h, cmd, a).transpose()
}

fn run(h: &mut dyn Host, cmd: &str, a: &Value) -> Result<Option<Value>> {
    Ok(Some(match cmd {
        "project.set" => {
            let name = opt(a, "name", str_)?;
            let tempo = opt(a, "tempo_bpm", f32_)?;
            let sig = a.get("time_signature").and_then(Value::as_array).map(|v| {
                [
                    v.first().and_then(Value::as_u64).unwrap_or(4) as u32,
                    v.get(1).and_then(Value::as_u64).unwrap_or(4) as u32,
                ]
            });
            let offset = a.get("record_offset_frames").and_then(Value::as_i64);
            ed(h, |p| {
                if let Some(n) = name {
                    p.name = n;
                }
                if let Some(t) = tempo {
                    p.tempo_bpm = t as f64;
                }
                if let Some(s) = sig {
                    p.time_signature = s;
                }
                if let Some(o) = offset {
                    p.record_offset_frames = o;
                }
                Ok(())
            })?;
            Value::Null
        }

        "track.add" => {
            let name = opt(a, "name", str_)?.unwrap_or_else(|| "Track".into());
            let input = opt(a, "input", u32_)?.map(|c| c as u16);
            let id = ed(h, |p| Ok(p.add_track(&name, input)))?;
            json!({"track_id": id})
        }
        "track.delete" => {
            let id = u32_(a, "track_id")?;
            ed(h, |p| edit::delete_track(p, id))?;
            Value::Null
        }
        "track.move" => {
            let (id, index) = (u32_(a, "track_id")?, u64_(a, "index")? as usize);
            ed(h, |p| edit::move_track(p, id, index))?;
            Value::Null
        }
        "track.automation" => {
            let id = u32_(a, "track_id")?;
            let line = |k: &str| -> Result<Option<Vec<Point>>> {
                Ok(match a.get(k) {
                    Some(v) if !v.is_null() => Some(serde_json::from_value(v.clone())?),
                    _ => None,
                })
            };
            let (volume, pan) = (line("volume")?, line("pan")?);
            ed(h, |p| edit::set_automation(p, id, volume, pan))?;
            Value::Null
        }
        "track.set" => {
            let id = u32_(a, "track_id")?;
            let e = &mut *h;
            if let Some(v) = opt(a, "volume_db", f32_)? {
                e.set_track_volume(id, v)?;
            }
            if let Some(v) = opt(a, "pan", f32_)? {
                e.set_track_pan(id, v)?;
            }
            if let Some(v) = opt(a, "mute", bool_)? {
                e.set_track_mute(id, v)?;
            }
            if let Some(v) = opt(a, "solo", bool_)? {
                e.set_track_solo(id, v)?;
            }
            if let Some(v) = opt(a, "monitor", bool_)? {
                e.set_track_monitor(id, v)?;
            }
            if let Some(v) = opt(a, "armed", bool_)? {
                e.set_track_armed(id, v)?;
            }
            let name = opt(a, "name", str_)?;
            let input = if a.get("input").is_some() {
                Some(opt(a, "input", u32_)?.map(|c| c as u16))
            } else {
                None
            };
            if name.is_some() || input.is_some() {
                ed(e, |p| {
                    let t = p.track_mut(id).ok_or_else(|| anyhow!("no track {id}"))?;
                    if let Some(n) = name {
                        t.name = n;
                    }
                    if let Some(i) = input {
                        t.input = i;
                    }
                    Ok(())
                })?;
            }
            Value::Null
        }
        "master.set" => {
            let v = f32_(a, "volume_db")?;
            h.set_master_volume(v);
            Value::Null
        }

        "clip.move" => {
            let (id, start, to) = (
                u32_(a, "clip_id")?,
                u64_(a, "start")?,
                opt(a, "track_id", u32_)?,
            );
            ed(h, |p| edit::move_clip(p, id, start, to))?;
            Value::Null
        }
        "clip.split" => {
            let (id, at) = (u32_(a, "clip_id")?, u64_(a, "at")?);
            json!({"clip_id": ed(h, |p| edit::split_clip(p, id, at))?})
        }
        "clip.trim" => {
            let (id, start, end) = (u32_(a, "clip_id")?, u64_(a, "start")?, u64_(a, "end")?);
            let e = &mut *h;
            let media = e
                .project()
                .clip(id)
                .map(|c| c.media.clone())
                .ok_or_else(|| anyhow!("no clip {id}"))?;
            let frames = e.media_frames(&media).unwrap_or(u64::MAX);
            ed(e, |p| edit::trim_clip(p, id, start, end, frames))?;
            Value::Null
        }
        "clip.duplicate" => {
            let (id, start) = (u32_(a, "clip_id")?, u64_(a, "start")?);
            json!({"clip_id": ed(h, |p| edit::duplicate_clip(p, id, start))?})
        }
        "clip.delete" => {
            let id = u32_(a, "clip_id")?;
            ed(h, |p| edit::delete_clip(p, id))?;
            Value::Null
        }
        "clip.set" => {
            let id = u32_(a, "clip_id")?;
            let gain = opt(a, "gain_db", f32_)?;
            let reverse = opt(a, "reverse", bool_)?;
            let fi = opt(a, "fade_in", u64_)?;
            let fo = opt(a, "fade_out", u64_)?;
            let name = opt(a, "name", str_)?;
            ed(h, |p| {
                if let Some(n) = name {
                    edit::set_clip_name(p, id, &n)?;
                }
                if let Some(g) = gain {
                    edit::set_clip_gain(p, id, g)?;
                }
                if let Some(r) = reverse {
                    edit::set_reverse(p, id, r)?;
                }
                if fi.is_some() || fo.is_some() {
                    let c = p.clip(id).ok_or_else(|| anyhow!("no clip {id}"))?;
                    let (i, o) = (fi.unwrap_or(c.fade_in), fo.unwrap_or(c.fade_out));
                    edit::set_fades(p, id, i, o)?;
                }
                Ok(())
            })?;
            Value::Null
        }

        "clip.take" => {
            let (id, take) = (u32_(a, "clip_id")?, u64_(a, "take")? as usize);
            let c = h
                .project()
                .clip(id)
                .ok_or_else(|| anyhow!("no clip {id}"))?
                .clone();
            let to = c
                .takes
                .get(take)
                .ok_or_else(|| anyhow!("no take {take} in clip {id}"))?;
            let media = match &c.stretch {
                None => to.media.clone(),
                Some(s) if s.source == to.media => c.media.clone(),
                Some(s) => h.stretch_media(&to.media, s.speed, s.semitones)?.0,
            };
            ed(h, |p| edit::choose_take(p, id, take, media))?;
            Value::Null
        }
        "clip.stretch" => {
            let id = u32_(a, "clip_id")?;
            let c = h
                .project()
                .clip(id)
                .ok_or_else(|| anyhow!("no clip {id}"))?
                .clone();
            let now = c
                .stretch
                .as_ref()
                .map_or((1.0, 0.0), |s| (s.speed, s.semitones));
            let number = |k: &str, v: f64| match a.get(k) {
                Some(x) if !x.is_null() => {
                    x.as_f64().ok_or_else(|| anyhow!("`{k}` must be a number"))
                }
                _ => Ok(v),
            };
            let (speed, semitones) = (number("speed", now.0)?, number("semitones", now.1)?);
            crate::stretch::check(speed, semitones)?;
            let source = c.stretch.map_or(c.media, |s| s.source);
            let (media, frames) = if crate::stretch::is_plain(speed, semitones) {
                let n = h.media_frames(&source).unwrap_or(u64::MAX);
                (source.clone(), n)
            } else {
                h.stretch_media(&source, speed, semitones)?
            };
            let s = Stretch {
                source,
                speed,
                semitones,
            };
            let m = media.clone();
            ed(h, |p| edit::set_stretch(p, id, s, m, frames))?;
            json!({"media": media})
        }

        "drums.kit" => json!(crate::drums::KIT),
        "drums.add" => {
            let t = u32_(a, "track_id")?;
            let start = opt(a, "start", u64_)?.unwrap_or(0);
            let bars = opt(a, "bars", u32_)?.unwrap_or(1);
            let spb = opt(a, "steps_per_bar", u32_)?.unwrap_or(16);
            json!({"clip_id": ed(h, |p| edit::add_drum_clip(p, t, start, bars, spb))?})
        }
        "drums.set" => {
            let id = u32_(a, "clip_id")?;
            let bars = opt(a, "bars", u32_)?;
            let spb = opt(a, "steps_per_bar", u32_)?;
            let gain = opt(a, "gain_db", f32_)?;
            let lanes: Option<Vec<DrumLane>> = match a.get("lanes") {
                Some(v) if !v.is_null() => Some(serde_json::from_value(v.clone())?),
                _ => None,
            };
            ed(h, |p| edit::set_drum_clip(p, id, bars, spb, lanes, gain))?;
            Value::Null
        }
        "drums.move" => {
            let (id, start, to) = (
                u32_(a, "clip_id")?,
                u64_(a, "start")?,
                opt(a, "track_id", u32_)?,
            );
            ed(h, |p| edit::move_drum_clip(p, id, start, to))?;
            Value::Null
        }
        "drums.delete" => {
            let id = u32_(a, "clip_id")?;
            ed(h, |p| edit::delete_drum_clip(p, id))?;
            Value::Null
        }

        "fx.add" => {
            let t = u32_(a, "track_id")?;
            let fx: Fx = serde_json::from_value(arg(a, "effect")?.clone())?;
            let index = opt(a, "index", u64_)?.map(|i| i as usize);
            json!({"index": ed(h, |p| edit::add_fx(p, t, fx, index))?})
        }
        "fx.set" => {
            let t = u32_(a, "track_id")?;
            let index = u64_(a, "index")? as usize;
            let fx: Fx = serde_json::from_value(arg(a, "effect")?.clone())?;
            h.set_track_fx(t, index, fx)?;
            Value::Null
        }
        "fx.remove" => {
            let (t, index) = (u32_(a, "track_id")?, u64_(a, "index")? as usize);
            ed(h, |p| edit::remove_fx(p, t, index))?;
            Value::Null
        }
        "fx.replace" => {
            let t = u32_(a, "track_id")?;
            let fx: Vec<Fx> = serde_json::from_value(arg(a, "effects")?.clone())?;
            ed(h, |p| edit::replace_fx(p, t, fx))?;
            Value::Null
        }
        "fx.move" => {
            let (t, from, to) = (
                u32_(a, "track_id")?,
                u64_(a, "from")? as usize,
                u64_(a, "to")? as usize,
            );
            ed(h, |p| edit::move_fx(p, t, from, to))?;
            Value::Null
        }

        "edit.undo" => json!({"done": h.undo()?}),
        "edit.redo" => json!({"done": h.redo()?}),
        _ => return Ok(None),
    }))
}

pub fn arg<'a>(a: &'a Value, k: &str) -> Result<&'a Value> {
    a.get(k)
        .filter(|v| !v.is_null())
        .ok_or_else(|| anyhow!("missing `{k}`"))
}
pub fn u64_(a: &Value, k: &str) -> Result<u64> {
    arg(a, k)?
        .as_u64()
        .ok_or_else(|| anyhow!("`{k}` must be a whole number ≥ 0"))
}
pub fn u32_(a: &Value, k: &str) -> Result<u32> {
    u32::try_from(u64_(a, k)?).map_err(|_| anyhow!("`{k}` is too big"))
}
pub fn f32_(a: &Value, k: &str) -> Result<f32> {
    arg(a, k)?
        .as_f64()
        .map(|v| v as f32)
        .ok_or_else(|| anyhow!("`{k}` must be a number"))
}
pub fn bool_(a: &Value, k: &str) -> Result<bool> {
    arg(a, k)?
        .as_bool()
        .ok_or_else(|| anyhow!("`{k}` must be true or false"))
}
pub fn str_(a: &Value, k: &str) -> Result<String> {
    arg(a, k)?
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| anyhow!("`{k}` must be text"))
}
pub fn opt<T>(a: &Value, k: &str, f: fn(&Value, &str) -> Result<T>) -> Result<Option<T>> {
    if a.get(k).is_none_or(Value::is_null) {
        Ok(None)
    } else {
        f(a, k).map(Some)
    }
}
