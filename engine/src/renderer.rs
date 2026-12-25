//! The audio-thread side: transport, mixing, live monitoring, metronome and the recording tap.
//!
//! [`Renderer::process`] never allocates, locks or frees. The control thread talks to it only
//! through lock-free queues ([`Command`] in, retired sessions out) and atomics ([`Shared`]).

use crate::session::Session;
use rtrb::{Consumer, Producer, RingBuffer};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};

/// Largest block processed in one go; bigger device buffers are split.
pub const MAX_BLOCK: usize = 2048;
pub const MAX_TRACKS: usize = 128;
pub const MAX_INPUTS: usize = 32;

pub enum Command {
    Play,
    Stop,
    Locate(u64),
    /// Start recording (and playing) from the current position, after `count_in` frames of
    /// click when stopped. From inside `looped` (start, end): start at the loop's start and go
    /// round it, recording every pass, until stopped.
    Record {
        count_in: u64,
        looped: Option<(u64, u64)>,
    },
    /// Listen to an input channel for the tuner.
    Tuner(Option<usize>),
    SetTrackGain {
        index: usize,
        gain: f32,
    },
    SetTrackPan {
        index: usize,
        pan: f32,
    },
    SetTrackMute {
        index: usize,
        on: bool,
    },
    SetTrackSolo {
        index: usize,
        on: bool,
    },
    SetTrackMonitor {
        index: usize,
        on: bool,
    },
    SetMasterGain(f32),
    SetMetronome(bool),
    /// Retune one effect slot live (same kind of effect only).
    SetFx {
        index: usize,
        slot: usize,
        params: crate::fx::FxParams,
        bypass: bool,
    },
    SetLoop {
        range: Option<(u64, u64)>,
        enabled: bool,
    },
    /// Replace the whole session (after edits). The old one is sent back to be dropped.
    Swap(Box<Session>),
}

/// Peak meter slot: positive f32 bits, so `fetch_max` on the bits keeps the larger peak.
#[derive(Default)]
pub struct Peak(AtomicU32);

impl Peak {
    #[inline]
    pub fn feed(&self, v: f32) {
        self.0.fetch_max(v.abs().to_bits(), Relaxed);
    }
    /// Peak since the last take.
    pub fn take(&self) -> f32 {
        f32::from_bits(self.0.swap(0, Relaxed))
    }
}

/// State the control thread can read at any time.
pub struct Shared {
    pub position: AtomicU64,
    pub playing: AtomicBool,
    pub recording: AtomicBool,
    pub master: [Peak; 2],
    pub tracks: Vec<Peak>,
    pub inputs: Vec<Peak>,
    /// Blocks where the input queue ran dry or overflowed (monitoring glitches).
    pub input_xruns: AtomicU64,
    /// Recording samples that didn't fit the disk queue (disk too slow).
    pub record_dropped: AtomicU64,
    /// Frames of click left before recording starts.
    pub count_in: AtomicU64,
}

impl Shared {
    fn new() -> Self {
        Self {
            position: AtomicU64::new(0),
            playing: AtomicBool::new(false),
            recording: AtomicBool::new(false),
            master: Default::default(),
            tracks: (0..MAX_TRACKS).map(|_| Peak::default()).collect(),
            inputs: (0..MAX_INPUTS).map(|_| Peak::default()).collect(),
            input_xruns: AtomicU64::new(0),
            record_dropped: AtomicU64::new(0),
            count_in: AtomicU64::new(0),
        }
    }
}

/// Recording stream markers, in order with the samples. `at` counts samples (not frames)
/// pushed to the recording queue since the engine started.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RecEvent {
    /// A take starts at timeline frame `position`; following samples are interleaved input.
    Start {
        at: u64,
        position: u64,
        channels: u16,
        /// Going round this loop until the stop.
        looped: Option<(u64, u64)>,
    },
    Stop {
        at: u64,
    },
}

/// The ends the control side keeps.
pub struct ControlEnds {
    pub commands: Producer<Command>,
    pub retired: Consumer<Box<Session>>,
    pub rec_samples: Consumer<f32>,
    pub rec_events: Consumer<RecEvent>,
    /// The tuner's input (mono); what doesn't fit is dropped.
    pub tuner: Consumer<f32>,
    pub shared: Arc<Shared>,
}

pub struct Renderer {
    session: Box<Session>,
    commands: Consumer<Command>,
    retired: Producer<Box<Session>>,
    rec_samples: Producer<f32>,
    rec_events: Producer<RecEvent>,
    rec_counter: u64,
    shared: Arc<Shared>,
    position: u64,
    playing: bool,
    recording: bool,
    /// The loop a recording goes round (fixed for the whole recording).
    rec_loop: Option<(u64, u64)>,
    /// Click before recording: frames left, and how long it is.
    count_in: u64,
    count_len: u64,
    tuner: Producer<f32>,
    tuner_input: Option<usize>,
    left: Vec<f32>,
    right: Vec<f32>,
    track_l: Vec<f32>,
    track_r: Vec<f32>,
}

impl Renderer {
    /// `record_seconds` sizes the disk queue (at 8 input channels).
    pub fn new(session: Session, record_seconds: u32) -> (Self, ControlEnds) {
        let (cmd_tx, cmd_rx) = RingBuffer::new(1024);
        let (ret_tx, ret_rx) = RingBuffer::new(64);
        let rec_cap = (session.sample_rate as usize * 8 * record_seconds as usize).max(1 << 16);
        let (rs_tx, rs_rx) = RingBuffer::new(rec_cap);
        let (re_tx, re_rx) = RingBuffer::new(256);
        let (tu_tx, tu_rx) = RingBuffer::new(1 << 15);
        let shared = Arc::new(Shared::new());
        let r = Self {
            session: Box::new(session),
            commands: cmd_rx,
            retired: ret_tx,
            rec_samples: rs_tx,
            rec_events: re_tx,
            rec_counter: 0,
            shared: shared.clone(),
            position: 0,
            playing: false,
            recording: false,
            rec_loop: None,
            count_in: 0,
            count_len: 0,
            tuner: tu_tx,
            tuner_input: None,
            left: vec![0.0; MAX_BLOCK],
            right: vec![0.0; MAX_BLOCK],
            track_l: vec![0.0; MAX_BLOCK],
            track_r: vec![0.0; MAX_BLOCK],
        };
        let ends = ControlEnds {
            commands: cmd_tx,
            retired: ret_rx,
            rec_samples: rs_rx,
            rec_events: re_rx,
            tuner: tu_rx,
            shared,
        };
        (r, ends)
    }

    pub fn sample_rate(&self) -> u32 {
        self.session.sample_rate
    }

    fn track(&mut self, index: usize) -> Option<&mut crate::session::SessionTrack> {
        self.session.tracks.get_mut(index)
    }

    fn start_recording(&mut self, in_channels: usize) {
        if self.recording || in_channels == 0 {
            return;
        }
        let ev = RecEvent::Start {
            at: self.rec_counter,
            position: self.position,
            channels: in_channels as u16,
            looped: self.rec_loop,
        };
        if self.rec_events.push(ev).is_ok() {
            self.recording = true;
            self.playing = true;
        }
    }

    fn stop_recording(&mut self) {
        if self.recording {
            // The event queue is drained by the control side; if it's somehow full the take
            // still ends when the next Start arrives.
            let _ = self.rec_events.push(RecEvent::Stop {
                at: self.rec_counter,
            });
            self.recording = false;
            self.rec_loop = None;
        }
    }

    fn handle_commands(&mut self, in_channels: usize) {
        while let Ok(cmd) = self.commands.pop() {
            match cmd {
                Command::Play => self.playing = true,
                Command::Stop => {
                    self.stop_recording();
                    self.count_in = 0;
                    self.playing = false;
                }
                Command::Locate(p) => {
                    if !self.recording && self.count_in == 0 {
                        self.position = p;
                    }
                }
                Command::Record { count_in, looped } => {
                    if !self.recording && self.count_in == 0 && in_channels > 0 {
                        // Like playback: only from inside the loop, and not round a tiny one.
                        let shortest = self.session.sample_rate as u64 / 4;
                        let here = self.position;
                        self.rec_loop =
                            looped.filter(|&(a, b)| b >= a + shortest && (a..b).contains(&here));
                        if let Some((a, _)) = self.rec_loop {
                            self.position = a;
                        }
                        if count_in > 0 && !self.playing {
                            self.count_in = count_in;
                            self.count_len = count_in;
                        } else {
                            self.start_recording(in_channels);
                        }
                    }
                }
                Command::Tuner(ch) => self.tuner_input = ch,
                Command::SetTrackGain { index, gain } => {
                    if let Some(t) = self.track(index) {
                        t.gain = gain;
                    }
                }
                Command::SetTrackPan { index, pan } => {
                    if let Some(t) = self.track(index) {
                        t.pan = pan;
                    }
                }
                Command::SetTrackMute { index, on } => {
                    if let Some(t) = self.track(index) {
                        t.mute = on;
                    }
                }
                Command::SetTrackSolo { index, on } => {
                    if let Some(t) = self.track(index) {
                        t.solo = on;
                    }
                }
                Command::SetTrackMonitor { index, on } => {
                    if let Some(t) = self.track(index) {
                        t.monitor = on;
                    }
                }
                Command::SetFx {
                    index,
                    slot,
                    params,
                    bypass,
                } => {
                    if let Some(t) = self.track(index) {
                        t.fx.set(slot, params, bypass);
                    }
                }
                Command::SetMasterGain(g) => self.session.master_gain = g,
                Command::SetMetronome(on) => self.session.metronome = on,
                Command::SetLoop { range, enabled } => {
                    self.session.loop_range = range.filter(|(a, b)| b > a);
                    self.session.loop_enabled = enabled;
                }
                Command::Swap(new) => {
                    let old = std::mem::replace(&mut self.session, new);
                    // If the queue is full the control side isn't draining; leaking is better
                    // than freeing here.
                    if let Err(rtrb::PushError::Full(old)) = self.retired.push(old) {
                        std::mem::forget(old);
                    }
                }
            }
        }
        self.shared.playing.store(self.playing, Relaxed);
        self.shared.recording.store(self.recording, Relaxed);
    }

    /// Renders `frames` frames. `input` is interleaved with `in_channels` channels (may be empty
    /// when there's no input device); `output` is interleaved with `out_channels` channels.
    pub fn process(
        &mut self,
        input: &[f32],
        in_channels: usize,
        output: &mut [f32],
        out_channels: usize,
    ) {
        self.handle_commands(in_channels);
        let frames = output.len() / out_channels.max(1);
        let mut done = 0;
        while done < frames {
            let mut n = (frames - done).min(MAX_BLOCK);
            if self.count_in > 0 {
                n = n.min(self.count_in as usize); // recording starts exactly after the click
            }
            let inp = if in_channels > 0 && input.len() >= (done + n) * in_channels {
                &input[done * in_channels..(done + n) * in_channels]
            } else {
                &[][..]
            };
            self.block(inp, in_channels, n);
            let out = &mut output[done * out_channels..(done + n) * out_channels];
            write_out(&self.left[..n], &self.right[..n], out, out_channels);
            done += n;
            if self.count_in > 0 {
                self.count_in -= n as u64;
                if self.count_in == 0 {
                    self.start_recording(in_channels);
                }
            }
        }
        self.shared.position.store(self.position, Relaxed);
        self.shared.count_in.store(self.count_in, Relaxed);
    }

    fn block(&mut self, input: &[f32], in_ch: usize, n: usize) {
        self.left[..n].fill(0.0);
        self.right[..n].fill(0.0);

        for (c, peak) in self
            .shared
            .inputs
            .iter()
            .enumerate()
            .take(in_ch.min(MAX_INPUTS))
        {
            let mut p = 0.0f32;
            for f in 0..input.len() / in_ch {
                p = p.max(input[f * in_ch + c].abs());
            }
            peak.feed(p);
        }

        if let Some(ch) = self.tuner_input.filter(|&c| c < in_ch) {
            for f in input.chunks_exact(in_ch) {
                if self.tuner.push(f[ch]).is_err() {
                    break;
                }
            }
        }

        if self.recording && !input.is_empty() {
            let pushed = push_slice(&mut self.rec_samples, input);
            self.rec_counter += pushed as u64;
            let lost = input.len() - pushed;
            if lost > 0 {
                self.shared.record_dropped.fetch_add(lost as u64, Relaxed);
            }
        }

        // Timeline segments for this block (a loop can wrap once per block).
        let (seg1, seg2) = self.segments(n);
        let any_solo = self.session.any_solo();
        // Going round a loop, a track plays only what's being recorded on it, not its last pass.
        let replacing = self.recording && self.rec_loop.is_some();
        let s = &mut *self.session;
        for (ti, t) in s.tracks.iter_mut().enumerate() {
            let audible = !t.mute && (!any_solo || t.solo);
            let tl = &mut self.track_l[..n];
            let tr = &mut self.track_r[..n];
            tl.fill(0.0);
            tr.fill(0.0);
            if self.playing && audible {
                for &(pos, off, len) in [seg1, seg2].iter().flatten() {
                    for c in &t.clips {
                        if c.start >= pos + len as u64
                            || (replacing && t.armed && t.input.is_some())
                        {
                            break;
                        }
                        c.render(pos, &mut tl[off..off + len], &mut tr[off..off + len]);
                    }
                    for d in &t.drums {
                        d.render(pos, &mut tl[off..off + len], &mut tr[off..off + len]);
                    }
                }
            }
            if t.monitor && !t.mute && !input.is_empty() {
                if let Some(ch) = t.input.filter(|&c| c < in_ch) {
                    for f in 0..n {
                        let v = input[f * in_ch + ch] * std::f32::consts::FRAC_1_SQRT_2;
                        tl[f] += v;
                        tr[f] += v;
                    }
                }
            }
            if !t.fx.is_empty() && !t.mute {
                t.fx.process(tl, tr);
            }
            // The fader comes last: turning a track down doesn't change how its amp sounds.
            if self.playing {
                for &(pos, off, len) in [seg1, seg2].iter().flatten() {
                    t.fade(pos, true, &mut tl[off..off + len], &mut tr[off..off + len]);
                }
            } else {
                t.fade(self.position, false, tl, tr);
            }
            let mut p = 0.0f32;
            for f in 0..n {
                p = p.max(tl[f].abs()).max(tr[f].abs());
                self.left[f] += tl[f];
                self.right[f] += tr[f];
            }
            if let Some(m) = self.shared.tracks.get(ti) {
                m.feed(p);
            }
        }

        if self.playing && s.metronome {
            for &(pos, off, len) in [seg1, seg2].iter().flatten() {
                for i in 0..len {
                    let v = click(
                        pos + i as u64,
                        s.frames_per_beat,
                        s.beats_per_bar,
                        s.sample_rate,
                    );
                    self.left[off + i] += v;
                    self.right[off + i] += v;
                }
            }
        }

        if self.count_in > 0 {
            let from = self.count_len - self.count_in;
            for i in 0..n {
                let v = click(
                    from + i as u64,
                    s.frames_per_beat,
                    s.beats_per_bar,
                    s.sample_rate,
                );
                self.left[i] += v;
                self.right[i] += v;
            }
        }

        let g = s.master_gain;
        let (mut pl, mut pr) = (0.0f32, 0.0f32);
        for f in 0..n {
            self.left[f] *= g;
            self.right[f] *= g;
            pl = pl.max(self.left[f].abs());
            pr = pr.max(self.right[f].abs());
        }
        self.shared.master[0].feed(pl);
        self.shared.master[1].feed(pr);

        if self.playing {
            self.position = match seg2 {
                Some((pos, _, len)) => pos + len as u64,
                None => seg1.map_or(self.position, |(pos, _, len)| pos + len as u64),
            };
            // A block that ended exactly on the loop's end: the next one starts at its start.
            if let Some((a, b)) = self.active_loop() {
                if self.position == b && seg1.is_some_and(|(pos, _, _)| pos < b) {
                    self.position = a;
                }
            }
        }
    }

    /// The loop being played or recorded round, if any.
    fn active_loop(&self) -> Option<(u64, u64)> {
        if self.recording {
            self.rec_loop
        } else {
            self.session
                .loop_range
                .filter(|_| self.session.loop_enabled)
        }
    }

    /// Splits this block into up to two timeline runs: `(timeline_pos, block_offset, len)`.
    #[allow(clippy::type_complexity)]
    fn segments(&self, n: usize) -> (Option<(u64, usize, usize)>, Option<(u64, usize, usize)>) {
        let pos = self.position;
        match self.active_loop() {
            Some((a, b)) if pos < b => {
                let first = ((b - pos) as usize).min(n);
                if first == n {
                    (Some((pos, 0, n)), None)
                } else {
                    let rest = (n - first).min((b - a) as usize);
                    (Some((pos, 0, first)), Some((a, first, rest)))
                }
            }
            _ => (Some((pos, 0, n)), None),
        }
    }
}

/// Short sine blip on every beat, higher on the bar.
#[inline]
fn click(t: u64, frames_per_beat: f64, beats_per_bar: u32, sr: u32) -> f32 {
    let beat = (t as f64 / frames_per_beat).floor();
    let into = t as f64 - beat * frames_per_beat;
    let len = sr as f64 * 0.03;
    if into >= len {
        return 0.0;
    }
    let freq = if (beat as u64) % beats_per_bar as u64 == 0 {
        1760.0
    } else {
        1320.0
    };
    let env = (-into / (sr as f64 * 0.006)).exp();
    ((std::f64::consts::TAU * freq * into / sr as f64).sin() * env * 0.4) as f32
}

fn write_out(l: &[f32], r: &[f32], out: &mut [f32], ch: usize) {
    match ch {
        0 => {}
        1 => {
            for (f, o) in out.iter_mut().enumerate() {
                *o = 0.5 * (l[f] + r[f]);
            }
        }
        _ => {
            for (f, frame) in out.chunks_exact_mut(ch).enumerate() {
                frame[0] = l[f];
                frame[1] = r[f];
                frame[2..].fill(0.0);
            }
        }
    }
}

/// Pushes as much of `data` as fits; returns how many samples went in.
pub fn push_slice(p: &mut Producer<f32>, data: &[f32]) -> usize {
    let n = data.len().min(p.slots());
    if n == 0 {
        return 0;
    }
    if let Ok(mut chunk) = p.write_chunk_uninit(n) {
        let (a, b) = chunk.as_mut_slices();
        let (da, db) = data[..n].split_at(a.len());
        for (s, d) in a.iter_mut().zip(da) {
            s.write(*d);
        }
        for (s, d) in b.iter_mut().zip(db) {
            s.write(*d);
        }
        // SAFETY: every slot of both slices was written above.
        unsafe { chunk.commit_all() };
        n
    } else {
        0
    }
}

/// Pops up to `out.len()` samples; returns how many were read.
pub fn pop_slice(c: &mut Consumer<f32>, out: &mut [f32]) -> usize {
    let n = out.len().min(c.slots());
    if n == 0 {
        return 0;
    }
    match c.read_chunk(n) {
        Ok(chunk) => {
            let (a, b) = chunk.as_slices();
            out[..a.len()].copy_from_slice(a);
            out[a.len()..a.len() + b.len()].copy_from_slice(b);
            chunk.commit_all();
            n
        }
        Err(_) => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::AudioBuffer;
    use crate::session::{SessionClip, SessionTrack};

    fn session_with(data: Vec<f32>, start: u64) -> Session {
        let n = data.len() as u64;
        let mut s = Session::empty(48_000);
        s.tracks.push(SessionTrack {
            id: 1,
            gain: 1.0,
            pan: -1.0,
            mute: false,
            solo: false,
            armed: false,
            monitor: false,
            input: Some(0),
            drums: Vec::new(),
            fx: Default::default(),
            volume_line: Vec::new(),
            pan_line: Vec::new(),
            stereo: false,
            at_gain: None,
            clips: vec![SessionClip {
                media: Arc::new(AudioBuffer {
                    sample_rate: 48_000,
                    channels: vec![data],
                }),
                start,
                offset: 0,
                length: n,
                gain: 1.0,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
            }],
        });
        s
    }

    fn left(out: &[f32]) -> Vec<f32> {
        out.chunks(2).map(|f| f[0].round()).collect()
    }

    #[test]
    fn plays_and_advances() {
        let (mut r, mut c) = Renderer::new(session_with(vec![1.0, 2.0, 3.0, 4.0], 1), 1);
        let mut out = vec![0.0; 8];
        r.process(&[], 0, &mut out, 2);
        assert_eq!(left(&out), vec![0.0; 4], "stopped = silent");
        c.commands.push(Command::Play).ok();
        r.process(&[], 0, &mut out, 2);
        assert_eq!(left(&out), vec![0.0, 1.0, 2.0, 3.0]);
        assert_eq!(c.shared.position.load(Relaxed), 4);
    }

    #[test]
    fn loops_wrap_inside_a_block() {
        let (mut r, mut c) = Renderer::new(session_with((0..10).map(|i| i as f32).collect(), 0), 1);
        c.commands
            .push(Command::SetLoop {
                range: Some((2, 5)),
                enabled: true,
            })
            .ok();
        c.commands.push(Command::Locate(3)).ok();
        c.commands.push(Command::Play).ok();
        let mut out = vec![0.0; 8];
        r.process(&[], 0, &mut out, 2);
        // 3, 4 then back to 2, 3
        assert_eq!(left(&out), vec![3.0, 4.0, 2.0, 3.0]);
        assert_eq!(c.shared.position.load(Relaxed), 4);
        // A block that ends exactly on the loop's end doesn't run past it.
        let mut out = vec![0.0; 2];
        r.process(&[], 0, &mut out, 2);
        assert_eq!(c.shared.position.load(Relaxed), 2);
        r.process(&[], 0, &mut out, 2);
        assert_eq!(left(&out), vec![2.0]);
    }

    #[test]
    fn mute_solo_and_monitor() {
        let mut s = session_with(vec![1.0; 4], 0);
        let mut t2 = s.tracks[0].clone();
        t2.id = 2;
        t2.solo = true;
        t2.clips[0].media = Arc::new(AudioBuffer {
            sample_rate: 48_000,
            channels: vec![vec![5.0; 4]],
        });
        s.tracks.push(t2);
        let (mut r, mut c) = Renderer::new(s, 1);
        c.commands.push(Command::Play).ok();
        let mut out = vec![0.0; 8];
        r.process(&[], 0, &mut out, 2);
        assert_eq!(left(&out), vec![5.0; 4], "only the soloed track");

        // Monitoring: input channel 0 through track 0 (unsoloed tracks still monitor? no:
        // solo silences playback, monitoring follows mute only).
        c.commands.push(Command::Stop).ok();
        c.commands
            .push(Command::SetTrackSolo {
                index: 1,
                on: false,
            })
            .ok();
        c.commands
            .push(Command::SetTrackMonitor { index: 0, on: true })
            .ok();
        let input = [0.5, 9.0, 0.5, 9.0, 0.5, 9.0, 0.5, 9.0]; // 2 input channels
        r.process(&input, 2, &mut out, 2);
        assert!(
            out.chunks(2)
                .all(|f| (f[0] - 0.5).abs() < 1e-6 && f[1].abs() < 1e-6)
        );
    }

    #[test]
    fn swap_returns_old_session() {
        let (mut r, mut c) = Renderer::new(Session::empty(48_000), 1);
        c.commands
            .push(Command::Swap(Box::new(session_with(vec![1.0], 0))))
            .ok();
        let mut out = vec![0.0; 2];
        r.process(&[], 0, &mut out, 2);
        assert!(c.retired.pop().is_ok());
    }

    #[test]
    fn recording_tap_marks_takes() {
        let (mut r, mut c) = Renderer::new(Session::empty(48_000), 1);
        c.commands.push(Command::Locate(100)).ok();
        c.commands
            .push(Command::Record {
                count_in: 0,
                looped: None,
            })
            .ok();
        let input = [0.1, 0.2, 0.3, 0.4];
        let mut out = vec![0.0; 4];
        r.process(&input, 2, &mut out, 2);
        c.commands.push(Command::Stop).ok();
        r.process(&input, 2, &mut out, 2);
        assert_eq!(
            c.rec_events.pop().unwrap(),
            RecEvent::Start {
                at: 0,
                position: 100,
                channels: 2,
                looped: None,
            }
        );
        assert_eq!(c.rec_events.pop().unwrap(), RecEvent::Stop { at: 4 });
        let mut got = [0.0; 8];
        assert_eq!(pop_slice(&mut c.rec_samples, &mut got), 4);
        assert_eq!(&got[..4], &input);
        assert!(!c.shared.playing.load(Relaxed));
    }

    #[test]
    fn metronome_clicks_on_beats() {
        let mut s = Session::empty(48_000);
        s.metronome = true;
        s.frames_per_beat = 24_000.0;
        let (mut r, mut c) = Renderer::new(s, 1);
        c.commands.push(Command::Play).ok();
        let mut out = vec![0.0; 2 * 2048];
        r.process(&[], 0, &mut out, 2);
        assert!(out.iter().any(|v| v.abs() > 0.05));
        c.commands.push(Command::Locate(24_000 + 2000)).ok();
        r.process(&[], 0, &mut out, 2);
        assert!(out.iter().all(|v| v.abs() < 1e-9), "silent between clicks");
    }

    #[test]
    fn count_in_then_every_pass_of_the_loop() {
        let mut s = session_with(vec![9.0; 16], 0);
        s.sample_rate = 16; // so a loop of 4 frames is long enough
        s.tracks[0].armed = true;
        let (mut r, mut c) = Renderer::new(s, 1);
        c.commands.push(Command::Locate(6)).ok();
        c.commands
            .push(Command::Record {
                count_in: 6,
                looped: Some((4, 8)),
            })
            .ok();
        // One input channel counting frames, in blocks that don't line up with anything.
        let mut heard = Vec::new();
        for b in 0..5 {
            let input: Vec<f32> = (0..5).map(|i| (b * 5 + i) as f32).collect();
            let mut out = vec![0.0; 10];
            r.process(&input, 1, &mut out, 2);
            heard.extend(left(&out));
            if b == 0 {
                assert_eq!(c.shared.count_in.load(Relaxed), 1);
                assert!(!c.shared.recording.load(Relaxed));
            }
        }
        assert_eq!(
            c.rec_events.pop().unwrap(),
            RecEvent::Start {
                at: 0,
                position: 4,
                channels: 1,
                looped: Some((4, 8)),
            }
        );
        // The click is frames 0–5; recording starts on 6 and goes on without a gap.
        let mut got = [0.0; 32];
        let n = pop_slice(&mut c.rec_samples, &mut got);
        assert_eq!(got[..n], (6..25).map(|i| i as f32).collect::<Vec<_>>()[..]);
        assert_eq!(c.shared.position.load(Relaxed), 4 + 19 % 4);
        assert!(heard.iter().all(|v| *v < 9.0), "the old clip stays silent");
        c.commands.push(Command::Stop).ok();
        r.process(&[], 1, &mut [], 2);
        assert_eq!(c.rec_events.pop().unwrap(), RecEvent::Stop { at: 19 });
    }

    #[test]
    fn stop_during_the_count_in_records_nothing() {
        let (mut r, mut c) = Renderer::new(Session::empty(48_000), 1);
        c.commands
            .push(Command::Record {
                count_in: 1000,
                looped: None,
            })
            .ok();
        let mut out = vec![0.0; 200];
        r.process(&[0.1; 100], 1, &mut out, 2);
        c.commands.push(Command::Stop).ok();
        for _ in 0..20 {
            r.process(&[0.1; 100], 1, &mut out, 2);
        }
        assert!(c.rec_events.pop().is_err());
        assert!(!c.shared.playing.load(Relaxed));
    }

    #[test]
    fn volume_line_and_fader_after_the_effects() {
        use crate::project::Point;
        let mut s = session_with(vec![1.0; 4800], 0);
        let t = &mut s.tracks[0];
        t.gain = 0.5;
        t.volume_line = vec![
            Point { at: 0, value: 0.0 },
            Point {
                at: 4000,
                value: -40.0,
            },
        ];
        let (mut r, mut c) = Renderer::new(s, 1);
        c.commands.push(Command::Play).ok();
        let mut out = vec![0.0; 9600];
        r.process(&[], 0, &mut out, 2);
        for f in [0usize, 1000, 2000, 3999, 4500] {
            let db = -(f.min(4000) as f32) / 100.0;
            let want = 0.5 * crate::session::db_to_gain(db);
            assert!(
                (out[f * 2] / want - 1.0).abs() < 0.02,
                "{f}: {} {want}",
                out[f * 2]
            );
        }
    }

    #[test]
    fn tuner_gets_its_input() {
        let (mut r, mut c) = Renderer::new(Session::empty(48_000), 1);
        c.commands.push(Command::Tuner(Some(1))).ok();
        let mut out = vec![0.0; 4];
        r.process(&[0.1, 0.2, 0.3, 0.4], 2, &mut out, 2);
        assert_eq!((c.tuner.pop(), c.tuner.pop()), (Ok(0.2), Ok(0.4)));
    }
}
