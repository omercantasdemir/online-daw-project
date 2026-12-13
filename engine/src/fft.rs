//! Small radix-2 FFT for the cab convolution (sizes are powers of two, planned once, no
//! allocation per call).
//
// QUESTION: own FFT vs the `rustfft` crate. This keeps the engine dependency-free and is plenty
// for 128-point transforms; `rustfft` would be faster (SIMD) if bigger IRs or many cab tracks
// ever become a CPU problem.

use std::ops::{Add, AddAssign, Div, Mul, Sub};

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct C32 {
    pub re: f32,
    pub im: f32,
}

impl C32 {
    pub const fn new(re: f32, im: f32) -> Self {
        Self { re, im }
    }
    pub fn from_polar(r: f32, theta: f32) -> Self {
        Self::new(r * theta.cos(), r * theta.sin())
    }
    pub fn norm(self) -> f32 {
        self.re.hypot(self.im)
    }
}

impl Add for C32 {
    type Output = C32;
    fn add(self, o: C32) -> C32 {
        C32::new(self.re + o.re, self.im + o.im)
    }
}
impl AddAssign for C32 {
    fn add_assign(&mut self, o: C32) {
        self.re += o.re;
        self.im += o.im;
    }
}
impl Sub for C32 {
    type Output = C32;
    fn sub(self, o: C32) -> C32 {
        C32::new(self.re - o.re, self.im - o.im)
    }
}
impl Mul for C32 {
    type Output = C32;
    fn mul(self, o: C32) -> C32 {
        C32::new(
            self.re * o.re - self.im * o.im,
            self.re * o.im + self.im * o.re,
        )
    }
}
impl Mul<f32> for C32 {
    type Output = C32;
    fn mul(self, k: f32) -> C32 {
        C32::new(self.re * k, self.im * k)
    }
}
impl Div for C32 {
    type Output = C32;
    fn div(self, o: C32) -> C32 {
        let d = o.re * o.re + o.im * o.im;
        C32::new(
            (self.re * o.re + self.im * o.im) / d,
            (self.im * o.re - self.re * o.im) / d,
        )
    }
}

#[derive(Clone)]
pub struct Fft {
    n: usize,
    twiddles: Vec<C32>, // e^{-2πik/n}, k < n/2
    rev: Vec<u32>,
}

impl Fft {
    pub fn new(n: usize) -> Self {
        assert!(
            n.is_power_of_two() && n >= 2,
            "FFT size must be a power of two"
        );
        let bits = n.trailing_zeros();
        let twiddles = (0..n / 2)
            .map(|k| C32::from_polar(1.0, -std::f32::consts::TAU * k as f32 / n as f32))
            .collect();
        let rev = (0..n as u32)
            .map(|i| i.reverse_bits() >> (32 - bits))
            .collect();
        Self { n, twiddles, rev }
    }

    pub fn len(&self) -> usize {
        self.n
    }

    pub fn is_empty(&self) -> bool {
        self.n == 0
    }

    /// In-place transform. `inverse` doesn't scale (divide by `n` yourself).
    pub fn process(&self, x: &mut [C32], inverse: bool) {
        let n = self.n;
        debug_assert_eq!(x.len(), n);
        for (i, &r) in self.rev.iter().enumerate() {
            let j = r as usize;
            if j > i {
                x.swap(i, j);
            }
        }
        let mut len = 2;
        while len <= n {
            let step = n / len;
            for start in (0..n).step_by(len) {
                for k in 0..len / 2 {
                    let mut w = self.twiddles[k * step];
                    if inverse {
                        w.im = -w.im;
                    }
                    let a = x[start + k];
                    let b = x[start + k + len / 2] * w;
                    x[start + k] = a + b;
                    x[start + k + len / 2] = a - b;
                }
            }
            len *= 2;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_dft_and_inverts() {
        let n = 16;
        let x: Vec<C32> = (0..n)
            .map(|i| C32::new((i as f32 * 0.7).sin(), (i as f32 * 0.3).cos()))
            .collect();
        let mut y = x.clone();
        let f = Fft::new(n);
        f.process(&mut y, false);
        for (k, yk) in y.iter().enumerate() {
            let mut d = C32::default();
            for (j, xj) in x.iter().enumerate() {
                d += *xj * C32::from_polar(1.0, -std::f32::consts::TAU * (j * k) as f32 / n as f32);
            }
            assert!((d - *yk).norm() < 1e-4);
        }
        f.process(&mut y, true);
        for (a, b) in y.iter().zip(&x) {
            assert!((*a * (1.0 / n as f32) - *b).norm() < 1e-5);
        }
    }
}
