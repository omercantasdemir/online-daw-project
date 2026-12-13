//! Audio files in memory (planar f32) and the project's media pool.

use anyhow::{Context, Result, bail};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq)]
pub struct AudioBuffer {
    pub sample_rate: u32,
    /// One Vec per channel, all the same length.
    pub channels: Vec<Vec<f32>>,
}

impl AudioBuffer {
    pub fn new(sample_rate: u32, channels: usize, frames: usize) -> Self {
        Self {
            sample_rate,
            channels: vec![vec![0.0; frames]; channels],
        }
    }

    pub fn frames(&self) -> usize {
        self.channels.first().map_or(0, Vec::len)
    }

    pub fn channel_count(&self) -> usize {
        self.channels.len()
    }

    pub fn load_wav(path: &Path) -> Result<Self> {
        let mut r =
            hound::WavReader::open(path).with_context(|| format!("opening {}", path.display()))?;
        let spec = r.spec();
        let ch = spec.channels as usize;
        if ch == 0 {
            bail!("{} has no channels", path.display());
        }
        let interleaved: Vec<f32> = match spec.sample_format {
            hound::SampleFormat::Float => r.samples::<f32>().collect::<Result<_, _>>()?,
            hound::SampleFormat::Int => {
                let scale = 1.0 / (1u64 << (spec.bits_per_sample - 1)) as f32;
                r.samples::<i32>()
                    .map(|s| s.map(|v| v as f32 * scale))
                    .collect::<Result<_, _>>()?
            }
        };
        let frames = interleaved.len() / ch;
        let mut buf = AudioBuffer::new(spec.sample_rate, ch, frames);
        for (i, frame) in interleaved.chunks_exact(ch).enumerate() {
            for (c, s) in frame.iter().enumerate() {
                buf.channels[c][i] = *s;
            }
        }
        Ok(buf)
    }

    /// Writes 32-bit float WAV.
    pub fn write_wav(&self, path: &Path) -> Result<()> {
        let spec = hound::WavSpec {
            channels: self.channel_count() as u16,
            sample_rate: self.sample_rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut w = hound::WavWriter::create(path, spec)?;
        for i in 0..self.frames() {
            for c in &self.channels {
                w.write_sample(c[i])?;
            }
        }
        w.finalize()?;
        Ok(())
    }
}

/// Media files of one project, shared with the audio thread.
#[derive(Default, Clone)]
pub struct MediaPool {
    files: HashMap<String, Arc<AudioBuffer>>,
}

impl MediaPool {
    /// Loads every file the project uses that isn't loaded yet; drops ones it no longer uses.
    pub fn sync(&mut self, project: &crate::project::Project, media_dir: &Path) -> Result<()> {
        let names = project.media_names();
        self.files.retain(|k, _| names.contains(k));
        for name in names {
            if self.files.contains_key(&name) {
                continue;
            }
            let buf = AudioBuffer::load_wav(&media_dir.join(&name))?;
            if buf.sample_rate != project.sample_rate {
                bail!(
                    "{name} is {} Hz but the project is {} Hz (resampling isn't supported yet)",
                    buf.sample_rate,
                    project.sample_rate
                );
            }
            self.files.insert(name, Arc::new(buf));
        }
        Ok(())
    }

    pub fn insert(&mut self, name: &str, buf: AudioBuffer) {
        self.files.insert(name.to_string(), Arc::new(buf));
    }

    pub fn get(&self, name: &str) -> Option<&Arc<AudioBuffer>> {
        self.files.get(name)
    }
}

/// Names a finished recording by its content so the same take is stored (and synced) once.
pub fn content_name(path: &Path) -> Result<String> {
    let mut h = blake3::Hasher::new();
    h.update_reader(std::fs::File::open(path)?)?;
    Ok(format!("{}.wav", &h.finalize().to_hex()[..16]))
}

/// Copies an outside WAV into `media/` under its content name and returns the name and length.
pub fn import_wav(src: &Path, media_dir: &Path, project_rate: u32) -> Result<(String, u64)> {
    let buf = AudioBuffer::load_wav(src)?;
    if buf.sample_rate != project_rate {
        bail!(
            "{} is {} Hz, the project is {project_rate} Hz",
            src.display(),
            buf.sample_rate
        );
    }
    std::fs::create_dir_all(media_dir)?;
    let name = content_name(src)?;
    let dst = media_dir.join(&name);
    if !dst.exists() {
        std::fs::copy(src, &dst)?;
    }
    Ok((name, buf.frames() as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_roundtrip_float_and_int() {
        let dir = std::env::temp_dir().join(format!("daw-media-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut b = AudioBuffer::new(48_000, 2, 4);
        b.channels[0] = vec![0.0, 0.5, -0.5, 1.0];
        b.channels[1] = vec![0.25, 0.0, 0.0, -1.0];
        let f = dir.join("f.wav");
        b.write_wav(&f).unwrap();
        assert_eq!(AudioBuffer::load_wav(&f).unwrap(), b);

        let i = dir.join("i.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&i, spec).unwrap();
        for s in [0i16, 16384, -32768] {
            w.write_sample(s).unwrap();
        }
        w.finalize().unwrap();
        let l = AudioBuffer::load_wav(&i).unwrap();
        assert_eq!(l.channels[0], vec![0.0, 0.5, -1.0]);
        assert_eq!(content_name(&f).unwrap(), content_name(&f).unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
