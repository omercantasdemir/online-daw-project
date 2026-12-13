//! Offline bounce: the same renderer as live playback, run as fast as possible into a file.
//
// QUESTION: MP3 export needs an encoder: LAME (LGPL, a C library to build on every OS) or a
// pure-Rust one (rarer, lower quality). WAV only until we pick.

use crate::media::{AudioBuffer, MediaPool};
use crate::project::{Project, media_dir};
use crate::renderer::{Command, Renderer};
use crate::session::Session;
use anyhow::Result;
use std::path::Path;

/// Renders `[from, to)` of the project to a stereo buffer (live input and monitoring ignored).
pub fn render_range(
    project: &Project,
    pool: &MediaPool,
    from: u64,
    to: u64,
) -> Result<AudioBuffer> {
    let mut session = Session::compile(
        project,
        pool,
        &crate::drums::Kit::synth(project.sample_rate),
    )?;
    session.loop_enabled = false;
    session.metronome = false;
    let (mut r, mut c) = Renderer::new(session, 1);
    let _ = c.commands.push(Command::Locate(from));
    let _ = c.commands.push(Command::Play);
    let frames = to.saturating_sub(from) as usize;
    let mut out = AudioBuffer::new(project.sample_rate, 2, frames);
    let mut block = vec![0.0f32; 1024 * 2];
    let mut done = 0;
    while done < frames {
        let n = (frames - done).min(1024);
        r.process(&[], 0, &mut block[..n * 2], 2);
        for i in 0..n {
            out.channels[0][done + i] = block[i * 2];
            out.channels[1][done + i] = block[i * 2 + 1];
        }
        done += n;
        while c.retired.pop().is_ok() {}
    }
    Ok(out)
}

/// Bounces the whole project (to the end of its last clip, plus `tail_seconds`) to a WAV file.
pub fn bounce(project_dir: &Path, out: &Path, tail_seconds: f32) -> Result<AudioBuffer> {
    let project = Project::load(project_dir)?;
    let mut pool = MediaPool::default();
    pool.sync(&project, &media_dir(project_dir))?;
    let end = project.end() + (tail_seconds.max(0.0) * project.sample_rate as f32) as u64;
    let buf = render_range(&project, &pool, 0, end)?;
    buf.write_wav(out)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::Clip;

    #[test]
    fn bounce_matches_hand_mix() {
        let dir = std::env::temp_dir().join(format!("daw-render-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(media_dir(&dir)).unwrap();
        let tone = AudioBuffer {
            sample_rate: 48_000,
            channels: vec![(0..3000).map(|i| (i as f32 * 0.01).sin()).collect()],
        };
        tone.write_wav(&media_dir(&dir).join("tone.wav")).unwrap();
        let mut p = Project::new("b", 48_000);
        let a = p.add_track("A", None);
        let b = p.add_track("B", None);
        p.track_mut(b).unwrap().pan = 1.0;
        for (t, start, reverse) in [(a, 0, false), (b, 1000, true)] {
            let id = p.alloc_id();
            p.track_mut(t).unwrap().clips.push(Clip {
                id,
                media: "tone.wav".into(),
                start,
                offset: 0,
                length: 3000,
                gain_db: -6.0,
                reverse,
                fade_in: 0,
                fade_out: 0,
            });
        }
        p.save(&dir).unwrap();
        let out = bounce(&dir, &dir.join("mix.wav"), 0.0).unwrap();
        assert_eq!(out.frames(), 4000);
        let g = crate::session::db_to_gain(-6.0);
        let c = std::f32::consts::FRAC_1_SQRT_2;
        // Frame 1500: A centred (forward), B hard right (reversed: media 3000-1-500).
        let a_s = tone.channels[0][1500] * g * c;
        let b_s = tone.channels[0][2499] * g;
        assert!((out.channels[0][1500] - a_s).abs() < 1e-5);
        assert!((out.channels[1][1500] - (a_s + b_s)).abs() < 1e-5);
        assert!(
            AudioBuffer::load_wav(&dir.join("mix.wav"))
                .unwrap()
                .frames()
                == 4000
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
