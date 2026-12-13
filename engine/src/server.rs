//! The engine's local API for the web UI (see docs/protocol.md): a WebSocket on 127.0.0.1,
//! origin-checked, paired once with a 6-digit code. One control thread owns the engine and the
//! audio device; each connection has a thread that only moves text.

use crate::device::{AudioIo, IoConfig, list_devices};
use crate::edit;
use crate::engine::Engine;
use crate::project::{DrumLane, Fx};
use crate::renderer::Renderer;
use crate::ws::{self, Event};
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const PROTOCOL: u32 = 1;
pub const DEFAULT_PORT: u16 = 47_800;

/// Pages allowed to connect: local development and the UI's Vercel deployments (decided
/// 2026-12-13). More with `--allow-origin`. Pairing is still needed on top of this.
pub const DEFAULT_ORIGINS: &[&str] = &[
    "http://localhost:*",
    "http://127.0.0.1:*",
    "https://online-daw-project.vercel.app",
    "https://online-daw-project-*-omercantasdemirs-projects.vercel.app",
];

/// Where the web UI lives (linked from the engine's local page).
pub const UI_URL: &str = "https://online-daw-project.vercel.app";

pub struct ServeOptions {
    pub port: u16,
    /// Open the engine's local page in the browser at start.
    pub open_page: bool,
    pub allow_origins: Vec<String>,
    pub project: Option<PathBuf>,
    pub io: Option<IoConfig>,
    pub config_dir: PathBuf,
}

/// Where tokens and the recent-projects list live.
pub fn config_dir() -> PathBuf {
    if let Ok(d) = std::env::var("DAW_ENGINE_CONFIG") {
        return d.into();
    }
    let home = || {
        std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_else(|_| ".".into())
    };
    if cfg!(windows) {
        if let Ok(a) = std::env::var("APPDATA") {
            return Path::new(&a).join("daw-engine");
        }
    }
    if cfg!(target_os = "macos") {
        return Path::new(&home()).join("Library/Application Support/daw-engine");
    }
    match std::env::var("XDG_CONFIG_HOME") {
        Ok(x) if !x.is_empty() => Path::new(&x).join("daw-engine"),
        _ => Path::new(&home()).join(".config/daw-engine"),
    }
}

/// 64 unpredictable bits from the standard library's randomly keyed SipHash (seeded from the
/// OS). Enough for local pairing tokens; kept dependency-free on purpose (decided 2026-12-13).
pub fn random_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    h.finish()
}

fn new_token() -> String {
    (0..4).map(|_| format!("{:016x}", random_u64())).collect()
}

fn new_code() -> String {
    format!("{:06}", random_u64() % 1_000_000)
}

enum Inbound {
    Open { id: u64, tx: Sender<String> },
    Text { id: u64, text: String },
    Closed { id: u64 },
}

/// What the engine's local page shows (shared with the connection threads).
#[derive(Default, Clone)]
struct PageInfo {
    code: String,
    project: Option<String>,
    audio: Option<String>,
    clients: usize,
}

type SharedPage = std::sync::Arc<std::sync::Mutex<PageInfo>>;

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn status_page(p: &PageInfo) -> String {
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>DAW engine</title>
<style>body{{font-family:system-ui,sans-serif;background:#15171c;color:#e8ecf1;display:grid;place-items:center;height:100vh;margin:0}}
.c{{background:#1c1f25;border:1px solid #2b3039;border-radius:10px;padding:24px 30px;min-width:320px}}
.code{{font:600 40px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.25em;margin:8px 0 14px}}
.m{{color:#8b95a1;font-size:13px;margin:4px 0}}a{{color:#4f9cf9}}</style></head>
<body><div class="c"><div class="m">Pairing code</div><div class="code">{code}</div>
<div class="m">Project: {project}</div><div class="m">Audio: {audio}</div><div class="m">Connected: {clients}</div>
<p><a href="{ui}" target="_blank" rel="noopener">Open the DAW</a></p></div></body></html>"#,
        code = html_escape(&p.code),
        project = html_escape(p.project.as_deref().unwrap_or("none")),
        audio = html_escape(p.audio.as_deref().unwrap_or("no device")),
        clients = p.clients,
        ui = UI_URL,
    )
}

/// Opens a URL in the default browser.
pub fn open_in_browser(url: &str) {
    let r = if cfg!(windows) {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).spawn()
    };
    if let Err(e) = r {
        eprintln!("couldn't open a browser ({e}); open {url} yourself");
    }
}

struct Client {
    tx: Sender<String>,
    authed: bool,
}

struct State {
    cfg_dir: PathBuf,
    dir: Option<PathBuf>,
    engine: Option<Engine>,
    audio: Option<AudioIo>,
    /// Renderer kept running by hand while no device is open, so commands are still drained.
    idle: Option<Renderer>,
    io: Option<IoConfig>,
    clients: HashMap<u64, Client>,
    code: String,
    bad_codes: u32,
    tokens: Vec<String>,
    sent_rev: u64,
    last_status: String,
    last_push: Instant,
    page: SharedPage,
    /// A Google Drive job running in the background: (what, its answer).
    drive_job: Option<(
        String,
        std::sync::mpsc::Receiver<std::result::Result<Value, String>>,
    )>,
}

fn read_json(path: &Path) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null)
}

fn write_json(path: &Path, v: &Value) -> Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(v)?)?;
    std::fs::rename(tmp, path)?;
    Ok(())
}

// Argument helpers
fn arg<'a>(a: &'a Value, k: &str) -> Result<&'a Value> {
    a.get(k)
        .filter(|v| !v.is_null())
        .ok_or_else(|| anyhow!("missing `{k}`"))
}
fn u64_(a: &Value, k: &str) -> Result<u64> {
    arg(a, k)?
        .as_u64()
        .ok_or_else(|| anyhow!("`{k}` must be a whole number ≥ 0"))
}
fn u32_(a: &Value, k: &str) -> Result<u32> {
    u32::try_from(u64_(a, k)?).map_err(|_| anyhow!("`{k}` is too big"))
}
fn f32_(a: &Value, k: &str) -> Result<f32> {
    arg(a, k)?
        .as_f64()
        .map(|v| v as f32)
        .ok_or_else(|| anyhow!("`{k}` must be a number"))
}
fn bool_(a: &Value, k: &str) -> Result<bool> {
    arg(a, k)?
        .as_bool()
        .ok_or_else(|| anyhow!("`{k}` must be true or false"))
}
fn str_(a: &Value, k: &str) -> Result<String> {
    arg(a, k)?
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| anyhow!("`{k}` must be text"))
}
fn opt<T>(a: &Value, k: &str, f: fn(&Value, &str) -> Result<T>) -> Result<Option<T>> {
    if a.get(k).is_none_or(Value::is_null) {
        Ok(None)
    } else {
        f(a, k).map(Some)
    }
}

impl State {
    fn new(cfg_dir: PathBuf, io: Option<IoConfig>, page: SharedPage) -> Self {
        let tokens = read_json(&cfg_dir.join("tokens.json"))
            .get("tokens")
            .and_then(Value::as_array)
            .map(|v| {
                v.iter()
                    .filter_map(|t| t.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        Self {
            cfg_dir,
            dir: None,
            engine: None,
            audio: None,
            idle: None,
            io,
            clients: HashMap::new(),
            code: new_code(),
            bad_codes: 0,
            tokens,
            sent_rev: 0,
            last_status: String::new(),
            last_push: Instant::now(),
            page,
            drive_job: None,
        }
    }

    fn update_page(&self) {
        if let Ok(mut p) = self.page.lock() {
            p.code = self.code.clone();
            p.project = self.dir.as_ref().map(|d| d.display().to_string());
            p.audio = self.audio.as_ref().map(|a| {
                format!(
                    "{} ({} in / {} out)",
                    a.info.output, a.info.in_channels, a.info.out_channels
                )
            });
            p.clients = self.clients.values().filter(|c| c.authed).count();
        }
    }

    fn eng(&mut self) -> Result<&mut Engine> {
        self.engine
            .as_mut()
            .ok_or_else(|| anyhow!("open a project first"))
    }

    /// Closes what's open (saving it), opens `dir` and starts the device if one is chosen.
    fn open(&mut self, dir: &Path, new_rate: u32) -> Result<()> {
        self.close();
        let (engine, renderer) = Engine::open(dir, new_rate)?;
        self.dir = Some(dir.to_path_buf());
        self.engine = Some(engine);
        self.sent_rev = 0;
        self.remember_recent(dir);
        if self.io.is_some() {
            if let Err(e) = self.start_audio(renderer) {
                self.notice("error", &format!("audio device: {e}"));
            }
        } else {
            self.idle = Some(renderer);
        }
        Ok(())
    }

    fn close(&mut self) {
        self.audio = None;
        self.idle = None;
        if let Some(mut e) = self.engine.take() {
            e.save_now();
        }
        self.dir = None;
    }

    /// Starts the chosen device with this renderer. On failure the engine is reopened so a
    /// fresh renderer runs idle (the failed device kept the old one).
    fn start_audio(&mut self, renderer: Renderer) -> Result<()> {
        let mut cfg = self
            .io
            .clone()
            .ok_or_else(|| anyhow!("choose a device first"))?;
        let e = self
            .engine
            .as_ref()
            .ok_or_else(|| anyhow!("open a project first"))?;
        cfg.sample_rate = e.project().sample_rate;
        match AudioIo::start(&cfg, renderer, e.shared()) {
            Ok(a) => {
                self.audio = Some(a);
                Ok(())
            }
            Err(err) => {
                self.reopen_idle();
                Err(err)
            }
        }
    }

    fn reopen_idle(&mut self) {
        let Some(dir) = self.dir.clone() else { return };
        self.audio = None;
        self.idle = None;
        if let Some(mut e) = self.engine.take() {
            e.save_now();
        }
        match Engine::open(&dir, 48_000) {
            Ok((e, r)) => {
                self.engine = Some(e);
                self.idle = Some(r);
                self.sent_rev = 0;
            }
            Err(err) => self.notice("error", &format!("reopening the project: {err}")),
        }
    }

    /// Restarts audio (device change): reopen the engine for a fresh renderer, then start.
    fn restart_audio(&mut self) -> Result<()> {
        self.reopen_idle();
        match self.idle.take() {
            Some(r) => self.start_audio(r),
            None => Ok(()),
        }
    }

    fn remember_recent(&self, dir: &Path) {
        let path = self.cfg_dir.join("recent.json");
        let mut list: Vec<Value> = read_json(&path).as_array().cloned().unwrap_or_default();
        let p = dir.display().to_string();
        list.retain(|v| v.get("path").and_then(Value::as_str) != Some(&p));
        let name = self
            .engine
            .as_ref()
            .map(|e| e.project().name.clone())
            .unwrap_or_default();
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        list.insert(0, json!({"path": p, "name": name, "opened_at": now}));
        list.truncate(12);
        let _ = write_json(&path, &Value::Array(list));
    }

    fn broadcast(&self, msg: &str) {
        for c in self.clients.values().filter(|c| c.authed) {
            let _ = c.tx.send(msg.to_string());
        }
    }

    fn notice(&self, level: &str, text: &str) {
        eprintln!("{level}: {text}");
        self.broadcast(&json!({"event": "notice", "level": level, "text": text}).to_string());
    }

    fn project_event(&self) -> Option<String> {
        let e = self.engine.as_ref()?;
        Some(
            json!({"event": "project", "rev": e.rev(), "path": self.dir, "project": e.project()})
                .to_string(),
        )
    }

    fn status_event(&self) -> String {
        let audio = self
            .audio
            .as_ref()
            .map(|a| serde_json::to_value(&a.info).unwrap_or(Value::Null));
        match &self.engine {
            Some(e) => {
                let mut v = serde_json::to_value(e.status()).unwrap_or(json!({}));
                v["event"] = json!("status");
                v["audio"] = json!(audio);
                v["project_path"] = json!(self.dir);
                v.to_string()
            }
            None => json!({"event": "status", "audio": audio, "project_path": null, "playing": false, "recording": false, "position": 0}).to_string(),
        }
    }

    /// Starts a Drive job on its own thread; its end arrives as a `drive` event.
    fn drive_job(
        &mut self,
        op: &str,
        job: impl FnOnce(&mut crate::drive::Drive) -> Result<Value> + Send + 'static,
    ) -> Result<Value> {
        if let Some((busy, _)) = &self.drive_job {
            bail!("Drive is busy ({busy})");
        }
        let cfg = self.cfg_dir.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut d = crate::drive::Drive::new(&cfg, crate::drive::Endpoints::default());
            let _ = tx.send(job(&mut d).map_err(|e| format!("{e:#}")));
        });
        self.drive_job = Some((op.to_string(), rx));
        Ok(json!({"started": op}))
    }

    fn drive_status(&self) -> Value {
        let d = crate::drive::Drive::new(&self.cfg_dir, crate::drive::Endpoints::default());
        json!({
            "client": d.client().is_ok(),
            "signed_in": d.signed_in(),
            "busy": self.drive_job.as_ref().map(|j| j.0.clone()),
            "linked": self.dir.as_ref().is_some_and(|p| p.join(".drive.json").exists()),
            "config_dir": self.cfg_dir,
        })
    }

    fn poll_drive(&mut self) {
        let Some((op, rx)) = &self.drive_job else {
            return;
        };
        let done = match rx.try_recv() {
            Ok(r) => r,
            Err(std::sync::mpsc::TryRecvError::Empty) => return,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => Err("the Drive job stopped".into()),
        };
        let op = op.clone();
        self.drive_job = None;
        let mut ev = json!({"event": "drive", "op": op, "ok": done.is_ok()});
        match done {
            Ok(v) => ev["result"] = v,
            Err(e) => {
                self.notice("error", &format!("Google Drive ({op}): {e}"));
                ev["error"] = json!(e);
            }
        }
        ev["status"] = self.drive_status();
        self.broadcast(&ev.to_string());
    }

    /// Runs ~every 20 ms: keeps the engine going and pushes events.
    fn tick(&mut self) {
        self.update_page();
        self.poll_drive();
        if let Some(r) = self.idle.as_mut() {
            r.process(&[], 0, &mut [], 2);
        }
        let mut notices = Vec::new();
        if let Some(e) = self.engine.as_mut() {
            e.poll();
            notices = e.take_notices();
        }
        for n in notices {
            self.notice("warn", &n);
        }
        if let Some(rev) = self.engine.as_ref().map(Engine::rev) {
            if rev != self.sent_rev {
                if let Some(p) = self.project_event() {
                    self.broadcast(&p);
                }
                self.sent_rev = rev;
            }
        }
        if self.last_push.elapsed() >= Duration::from_millis(50) {
            self.last_push = Instant::now();
            let status = self.status_event();
            let playing = self.engine.as_ref().is_some_and(|e| e.status().playing);
            if playing || status != self.last_status {
                self.broadcast(&status);
                self.last_status = status;
            }
            if let (Some(e), Some(a)) = (self.engine.as_ref(), self.audio.as_ref()) {
                let mut m = serde_json::to_value(e.meters(a.info.in_channels)).unwrap_or(json!({}));
                m["event"] = json!("meters");
                self.broadcast(&m.to_string());
            }
        }
    }

    fn send_full(&self, id: u64) {
        if let Some(c) = self.clients.get(&id) {
            if let Some(p) = self.project_event() {
                let _ = c.tx.send(p);
            }
            let _ = c.tx.send(self.status_event());
        }
    }

    fn on_text(&mut self, id: u64, text: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(text) else {
            self.reply(id, Value::Null, Err(anyhow!("not JSON")));
            return;
        };
        let rid = msg.get("id").cloned().unwrap_or(Value::Null);
        let cmd = msg
            .get("cmd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let authed = self.clients.get(&id).is_some_and(|c| c.authed);
        let result = if cmd == "hello" {
            self.hello(id, &msg)
        } else if !authed {
            Err(anyhow!("say hello first (pairing code or token)"))
        } else {
            self.handle(&cmd, &msg)
        };
        let full = cmd == "hello" && result.is_ok();
        self.reply(id, rid, result);
        if full {
            self.send_full(id);
        }
    }

    fn reply(&self, id: u64, rid: Value, r: Result<Value>) {
        let msg = match r {
            Ok(v) => json!({"id": rid, "ok": true, "result": v}),
            Err(e) => json!({"id": rid, "ok": false, "error": format!("{e:#}")}),
        };
        if let Some(c) = self.clients.get(&id) {
            let _ = c.tx.send(msg.to_string());
        }
    }

    fn hello(&mut self, id: u64, a: &Value) -> Result<Value> {
        let token = if let Some(t) = a.get("token").and_then(Value::as_str) {
            if !self.tokens.iter().any(|x| x == t) {
                bail!("unknown token: pair again with the code shown by the engine");
            }
            t.to_string()
        } else if let Some(code) = a.get("code").and_then(Value::as_str) {
            if code != self.code {
                self.bad_codes += 1;
                if self.bad_codes >= 5 {
                    self.code = new_code();
                    self.bad_codes = 0;
                    println!("Too many wrong codes. New pairing code: {}", self.code);
                }
                bail!("wrong pairing code");
            }
            let t = new_token();
            self.tokens.push(t.clone());
            let _ = write_json(
                &self.cfg_dir.join("tokens.json"),
                &json!({"tokens": self.tokens}),
            );
            self.code = new_code();
            println!(
                "Paired {}. Next pairing code: {}",
                a.get("client")
                    .and_then(Value::as_str)
                    .unwrap_or("a browser"),
                self.code
            );
            t
        } else {
            bail!("send `token` or `code`");
        };
        if let Some(c) = self.clients.get_mut(&id) {
            c.authed = true;
        }
        Ok(
            json!({"token": token, "engine_version": env!("CARGO_PKG_VERSION"), "protocol": PROTOCOL}),
        )
    }

    fn handle(&mut self, cmd: &str, a: &Value) -> Result<Value> {
        Ok(match cmd {
            "devices.list" => serde_json::to_value(list_devices())?,
            "devices.open" => {
                self.io = Some(IoConfig {
                    host: opt(a, "host", str_)?,
                    input: opt(a, "input", str_)?,
                    output: opt(a, "output", str_)?,
                    no_input: opt(a, "no_input", bool_)?.unwrap_or(false),
                    sample_rate: opt(a, "sample_rate", u32_)?.unwrap_or(48_000),
                    buffer_frames: opt(a, "buffer_frames", u32_)?,
                });
                if self.engine.is_some() {
                    self.restart_audio()?;
                }
                json!(self.audio.as_ref().map(|x| &x.info))
            }
            "devices.close" => {
                self.io = None;
                self.reopen_idle();
                Value::Null
            }
            "devices.calibrate" => {
                let input = u32_(a, "input")? as u16;
                let io = self
                    .io
                    .clone()
                    .ok_or_else(|| anyhow!("choose a device first"))?;
                let dir = self
                    .dir
                    .clone()
                    .ok_or_else(|| anyhow!("open a project first"))?;
                // The measurement needs the device to itself.
                self.audio = None;
                if let Some(e) = self.engine.as_mut() {
                    e.save_now();
                }
                let lag = crate::calib::measure(&dir, &io, input);
                self.reopen_idle();
                let lag = lag?;
                let ms = lag.frames as f64 * 1000.0 / self.eng()?.project().sample_rate as f64;
                self.eng()?.edit(|p| {
                    p.record_offset_frames = -(lag.frames as i64);
                    Ok(())
                })?;
                if let Some(r) = self.idle.take() {
                    self.start_audio(r)?;
                }
                json!({"frames": lag.frames, "ms": ms, "confidence": lag.confidence})
            }

            "project.new" => {
                let path = PathBuf::from(str_(a, "path")?);
                if path.join(crate::project::PROJECT_FILE).exists() {
                    bail!("{} already has a project", path.display());
                }
                let rate = opt(a, "sample_rate", u32_)?.unwrap_or(48_000);
                self.open(&path, rate)?;
                Value::Null
            }
            "project.open" => {
                let path = PathBuf::from(str_(a, "path")?);
                if !path.join(crate::project::PROJECT_FILE).exists() {
                    bail!("no project in {}", path.display());
                }
                self.open(&path, 48_000)?;
                Value::Null
            }
            "project.recent" => read_json(&self.cfg_dir.join("recent.json")),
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
                self.eng()?.edit(|p| {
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

            "transport.play" => {
                self.eng()?.play();
                Value::Null
            }
            "transport.stop" => {
                self.eng()?.stop();
                Value::Null
            }
            "transport.locate" => {
                let f = u64_(a, "frame")?;
                self.eng()?.locate(f);
                Value::Null
            }
            "transport.record" => {
                if self.audio.as_ref().is_none_or(|x| x.info.in_channels == 0) {
                    bail!("open an audio device with an input first");
                }
                self.eng()?.record()?;
                Value::Null
            }
            "transport.loop" => {
                let range = match (opt(a, "start", u64_)?, opt(a, "end", u64_)?) {
                    (Some(s), Some(e)) if e > s => Some((s, e)),
                    (None, None) => None,
                    _ => bail!("loop needs start < end"),
                };
                let enabled = opt(a, "enabled", bool_)?.unwrap_or(range.is_some());
                self.eng()?.set_loop(range, enabled);
                Value::Null
            }
            "transport.metronome" => {
                let on = bool_(a, "on")?;
                self.eng()?.set_metronome(on);
                Value::Null
            }

            "track.add" => {
                let name = opt(a, "name", str_)?.unwrap_or_else(|| "Track".into());
                let input = opt(a, "input", u32_)?.map(|c| c as u16);
                let id = self.eng()?.edit(|p| Ok(p.add_track(&name, input)))?;
                json!({"track_id": id})
            }
            "track.delete" => {
                let id = u32_(a, "track_id")?;
                self.eng()?.edit(|p| edit::delete_track(p, id))?;
                Value::Null
            }
            "track.set" => {
                let id = u32_(a, "track_id")?;
                let e = self.eng()?;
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
                    e.edit(|p| {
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
                self.eng()?.set_master_volume(v);
                Value::Null
            }

            "clip.move" => {
                let (id, start, to) = (
                    u32_(a, "clip_id")?,
                    u64_(a, "start")?,
                    opt(a, "track_id", u32_)?,
                );
                self.eng()?.edit(|p| edit::move_clip(p, id, start, to))?;
                Value::Null
            }
            "clip.split" => {
                let (id, at) = (u32_(a, "clip_id")?, u64_(a, "at")?);
                json!({"clip_id": self.eng()?.edit(|p| edit::split_clip(p, id, at))?})
            }
            "clip.trim" => {
                let (id, start, end) = (u32_(a, "clip_id")?, u64_(a, "start")?, u64_(a, "end")?);
                let e = self.eng()?;
                let media = e
                    .project()
                    .clip(id)
                    .map(|c| c.media.clone())
                    .ok_or_else(|| anyhow!("no clip {id}"))?;
                let frames = e.media_frames(&media).unwrap_or(u64::MAX);
                e.edit(|p| edit::trim_clip(p, id, start, end, frames))?;
                Value::Null
            }
            "clip.duplicate" => {
                let (id, start) = (u32_(a, "clip_id")?, u64_(a, "start")?);
                json!({"clip_id": self.eng()?.edit(|p| edit::duplicate_clip(p, id, start))?})
            }
            "clip.delete" => {
                let id = u32_(a, "clip_id")?;
                self.eng()?.edit(|p| edit::delete_clip(p, id))?;
                Value::Null
            }
            "clip.set" => {
                let id = u32_(a, "clip_id")?;
                let gain = opt(a, "gain_db", f32_)?;
                let reverse = opt(a, "reverse", bool_)?;
                let fi = opt(a, "fade_in", u64_)?;
                let fo = opt(a, "fade_out", u64_)?;
                self.eng()?.edit(|p| {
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

            "drums.kit" => json!(crate::drums::KIT),
            "drums.add" => {
                let t = u32_(a, "track_id")?;
                let start = opt(a, "start", u64_)?.unwrap_or(0);
                let bars = opt(a, "bars", u32_)?.unwrap_or(1);
                let spb = opt(a, "steps_per_bar", u32_)?.unwrap_or(16);
                json!({"clip_id": self.eng()?.edit(|p| edit::add_drum_clip(p, t, start, bars, spb))?})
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
                self.eng()?
                    .edit(|p| edit::set_drum_clip(p, id, bars, spb, lanes, gain))?;
                Value::Null
            }
            "drums.move" => {
                let (id, start, to) = (
                    u32_(a, "clip_id")?,
                    u64_(a, "start")?,
                    opt(a, "track_id", u32_)?,
                );
                self.eng()?
                    .edit(|p| edit::move_drum_clip(p, id, start, to))?;
                Value::Null
            }
            "drums.delete" => {
                let id = u32_(a, "clip_id")?;
                self.eng()?.edit(|p| edit::delete_drum_clip(p, id))?;
                Value::Null
            }

            "fx.add" => {
                let t = u32_(a, "track_id")?;
                let fx: Fx = serde_json::from_value(arg(a, "effect")?.clone())?;
                let index = opt(a, "index", u64_)?.map(|i| i as usize);
                json!({"index": self.eng()?.edit(|p| edit::add_fx(p, t, fx, index))?})
            }
            "fx.set" => {
                let t = u32_(a, "track_id")?;
                let index = u64_(a, "index")? as usize;
                let fx: Fx = serde_json::from_value(arg(a, "effect")?.clone())?;
                self.eng()?.set_track_fx(t, index, fx)?;
                Value::Null
            }
            "fx.remove" => {
                let (t, index) = (u32_(a, "track_id")?, u64_(a, "index")? as usize);
                self.eng()?.edit(|p| edit::remove_fx(p, t, index))?;
                Value::Null
            }
            "fx.move" => {
                let (t, from, to) = (
                    u32_(a, "track_id")?,
                    u64_(a, "from")? as usize,
                    u64_(a, "to")? as usize,
                );
                self.eng()?.edit(|p| edit::move_fx(p, t, from, to))?;
                Value::Null
            }

            "media.import" => {
                let path = PathBuf::from(str_(a, "path")?);
                let track = opt(a, "track_id", u32_)?;
                let start = opt(a, "start", u64_)?.unwrap_or(0);
                let (t, c) = self.eng()?.import(&path, track, start)?;
                json!({"track_id": t, "clip_id": c})
            }
            "media.info" => {
                let media = str_(a, "media")?;
                self.eng()?.media_info(&media)?
            }
            "media.add" => {
                let path = PathBuf::from(str_(a, "path")?);
                let (media, frames) = self.eng()?.add_media(&path)?;
                json!({"media": media, "frames": frames})
            }
            "media.peaks" => {
                let media = str_(a, "media")?;
                let fpp = opt(a, "frames_per_peak", u64_)?.unwrap_or(1024) as usize;
                let from = opt(a, "from", u64_)?.unwrap_or(0);
                let to = opt(a, "to", u64_)?;
                self.eng()?.peaks(&media, fpp, from, to)?
            }

            "edit.undo" => json!({"done": self.eng()?.undo()?}),
            "edit.redo" => json!({"done": self.eng()?.redo()?}),

            "render.bounce" => {
                let path = PathBuf::from(str_(a, "path")?);
                let tail = opt(a, "tail_seconds", f32_)?.unwrap_or(1.0);
                let kbps = opt(a, "mp3_kbps", u32_)?.unwrap_or(256);
                json!({"path": path, "frames": self.eng()?.bounce(&path, tail, kbps)?})
            }
            "fs.list" => {
                // Start from the given path (or the nearest folder above it, e.g. for a file that
                // doesn't exist yet), else next to the open project, else home.
                let start = opt(a, "path", str_)?
                    .filter(|p| !p.trim().is_empty())
                    .map(PathBuf::from);
                let start = start
                    .or_else(|| {
                        self.dir
                            .as_ref()
                            .and_then(|d| d.parent().map(Path::to_path_buf))
                    })
                    .unwrap_or_else(crate::fs::home);
                let dir = start
                    .ancestors()
                    .find(|p| p.is_dir())
                    .map(Path::to_path_buf)
                    .unwrap_or_else(crate::fs::home);
                let exts: Vec<String> = a
                    .get("exts")
                    .and_then(Value::as_array)
                    .map(|v| {
                        v.iter()
                            .filter_map(|x| x.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let hidden = opt(a, "hidden", bool_)?.unwrap_or(false);
                serde_json::to_value(crate::fs::list(&dir, &exts, hidden)?)?
            }
            "drive.status" => self.drive_status(),
            "drive.login" => self.drive_job("login", |d| {
                d.client()?;
                d.login(open_in_browser)?;
                Ok(Value::Null)
            })?,
            "drive.logout" => {
                crate::drive::Drive::new(&self.cfg_dir, crate::drive::Endpoints::default())
                    .sign_out()?;
                self.drive_status()
            }
            "drive.push" => {
                let dir = self
                    .dir
                    .clone()
                    .ok_or_else(|| anyhow!("open a project first"))?;
                self.eng()?.save_now();
                self.drive_job("push", move |d| {
                    let (uploaded, already) = d.push(&dir)?;
                    Ok(json!({"uploaded": uploaded, "already_there": already}))
                })?
            }
            "drive.list" => self.drive_job("list", |d| {
                let list: Vec<Value> = d
                    .list()?
                    .into_iter()
                    .map(|(id, name)| json!({"id": id, "name": name}))
                    .collect();
                Ok(json!(list))
            })?,
            "drive.pull" => {
                let folder = str_(a, "id")?;
                let dest = PathBuf::from(str_(a, "path")?);
                if self.dir.as_deref() == Some(dest.as_path()) {
                    bail!("that project is open: pull into another folder");
                }
                if dest.join(crate::project::PROJECT_FILE).exists()
                    && !opt(a, "replace", bool_)?.unwrap_or(false)
                {
                    bail!(
                        "{} already has a project (pass replace to overwrite it)",
                        dest.display()
                    );
                }
                self.drive_job("pull", move |d| {
                    let got = d.pull(&folder, &dest)?;
                    Ok(json!({"path": dest, "downloaded": got}))
                })?
            }
            other => bail!("unknown command `{other}`"),
        })
    }
}

fn connection(
    id: u64,
    mut stream: std::net::TcpStream,
    origins: Vec<String>,
    port: u16,
    page: SharedPage,
    ctl: Sender<Inbound>,
) {
    let Ok(req) = ws::read_request(&mut stream) else {
        return;
    };
    // Only requests addressed to this machine by name: stops DNS-rebinding pages from reading
    // the pairing code or talking to the engine.
    let host_ok = req.header("host").is_some_and(|h| {
        [
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
            format!("[::1]:{port}"),
        ]
        .iter()
        .any(|ok| ok == h)
    });
    if !host_ok {
        ws::respond_status(&mut stream, "403 Forbidden");
        return;
    }
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/ws") => {}
        ("GET", "/") => {
            let info = page.lock().map(|p| p.clone()).unwrap_or_default();
            ws::respond_html(&mut stream, &status_page(&info));
            return;
        }
        _ => {
            ws::respond_status(&mut stream, "404 Not Found");
            return;
        }
    }
    let allow = |o: Option<&str>| match o {
        None => true, // not a browser (no Origin header); pairing still applies
        Some(o) => origins.iter().any(|p| ws::glob(p, o)),
    };
    let mut conn = match ws::upgrade(stream, req, allow) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connection refused: {e}");
            return;
        }
    };
    let (tx, rx): (Sender<String>, Receiver<String>) = channel();
    if ctl.send(Inbound::Open { id, tx }).is_err() {
        return;
    }
    loop {
        match conn.poll(Duration::from_millis(15)) {
            Ok(Some(Event::Text(t))) => {
                if ctl.send(Inbound::Text { id, text: t }).is_err() {
                    break;
                }
            }
            Ok(Some(Event::Closed)) | Err(_) => break,
            Ok(None) => {}
        }
        let mut failed = false;
        while let Ok(out) = rx.try_recv() {
            if conn.send_text(&out).is_err() {
                failed = true;
                break;
            }
        }
        if failed {
            break;
        }
    }
    conn.close();
    let _ = ctl.send(Inbound::Closed { id });
}

/// Runs until the process is stopped.
pub fn serve(opts: ServeOptions) -> Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", opts.port))?;
    serve_on(listener, opts, None)
}

/// Serves on an already bound listener; `stop` ends the loop (for tests).
pub fn serve_on(
    listener: TcpListener,
    opts: ServeOptions,
    stop: Option<Receiver<()>>,
) -> Result<()> {
    let (ctl_tx, ctl_rx) = channel::<Inbound>();
    let origins = opts.allow_origins.clone();
    let addr = listener.local_addr()?;
    let port = addr.port();
    let page: SharedPage = Default::default();
    let page_for_conns = page.clone();
    std::thread::Builder::new()
        .name("daw-accept".into())
        .spawn(move || {
            for (n, s) in listener.incoming().enumerate() {
                let Ok(s) = s else { continue };
                let (ctl, origins, page) =
                    (ctl_tx.clone(), origins.clone(), page_for_conns.clone());
                let _ = std::thread::Builder::new()
                    .name(format!("daw-conn-{n}"))
                    .spawn(move || connection(n as u64 + 1, s, origins, port, page, ctl));
            }
        })?;

    let mut st = State::new(opts.config_dir.clone(), opts.io.clone(), page);
    if let Some(dir) = &opts.project {
        st.open(dir, 48_000)?;
    }
    st.update_page();
    let local = format!("http://127.0.0.1:{port}/");
    println!("Engine listening on ws://{addr}/ws");
    println!("Pairing code: {}  (also shown at {local})", st.code);
    println!("DAW: {UI_URL}");
    if opts.open_page {
        open_in_browser(&local);
    }
    loop {
        if stop.as_ref().is_some_and(|s| s.try_recv().is_ok()) {
            st.close();
            return Ok(());
        }
        let deadline = Instant::now() + Duration::from_millis(20);
        while let Ok(m) = ctl_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            match m {
                Inbound::Open { id, tx } => {
                    st.clients.insert(id, Client { tx, authed: false });
                }
                Inbound::Text { id, text } => st.on_text(id, &text),
                Inbound::Closed { id } => {
                    st.clients.remove(&id);
                }
            }
            if Instant::now() >= deadline {
                break;
            }
        }
        st.tick();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::Project;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    /// A tiny test client speaking the same frames as a browser.
    struct TestClient {
        s: TcpStream,
        buf: Vec<u8>,
        next: u64,
    }

    impl TestClient {
        fn connect(addr: std::net::SocketAddr, origin: &str) -> Result<Self> {
            let mut s = TcpStream::connect(addr)?;
            write!(
                s,
                "GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: {origin}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
                port = addr.port()
            )?;
            let mut buf = Vec::new();
            let mut b = [0u8; 4096];
            s.set_read_timeout(Some(Duration::from_secs(5)))?;
            loop {
                let n = s.read(&mut b)?;
                if n == 0 {
                    bail!("closed");
                }
                buf.extend_from_slice(&b[..n]);
                if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buf[..i]).to_string();
                    if !head.starts_with("HTTP/1.1 101") {
                        bail!("refused: {head}");
                    }
                    buf.drain(..i + 4);
                    break;
                }
            }
            Ok(Self { s, buf, next: 1 })
        }

        fn send(&mut self, cmd: &str, mut args: Value) -> u64 {
            let id = self.next;
            self.next += 1;
            args["id"] = json!(id);
            args["cmd"] = json!(cmd);
            let payload = args.to_string().into_bytes();
            let mask = [9u8, 8, 7, 6];
            let mut f = vec![0x81u8];
            match payload.len() {
                n if n < 126 => f.push(0x80 | n as u8),
                n => {
                    f.push(0x80 | 126);
                    f.extend_from_slice(&(n as u16).to_be_bytes());
                }
            }
            f.extend_from_slice(&mask);
            f.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
            self.s.write_all(&f).unwrap();
            id
        }

        fn read_msg(&mut self) -> Value {
            loop {
                if self.buf.len() >= 2 {
                    let (len, at) = match self.buf[1] & 0x7F {
                        126 if self.buf.len() >= 4 => {
                            (u16::from_be_bytes([self.buf[2], self.buf[3]]) as usize, 4)
                        }
                        127 if self.buf.len() >= 10 => (
                            u64::from_be_bytes(self.buf[2..10].try_into().unwrap()) as usize,
                            10,
                        ),
                        126 | 127 => (usize::MAX, 0),
                        n => (n as usize, 2),
                    };
                    if len != usize::MAX && self.buf.len() >= at + len {
                        let text = String::from_utf8(self.buf[at..at + len].to_vec()).unwrap();
                        self.buf.drain(..at + len);
                        return serde_json::from_str(&text).unwrap();
                    }
                }
                let mut b = [0u8; 65536];
                let n = self.s.read(&mut b).expect("read");
                assert!(n > 0, "server closed");
                self.buf.extend_from_slice(&b[..n]);
            }
        }

        /// Reads until the reply to `id`, keeping the last event of each kind seen.
        fn reply(&mut self, id: u64, events: &mut HashMap<String, Value>) -> Value {
            loop {
                let m = self.read_msg();
                if m.get("id").and_then(Value::as_u64) == Some(id) {
                    return m;
                }
                if let Some(e) = m.get("event").and_then(Value::as_str) {
                    events.insert(e.to_string(), m.clone());
                }
            }
        }

        fn call(&mut self, cmd: &str, args: Value, ev: &mut HashMap<String, Value>) -> Value {
            let id = self.send(cmd, args);
            self.reply(id, ev)
        }

        /// The newest event of a kind matching `pred`: one already seen, or the next to come.
        fn wait_event(
            &mut self,
            ev: &HashMap<String, Value>,
            name: &str,
            pred: impl Fn(&Value) -> bool,
        ) -> Value {
            if let Some(m) = ev.get(name).filter(|m| pred(m)) {
                return m.clone();
            }
            loop {
                let m = self.read_msg();
                if m.get("event").and_then(Value::as_str) == Some(name) && pred(&m) {
                    return m;
                }
            }
        }
    }

    #[test]
    fn pairing_commands_and_events() {
        let root = std::env::temp_dir().join(format!("daw-server-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop_tx, stop_rx) = channel();
        let cfg = root.join("config");
        let opts = ServeOptions {
            port: 0,
            open_page: false,
            allow_origins: DEFAULT_ORIGINS.iter().map(|s| s.to_string()).collect(),
            project: None,
            io: None,
            config_dir: cfg.clone(),
        };
        // The code is printed; tests read it back through a token written by pairing instead:
        // pre-seed a token file so we can authenticate.
        write_json(&cfg.join("tokens.json"), &json!({"tokens": ["t0k3n"]})).unwrap();
        let server = std::thread::spawn(move || serve_on(listener, opts, Some(stop_rx)).unwrap());
        std::thread::sleep(Duration::from_millis(100));

        assert!(
            TestClient::connect(addr, "https://evil.example").is_err(),
            "foreign origin refused"
        );
        let mut c = TestClient::connect(addr, "http://localhost:3000").unwrap();
        let mut ev = HashMap::new();
        let r = c.call("project.recent", json!({}), &mut ev);
        assert_eq!(r["ok"], false, "must hello first");
        let r = c.call("hello", json!({"code": "000000x"}), &mut ev);
        assert_eq!(r["ok"], false);
        let r = c.call("hello", json!({"token": "t0k3n"}), &mut ev);
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["result"]["protocol"], 1);

        let dir = root.join("song");
        let r = c.call(
            "project.new",
            json!({"path": dir, "sample_rate": 48000}),
            &mut ev,
        );
        assert_eq!(r["ok"], true, "{r}");
        let r = c.call("track.add", json!({"name": "Guitar", "input": 0}), &mut ev);
        let track = r["result"]["track_id"].as_u64().unwrap();
        let r = c.call("drums.add", json!({"track_id": track, "bars": 1}), &mut ev);
        let drum = r["result"]["clip_id"].as_u64().unwrap();
        let mut steps = vec![0u8; 16];
        steps[0] = 120;
        let r = c.call(
            "drums.set",
            json!({"clip_id": drum, "lanes": [{"sound": "kick", "steps": steps}]}),
            &mut ev,
        );
        assert_eq!(r["ok"], true, "{r}");
        let r = c.call("fx.add", json!({"track_id": track, "effect": {"type": "eq", "low_db": 0, "mid_db": 3, "mid_hz": 800, "high_db": -2}}), &mut ev);
        assert_eq!(r["ok"], true, "{r}");
        let r = c.call("fx.set", json!({"track_id": track, "index": 0, "effect": {"type": "eq", "low_db": 1, "mid_db": 3, "mid_hz": 800, "high_db": -2, "bypass": true}}), &mut ev);
        assert_eq!(r["ok"], true, "{r}");
        let r = c.call(
            "track.set",
            json!({"track_id": track, "volume_db": -6, "name": "Gtr"}),
            &mut ev,
        );
        assert_eq!(r["ok"], true, "{r}");
        let r = c.call("transport.record", json!({}), &mut ev);
        assert_eq!(r["ok"], false, "no device, no recording");
        let r = c.call("nope", json!({}), &mut ev);
        assert!(r["error"].as_str().unwrap().contains("unknown command"));

        let p = c.wait_event(&ev, "project", |m| {
            m["project"]["tracks"][0]["name"] == "Gtr"
        });
        let t = &p["project"]["tracks"][0];
        assert_eq!(t["volume_db"], -6.0);
        assert_eq!(t["fx"][0]["bypass"], true);
        assert_eq!(t["fx"][0]["low_db"], 1.0);
        assert_eq!(t["drums"][0]["lanes"][0]["steps"][0], 120);

        let media = p["project"]["tracks"][0]["clips"]
            .as_array()
            .map(|v| v.len())
            .unwrap_or(0);
        assert_eq!(media, 0);
        let r = c.call("media.info", json!({"media": "nope.wav"}), &mut ev);
        assert_eq!(r["ok"], false);
        let r = c.call("edit.undo", json!({}), &mut ev);
        assert_eq!(r["result"]["done"], true);
        let r = c.call(
            "render.bounce",
            json!({"path": root.join("mix.wav")}),
            &mut ev,
        );
        assert_eq!(r["ok"], true, "{r}");
        assert!(root.join("mix.wav").exists());
        let r = c.call("project.recent", json!({}), &mut ev);
        assert_eq!(r["result"][0]["path"], json!(dir));

        // Folder listing for the file picker: a file that doesn't exist yet opens its folder.
        let r = c.call(
            "fs.list",
            json!({"path": root.join("nope").join("mix.wav"), "exts": ["wav"]}),
            &mut ev,
        );
        assert_eq!(
            r["result"]["path"],
            json!(std::fs::canonicalize(&root).unwrap()),
            "{r}"
        );
        assert!(
            r["result"]["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["name"] == "mix.wav" && e["dir"] == false),
            "{r}"
        );

        // Drive without an OAuth client: status says so, a push fails as a `drive` event.
        let r = c.call("drive.status", json!({}), &mut ev);
        assert_eq!(r["result"]["client"], false, "{r}");
        assert_eq!(r["result"]["signed_in"], false);
        let r = c.call("drive.push", json!({}), &mut ev);
        assert_eq!(r["result"]["started"], "push", "{r}");
        let d = c.wait_event(&ev, "drive", |_| true);
        assert_eq!(d["ok"], false);
        assert!(
            d["error"].as_str().unwrap().contains("drive-client.json"),
            "{d}"
        );
        assert_eq!(d["status"]["busy"], Value::Null);

        stop_tx.send(()).unwrap();
        server.join().unwrap();
        assert!(Project::load(&dir).unwrap().tracks[0].drums.len() == 1);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
