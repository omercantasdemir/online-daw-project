//! Folder listing for the web UI's file picker: the page can't see this computer's disk, so it
//! asks the engine (over the paired connection, like every other command).

use anyhow::{Context, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};

/// Most entries sent for one folder.
pub const MAX_ENTRIES: usize = 5000;

#[derive(Debug, Serialize, PartialEq)]
pub struct Entry {
    pub name: String,
    pub dir: bool,
    /// Bytes, for files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// A folder with a project.json in it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub project: bool,
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub path: PathBuf,
    pub parent: Option<PathBuf>,
    pub sep: char,
    pub entries: Vec<Entry>,
    /// More entries than `MAX_ENTRIES` (the rest were left out).
    pub truncated: bool,
    pub home: PathBuf,
    /// Places to start from: "/" or the drive letters.
    pub roots: Vec<PathBuf>,
}

pub fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn roots() -> Vec<PathBuf> {
    if cfg!(windows) {
        (b'A'..=b'Z')
            .map(|c| PathBuf::from(format!("{}:\\", c as char)))
            .filter(|p| p.exists())
            .collect()
    } else {
        vec![PathBuf::from("/")]
    }
}

/// The full path without `.` / `..` / links, in the plain form people type (canonicalize gives
/// `\\?\C:\…` on Windows).
pub fn canonical(p: &Path) -> Result<PathBuf> {
    let c = std::fs::canonicalize(p).with_context(|| format!("{}", p.display()))?;
    Ok(PathBuf::from(
        c.to_string_lossy().trim_start_matches(r"\\?\"),
    ))
}

/// Lists `dir` (folders first, then files whose extension is in `exts`, all if empty).
/// Names starting with "." are left out unless `hidden`.
pub fn list(dir: &Path, exts: &[String], hidden: bool) -> Result<Listing> {
    let path = canonical(dir)?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for e in std::fs::read_dir(&path).with_context(|| format!("{}", path.display()))? {
        let Ok(e) = e else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        if !hidden && name.starts_with('.') {
            continue;
        }
        // follows links, so a linked folder opens like a folder
        let Ok(meta) = std::fs::metadata(e.path()) else {
            continue;
        };
        let dir = meta.is_dir();
        if !dir && !exts.is_empty() {
            let ext = Path::new(&name)
                .extension()
                .map(|x| x.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if !exts
                .iter()
                .any(|x| x.trim_start_matches('.').eq_ignore_ascii_case(&ext))
            {
                continue;
            }
        }
        if entries.len() == MAX_ENTRIES {
            truncated = true;
            break;
        }
        let project = dir && e.path().join(crate::project::PROJECT_FILE).is_file();
        entries.push(Entry {
            name,
            dir,
            size: (!dir).then_some(meta.len()),
            project,
        });
    }
    entries.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(Listing {
        parent: path.parent().map(Path::to_path_buf),
        path,
        sep: std::path::MAIN_SEPARATOR,
        entries,
        truncated,
        home: home(),
        roots: roots(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_folders_first_and_filters_by_extension() {
        let d = std::env::temp_dir().join(format!("daw-fs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Songs")).unwrap();
        std::fs::write(d.join("Songs").join("project.json"), b"{}").unwrap();
        std::fs::create_dir_all(d.join(".cache")).unwrap();
        for f in ["b.WAV", "a.wav", "amp.nam", "notes.txt", ".hidden.wav"] {
            std::fs::write(d.join(f), b"x").unwrap();
        }
        let l = list(&d.join("Songs").join(".."), &["wav".into()], false).unwrap();
        assert_eq!(l.path, canonical(&d).unwrap());
        let names: Vec<_> = l.entries.iter().map(|e| (e.name.as_str(), e.dir)).collect();
        assert_eq!(names, [("Songs", true), ("a.wav", false), ("b.WAV", false)]);
        assert_eq!(l.entries[1].size, Some(1));
        assert!(l.entries[0].project && !l.entries[1].project);
        let all = list(&d, &[], true).unwrap();
        assert_eq!(all.entries.len(), 7);
        assert!(list(&d.join("missing"), &[], false).is_err());
        assert!(!l.roots.is_empty());
        std::fs::remove_dir_all(&d).unwrap();
    }
}
