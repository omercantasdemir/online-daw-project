//! Moving a project between the browser's own storage and this computer's disk, over the paired
//! connection. Media is named by its content, so only files the other side doesn't have travel.
//!
//! A small mark in the project folder remembers what was last exchanged. When the copy here has
//! changed since then as well, the browser's version goes to a folder of its own: neither side's
//! work is ever overwritten.

use crate::media::content_name_bytes;
use crate::project::{MEDIA_DIR, PROJECT_FILE, Project, is_safe_media_name};
use anyhow::{Context, Result, anyhow, bail};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const MARK_FILE: &str = ".browser.json";
/// Bytes of a media file per message (base64 makes them a third longer; a message may be 4 MB).
pub const CHUNK: usize = 2 * 1024 * 1024;

/// A project on its way in: its media arrives first, then `finish` writes it.
pub struct Incoming {
    pub dir: PathBuf,
    pub project: Project,
    pub missing: Vec<String>,
    /// The copy here had changed too, so this one goes next to it.
    pub kept_both: bool,
}

fn fingerprint(p: &Project) -> Result<String> {
    Ok(content_name_bytes(&serde_json::to_vec(p)?, "json"))
}

fn read_mark(dir: &Path) -> Option<String> {
    let t = std::fs::read_to_string(dir.join(MARK_FILE)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&t).ok()?;
    Some(v.get("exchanged")?.as_str()?.to_string())
}

/// Remembers that both sides now have this version.
pub fn mark(dir: &Path, p: &Project) -> Result<()> {
    let v = serde_json::json!({"exchanged": fingerprint(p)?});
    std::fs::write(dir.join(MARK_FILE), v.to_string())?;
    Ok(())
}

/// A folder name for a project's name (no separators or characters Windows refuses).
fn folder_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .take(80)
        .collect();
    let s = s.trim().trim_matches('.').trim().to_string();
    if s.is_empty() { "Song".into() } else { s }
}

/// `base/name`, or `base/name 2`, … : the first that doesn't exist.
fn free_dir(base: &Path, name: &str) -> PathBuf {
    let name = folder_name(name);
    let first = base.join(&name);
    if !first.exists() {
        return first;
    }
    (2..)
        .map(|n| base.join(format!("{name} {n}")))
        .find(|p| !p.exists())
        .expect("a free name")
}

impl Incoming {
    /// `link`: where this project went last time (used when it's still a project folder);
    /// otherwise a new folder under `base`.
    pub fn begin(project: Project, link: Option<&Path>, base: &Path) -> Result<Self> {
        project.validate()?;
        if let Some(bad) = project
            .media_names()
            .into_iter()
            .find(|n| !is_safe_media_name(n))
        {
            bail!("bad media name in project: {bad}");
        }
        let (mut dir, mut kept_both, mut have) = (None, false, None);
        if let Some(l) = link.filter(|l| l.join(PROJECT_FILE).exists()) {
            let here = fingerprint(&Project::load(l)?)?;
            if here == fingerprint(&project)? || read_mark(l).as_deref() == Some(&here) {
                dir = Some(l.to_path_buf());
            } else {
                kept_both = true;
                have = Some(l.join(MEDIA_DIR)); // its files can be copied instead of sent
                dir = l
                    .parent()
                    .map(|p| free_dir(p, &format!("{} (browser)", project.name)));
            }
        }
        let dir = dir.unwrap_or_else(|| free_dir(base, &project.name));
        let media = dir.join(MEDIA_DIR);
        std::fs::create_dir_all(&media).with_context(|| format!("creating {}", media.display()))?;
        let mut missing = Vec::new();
        for n in project.media_names() {
            let to = media.join(&n);
            if to.exists() {
                continue;
            }
            match have.as_ref().map(|h| h.join(&n)).filter(|f| f.exists()) {
                Some(from) => {
                    std::fs::copy(from, &to)?;
                }
                None => missing.push(n),
            }
        }
        Ok(Self {
            dir,
            project,
            missing,
            kept_both,
        })
    }

    /// The next piece of a media file, in order. With the last one the content is checked
    /// against the name.
    pub fn media(&mut self, name: &str, offset: u64, data: &[u8], last: bool) -> Result<()> {
        if !self.missing.iter().any(|m| m == name) {
            bail!("{name} isn't expected");
        }
        let to = self.dir.join(MEDIA_DIR).join(name);
        let part = self.dir.join(MEDIA_DIR).join(format!("{name}.part"));
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(offset == 0)
            .open(&part)?;
        if f.metadata()?.len() != offset {
            bail!("{name}: a piece is missing before byte {offset}");
        }
        f.seek(SeekFrom::End(0))?;
        f.write_all(data)?;
        drop(f);
        if last {
            let bytes = std::fs::read(&part)?;
            let ext = name.rsplit_once('.').map(|x| x.1).unwrap_or("wav");
            if content_name_bytes(&bytes, ext) != name {
                let _ = std::fs::remove_file(&part);
                bail!("{name} arrived damaged");
            }
            std::fs::rename(&part, &to)?;
            self.missing.retain(|m| m != name);
        }
        Ok(())
    }

    /// Writes the project once all media is here. Returns its folder.
    pub fn finish(self) -> Result<PathBuf> {
        if !self.missing.is_empty() {
            bail!("still waiting for {}", self.missing.join(", "));
        }
        self.project.save(&self.dir)?;
        mark(&self.dir, &self.project)?;
        Ok(self.dir)
    }
}

/// One piece of a project's media file, and the file's whole size.
pub fn read_piece(dir: &Path, media: &str, offset: u64) -> Result<(Vec<u8>, u64)> {
    if !is_safe_media_name(media) {
        bail!("bad media name: {media}");
    }
    let mut f = std::fs::File::open(dir.join(MEDIA_DIR).join(media))
        .map_err(|e| anyhow!("{media}: {e}"))?;
    let size = f.metadata()?.len();
    f.seek(SeekFrom::Start(offset))?;
    let mut buf = Vec::with_capacity(CHUNK.min(size.saturating_sub(offset) as usize));
    f.take(CHUNK as u64).read_to_end(&mut buf)?;
    Ok((buf, size))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::AudioBuffer;
    use crate::project::Clip;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("daw-transfer-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn song() -> (Project, String, Vec<u8>) {
        let mut b = AudioBuffer::new(48_000, 1, 1000);
        b.channels[0].iter_mut().for_each(|v| *v = 0.25);
        let wav = b.wav_bytes().unwrap();
        let name = content_name_bytes(&wav, "wav");
        let mut p = Project::new("My: song", 48_000);
        let t = p.add_track("Guitar", None);
        let id = p.alloc_id();
        p.track_mut(t).unwrap().clips.push(Clip {
            id,
            media: name.clone(),
            start: 0,
            offset: 0,
            length: 1000,
            gain_db: 0.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
            ..Default::default()
        });
        (p, name, wav)
    }

    #[test]
    fn arrives_in_pieces_and_goes_back_to_the_same_folder() {
        let base = tmp("pieces");
        let (p, name, wav) = song();
        let mut i = Incoming::begin(p.clone(), None, &base).unwrap();
        assert_eq!(i.dir, base.join("My- song"));
        assert_eq!(i.missing, vec![name.clone()]);
        assert!(i.media("other.wav", 0, &wav, true).is_err());
        assert!(i.media(&name, 5, &wav, true).is_err(), "out of order");
        i.media(&name, 0, &wav[..100], false).unwrap();
        i.media(&name, 100, &wav[100..], true).unwrap();
        let dir = i.finish().unwrap();
        assert_eq!(Project::load(&dir).unwrap().tracks.len(), 1);
        let (back, size) = read_piece(&dir, &name, 0).unwrap();
        assert_eq!((back, size), (wav.clone(), wav.len() as u64));
        assert!(read_piece(&dir, "../x", 0).is_err());

        // edited in the browser only: same folder, nothing to send
        let mut p2 = p.clone();
        p2.tempo_bpm = 90.0;
        let i = Incoming::begin(p2, Some(&dir), &base).unwrap();
        assert_eq!((&i.dir, i.kept_both, i.missing.len()), (&dir, false, 0));
        i.finish().unwrap();
        assert_eq!(Project::load(&dir).unwrap().tempo_bpm, 90.0);
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn keeps_both_when_both_changed() {
        let base = tmp("both");
        let (p, name, wav) = song();
        let mut i = Incoming::begin(p.clone(), None, &base).unwrap();
        i.media(&name, 0, &wav, true).unwrap();
        let dir = i.finish().unwrap();
        let mut here = p.clone();
        here.tempo_bpm = 70.0;
        here.save(&dir).unwrap();
        let mut there = p.clone();
        there.tempo_bpm = 200.0;
        let i = Incoming::begin(there, Some(&dir), &base).unwrap();
        assert!(i.kept_both && i.dir != dir && i.missing.is_empty());
        let new = i.finish().unwrap();
        assert_eq!(Project::load(&dir).unwrap().tempo_bpm, 70.0);
        assert_eq!(Project::load(&new).unwrap().tempo_bpm, 200.0);
        assert!(new.join(MEDIA_DIR).join(&name).exists());
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn damaged_media_is_refused() {
        let base = tmp("damaged");
        let (p, name, mut wav) = song();
        let mut i = Incoming::begin(p, None, &base).unwrap();
        *wav.last_mut().unwrap() ^= 1;
        assert!(i.media(&name, 0, &wav, true).is_err());
        assert!(i.finish().is_err());
        let _ = std::fs::remove_dir_all(base);
    }
}
