//! Saved tones: an effect chain with a name, kept outside the projects so every song can use it.
//!
//! ```text
//! <config>/presets/<id>.json     {"name": "AJFA", "fx": [...]}
//! <config>/presets/media/        the amp models and cab IRs they use
//! ```

use crate::project::{Effect, Fx};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Preset {
    pub name: String,
    pub fx: Vec<Fx>,
}

pub struct Presets {
    dir: PathBuf,
}

fn media_of(e: &Effect) -> Option<&String> {
    match e {
        Effect::Cab { media, .. } | Effect::Nam { media, .. } => Some(media),
        _ => None,
    }
}

impl Presets {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            dir: config_dir.join("presets"),
        }
    }

    fn file(&self, id: &str) -> Result<PathBuf> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            bail!("bad preset id");
        }
        Ok(self.dir.join(format!("{id}.json")))
    }

    fn read(&self, id: &str) -> Result<Preset> {
        let text = std::fs::read_to_string(self.file(id)?).context("no such preset")?;
        Ok(serde_json::from_str(&text)?)
    }

    fn all(&self) -> Vec<(String, Preset)> {
        let mut v: Vec<_> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let id = name.strip_suffix(".json")?.to_string();
                let p = self.read(&id).ok()?;
                Some((id, p))
            })
            .collect();
        v.sort_by_key(|(_, p)| p.name.to_lowercase());
        v
    }

    /// `[{id, name, fx}]`, by name.
    pub fn list(&self) -> Value {
        self.all()
            .into_iter()
            .map(|(id, p)| json!({"id": id, "name": p.name, "fx": p.fx}))
            .collect()
    }

    /// Saves a chain with copies of its files. The same name replaces the preset that had it.
    pub fn save(&self, name: &str, fx: &[Fx], project_media: &Path) -> Result<String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 {
            bail!("give the preset a name (up to 80 letters)");
        }
        if fx.is_empty() {
            bail!("this track has no effects to save");
        }
        let media = self.dir.join("media");
        std::fs::create_dir_all(&media)?;
        for m in fx.iter().filter_map(|f| media_of(&f.effect)) {
            let to = media.join(m);
            if !to.exists() {
                let tmp = media.join(format!(".{m}.tmp"));
                std::fs::copy(project_media.join(m), &tmp)
                    .with_context(|| format!("copying {m}"))?;
                std::fs::rename(&tmp, &to)?;
            }
        }
        let id = self
            .all()
            .into_iter()
            .find(|(_, p)| p.name == name)
            .map(|(id, _)| id)
            .unwrap_or_else(|| format!("{:016x}", crate::server::random_u64()));
        let p = Preset {
            name: name.into(),
            fx: fx.to_vec(),
        };
        let path = self.file(&id)?;
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(&p)?)?;
        std::fs::rename(&tmp, &path)?;
        Ok(id)
    }

    /// The chain, ready for a project: `add` brings each file into it and says what it's called
    /// there (an IR may be resampled).
    pub fn load(&self, id: &str, add: impl Fn(&Path) -> Result<String>) -> Result<Vec<Fx>> {
        let mut fx = self.read(id)?.fx;
        for f in &mut fx {
            if let Effect::Cab { media, .. } | Effect::Nam { media, .. } = &mut f.effect {
                if !crate::project::is_safe_media_name(media) {
                    bail!("bad media name in the preset");
                }
                *media = add(&self.dir.join("media").join(&*media))?;
            }
        }
        Ok(fx)
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        std::fs::remove_file(self.file(id)?).context("no such preset")?;
        let used: Vec<String> = self
            .all()
            .iter()
            .flat_map(|(_, p)| p.fx.iter().filter_map(|f| media_of(&f.effect).cloned()))
            .collect();
        for e in std::fs::read_dir(self.dir.join("media"))
            .into_iter()
            .flatten()
            .flatten()
        {
            if !used.iter().any(|u| e.file_name().to_str() == Some(u)) {
                let _ = std::fs::remove_file(e.path());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tone_goes_to_another_song_with_its_files() {
        let dir = std::env::temp_dir().join(format!("daw-presets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let song = dir.join("song");
        std::fs::create_dir_all(&song).unwrap();
        std::fs::write(song.join("ir.wav"), b"ir").unwrap();
        let fx = |effect| Fx {
            effect,
            bypass: false,
        };
        let chain = vec![
            fx(Effect::Gain { db: 3.0 }),
            fx(Effect::Cab {
                media: "ir.wav".into(),
                mix: 1.0,
            }),
        ];
        let p = Presets::new(&dir);
        assert!(p.save("  ", &chain, &song).is_err());
        assert!(p.save("Empty", &[], &song).is_err());
        let id = p.save("AJFA", &chain, &song).unwrap();
        assert_eq!(p.save("AJFA", &chain[..1], &song).unwrap(), id);
        assert_eq!(p.save("AJFA", &chain, &song).unwrap(), id);
        assert_eq!(p.list().as_array().unwrap().len(), 1);
        let back = p
            .load(&id, |f| {
                assert_eq!(std::fs::read(f)?, b"ir");
                Ok("there.wav".into())
            })
            .unwrap();
        assert_eq!(media_of(&back[1].effect).unwrap(), "there.wav");
        assert!(p.load("../x", |_| Ok(String::new())).is_err());
        p.delete(&id).unwrap();
        assert!(!dir.join("presets/media/ir.wav").exists());
        assert!(p.delete(&id).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
