//! Neural Amp Modeler (`.nam`) models: the standard WaveNet (as trained by NAM's "standard",
//! "lite", "feather" and "nano" presets, plain or gated) and LSTM. Weight layout and maths follow
//! the reference C++ core (NeuralAmpModelerCore, `NAM/wavenet/model.cpp`, `NAM/lstm.cpp`).
//!
//! The model is parsed once ([`ModelSpec`], shared) and each effect instance gets its own state
//! ([`NamRunner`]), allocated up front: `process` doesn't allocate.

use anyhow::{Context, Result, anyhow, bail};
use serde_json::Value;
use std::sync::Arc;

/// Biggest block `process` handles in one go (bigger ones are split).
const MAX_BLOCK: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Act {
    FastTanh,
    Relu,
    LeakyRelu,
    Hardtanh,
    Sigmoid,
}

/// The rational tanh approximation the reference plugin uses.
#[inline]
pub fn fast_tanh(x: f32) -> f32 {
    let ax = x.abs();
    let x2 = x * x;
    (x * (2.455_507_5 + 2.455_507_5 * ax + (0.893_229_85 + 0.821_226_7 * ax) * x2))
        / (2.445_066_3 + (2.445_066_3 + x2) * (x + 0.814_642_7 * x * ax).abs())
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    0.5 * (fast_tanh(x * 0.5) + 1.0)
}

impl Act {
    fn parse(v: &Value) -> Result<Self> {
        let name = match v {
            Value::String(s) => s.as_str(),
            Value::Object(o) => o.get("type").and_then(Value::as_str).unwrap_or(""),
            _ => "",
        };
        Ok(match name {
            "Tanh" => Act::FastTanh,
            "Fasttanh" | "FastTanh" => Act::FastTanh,
            "ReLU" => Act::Relu,
            "LeakyReLU" => Act::LeakyRelu,
            "Hardtanh" => Act::Hardtanh,
            "Sigmoid" => Act::Sigmoid,
            other => bail!("activation {other:?} isn't supported"),
        })
    }

    #[inline]
    fn apply(self, x: f32) -> f32 {
        match self {
            Act::FastTanh => fast_tanh(x),
            Act::Relu => x.max(0.0),
            Act::LeakyRelu => {
                if x > 0.0 {
                    x
                } else {
                    0.01 * x
                }
            }
            Act::Hardtanh => x.clamp(-1.0, 1.0),
            Act::Sigmoid => sigmoid(x),
        }
    }
}

struct Weights<'a> {
    w: &'a [f32],
    at: usize,
}

impl Weights<'_> {
    fn take(&mut self, n: usize) -> Result<Vec<f32>> {
        let s = self
            .w
            .get(self.at..self.at + n)
            .ok_or_else(|| anyhow!("the model has fewer weights than its layout needs"))?;
        self.at += n;
        Ok(s.to_vec())
    }
}

/// Dense layer `out × in` (row-major) with optional bias.
#[derive(Debug, Clone)]
struct Dense {
    out: usize,
    inp: usize,
    w: Vec<f32>,
    b: Vec<f32>,
}

impl Dense {
    fn read(r: &mut Weights, inp: usize, out: usize, bias: bool) -> Result<Self> {
        let w = r.take(out * inp)?;
        let b = if bias { r.take(out)? } else { vec![0.0; out] };
        Ok(Self { out, inp, w, b })
    }

    /// `dst[o][..n] (+)= b[o] + Σ w[o][i]·src[i][..n]`; channel-major buffers with stride `MAX_BLOCK`.
    fn apply(&self, src: &[f32], dst: &mut [f32], n: usize, add: bool) {
        for o in 0..self.out {
            let d = &mut dst[o * MAX_BLOCK..o * MAX_BLOCK + n];
            if !add {
                d.fill(self.b[o]);
            } else if self.b[o] != 0.0 {
                d.iter_mut().for_each(|v| *v += self.b[o]);
            }
            for i in 0..self.inp {
                let w = self.w[o * self.inp + i];
                let s = &src[i * MAX_BLOCK..i * MAX_BLOCK + n];
                for (dv, sv) in d.iter_mut().zip(s) {
                    *dv += w * sv;
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct LayerSpec {
    dilation: usize,
    /// conv: `[k][o][i]`, o < z_ch (2×ch when gated)
    conv_w: Vec<f32>,
    conv_b: Vec<f32>,
    mixin: Dense, // condition → z_ch, no bias
    one: Dense,   // ch → ch
}

#[derive(Debug, Clone)]
struct ArraySpec {
    input: usize,
    condition: usize,
    channels: usize,
    head_size: usize,
    kernel: usize,
    gated: bool,
    act: Act,
    rechannel: Dense,
    layers: Vec<LayerSpec>,
    head: Dense,
}

#[derive(Debug, Clone)]
pub struct WaveNetSpec {
    arrays: Vec<ArraySpec>,
    head_scale: f32,
}

/// One LSTM layer: W `4H × (in+H)` row-major, b `4H`, initial h, initial c.
type LstmLayer = (Vec<f32>, Vec<f32>, Vec<f32>, Vec<f32>);

#[derive(Debug, Clone)]
pub struct LstmSpec {
    input: usize,
    hidden: usize,
    layers: Vec<LstmLayer>,
    head_w: Vec<f32>,
    head_b: f32,
}

#[derive(Debug, Clone)]
pub enum Arch {
    WaveNet(WaveNetSpec),
    Lstm(LstmSpec),
}

/// A parsed model, shared by every effect that uses it.
#[derive(Debug, Clone)]
pub struct ModelSpec {
    pub arch: Arch,
    pub sample_rate: Option<f32>,
    /// Output loudness measured by the trainer (dB), used to level models against each other.
    pub loudness: Option<f32>,
    pub name: Option<String>,
}

impl ModelSpec {
    pub fn parse(text: &str) -> Result<Self> {
        let v: Value = serde_json::from_str(text).context("not a .nam file (JSON)")?;
        let arch = v.get("architecture").and_then(Value::as_str).unwrap_or("");
        let cfg = v.get("config").ok_or_else(|| anyhow!("no config"))?;
        let weights: Vec<f32> = v
            .get("weights")
            .and_then(Value::as_array)
            .ok_or_else(|| anyhow!("no weights"))?
            .iter()
            .map(|x| {
                x.as_f64()
                    .map(|f| f as f32)
                    .ok_or_else(|| anyhow!("bad weight"))
            })
            .collect::<Result<_>>()?;
        let mut r = Weights { w: &weights, at: 0 };
        let arch = match arch {
            "WaveNet" => Arch::WaveNet(parse_wavenet(cfg, &mut r)?),
            "LSTM" => Arch::Lstm(parse_lstm(cfg, &mut r)?),
            other => bail!("{other:?} models aren't supported (WaveNet and LSTM are)"),
        };
        if r.at != weights.len() {
            bail!(
                "the model has {} weights but its layout uses {}",
                weights.len(),
                r.at
            );
        }
        let meta = v.get("metadata");
        Ok(Self {
            arch,
            sample_rate: v
                .get("sample_rate")
                .and_then(Value::as_f64)
                .map(|f| f as f32),
            loudness: meta
                .and_then(|m| m.get("loudness"))
                .and_then(Value::as_f64)
                .map(|f| f as f32),
            name: meta
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .map(str::to_string),
        })
    }
}

fn usize_of(v: &Value, k: &str) -> Result<usize> {
    v.get(k)
        .and_then(Value::as_u64)
        .map(|x| x as usize)
        .ok_or_else(|| anyhow!("config needs `{k}`"))
}

fn parse_wavenet(cfg: &Value, r: &mut Weights) -> Result<WaveNetSpec> {
    if cfg.get("head").is_some_and(|h| !h.is_null()) {
        bail!("WaveNet models with a post-stack head aren't supported yet");
    }
    if cfg.get("condition_dsp").is_some_and(|h| !h.is_null()) {
        bail!("WaveNet models with a condition DSP aren't supported yet");
    }
    let layers = cfg
        .get("layers")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("config needs `layers`"))?;
    let mut arrays = Vec::new();
    for l in layers {
        for unsupported in [
            "head1x1",
            "layer1x1",
            "film",
            "groups_input",
            "secondary_activation",
        ] {
            if l.get(unsupported)
                .is_some_and(|x| !x.is_null() && x != &Value::Bool(false))
            {
                // A1 models don't have these; newer layouts do.
                if !(unsupported == "layer1x1"
                    && l[unsupported].get("active").and_then(Value::as_bool) == Some(true))
                {
                    bail!("this WaveNet uses `{unsupported}`, which isn't supported yet");
                }
            }
        }
        let input = usize_of(l, "input_size")?;
        let condition = usize_of(l, "condition_size")?;
        let channels = usize_of(l, "channels")?;
        if l.get("bottleneck")
            .and_then(Value::as_u64)
            .is_some_and(|b| b as usize != channels)
        {
            bail!("bottlenecked WaveNets aren't supported yet");
        }
        let head_size = usize_of(l, "head_size")?;
        let kernel = usize_of(l, "kernel_size")?;
        let dilations: Vec<usize> = l
            .get("dilations")
            .and_then(Value::as_array)
            .ok_or_else(|| anyhow!("config needs `dilations`"))?
            .iter()
            .map(|d| {
                d.as_u64()
                    .map(|x| x as usize)
                    .ok_or_else(|| anyhow!("bad dilation"))
            })
            .collect::<Result<_>>()?;
        let gated = match l.get("gated") {
            Some(Value::Bool(b)) => *b,
            None | Some(Value::Null) => false,
            _ => bail!("gating modes other than on/off aren't supported yet"),
        };
        let act = Act::parse(l.get("activation").unwrap_or(&Value::Null))?;
        let head_bias = l.get("head_bias").and_then(Value::as_bool).unwrap_or(false);
        if channels == 0
            || kernel == 0
            || dilations.is_empty()
            || channels > 256
            || dilations.iter().any(|&d| d == 0 || d > 1 << 16)
        {
            bail!("unusual WaveNet sizes");
        }
        let z = if gated { 2 * channels } else { channels };
        let rechannel = Dense::read(r, input, channels, false)?;
        let mut ls = Vec::new();
        for &dilation in &dilations {
            // conv weights come as [o][i][k]; store as [k][o][i]
            let raw = r.take(z * channels * kernel)?;
            let mut conv_w = vec![0.0; kernel * z * channels];
            for o in 0..z {
                for i in 0..channels {
                    for k in 0..kernel {
                        conv_w[(k * z + o) * channels + i] = raw[(o * channels + i) * kernel + k];
                    }
                }
            }
            let conv_b = r.take(z)?;
            let mixin = Dense::read(r, condition, z, false)?;
            let one = Dense::read(r, channels, channels, true)?;
            ls.push(LayerSpec {
                dilation,
                conv_w,
                conv_b,
                mixin,
                one,
            });
        }
        let head = Dense::read(r, channels, head_size, head_bias)?;
        arrays.push(ArraySpec {
            input,
            condition,
            channels,
            head_size,
            kernel,
            gated,
            act,
            rechannel,
            layers: ls,
            head,
        });
    }
    if arrays.is_empty() {
        bail!("WaveNet without layers");
    }
    if arrays[0].input != 1 || arrays.iter().any(|a| a.condition != 1) {
        bail!("only mono-in WaveNets are supported");
    }
    for w in arrays.windows(2) {
        if w[1].input != w[0].channels || w[1].channels != w[0].head_size {
            bail!("layer arrays don't chain");
        }
    }
    if arrays.last().unwrap().head_size != 1 {
        bail!("only mono-out WaveNets are supported");
    }
    let head_scale = r.take(1)?[0];
    Ok(WaveNetSpec { arrays, head_scale })
}

fn parse_lstm(cfg: &Value, r: &mut Weights) -> Result<LstmSpec> {
    let input = usize_of(cfg, "input_size")?;
    let hidden = usize_of(cfg, "hidden_size")?;
    let num = usize_of(cfg, "num_layers")?;
    if input != 1 || hidden == 0 || hidden > 512 || num == 0 || num > 8 {
        bail!("unusual LSTM sizes");
    }
    let mut layers = Vec::new();
    for l in 0..num {
        let inp = if l == 0 { input } else { hidden };
        let w = r.take(4 * hidden * (inp + hidden))?;
        let b = r.take(4 * hidden)?;
        let h0 = r.take(hidden)?;
        let c0 = r.take(hidden)?;
        layers.push((w, b, h0, c0));
    }
    let head_w = r.take(hidden)?;
    let head_b = r.take(1)?[0];
    Ok(LstmSpec {
        input,
        hidden,
        layers,
        head_w,
        head_b,
    })
}

// ---------------------------------------------------------------- runtime

struct LayerState {
    /// `channels × (R + MAX_BLOCK)`: past R inputs, then this block.
    hist: Vec<f32>,
    r: usize,
}

struct ArrayState {
    layers: Vec<LayerState>,
}

struct WaveNetState {
    arrays: Vec<ArrayState>,
    x: Vec<f32>,        // current layer input (channels × MAX_BLOCK)
    z: Vec<f32>,        // pre/post activation (z_ch × MAX_BLOCK)
    next: Vec<f32>,     // layer output
    head_acc: Vec<f32>, // head accumulator (channels × MAX_BLOCK)
    head_out: Vec<f32>, // array head output (head_size × MAX_BLOCK)
    cond: Vec<f32>,     // condition = input (1 × MAX_BLOCK)
}

struct LstmState {
    /// per layer: [x | h] and c
    xh: Vec<Vec<f32>>,
    c: Vec<Vec<f32>>,
    ifgo: Vec<f32>,
}

enum State {
    WaveNet(WaveNetState),
    Lstm(LstmState),
}

/// One effect's instance of a model.
pub struct NamRunner {
    spec: Arc<ModelSpec>,
    state: State,
}

impl NamRunner {
    pub fn new(spec: Arc<ModelSpec>) -> Self {
        let state = match &spec.arch {
            Arch::WaveNet(w) => {
                let maxc = w
                    .arrays
                    .iter()
                    .map(|a| a.channels.max(a.input))
                    .max()
                    .unwrap_or(1);
                let maxz = w
                    .arrays
                    .iter()
                    .map(|a| if a.gated { 2 * a.channels } else { a.channels })
                    .max()
                    .unwrap_or(1);
                let arrays = w
                    .arrays
                    .iter()
                    .map(|a| ArrayState {
                        layers: a
                            .layers
                            .iter()
                            .map(|l| {
                                let r = (a.kernel - 1) * l.dilation;
                                LayerState {
                                    hist: vec![0.0; a.channels * (r + MAX_BLOCK)],
                                    r,
                                }
                            })
                            .collect(),
                    })
                    .collect();
                State::WaveNet(WaveNetState {
                    arrays,
                    x: vec![0.0; maxc * MAX_BLOCK],
                    z: vec![0.0; maxz * MAX_BLOCK],
                    next: vec![0.0; maxc * MAX_BLOCK],
                    head_acc: vec![0.0; maxc * MAX_BLOCK],
                    head_out: vec![0.0; maxc * MAX_BLOCK],
                    cond: vec![0.0; MAX_BLOCK],
                })
            }
            Arch::Lstm(l) => State::Lstm(LstmState {
                xh: l
                    .layers
                    .iter()
                    .enumerate()
                    .map(|(i, (_, _, h0, _))| {
                        let inp = if i == 0 { l.input } else { l.hidden };
                        let mut v = vec![0.0; inp + l.hidden];
                        v[inp..].copy_from_slice(h0);
                        v
                    })
                    .collect(),
                c: l.layers.iter().map(|(_, _, _, c0)| c0.clone()).collect(),
                ifgo: vec![0.0; 4 * l.hidden],
            }),
        };
        let mut r = Self { spec, state };
        r.prewarm();
        r
    }

    pub fn spec(&self) -> &ModelSpec {
        &self.spec
    }

    pub fn spec_arc(&self) -> Arc<ModelSpec> {
        self.spec.clone()
    }

    /// Samples of history the model looks at (WaveNet receptive field).
    pub fn receptive_field(&self) -> usize {
        match &self.spec.arch {
            Arch::WaveNet(w) => {
                w.arrays
                    .iter()
                    .map(|a| {
                        a.layers
                            .iter()
                            .map(|l| (a.kernel - 1) * l.dilation)
                            .sum::<usize>()
                    })
                    .sum::<usize>()
                    + 1
            }
            Arch::Lstm(_) => 0,
        }
    }

    /// Runs silence through the model so it starts settled (control thread).
    fn prewarm(&mut self) {
        let n = match &self.spec.arch {
            Arch::WaveNet(_) => self.receptive_field(),
            Arch::Lstm(_) => 24_000,
        };
        let mut buf = vec![0.0f32; MAX_BLOCK];
        let mut left = n;
        while left > 0 {
            let k = left.min(MAX_BLOCK);
            self.process(&mut buf[..k]);
            buf[..k].fill(0.0);
            left -= k;
        }
    }

    /// Mono in place.
    pub fn process(&mut self, io: &mut [f32]) {
        for chunk in io.chunks_mut(MAX_BLOCK) {
            match (&self.spec.arch, &mut self.state) {
                (Arch::WaveNet(w), State::WaveNet(s)) => wavenet_block(w, s, chunk),
                (Arch::Lstm(l), State::Lstm(s)) => {
                    for v in chunk.iter_mut() {
                        *v = lstm_sample(l, s, *v);
                    }
                }
                _ => {}
            }
        }
    }
}

fn wavenet_block(w: &WaveNetSpec, s: &mut WaveNetState, io: &mut [f32]) {
    let n = io.len();
    s.cond[..n].copy_from_slice(io);
    for (ai, (a, st)) in w.arrays.iter().zip(s.arrays.iter_mut()).enumerate() {
        // Layer-array input: the signal for the first, the previous array's output for later ones.
        if ai == 0 {
            a.rechannel.apply(&s.cond, &mut s.x, n, false);
        } else {
            s.next[..a.input * MAX_BLOCK].copy_from_slice(&s.x[..a.input * MAX_BLOCK]);
            a.rechannel.apply(&s.next, &mut s.x, n, false);
        }
        // Head accumulator: zero for the first array, the previous array's head output after.
        for c in 0..a.channels {
            let d = &mut s.head_acc[c * MAX_BLOCK..c * MAX_BLOCK + n];
            if ai == 0 {
                d.fill(0.0);
            } else {
                d.copy_from_slice(&s.head_out[c * MAX_BLOCK..c * MAX_BLOCK + n]);
            }
        }
        let ch = a.channels;
        let zc = if a.gated { 2 * ch } else { ch };
        for (l, ls) in a.layers.iter().zip(st.layers.iter_mut()) {
            let stride = ls.r + MAX_BLOCK;
            // Append this block's input to the history.
            for c in 0..ch {
                ls.hist[c * stride + ls.r..c * stride + ls.r + n]
                    .copy_from_slice(&s.x[c * MAX_BLOCK..c * MAX_BLOCK + n]);
            }
            // z = conv(x) + bias + mixin(condition)
            for o in 0..zc {
                let z = &mut s.z[o * MAX_BLOCK..o * MAX_BLOCK + n];
                z.fill(l.conv_b[o]);
                let m = l.mixin.w[o]; // condition_size == 1
                for (zv, cv) in z.iter_mut().zip(&s.cond[..n]) {
                    *zv += m * cv;
                }
                for k in 0..a.kernel {
                    // tap k reads x[t − d·(K−1−k)]
                    let back = l.dilation * (a.kernel - 1 - k);
                    let wrow = &l.conv_w[(k * zc + o) * ch..(k * zc + o + 1) * ch];
                    for (i, &wv) in wrow.iter().enumerate() {
                        let start = i * stride + ls.r - back;
                        let src = &ls.hist[start..start + n];
                        for (zv, sv) in z.iter_mut().zip(src) {
                            *zv += wv * sv;
                        }
                    }
                }
            }
            // Activation (gated: act(top) · sigmoid(bottom))
            for c in 0..ch {
                for t in 0..n {
                    let v = a.act.apply(s.z[c * MAX_BLOCK + t]);
                    s.z[c * MAX_BLOCK + t] = if a.gated {
                        v * sigmoid(s.z[(c + ch) * MAX_BLOCK + t])
                    } else {
                        v
                    };
                }
            }
            // Head skip + residual: next = x + 1x1(z)
            for c in 0..ch {
                for t in 0..n {
                    s.head_acc[c * MAX_BLOCK + t] += s.z[c * MAX_BLOCK + t];
                }
            }
            l.one.apply(&s.z, &mut s.next, n, false);
            for c in 0..ch {
                for t in 0..n {
                    s.next[c * MAX_BLOCK + t] += s.x[c * MAX_BLOCK + t];
                }
            }
            std::mem::swap(&mut s.x, &mut s.next);
            // Keep the last R inputs for the next block.
            for c in 0..ch {
                let base = c * stride;
                ls.hist.copy_within(base + n..base + n + ls.r, base);
            }
        }
        a.head.apply(&s.head_acc, &mut s.head_out, n, false);
    }
    for (o, h) in io.iter_mut().zip(&s.head_out[..n]) {
        *o = h * w.head_scale;
    }
}

fn lstm_sample(l: &LstmSpec, s: &mut LstmState, x: f32) -> f32 {
    let h = l.hidden;
    for (li, (w, b, _, _)) in l.layers.iter().enumerate() {
        let inp = if li == 0 { l.input } else { h };
        if li == 0 {
            s.xh[0][0] = x;
        } else {
            let (prev, cur) = s.xh.split_at_mut(li);
            let p = &prev[li - 1];
            let pin = if li - 1 == 0 { l.input } else { h };
            cur[0][..h].copy_from_slice(&p[pin..pin + h]);
        }
        let xh = &s.xh[li];
        let cols = inp + h;
        for (r, g) in s.ifgo.iter_mut().enumerate() {
            let row = &w[r * cols..(r + 1) * cols];
            *g = b[r] + row.iter().zip(xh).map(|(a, b)| a * b).sum::<f32>();
        }
        let c = &mut s.c[li];
        for (i, ci) in c.iter_mut().enumerate() {
            *ci = sigmoid(s.ifgo[h + i]) * *ci + sigmoid(s.ifgo[i]) * fast_tanh(s.ifgo[2 * h + i]);
        }
        let xh = &mut s.xh[li];
        for (i, ci) in c.iter().enumerate() {
            xh[inp + i] = sigmoid(s.ifgo[3 * h + i]) * fast_tanh(*ci);
        }
    }
    let last = s.xh.last().unwrap();
    let off = last.len() - h;
    l.head_b
        + last[off..]
            .iter()
            .zip(&l.head_w)
            .map(|(a, b)| a * b)
            .sum::<f32>()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A tiny WaveNet built by hand: checks the parser's counting and a known output.
    #[test]
    fn rejects_wrong_weight_counts() {
        // rechannel 1 + conv 2 + bias 1 + mixin 1 + 1x1 2 + head 1 + head_scale 1 = 9
        let cfg = r#"{"version":"0.5.4","architecture":"WaveNet","config":{"layers":[{"input_size":1,"condition_size":1,"head_size":1,"channels":1,"kernel_size":2,"dilations":[1],"activation":"Tanh","gated":false,"head_bias":false}],"head":null,"head_scale":1.0},"weights":%%}"#;
        ModelSpec::parse(&cfg.replace("%%", "[1,1,1,0,0,1,1,0,1]")).unwrap();
        assert!(
            ModelSpec::parse(&cfg.replace("%%", "[1,1,1,0,0,1,1,0]")).is_err(),
            "one short"
        );
        assert!(
            ModelSpec::parse(&cfg.replace("%%", "[1,1,1,0,0,1,1,0,1,1]")).is_err(),
            "one too many"
        );
    }

    #[test]
    fn hand_built_wavenet_matches_hand_maths() {
        // rechannel 1→1 (w=1); layer: conv k=2 d=1 [w_old=0.5, w_now=1], bias 0; mixin 0;
        // 1x1 w=1 b=0; head 1→1 w=1; head_scale 1.
        let cfg = r#"{"version":"0.5.4","architecture":"WaveNet","config":{"layers":[{"input_size":1,"condition_size":1,"head_size":1,"channels":1,"kernel_size":2,"dilations":[1],"activation":"Hardtanh","gated":false,"head_bias":false}],"head":null,"head_scale":1.0},"weights":[1, 0.5,1, 0, 0, 1,0, 1, 1]}"#;
        let spec = Arc::new(ModelSpec::parse(cfg).unwrap());
        let mut r = NamRunner::new(spec);
        let mut x = [0.2f32, 0.4, -0.6, 0.0];
        r.process(&mut x);
        // z[t] = hardtanh(x[t] + 0.5·x[t−1]); head = z
        let want = [0.2, 0.4 + 0.1, -0.6 + 0.2, -0.3];
        for (a, b) in x.iter().zip(want) {
            assert!((a - b).abs() < 1e-6, "{x:?}");
        }
    }

    #[test]
    fn fast_tanh_is_close() {
        for i in -50..=50 {
            let x = i as f32 / 10.0;
            assert!((fast_tanh(x) - x.tanh()).abs() < 2e-3, "{x}");
        }
    }
}
