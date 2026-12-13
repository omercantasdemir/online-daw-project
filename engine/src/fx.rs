//! Insert effects. Built (and every buffer allocated) on the control thread; `process` and
//! `set` run on the audio thread without allocating.

use crate::fft::{C32 as Complex32, Fft};
use crate::media::AudioBuffer;
use crate::project::{Effect, Fx};
use crate::session::db_to_gain;
use anyhow::{Result, anyhow};
use std::f32::consts::TAU;
use std::sync::Arc;

/// Live-tunable settings (no file names: those need a rebuild).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum FxParams {
    Gain {
        db: f32,
    },
    Eq {
        low_db: f32,
        mid_db: f32,
        mid_hz: f32,
        high_db: f32,
    },
    Gate {
        threshold_db: f32,
        release_ms: f32,
    },
    Delay {
        ms: f32,
        feedback: f32,
        mix: f32,
    },
    Reverb {
        size: f32,
        damping: f32,
        mix: f32,
    },
    Cab {
        mix: f32,
    },
    Nam {
        input_db: f32,
        output_db: f32,
    },
}

impl From<&Effect> for FxParams {
    fn from(e: &Effect) -> Self {
        match *e {
            Effect::Gain { db } => FxParams::Gain { db },
            Effect::Eq {
                low_db,
                mid_db,
                mid_hz,
                high_db,
            } => FxParams::Eq {
                low_db,
                mid_db,
                mid_hz,
                high_db,
            },
            Effect::Gate {
                threshold_db,
                release_ms,
            } => FxParams::Gate {
                threshold_db,
                release_ms,
            },
            Effect::Delay { ms, feedback, mix } => FxParams::Delay { ms, feedback, mix },
            Effect::Reverb { size, damping, mix } => FxParams::Reverb { size, damping, mix },
            Effect::Cab { mix, .. } => FxParams::Cab { mix },
            Effect::Nam {
                input_db,
                output_db,
                ..
            } => FxParams::Nam {
                input_db,
                output_db,
            },
        }
    }
}

// ---------------------------------------------------------------- biquad

#[derive(Clone, Copy, Default)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z: [[f32; 2]; 2], // per channel, transposed direct form II
}

enum Shape {
    LowShelf,
    Peak(f32),
    HighShelf,
}

impl Biquad {
    fn design(&mut self, shape: Shape, sr: f32, hz: f32, db: f32) {
        let a = 10f32.powf(db / 40.0);
        let w0 = TAU * (hz / sr).min(0.49);
        let (s, c) = w0.sin_cos();
        let (b0, b1, b2, a0, a1, a2) = match shape {
            Shape::Peak(q) => {
                let al = s / (2.0 * q);
                (
                    1.0 + al * a,
                    -2.0 * c,
                    1.0 - al * a,
                    1.0 + al / a,
                    -2.0 * c,
                    1.0 - al / a,
                )
            }
            Shape::LowShelf | Shape::HighShelf => {
                let al = s / 2.0 * 2f32.sqrt();
                let sa = 2.0 * a.sqrt() * al;
                if matches!(shape, Shape::LowShelf) {
                    (
                        a * ((a + 1.0) - (a - 1.0) * c + sa),
                        2.0 * a * ((a - 1.0) - (a + 1.0) * c),
                        a * ((a + 1.0) - (a - 1.0) * c - sa),
                        (a + 1.0) + (a - 1.0) * c + sa,
                        -2.0 * ((a - 1.0) + (a + 1.0) * c),
                        (a + 1.0) + (a - 1.0) * c - sa,
                    )
                } else {
                    (
                        a * ((a + 1.0) + (a - 1.0) * c + sa),
                        -2.0 * a * ((a - 1.0) + (a + 1.0) * c),
                        a * ((a + 1.0) + (a - 1.0) * c - sa),
                        (a + 1.0) - (a - 1.0) * c + sa,
                        2.0 * ((a - 1.0) - (a + 1.0) * c),
                        (a + 1.0) - (a - 1.0) * c - sa,
                    )
                }
            }
        };
        self.b0 = b0 / a0;
        self.b1 = b1 / a0;
        self.b2 = b2 / a0;
        self.a1 = a1 / a0;
        self.a2 = a2 / a0;
    }

    #[inline]
    fn tick(&mut self, ch: usize, x: f32) -> f32 {
        let z = &mut self.z[ch];
        let y = self.b0 * x + z[0];
        z[0] = self.b1 * x - self.a1 * y + z[1];
        z[1] = self.b2 * x - self.a2 * y;
        y
    }

    /// Magnitude response at `hz` (for tests).
    #[cfg(test)]
    fn gain_at(&self, sr: f32, hz: f32) -> f32 {
        let w = TAU * hz / sr;
        let z1 = Complex32::from_polar(1.0, -w);
        let z2 = z1 * z1;
        let num = Complex32::new(self.b0, 0.0) + z1 * self.b1 + z2 * self.b2;
        let den = Complex32::new(1.0, 0.0) + z1 * self.a1 + z2 * self.a2;
        (num / den).norm()
    }
}

#[derive(Clone)]
struct EqFx {
    sr: f32,
    bands: [Biquad; 3],
}

impl EqFx {
    fn set(&mut self, low_db: f32, mid_db: f32, mid_hz: f32, high_db: f32) {
        self.bands[0].design(Shape::LowShelf, self.sr, 120.0, low_db);
        self.bands[1].design(Shape::Peak(0.9), self.sr, mid_hz, mid_db);
        self.bands[2].design(Shape::HighShelf, self.sr, 5000.0, high_db);
    }
}

// ---------------------------------------------------------------- gate

#[derive(Clone)]
struct GateFx {
    sr: f32,
    threshold: f32,
    release: f32,
    attack: f32,
    hold: u32,
    held: u32,
    gain: f32,
}

impl GateFx {
    fn set(&mut self, threshold_db: f32, release_ms: f32) {
        self.threshold = db_to_gain(threshold_db);
        self.release = 1.0 - (-1.0 / (release_ms * 0.001 * self.sr)).exp();
        self.attack = 1.0 - (-1.0 / (0.0005 * self.sr)).exp();
        self.hold = (0.02 * self.sr) as u32;
    }
}

// ---------------------------------------------------------------- delay

#[derive(Clone)]
struct DelayFx {
    sr: f32,
    buf: [Vec<f32>; 2],
    w: usize,
    delay: usize,
    feedback: f32,
    mix: f32,
}

impl DelayFx {
    fn set(&mut self, ms: f32, feedback: f32, mix: f32) {
        self.delay = ((ms * 0.001 * self.sr) as usize).clamp(1, self.buf[0].len() - 1);
        self.feedback = feedback;
        self.mix = mix;
    }
}

// ---------------------------------------------------------------- reverb (Freeverb)

#[derive(Clone)]
struct Comb {
    buf: Vec<f32>,
    i: usize,
    store: f32,
}

#[derive(Clone)]
struct Allpass {
    buf: Vec<f32>,
    i: usize,
}

#[derive(Clone)]
struct ReverbFx {
    combs: [Vec<Comb>; 2],
    allpasses: [Vec<Allpass>; 2],
    feedback: f32,
    damp1: f32,
    mix: f32,
}

const COMBS: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASSES: [usize; 4] = [556, 441, 341, 225];
const SPREAD: usize = 23;

impl ReverbFx {
    fn new(sr: f32) -> Self {
        let k = sr / 44_100.0;
        let len = |n: usize, ch: usize| (((n + ch * SPREAD) as f32 * k) as usize).max(1);
        let combs = [0, 1].map(|ch| {
            COMBS
                .iter()
                .map(|&n| Comb {
                    buf: vec![0.0; len(n, ch)],
                    i: 0,
                    store: 0.0,
                })
                .collect()
        });
        let allpasses = [0, 1].map(|ch| {
            ALLPASSES
                .iter()
                .map(|&n| Allpass {
                    buf: vec![0.0; len(n, ch)],
                    i: 0,
                })
                .collect()
        });
        Self {
            combs,
            allpasses,
            feedback: 0.84,
            damp1: 0.2,
            mix: 0.25,
        }
    }

    fn set(&mut self, size: f32, damping: f32, mix: f32) {
        self.feedback = size * 0.28 + 0.7;
        self.damp1 = damping * 0.4;
        self.mix = mix;
    }
}

// ---------------------------------------------------------------- cab IR (uniform partitioned convolution)

/// Partition size: the cab adds this many frames of latency (64 = 1.3 ms at 48 kHz).
pub const CAB_PARTITION: usize = 64;
pub const CAB_MAX_SECONDS: f32 = 0.25;

#[derive(Clone)]
struct CabChannel {
    input: Vec<f32>,     // last 2P input samples (previous block, current block)
    output: Vec<f32>,    // P output samples being played out
    fdl: Vec<Complex32>, // K spectra of past input frames, ring
    head: usize,
}

#[derive(Clone)]
struct CabFx {
    fft: Arc<Fft>,
    parts: Vec<Complex32>, // K spectra of IR partitions, N each
    k: usize,
    ch: [CabChannel; 2],
    pos: usize,
    work: Vec<Complex32>,
    acc: Vec<Complex32>,
    mix: f32,
}

impl CabFx {
    fn new(ir: &AudioBuffer, sr: u32, mix: f32) -> Result<Self> {
        if ir.sample_rate != sr {
            return Err(anyhow!(
                "the cab IR is {} Hz, the project {sr} Hz",
                ir.sample_rate
            ));
        }
        let max = (CAB_MAX_SECONDS * sr as f32) as usize;
        let mut h: Vec<f32> = ir.channels[0].iter().take(max).copied().collect();
        // Trim trailing near-silence, then normalise to unit energy.
        let peak = h.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        if peak <= 0.0 {
            return Err(anyhow!("the cab IR is silent"));
        }
        while h.len() > CAB_PARTITION && h.last().is_some_and(|v| v.abs() < peak * 1e-4) {
            h.pop();
        }
        let energy = h.iter().map(|v| v * v).sum::<f32>().sqrt();
        h.iter_mut().for_each(|v| *v /= energy);

        let p = CAB_PARTITION;
        let n = 2 * p;
        let fft = Arc::new(Fft::new(n));
        let k = h.len().div_ceil(p);
        let mut parts = vec![Complex32::default(); k * n];
        for (i, chunk) in h.chunks(p).enumerate() {
            let spec = &mut parts[i * n..(i + 1) * n];
            for (s, v) in spec.iter_mut().zip(chunk) {
                *s = Complex32::new(*v, 0.0);
            }
            fft.process(spec, false);
        }
        let chan = CabChannel {
            input: vec![0.0; n],
            output: vec![0.0; p],
            fdl: vec![Complex32::default(); k * n],
            head: 0,
        };
        Ok(Self {
            fft,
            parts,
            k,
            ch: [chan.clone(), chan],
            pos: 0,
            work: vec![Complex32::default(); n],
            acc: vec![Complex32::default(); n],
            mix,
        })
    }

    fn block(&mut self, c: usize) {
        let p = CAB_PARTITION;
        let n = 2 * p;
        let ch = &mut self.ch[c];
        for (w, x) in self.work.iter_mut().zip(&ch.input) {
            *w = Complex32::new(*x, 0.0);
        }
        self.fft.process(&mut self.work, false);
        ch.head = (ch.head + 1) % self.k;
        ch.fdl[ch.head * n..(ch.head + 1) * n].copy_from_slice(&self.work);
        self.acc.fill(Complex32::default());
        for i in 0..self.k {
            let slot = (ch.head + self.k - i) % self.k;
            let x = &ch.fdl[slot * n..(slot + 1) * n];
            let h = &self.parts[i * n..(i + 1) * n];
            for ((a, x), h) in self.acc.iter_mut().zip(x).zip(h) {
                *a += *x * *h;
            }
        }
        self.fft.process(&mut self.acc, true);
        let scale = 1.0 / n as f32;
        for (o, y) in ch.output.iter_mut().zip(&self.acc[p..]) {
            *o = y.re * scale;
        }
        ch.input.copy_within(p.., 0);
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let p = CAB_PARTITION;
        let (dry, wet) = (1.0 - self.mix, self.mix);
        for i in 0..l.len() {
            let pos = self.pos;
            self.ch[0].input[p + pos] = l[i];
            self.ch[1].input[p + pos] = r[i];
            l[i] = l[i] * dry + self.ch[0].output[pos] * wet;
            r[i] = r[i] * dry + self.ch[1].output[pos] * wet;
            self.pos += 1;
            if self.pos == p {
                self.block(0);
                self.block(1);
                self.pos = 0;
            }
        }
    }
}

// ---------------------------------------------------------------- NAM amp model

/// Loudness a model's output is levelled to (as in the NAM plugin).
const NAM_TARGET_DB: f32 = -18.0;

struct NamFx {
    runner: crate::nam::NamRunner,
    input: f32,
    output: f32,
    norm: f32,
    mono: Vec<f32>,
}

impl Clone for NamFx {
    fn clone(&self) -> Self {
        Self::new(self.runner.spec_arc(), self.input, self.output)
    }
}

impl NamFx {
    fn new(spec: Arc<crate::nam::ModelSpec>, input: f32, output: f32) -> Self {
        let norm = spec.loudness.map_or(1.0, |l| db_to_gain(NAM_TARGET_DB - l));
        Self {
            runner: crate::nam::NamRunner::new(spec),
            input,
            output,
            norm,
            mono: vec![0.0; 2048],
        }
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        let mut done = 0;
        while done < l.len() {
            let n = (l.len() - done).min(self.mono.len());
            let (lc, rc) = (&mut l[done..done + n], &mut r[done..done + n]);
            for i in 0..n {
                self.mono[i] = 0.5 * (lc[i] + rc[i]) * self.input;
            }
            self.runner.process(&mut self.mono[..n]);
            let g = self.output * self.norm;
            for i in 0..n {
                lc[i] = self.mono[i] * g;
                rc[i] = self.mono[i] * g;
            }
            done += n;
        }
    }
}

// ---------------------------------------------------------------- chain

#[derive(Clone)]
enum Unit {
    Gain(f32),
    Eq(EqFx),
    Gate(GateFx),
    Delay(DelayFx),
    Reverb(ReverbFx),
    Cab(Box<CabFx>),
    Nam(Box<NamFx>),
}

#[derive(Clone)]
struct Slot {
    bypass: bool,
    unit: Unit,
}

#[derive(Clone, Default)]
pub struct FxChain {
    slots: Vec<Slot>,
}

impl FxChain {
    /// `media` looks up loaded WAVs (for cab IRs).
    pub fn build(
        fx: &[Fx],
        sr: u32,
        media: impl Fn(&str) -> Option<Arc<AudioBuffer>>,
        models: impl Fn(&str) -> Option<Arc<crate::nam::ModelSpec>>,
    ) -> Result<Self> {
        let srf = sr as f32;
        let mut slots = Vec::with_capacity(fx.len());
        for f in fx {
            let mut unit = match &f.effect {
                Effect::Gain { .. } => Unit::Gain(1.0),
                Effect::Eq { .. } => Unit::Eq(EqFx {
                    sr: srf,
                    bands: [Biquad::default(); 3],
                }),
                Effect::Gate { .. } => Unit::Gate(GateFx {
                    sr: srf,
                    threshold: 0.0,
                    release: 0.0,
                    attack: 0.0,
                    hold: 0,
                    held: 0,
                    gain: 0.0,
                }),
                Effect::Delay { .. } => Unit::Delay(DelayFx {
                    sr: srf,
                    buf: [
                        vec![0.0; sr as usize * 2 + 1],
                        vec![0.0; sr as usize * 2 + 1],
                    ],
                    w: 0,
                    delay: 1,
                    feedback: 0.0,
                    mix: 0.0,
                }),
                Effect::Reverb { .. } => Unit::Reverb(ReverbFx::new(srf)),
                Effect::Cab { media: name, mix } => {
                    let ir = media(name).ok_or_else(|| anyhow!("cab IR {name} isn't loaded"))?;
                    Unit::Cab(Box::new(CabFx::new(&ir, sr, *mix)?))
                }
                Effect::Nam {
                    media: name,
                    input_db,
                    output_db,
                } => {
                    let spec =
                        models(name).ok_or_else(|| anyhow!("amp model {name} isn't loaded"))?;
                    Unit::Nam(Box::new(NamFx::new(
                        spec,
                        db_to_gain(*input_db),
                        db_to_gain(*output_db),
                    )))
                }
            };
            set_unit(&mut unit, FxParams::from(&f.effect));
            slots.push(Slot {
                bypass: f.bypass,
                unit,
            });
        }
        Ok(Self { slots })
    }

    pub fn is_empty(&self) -> bool {
        self.slots.is_empty()
    }

    /// Live retune of one slot. Ignored if the kind doesn't match (the control side rebuilds then).
    pub fn set(&mut self, slot: usize, params: FxParams, bypass: bool) {
        if let Some(s) = self.slots.get_mut(slot) {
            s.bypass = bypass;
            set_unit(&mut s.unit, params);
        }
    }

    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        for s in self.slots.iter_mut().filter(|s| !s.bypass) {
            match &mut s.unit {
                Unit::Gain(g) => {
                    for v in l.iter_mut().chain(r.iter_mut()) {
                        *v *= *g;
                    }
                }
                Unit::Eq(eq) => {
                    for b in &mut eq.bands {
                        for v in l.iter_mut() {
                            *v = b.tick(0, *v);
                        }
                        for v in r.iter_mut() {
                            *v = b.tick(1, *v);
                        }
                    }
                }
                Unit::Gate(g) => {
                    for i in 0..l.len() {
                        let env = l[i].abs().max(r[i].abs());
                        let target = if env >= g.threshold {
                            g.held = g.hold;
                            1.0
                        } else if g.held > 0 {
                            g.held -= 1;
                            1.0
                        } else {
                            0.0
                        };
                        let k = if target > g.gain { g.attack } else { g.release };
                        g.gain += (target - g.gain) * k;
                        l[i] *= g.gain;
                        r[i] *= g.gain;
                    }
                }
                Unit::Delay(d) => {
                    let len = d.buf[0].len();
                    for i in 0..l.len() {
                        let rd = (d.w + len - d.delay) % len;
                        for (c, x) in [&mut l[i], &mut r[i]].into_iter().enumerate() {
                            let y = d.buf[c][rd];
                            d.buf[c][d.w] = *x + y * d.feedback;
                            *x += y * d.mix;
                        }
                        d.w = (d.w + 1) % len;
                    }
                }
                Unit::Reverb(rv) => {
                    let (fb, d1) = (rv.feedback, rv.damp1);
                    let d2 = 1.0 - d1;
                    for i in 0..l.len() {
                        let input = (l[i] + r[i]) * 0.015;
                        for (c, x) in [&mut l[i], &mut r[i]].into_iter().enumerate() {
                            let mut out = 0.0;
                            for cb in &mut rv.combs[c] {
                                let y = cb.buf[cb.i];
                                cb.store = y * d2 + cb.store * d1;
                                cb.buf[cb.i] = input + cb.store * fb;
                                cb.i = (cb.i + 1) % cb.buf.len();
                                out += y;
                            }
                            for ap in &mut rv.allpasses[c] {
                                let b = ap.buf[ap.i];
                                ap.buf[ap.i] = out + b * 0.5;
                                ap.i = (ap.i + 1) % ap.buf.len();
                                out = b - out;
                            }
                            *x = *x * (1.0 - rv.mix) + out * 3.0 * rv.mix;
                        }
                    }
                }
                Unit::Cab(cab) => cab.process(l, r),
                Unit::Nam(nam) => nam.process(l, r),
            }
        }
    }
}

fn set_unit(unit: &mut Unit, p: FxParams) {
    match (unit, p) {
        (Unit::Gain(g), FxParams::Gain { db }) => *g = db_to_gain(db),
        (
            Unit::Eq(eq),
            FxParams::Eq {
                low_db,
                mid_db,
                mid_hz,
                high_db,
            },
        ) => eq.set(low_db, mid_db, mid_hz, high_db),
        (
            Unit::Gate(g),
            FxParams::Gate {
                threshold_db,
                release_ms,
            },
        ) => g.set(threshold_db, release_ms),
        (Unit::Delay(d), FxParams::Delay { ms, feedback, mix }) => d.set(ms, feedback, mix),
        (Unit::Reverb(r), FxParams::Reverb { size, damping, mix }) => r.set(size, damping, mix),
        (Unit::Cab(c), FxParams::Cab { mix }) => c.mix = mix,
        (
            Unit::Nam(n),
            FxParams::Nam {
                input_db,
                output_db,
            },
        ) => {
            n.input = db_to_gain(input_db);
            n.output = db_to_gain(output_db);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fx(e: Effect) -> Fx {
        Fx {
            effect: e,
            bypass: false,
        }
    }

    #[test]
    fn eq_shapes() {
        let mut b = Biquad::default();
        b.design(Shape::Peak(0.9), 48_000.0, 1000.0, 6.0);
        assert!((20.0 * b.gain_at(48_000.0, 1000.0).log10() - 6.0).abs() < 0.05);
        assert!((b.gain_at(48_000.0, 20.0) - 1.0).abs() < 0.02);
        b.design(Shape::LowShelf, 48_000.0, 120.0, -12.0);
        assert!((20.0 * b.gain_at(48_000.0, 20.0).log10() + 12.0).abs() < 0.5);
        assert!((b.gain_at(48_000.0, 5000.0) - 1.0).abs() < 0.02);
        b.design(Shape::HighShelf, 48_000.0, 5000.0, 6.0);
        assert!((20.0 * b.gain_at(48_000.0, 18_000.0).log10() - 6.0).abs() < 0.5);
    }

    #[test]
    fn gate_closes_on_quiet_and_opens_on_loud() {
        let mut c = FxChain::build(
            &[fx(Effect::Gate {
                threshold_db: -40.0,
                release_ms: 10.0,
            })],
            48_000,
            |_| None,
            |_| None,
        )
        .unwrap();
        let mut l = vec![0.001; 4800];
        let mut r = l.clone();
        c.process(&mut l, &mut r);
        assert!(l[4799].abs() < 1e-5, "quiet signal gated");
        let mut l = vec![0.5; 480];
        let mut r = l.clone();
        c.process(&mut l, &mut r);
        assert!((l[479] - 0.5).abs() < 1e-3, "loud signal passes");
    }

    #[test]
    fn delay_echoes_after_its_time() {
        let mut c = FxChain::build(
            &[fx(Effect::Delay {
                ms: 10.0,
                feedback: 0.0,
                mix: 0.5,
            })],
            48_000,
            |_| None,
            |_| None,
        )
        .unwrap();
        let mut l = vec![0.0; 1000];
        l[0] = 1.0;
        let mut r = l.clone();
        c.process(&mut l, &mut r);
        assert_eq!(l[0], 1.0);
        assert_eq!(l[480], 0.5);
        assert_eq!(l[481], 0.0);
    }

    #[test]
    fn reverb_has_a_tail_and_stays_finite() {
        let mut c = FxChain::build(
            &[fx(Effect::Reverb {
                size: 0.8,
                damping: 0.5,
                mix: 0.5,
            })],
            48_000,
            |_| None,
            |_| None,
        )
        .unwrap();
        let mut l = vec![0.0; 48_000];
        l[0] = 1.0;
        let mut r = l.clone();
        c.process(&mut l, &mut r);
        let tail: f32 = l[24_000..].iter().map(|v| v.abs()).sum();
        assert!(tail > 0.0 && l.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn cab_matches_direct_convolution() {
        // A short random IR: the partitioned FFT result must equal plain convolution, P frames late.
        let mut seed = 1u32;
        let mut rnd = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5
        };
        let ir: Vec<f32> = (0..300).map(|_| rnd()).collect();
        let energy = ir.iter().map(|v| v * v).sum::<f32>().sqrt();
        let buf = Arc::new(AudioBuffer {
            sample_rate: 48_000,
            channels: vec![ir.clone()],
        });
        let mut c = FxChain::build(
            &[fx(Effect::Cab {
                media: "ir.wav".into(),
                mix: 1.0,
            })],
            48_000,
            |_| Some(buf.clone()),
            |_| None,
        )
        .unwrap();
        let x: Vec<f32> = (0..1000).map(|_| rnd()).collect();
        let mut l = x.clone();
        let mut r = x.clone();
        for (a, b) in l.chunks_mut(37).zip(r.chunks_mut(37)) {
            c.process(a, b);
        }
        for n in [100usize, 450, 999] {
            let m = n - CAB_PARTITION;
            let want: f32 = (0..ir.len())
                .filter(|&k| k <= m)
                .map(|k| ir[k] * x[m - k])
                .sum::<f32>()
                / energy;
            assert!((l[n] - want).abs() < 1e-4, "frame {n}: {} vs {want}", l[n]);
            assert!((r[n] - want).abs() < 1e-4);
        }
    }

    #[test]
    fn live_retune_and_bypass() {
        let mut c =
            FxChain::build(&[fx(Effect::Gain { db: -6.0 })], 48_000, |_| None, |_| None).unwrap();
        let (mut l, mut r) = (vec![1.0; 4], vec![1.0; 4]);
        c.process(&mut l, &mut r);
        assert!((l[0] - db_to_gain(-6.0)).abs() < 1e-6);
        c.set(0, FxParams::Gain { db: 0.0 }, false);
        let (mut l, mut r) = (vec![1.0; 4], vec![1.0; 4]);
        c.process(&mut l, &mut r);
        assert_eq!(l[0], 1.0);
        c.set(0, FxParams::Gain { db: -20.0 }, true);
        let (mut l, mut r) = (vec![1.0; 4], vec![1.0; 4]);
        c.process(&mut l, &mut r);
        assert_eq!(l[0], 1.0, "bypassed");
    }
}
