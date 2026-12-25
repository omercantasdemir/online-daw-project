//! Google Drive sync: a project folder per project under "DAW Projects" in your Drive.
//!
//! - Sign-in: OAuth for installed apps (browser + loopback redirect, PKCE), scope `drive.file`
//!   (the engine only ever sees files it created). The refresh token stays in the config dir.
//! - Push: media files are named by content, so each is uploaded once; `project.json` is
//!   updated in place, so Drive's own revision history keeps every saved version.
//! - Pull: downloads `project.json` and whatever media is missing locally.
//
// QUESTION: this needs an OAuth client of your own: in Google Cloud, create a project, enable the
// Drive API, create an OAuth client of type "Desktop app", and save its id and secret as
// `drive-client.json` ({"client_id": "…", "client_secret": "…"}) in the engine's config folder
// (`daw-engine drive status` prints where). Not tested against Google yet: only against the local
// stand-in in the tests below.

use crate::project::{MEDIA_DIR, PROJECT_FILE, Project, is_safe_media_name};
use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
pub const ROOT_FOLDER: &str = "DAW Projects";
const FOLDER: &str = "application/vnd.google-apps.folder";
const LINK_FILE: &str = ".drive.json";
/// Why a push stopped (the web UI recognises the start of it and offers both ways out).
pub const CHANGED_ON_DRIVE: &str =
    "changed on Drive: this project was saved there from somewhere else since your last sync";

/// The project was pushed or pulled before and has been saved again since.
pub fn needs_backup(dir: &Path) -> bool {
    let when = |f: &str| {
        std::fs::metadata(dir.join(f))
            .and_then(|m| m.modified())
            .ok()
    };
    match (when(PROJECT_FILE), when(LINK_FILE)) {
        (Some(p), Some(l)) => p > l,
        _ => false,
    }
}

/// Where the Google endpoints are (replaced by a local stand-in in tests).
#[derive(Debug, Clone)]
pub struct Endpoints {
    pub auth: String,
    pub token: String,
    pub api: String,
    pub upload: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            auth: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token: "https://oauth2.googleapis.com/token".into(),
            api: "https://www.googleapis.com/drive/v3".into(),
            upload: "https://www.googleapis.com/upload/drive/v3".into(),
        }
    }
}

// ---------------------------------------------------------------- small crypto for PKCE

/// SHA-256 (FIPS 180-4).
pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64) * 8;
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for block in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (wi, c) in w.iter_mut().zip(block.chunks_exact(4)) {
            *wi = u32::from_be_bytes(c.try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for (k, wi) in K.iter().zip(w) {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(*k)
                .wrapping_add(wi);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

pub fn base64url(data: &[u8]) -> String {
    crate::ws::base64(data)
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_")
}

fn url_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------------------------------------------------------------- client

#[derive(Debug, Clone)]
pub struct ClientSecret {
    pub client_id: String,
    pub client_secret: String,
}

pub struct Drive {
    cfg_dir: PathBuf,
    ep: Endpoints,
    agent: ureq::Agent,
    access: Option<(String, Instant)>,
}

// `ring` has no post-quantum key exchange (hence the deprecation), but it builds with just a C
// compiler everywhere; the default aws-lc provider needs CMake + NASM on Windows.
#[allow(deprecated)]
fn agent() -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build();
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(600)))
        .tls_config(tls)
        .build()
        .into()
}

fn check(
    mut r: ureq::http::Response<ureq::Body>,
    what: &str,
) -> Result<ureq::http::Response<ureq::Body>> {
    if r.status().is_success() {
        return Ok(r);
    }
    let body = r.body_mut().read_to_string().unwrap_or_default();
    bail!(
        "Drive {what}: HTTP {} {}",
        r.status().as_u16(),
        body.chars().take(300).collect::<String>()
    )
}

impl Drive {
    pub fn new(cfg_dir: &Path, ep: Endpoints) -> Self {
        Self {
            cfg_dir: cfg_dir.to_path_buf(),
            ep,
            agent: agent(),
            access: None,
        }
    }

    pub fn client(&self) -> Result<ClientSecret> {
        let p = self.cfg_dir.join("drive-client.json");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&p).with_context(|| {
            format!(
                "no Google OAuth client: save drive-client.json in {}",
                self.cfg_dir.display()
            )
        })?)?;
        // Google's download has the fields under "installed"; accept both shapes.
        let v = v.get("installed").unwrap_or(&v);
        let s = |k: &str| {
            v.get(k)
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| anyhow!("drive-client.json needs `{k}`"))
        };
        Ok(ClientSecret {
            client_id: s("client_id")?,
            client_secret: s("client_secret")?,
        })
    }

    fn token_path(&self) -> PathBuf {
        self.cfg_dir.join("drive-token.json")
    }

    pub fn signed_in(&self) -> bool {
        self.token_path().exists()
    }

    pub fn sign_out(&self) -> Result<()> {
        if self.signed_in() {
            std::fs::remove_file(self.token_path())?;
        }
        Ok(())
    }

    /// The sign-in page address and what's needed to finish it.
    pub fn begin_login(&self, port: u16) -> Result<(String, String, String)> {
        let c = self.client()?;
        let verifier = (0..4)
            .map(|_| format!("{:016x}", crate::server::random_u64()))
            .collect::<String>();
        let challenge = base64url(&sha256(verifier.as_bytes()));
        let state = format!("{:016x}", crate::server::random_u64());
        let redirect = format!("http://127.0.0.1:{port}");
        let url = format!(
            "{}?client_id={}&redirect_uri={}&response_type=code&scope={}&code_challenge={}&code_challenge_method=S256&access_type=offline&prompt=consent&state={}",
            self.ep.auth,
            url_encode(&c.client_id),
            url_encode(&redirect),
            url_encode(SCOPE),
            challenge,
            state
        );
        Ok((url, verifier, state))
    }

    /// Full sign-in: opens the browser, waits (up to 5 min) for Google to send it back.
    pub fn login(&mut self, open: impl Fn(&str)) -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let (url, verifier, state) = self.begin_login(port)?;
        open(&url);
        listener.set_nonblocking(true)?;
        let deadline = Instant::now() + Duration::from_secs(300);
        let code = loop {
            match listener.accept() {
                Ok((mut s, _)) => {
                    s.set_nonblocking(false)?;
                    s.set_read_timeout(Some(Duration::from_secs(5)))?;
                    let mut buf = [0u8; 8192];
                    let n = s.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let target = req.split_whitespace().nth(1).unwrap_or("");
                    let query = target.split_once('?').map(|x| x.1).unwrap_or("");
                    let get = |k: &str| {
                        query.split('&').find_map(|kv| {
                            kv.split_once('=')
                                .filter(|(a, _)| *a == k)
                                .map(|(_, v)| url_decode(v))
                        })
                    };
                    let (msg, result) = match (get("code"), get("state"), get("error")) {
                        (_, _, Some(e)) => (
                            "Sign-in was cancelled. You can close this tab.",
                            Some(Err(anyhow!("Google said: {e}"))),
                        ),
                        (Some(c), Some(st), _) if st == state => {
                            ("Signed in. You can close this tab.", Some(Ok(c)))
                        }
                        (Some(_), _, _) => (
                            "Something went wrong (state mismatch). Try again.",
                            Some(Err(anyhow!("state mismatch"))),
                        ),
                        _ => ("", None), // favicon or other noise
                    };
                    let body = format!(
                        "<!doctype html><meta charset=utf-8><body style=\"font-family:system-ui;background:#15171c;color:#e8ecf1;display:grid;place-items:center;height:90vh\"><p>{msg}</p>"
                    );
                    let _ = write!(
                        s,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    if let Some(r) = result {
                        break r?;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() > deadline {
                        bail!("sign-in timed out");
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => return Err(e.into()),
            }
        };
        self.finish_login(&code, &verifier, port)
    }

    pub fn finish_login(&mut self, code: &str, verifier: &str, port: u16) -> Result<()> {
        let c = self.client()?;
        let redirect = format!("http://127.0.0.1:{port}");
        let r = self.agent.post(&self.ep.token).send_form([
            ("code", code),
            ("client_id", c.client_id.as_str()),
            ("client_secret", c.client_secret.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier),
        ])?;
        let v: Value = check(r, "sign-in")?.body_mut().read_json()?;
        let refresh = v
            .get("refresh_token")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Google sent no refresh token"))?;
        std::fs::create_dir_all(&self.cfg_dir)?;
        std::fs::write(
            self.token_path(),
            json!({"refresh_token": refresh}).to_string(),
        )?;
        if let Some(a) = v.get("access_token").and_then(Value::as_str) {
            let ttl = v.get("expires_in").and_then(Value::as_u64).unwrap_or(3000);
            self.access = Some((
                a.to_string(),
                Instant::now() + Duration::from_secs(ttl.saturating_sub(60)),
            ));
        }
        Ok(())
    }

    fn token(&mut self) -> Result<String> {
        if let Some((t, until)) = &self.access {
            if Instant::now() < *until {
                return Ok(t.clone());
            }
        }
        let c = self.client()?;
        let saved: Value = serde_json::from_str(
            &std::fs::read_to_string(self.token_path()).context("not signed in to Google Drive")?,
        )?;
        let refresh = saved
            .get("refresh_token")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("not signed in to Google Drive"))?;
        let r = self.agent.post(&self.ep.token).send_form([
            ("client_id", c.client_id.as_str()),
            ("client_secret", c.client_secret.as_str()),
            ("refresh_token", refresh),
            ("grant_type", "refresh_token"),
        ])?;
        let v: Value = check(r, "token")?.body_mut().read_json()?;
        let t = v
            .get("access_token")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("no access token"))?
            .to_string();
        let ttl = v.get("expires_in").and_then(Value::as_u64).unwrap_or(3000);
        self.access = Some((
            t.clone(),
            Instant::now() + Duration::from_secs(ttl.saturating_sub(60)),
        ));
        Ok(t)
    }

    fn auth(&mut self) -> Result<String> {
        Ok(format!("Bearer {}", self.token()?))
    }

    /// Files (or folders) named `name` (any name if None) directly inside `parent`.
    fn children(
        &mut self,
        parent: &str,
        name: Option<&str>,
        folders: Option<bool>,
    ) -> Result<Vec<(String, String)>> {
        let mut q = format!(
            "'{}' in parents and trashed = false",
            parent.replace('\'', "\\'")
        );
        if let Some(n) = name {
            q.push_str(&format!(
                " and name = '{}'",
                n.replace('\\', "\\\\").replace('\'', "\\'")
            ));
        }
        match folders {
            Some(true) => q.push_str(&format!(" and mimeType = '{FOLDER}'")),
            Some(false) => q.push_str(&format!(" and mimeType != '{FOLDER}'")),
            None => {}
        }
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let auth = self.auth()?;
            let mut req = self
                .agent
                .get(format!("{}/files", self.ep.api))
                .header("Authorization", &auth)
                .query("q", &q)
                .query("fields", "nextPageToken,files(id,name)")
                .query("pageSize", "1000")
                .query("spaces", "drive");
            if let Some(p) = &page {
                req = req.query("pageToken", p);
            }
            let v: Value = check(req.call()?, "list")?.body_mut().read_json()?;
            for f in v
                .get("files")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let (Some(id), Some(n)) = (
                    f.get("id").and_then(Value::as_str),
                    f.get("name").and_then(Value::as_str),
                ) {
                    out.push((id.to_string(), n.to_string()));
                }
            }
            match v.get("nextPageToken").and_then(Value::as_str) {
                Some(t) => page = Some(t.to_string()),
                None => return Ok(out),
            }
        }
    }

    fn folder(&mut self, parent: &str, name: &str) -> Result<String> {
        if let Some((id, _)) = self
            .children(parent, Some(name), Some(true))?
            .into_iter()
            .next()
        {
            return Ok(id);
        }
        let auth = self.auth()?;
        let r = self
            .agent
            .post(format!("{}/files", self.ep.api))
            .header("Authorization", &auth)
            .query("fields", "id")
            .send_json(json!({"name": name, "mimeType": FOLDER, "parents": [parent]}))?;
        let v: Value = check(r, "create folder")?.body_mut().read_json()?;
        v.get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no folder id"))
    }

    /// Resumable upload: new file in `parent`, or new content (a new revision) for `file_id`.
    fn upload(
        &mut self,
        parent: &str,
        file_id: Option<&str>,
        name: &str,
        mime: &str,
        data: &[u8],
    ) -> Result<String> {
        let auth = self.auth()?;
        let start = match file_id {
            None => self
                .agent
                .post(format!("{}/files", self.ep.upload))
                .header("Authorization", &auth)
                .header("X-Upload-Content-Type", mime)
                .query("uploadType", "resumable")
                .send_json(json!({"name": name, "parents": [parent]}))?,
            Some(id) => self
                .agent
                .patch(format!("{}/files/{id}", self.ep.upload))
                .header("Authorization", &auth)
                .header("X-Upload-Content-Type", mime)
                .query("uploadType", "resumable")
                .send_json(json!({}))?,
        };
        let start = check(start, "start upload")?;
        let session = start
            .headers()
            .get("location")
            .and_then(|h| h.to_str().ok())
            .ok_or_else(|| anyhow!("Drive gave no upload address"))?
            .to_string();
        let r = self
            .agent
            .put(&session)
            .header("Content-Type", mime)
            .send(data)?;
        let v: Value = check(r, "upload")?.body_mut().read_json()?;
        v.get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no file id"))
    }

    fn download(&mut self, id: &str) -> Result<Vec<u8>> {
        let auth = self.auth()?;
        let r = self
            .agent
            .get(format!("{}/files/{id}", self.ep.api))
            .header("Authorization", &auth)
            .query("alt", "media")
            .call()?;
        Ok(check(r, "download")?
            .body_mut()
            .with_config()
            .limit(u64::MAX)
            .read_to_vec()?)
    }

    fn root(&mut self) -> Result<String> {
        self.folder("root", ROOT_FOLDER)
    }

    /// Drive's checksum of a file's current content (None when it's gone).
    fn checksum(&mut self, id: &str) -> Result<Option<String>> {
        let auth = self.auth()?;
        let r = self
            .agent
            .get(format!("{}/files/{id}", self.ep.api))
            .header("Authorization", &auth)
            .query("fields", "md5Checksum,trashed")
            .call()?;
        if r.status().as_u16() == 404 {
            return Ok(None);
        }
        let v: Value = check(r, "file details")?.body_mut().read_json()?;
        if v.get("trashed").and_then(Value::as_bool) == Some(true) {
            return Ok(None);
        }
        Ok(v.get("md5Checksum")
            .and_then(Value::as_str)
            .map(str::to_string))
    }

    /// Uploads a project. Returns (media files uploaded, media files already there).
    /// Refuses when the copy on Drive was changed elsewhere since the last push or pull, unless
    /// `replace` (Drive's version history keeps the other one either way).
    pub fn push(&mut self, dir: &Path, replace: bool) -> Result<(usize, usize)> {
        let p = Project::load(dir)?;
        let root = self.root()?;
        let link: Value = std::fs::read_to_string(dir.join(LINK_FILE))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or(json!({}));
        let folder = match link.get("folder").and_then(Value::as_str) {
            Some(f) => f.to_string(),
            None => self.folder(&root, &p.name)?,
        };
        let known = |k: &str| link.get(k).and_then(Value::as_str);
        if let (Some(id), Some(md5), false) = (known("project_file"), known("md5"), replace) {
            if self.checksum(id)?.is_some_and(|now| now != md5) {
                bail!("{CHANGED_ON_DRIVE}");
            }
        }
        let media_folder = self.folder(&folder, MEDIA_DIR)?;
        let have: std::collections::HashSet<String> = self
            .children(&media_folder, None, Some(false))?
            .into_iter()
            .map(|(_, n)| n)
            .collect();
        let (mut up, mut skip) = (0, 0);
        for name in p.media_names() {
            if have.contains(&name) {
                skip += 1;
                continue;
            }
            let data = std::fs::read(dir.join(MEDIA_DIR).join(&name))
                .with_context(|| format!("reading {name}"))?;
            let mime = if name.ends_with(".wav") {
                "audio/wav"
            } else {
                "application/json"
            };
            self.upload(&media_folder, None, &name, mime, &data)?;
            up += 1;
        }
        let existing = self
            .children(&folder, Some(PROJECT_FILE), Some(false))?
            .into_iter()
            .next()
            .map(|(id, _)| id);
        let text = std::fs::read(dir.join(PROJECT_FILE))?;
        let id = self.upload(
            &folder,
            existing.as_deref(),
            PROJECT_FILE,
            "application/json",
            &text,
        )?;
        let md5 = self.checksum(&id)?;
        std::fs::write(
            dir.join(LINK_FILE),
            json!({"folder": folder, "project_file": id, "md5": md5}).to_string(),
        )?;
        Ok((up, skip))
    }

    /// Projects in "DAW Projects": (folder id, name).
    pub fn list(&mut self) -> Result<Vec<(String, String)>> {
        let root = self.root()?;
        self.children(&root, None, Some(true))
    }

    /// Downloads a project folder into `dest` (creating it; existing media files are kept).
    /// Returns how many media files were downloaded.
    pub fn pull(&mut self, folder: &str, dest: &Path) -> Result<usize> {
        let pf = self
            .children(folder, Some(PROJECT_FILE), Some(false))?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("no project.json in that folder"))?;
        let text = self.download(&pf.0)?;
        let p: Project = serde_json::from_slice(&text).context("project.json on Drive")?;
        p.validate()?;
        std::fs::create_dir_all(dest.join(MEDIA_DIR))?;
        let media_folder = self.folder(folder, MEDIA_DIR)?;
        let remote: std::collections::HashMap<String, String> = self
            .children(&media_folder, None, Some(false))?
            .into_iter()
            .map(|(id, n)| (n, id))
            .collect();
        let mut got = 0;
        for name in p.media_names() {
            if !is_safe_media_name(&name) {
                bail!("bad media name in project: {name}");
            }
            let local = dest.join(MEDIA_DIR).join(&name);
            if local.exists() {
                continue;
            }
            let id = remote
                .get(&name)
                .ok_or_else(|| anyhow!("{name} is missing on Drive"))?;
            let data = self.download(id)?;
            let tmp = local.with_extension("part");
            std::fs::write(&tmp, data)?;
            std::fs::rename(&tmp, &local)?;
            got += 1;
        }
        let tmp = dest.join(format!("{PROJECT_FILE}.tmp"));
        std::fs::write(&tmp, &text)?;
        std::fs::rename(&tmp, dest.join(PROJECT_FILE))?;
        let md5 = self.checksum(&pf.0)?;
        std::fs::write(
            dest.join(LINK_FILE),
            json!({"folder": folder, "project_file": pf.0, "md5": md5}).to_string(),
        )?;
        Ok(got)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[test]
    fn sha256_and_pkce() {
        let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // RFC 7636 appendix B
        assert_eq!(
            base64url(&sha256(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(url_decode("a%2Fb+c%3D"), "a/b c=");
        assert_eq!(url_encode("a b/c"), "a%20b%2Fc");
    }

    /// A small stand-in for Drive's REST API: enough of files.list / create / resumable upload /
    /// download / token to exercise push and pull.
    #[derive(Default)]
    struct Fake {
        files: HashMap<String, (String, String, bool, Vec<u8>, u32)>, // id → (name, parent, folder, data, revisions)
        next: u32,
        sessions: HashMap<String, (Option<String>, String, String)>, // session → (file id to update, name, parent)
    }

    fn serve_fake(fake: Arc<Mutex<Fake>>) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let b2 = base.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { continue };
                let fake = fake.clone();
                let base = b2.clone();
                std::thread::spawn(move || {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 65536];
                    let (head, mut body) = loop {
                        let n = s.read(&mut chunk).unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break (
                                String::from_utf8_lossy(&buf[..i]).to_string(),
                                buf[i + 4..].to_vec(),
                            );
                        }
                    };
                    let len = head
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    while body.len() < len {
                        let n = s.read(&mut chunk).unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        body.extend_from_slice(&chunk[..n]);
                    }
                    let first = head.lines().next().unwrap_or("").to_string();
                    let mut parts = first.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let target = parts.next().unwrap_or("").to_string();
                    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
                    let q: HashMap<String, String> = query
                        .split('&')
                        .filter_map(|kv| kv.split_once('='))
                        .map(|(k, v)| (k.to_string(), url_decode(v)))
                        .collect();
                    let mut f = fake.lock().unwrap();
                    let mut extra = String::new();
                    let (status, out): (u16, Value) = match (method.as_str(), path) {
                        ("POST", "/token") => (
                            200,
                            json!({"access_token": "at", "expires_in": 3600, "refresh_token": "rt"}),
                        ),
                        ("GET", "/api/files") => {
                            let qs = q.get("q").cloned().unwrap_or_default();
                            let parent = qs.split('\'').nth(1).unwrap_or("").to_string();
                            let name = qs
                                .split("name = '")
                                .nth(1)
                                .map(|r| r.split('\'').next().unwrap_or("").to_string());
                            let folders = if qs.contains("mimeType = ") {
                                Some(true)
                            } else if qs.contains("mimeType != ") {
                                Some(false)
                            } else {
                                None
                            };
                            let files: Vec<Value> = f
                                .files
                                .iter()
                                .filter(|(_, (n, p, isf, _, _))| {
                                    *p == parent
                                        && name.as_ref().is_none_or(|x| x == n)
                                        && folders.is_none_or(|w| w == *isf)
                                })
                                .map(|(id, (n, _, _, _, _))| json!({"id": id, "name": n}))
                                .collect();
                            (200, json!({"files": files}))
                        }
                        ("POST", "/api/files") => {
                            let v: Value = serde_json::from_slice(&body).unwrap();
                            f.next += 1;
                            let id = format!("f{}", f.next);
                            let parent = v["parents"][0].as_str().unwrap().to_string();
                            f.files.insert(
                                id.clone(),
                                (
                                    v["name"].as_str().unwrap().to_string(),
                                    parent,
                                    true,
                                    vec![],
                                    1,
                                ),
                            );
                            (200, json!({"id": id}))
                        }
                        ("POST", "/upload/files") | ("PATCH", _)
                            if q.get("uploadType").map(String::as_str) == Some("resumable") =>
                        {
                            let v: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                            f.next += 1;
                            let sid = format!("s{}", f.next);
                            let target = path.strip_prefix("/upload/files/").map(str::to_string);
                            f.sessions.insert(
                                sid.clone(),
                                (
                                    target,
                                    v["name"].as_str().unwrap_or("").to_string(),
                                    v["parents"][0].as_str().unwrap_or("").to_string(),
                                ),
                            );
                            extra = format!("Location: {base}/session/{sid}\r\n");
                            (200, json!({}))
                        }
                        ("PUT", p) if p.starts_with("/session/") => {
                            let sid = p.trim_start_matches("/session/");
                            let (target, name, parent) = f.sessions.remove(sid).unwrap();
                            let id = match target {
                                Some(id) => {
                                    let e = f.files.get_mut(&id).unwrap();
                                    e.3 = body.clone();
                                    e.4 += 1;
                                    id
                                }
                                None => {
                                    f.next += 1;
                                    let id = format!("f{}", f.next);
                                    f.files
                                        .insert(id.clone(), (name, parent, false, body.clone(), 1));
                                    id
                                }
                            };
                            (200, json!({"id": id}))
                        }
                        ("GET", p) if p.starts_with("/api/files/") => {
                            let id = p.trim_start_matches("/api/files/");
                            let mut data = f.files.get(id).map(|e| e.3.clone()).unwrap_or_default();
                            if q.contains_key("fields") {
                                let sum = crate::media::content_name_bytes(&data, "x");
                                data = json!({"md5Checksum": sum}).to_string().into_bytes();
                            }
                            let _ = write!(
                                s,
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                data.len()
                            );
                            let _ = s.write_all(&data);
                            return;
                        }
                        _ => (404, json!({"error": format!("{method} {path}")})),
                    };
                    let text = out.to_string();
                    let _ = write!(
                        s,
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{text}",
                        text.len()
                    );
                });
            }
        });
        base
    }

    #[test]
    fn push_twice_then_pull() {
        let fake = Arc::new(Mutex::new(Fake::default()));
        // the root folder the API calls "root"
        let base = serve_fake(fake.clone());
        let ep = Endpoints {
            auth: format!("{base}/auth"),
            token: format!("{base}/token"),
            api: format!("{base}/api"),
            upload: format!("{base}/upload"),
        };
        let tmp = std::env::temp_dir().join(format!("daw-drive-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let cfg = tmp.join("cfg");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::write(
            cfg.join("drive-client.json"),
            r#"{"installed":{"client_id":"cid","client_secret":"sec"}}"#,
        )
        .unwrap();

        let mut d = Drive::new(&cfg, ep.clone());
        let (url, _, _) = d.begin_login(5555).unwrap();
        assert!(
            url.contains("code_challenge_method=S256")
                && url.contains("client_id=cid")
                && url.contains("drive.file")
        );
        d.finish_login("code", "verifier", 5555).unwrap();
        assert!(d.signed_in());

        // A project with one take.
        let song = tmp.join("song");
        let mut p = Project::new("Song", 48_000);
        let t = p.add_track("G", None);
        let id = p.alloc_id();
        std::fs::create_dir_all(song.join(MEDIA_DIR)).unwrap();
        std::fs::write(song.join(MEDIA_DIR).join("abc.wav"), b"RIFFfake").unwrap();
        p.track_mut(t).unwrap().clips.push(crate::project::Clip {
            id,
            media: "abc.wav".into(),
            start: 0,
            offset: 0,
            length: 10,
            gain_db: 0.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
            ..Default::default()
        });
        p.save(&song).unwrap();

        assert_eq!(d.push(&song, false).unwrap(), (1, 0));
        p.name = "Song".into();
        p.tempo_bpm = 99.0;
        p.save(&song).unwrap();
        assert_eq!(d.push(&song, false).unwrap(), (0, 1), "media goes up once");
        {
            let f = fake.lock().unwrap();
            let pj = f.files.values().find(|e| e.0 == PROJECT_FILE).unwrap();
            assert_eq!(pj.4, 2, "project.json updated in place: a new revision");
            assert_eq!(f.files.values().filter(|e| e.0 == "Song").count(), 1);
        }

        let list = d.list().unwrap();
        assert_eq!(list.len(), 1);
        let dest = tmp.join("copy");
        assert_eq!(d.pull(&list[0].0, &dest).unwrap(), 1);
        assert_eq!(Project::load(&dest).unwrap().tempo_bpm, 99.0);
        assert_eq!(
            std::fs::read(dest.join(MEDIA_DIR).join("abc.wav")).unwrap(),
            b"RIFFfake"
        );

        // Saved from the other copy meanwhile: this one doesn't push over it by itself.
        assert!(!needs_backup(&dest));
        let mut q = Project::load(&dest).unwrap();
        q.tempo_bpm = 60.0;
        q.save(&dest).unwrap();
        d.push(&dest, false).unwrap();
        let e = d.push(&song, false).unwrap_err().to_string();
        assert!(e.starts_with("changed on Drive"), "{e}");
        d.push(&song, true).unwrap();
        d.push(&song, false).unwrap();
        d.sign_out().unwrap();
        assert!(!d.signed_in());
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
