//! Disk side of recording: a thread that drains the audio thread's recording queue and writes
//! one mono WAV per armed track, then names each file by its content.

use crate::media::content_name;
use crate::renderer::{RecEvent, pop_slice};
use anyhow::Result;
use rtrb::Consumer;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::thread::JoinHandle;
use std::time::Duration;

/// What the next take records. Sent before `Command::Record`.
#[derive(Debug, Clone)]
pub struct TakePlan {
    pub media_dir: PathBuf,
    /// (track id, input channel)
    pub tracks: Vec<(u32, usize)>,
    pub offset_frames: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TakeDone {
    pub track_id: u32,
    pub media: String,
    /// Timeline frame of the take's first frame (offset applied).
    pub start: u64,
    pub length: u64,
    /// Went round this loop: the file holds every pass, one after the other.
    pub looped: Option<(u64, u64)>,
}

pub struct Recorder {
    plans: Sender<TakePlan>,
    done: Receiver<Result<TakeDone, String>>,
    quit: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

struct Writer {
    track_id: u32,
    channel: usize,
    tmp: PathBuf,
    wav: hound::WavWriter<std::io::BufWriter<std::fs::File>>,
    frames: u64,
}

struct Take {
    plan: TakePlan,
    channels: usize,
    position: u64,
    looped: Option<(u64, u64)>,
    writers: Vec<Writer>,
    /// Interleaved samples carried over when a read ends mid-frame.
    partial: Vec<f32>,
}

static TAKE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

impl Take {
    fn open(plan: TakePlan, channels: usize, position: u64, sample_rate: u32) -> Result<Self> {
        std::fs::create_dir_all(&plan.media_dir)?;
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let seq = TAKE_SEQ.fetch_add(1, Ordering::Relaxed);
        let mut writers = Vec::new();
        for &(track_id, channel) in &plan.tracks {
            if channel >= channels {
                continue;
            }
            let tmp = plan
                .media_dir
                .join(format!(".take-{}-{seq}-{track_id}.wav", std::process::id()));
            let wav = hound::WavWriter::create(&tmp, spec)?;
            writers.push(Writer {
                track_id,
                channel,
                tmp,
                wav,
                frames: 0,
            });
        }
        Ok(Self {
            plan,
            channels,
            position,
            looped: None,
            writers,
            partial: Vec::new(),
        })
    }

    fn write(&mut self, samples: &[f32]) -> Result<()> {
        self.partial.extend_from_slice(samples);
        let whole = self.partial.len() / self.channels * self.channels;
        for frame in self.partial[..whole].chunks_exact(self.channels) {
            for w in &mut self.writers {
                w.wav.write_sample(frame[w.channel])?;
                w.frames += 1;
            }
        }
        self.partial.drain(..whole);
        Ok(())
    }

    fn finish(self) -> Vec<Result<TakeDone, String>> {
        let start = (self.position as i64 + self.plan.offset_frames).max(0) as u64;
        let media_dir = self.plan.media_dir;
        let looped = self.looped;
        self.writers
            .into_iter()
            .map(|w| {
                let r: Result<TakeDone> = (|| {
                    w.wav.finalize()?;
                    if w.frames == 0 {
                        std::fs::remove_file(&w.tmp)?;
                        anyhow::bail!("track {}: empty take", w.track_id);
                    }
                    let name = content_name(&w.tmp)?;
                    let dst = media_dir.join(&name);
                    if dst.exists() {
                        std::fs::remove_file(&w.tmp)?;
                    } else {
                        std::fs::rename(&w.tmp, &dst)?;
                    }
                    Ok(TakeDone {
                        track_id: w.track_id,
                        media: name,
                        start,
                        length: w.frames,
                        looped,
                    })
                })();
                r.map_err(|e| e.to_string())
            })
            .collect()
    }
}

impl Recorder {
    pub fn spawn(
        mut samples: Consumer<f32>,
        mut events: Consumer<RecEvent>,
        sample_rate: u32,
    ) -> Self {
        let (plan_tx, plan_rx) = channel::<TakePlan>();
        let (done_tx, done_rx) = channel();
        let quit = Arc::new(AtomicBool::new(false));
        let q = quit.clone();
        let thread = std::thread::Builder::new()
            .name("daw-recorder".into())
            .spawn(move || {
                let mut buf = vec![0.0f32; 1 << 15];
                let mut consumed: u64 = 0;
                let mut take: Option<Take> = None;
                let mut plan: Option<TakePlan> = None;
                loop {
                    while let Ok(p) = plan_rx.try_recv() {
                        plan = Some(p);
                    }
                    let next = events.peek().ok().copied();
                    let limit = next.map(|e| match e {
                        RecEvent::Start { at, .. } | RecEvent::Stop { at } => at,
                    });
                    let room = limit
                        .map_or(buf.len() as u64, |l| l.saturating_sub(consumed))
                        .min(buf.len() as u64);
                    let n = pop_slice(&mut samples, &mut buf[..room as usize]);
                    consumed += n as u64;
                    if let Some(t) = take.as_mut() {
                        if let Err(e) = t.write(&buf[..n]) {
                            let _ = done_tx.send(Err(format!("writing take: {e}")));
                        }
                    }
                    let mut acted = n > 0;
                    if let (Some(ev), Some(l)) = (next, limit) {
                        if consumed >= l {
                            let _ = events.pop();
                            acted = true;
                            match ev {
                                RecEvent::Start {
                                    position,
                                    channels,
                                    looped,
                                    ..
                                } => {
                                    if let Some(t) = take.take() {
                                        for r in t.finish() {
                                            let _ = done_tx.send(r);
                                        }
                                    }
                                    let p = plan.take().unwrap_or(TakePlan {
                                        media_dir: std::env::temp_dir(),
                                        tracks: Vec::new(),
                                        offset_frames: 0,
                                    });
                                    match Take::open(p, channels as usize, position, sample_rate) {
                                        Ok(t) => take = Some(Take { looped, ..t }),
                                        Err(e) => {
                                            let _ =
                                                done_tx.send(Err(format!("starting take: {e}")));
                                        }
                                    }
                                }
                                RecEvent::Stop { .. } => {
                                    if let Some(t) = take.take() {
                                        for r in t.finish() {
                                            let _ = done_tx.send(r);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !acted {
                        if q.load(Ordering::Relaxed) {
                            if let Some(t) = take.take() {
                                for r in t.finish() {
                                    let _ = done_tx.send(r);
                                }
                            }
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                }
            })
            .expect("spawning recorder thread");
        Self {
            plans: plan_tx,
            done: done_rx,
            quit,
            thread: Some(thread),
        }
    }

    pub fn plan(&self, p: TakePlan) {
        let _ = self.plans.send(p);
    }

    /// Finished takes (or errors) since the last call.
    pub fn finished(&self) -> Vec<Result<TakeDone, String>> {
        self.done.try_iter().collect()
    }

    /// Waits until a take's files are written, for up to `timeout`.
    pub fn wait_finished(&self, timeout: Duration) -> Vec<Result<TakeDone, String>> {
        let mut out = Vec::new();
        if let Ok(first) = self.done.recv_timeout(timeout) {
            out.push(first);
            std::thread::sleep(Duration::from_millis(20));
            out.extend(self.done.try_iter());
        }
        out
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::AudioBuffer;
    use crate::renderer::{Command, Renderer};
    use crate::session::Session;

    #[test]
    fn writes_one_file_per_armed_channel() {
        let dir = std::env::temp_dir().join(format!("daw-rec-{}", std::process::id()));
        let (mut r, mut c) = Renderer::new(Session::empty(48_000), 1);
        let rec = Recorder::spawn(c.rec_samples, c.rec_events, 48_000);
        rec.plan(TakePlan {
            media_dir: dir.clone(),
            tracks: vec![(7, 1), (8, 0)],
            offset_frames: -10,
        });
        std::thread::sleep(Duration::from_millis(20));
        c.commands.push(Command::Locate(1000)).ok();
        c.commands
            .push(Command::Record {
                count_in: 0,
                looped: None,
            })
            .ok();
        // 300 frames of two channels: ch0 = 0.25, ch1 = frame index / 1000.
        let input: Vec<f32> = (0..300).flat_map(|f| [0.25, f as f32 / 1000.0]).collect();
        let mut out = vec![0.0; 200];
        for block in input.chunks(200) {
            r.process(block, 2, &mut out, 2);
        }
        c.commands.push(Command::Stop).ok();
        r.process(&[], 2, &mut out, 2);
        let mut done = rec.wait_finished(Duration::from_secs(5));
        done.sort_by_key(|d| d.as_ref().map(|t| t.track_id).unwrap_or(0));
        assert_eq!(done.len(), 2, "{done:?}");
        let a = done[0].as_ref().unwrap();
        assert_eq!((a.track_id, a.start, a.length), (7, 990, 300));
        let wav = AudioBuffer::load_wav(&dir.join(&a.media)).unwrap();
        assert_eq!(wav.channels[0][299], 0.299);
        let b = done[1].as_ref().unwrap();
        let wav = AudioBuffer::load_wav(&dir.join(&b.media)).unwrap();
        assert!(wav.channels[0].iter().all(|&v| v == 0.25));
        drop(rec);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
