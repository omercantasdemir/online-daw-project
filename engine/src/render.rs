//! Offline bounce: the same renderer as live playback, run as fast as possible into a file.
//
// MP3 through LAME (decided 2026-12-13): the `mp3lame-encoder` crate builds LAME's C source with
// the project, so nothing has to be installed. LAME is LGPL; this repository being open source
// keeps that easy (anyone can rebuild with another LAME).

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

pub const MP3_BITRATES: [u32; 6] = [128, 160, 192, 224, 256, 320];

/// Encodes a buffer (mono or stereo) to an MP3 file at a constant bitrate.
#[cfg(feature = "native")]
pub fn write_mp3(buf: &AudioBuffer, out: &Path, kbps: u32) -> Result<()> {
    use mp3lame_encoder::{Bitrate, Builder, DualPcm, FlushNoGap, Quality};
    let brate = match kbps {
        128 => Bitrate::Kbps128,
        160 => Bitrate::Kbps160,
        192 => Bitrate::Kbps192,
        224 => Bitrate::Kbps224,
        256 => Bitrate::Kbps256,
        320 => Bitrate::Kbps320,
        other => {
            anyhow::bail!("MP3 bitrate {other} isn't offered (128, 160, 192, 224, 256 or 320)")
        }
    };
    let err = |e: &dyn std::fmt::Display| anyhow::anyhow!("MP3 encoder: {e}");
    let mut b =
        Builder::new().ok_or_else(|| anyhow::anyhow!("MP3 encoder: couldn't start LAME"))?;
    b.set_num_channels(2).map_err(|e| err(&e))?;
    b.set_sample_rate(buf.sample_rate).map_err(|e| err(&e))?;
    b.set_brate(brate).map_err(|e| err(&e))?;
    b.set_quality(Quality::Best).map_err(|e| err(&e))?;
    let mut enc = b.build().map_err(|e| err(&e))?;
    let left = &buf.channels[0];
    let right = buf.channels.get(1).unwrap_or(left);
    let mut data = Vec::with_capacity(
        buf.frames() * kbps as usize / 8 / buf.sample_rate.max(1) as usize * 1000 + 8192,
    );
    for (l, r) in left.chunks(8192).zip(right.chunks(8192)) {
        data.reserve(mp3lame_encoder::max_required_buffer_size(l.len()));
        enc.encode_to_vec(DualPcm { left: l, right: r }, &mut data)
            .map_err(|e| err(&e))?;
    }
    data.reserve(7200);
    enc.flush_to_vec::<FlushNoGap>(&mut data)
        .map_err(|e| err(&e))?;
    std::fs::write(out, data)?;
    Ok(())
}

/// Writes WAV, or MP3 when the file name ends in `.mp3`.
pub fn write_audio(buf: &AudioBuffer, out: &Path, mp3_kbps: u32) -> Result<()> {
    let mp3 = out
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("mp3"));
    if mp3 {
        #[cfg(feature = "native")]
        return write_mp3(buf, out, mp3_kbps);
        #[cfg(not(feature = "native"))]
        anyhow::bail!("MP3 needs the native build (mp3 bitrate {mp3_kbps})");
    } else {
        buf.write_wav(out)
    }
}

/// Bounces the whole project (to the end of its last clip, plus `tail_seconds`) to a WAV file,
/// or an MP3 when `out` ends in `.mp3`.
pub fn bounce(
    project_dir: &Path,
    out: &Path,
    tail_seconds: f32,
    mp3_kbps: u32,
) -> Result<AudioBuffer> {
    let project = Project::load(project_dir)?;
    let mut pool = MediaPool::default();
    pool.sync(&project, &media_dir(project_dir))?;
    let end = project.end() + (tail_seconds.max(0.0) * project.sample_rate as f32) as u64;
    let buf = render_range(&project, &pool, 0, end)?;
    write_audio(&buf, out, mp3_kbps)?;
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
                ..Default::default()
            });
        }
        p.save(&dir).unwrap();
        let out = bounce(&dir, &dir.join("mix.wav"), 0.0, 256).unwrap();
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

    #[test]
    #[cfg(feature = "native")]
    fn mp3_has_frames_at_the_bitrate() {
        let dir = std::env::temp_dir().join(format!("daw-mp3-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let n = 48_000 * 2;
        let s: Vec<f32> = (0..n).map(|i| (i as f32 * 0.05).sin() * 0.5).collect();
        let buf = AudioBuffer {
            sample_rate: 48_000,
            channels: vec![s.clone(), s],
        };
        let path = dir.join("x.mp3");
        write_audio(&buf, &path, 192).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        // MPEG-1 Layer III frame sync near the start.
        assert!(
            bytes
                .windows(2)
                .take(4096)
                .any(|w| w[0] == 0xFF && w[1] & 0xE0 == 0xE0)
        );
        // 2 s at 192 kbps ≈ 48 kB.
        assert!((40_000..60_000).contains(&bytes.len()), "{}", bytes.len());
        assert!(write_audio(&buf, &path, 100).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
