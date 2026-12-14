//! NumPy numerics that affect the last bits of results: pairwise summation and PCG64 streams.

use std::ops::{Add, AddAssign};

/// `np.add.reduce` over a contiguous run (NumPy's `pairwise_sum`, block size 128).
pub fn pairwise<T: Copy + Default + Add<Output = T> + AddAssign>(a: &[T]) -> T {
    let n = a.len();
    if n < 8 {
        let mut res = T::default();
        for &x in a {
            res += x;
        }
        res
    } else if n <= 128 {
        let mut r = [T::default(); 8];
        r.copy_from_slice(&a[..8]);
        let tail = n - n % 8;
        let mut i = 8;
        while i < tail {
            for j in 0..8 {
                r[j] += a[i + j];
            }
            i += 8;
        }
        let mut res = ((r[0] + r[1]) + (r[2] + r[3])) + ((r[4] + r[5]) + (r[6] + r[7]));
        for &x in &a[tail..] {
            res += x;
        }
        res
    } else {
        let mut n2 = n / 2;
        n2 -= n2 % 8;
        pairwise(&a[..n2]) + pairwise(&a[n2..])
    }
}

pub fn pairwise_sum(a: &[f64]) -> f64 {
    pairwise(a)
}

/// `np.mean` of a contiguous float64 run.
pub fn mean(a: &[f64]) -> f64 {
    pairwise(a) / a.len() as f64
}

/// `np.random.SeedSequence(entropy).generate_state(n_words, np.uint64)` for a small integer seed.
pub fn seed_sequence(entropy: u64, n_words: usize) -> Vec<u64> {
    const INIT_A: u32 = 0x43b0_d7e5;
    const MULT_A: u32 = 0x931e_8875;
    const INIT_B: u32 = 0x8b51_f9dd;
    const MULT_B: u32 = 0x58f3_8ded;
    const MIX_MULT_L: u32 = 0xca01_f9dd;
    const MIX_MULT_R: u32 = 0x4973_f715;
    let mut words: Vec<u32> = vec![];
    let mut e = entropy;
    loop {
        words.push(e as u32);
        e >>= 32;
        if e == 0 {
            break;
        }
    }
    let mut hash_const = INIT_A;
    let hashmix = |value: u32, hash_const: &mut u32| -> u32 {
        let mut v = value ^ *hash_const;
        *hash_const = hash_const.wrapping_mul(MULT_A);
        v = v.wrapping_mul(*hash_const);
        v ^ (v >> 16)
    };
    let mix = |x: u32, y: u32| -> u32 {
        let r = MIX_MULT_L
            .wrapping_mul(x)
            .wrapping_sub(MIX_MULT_R.wrapping_mul(y));
        r ^ (r >> 16)
    };
    let mut pool = [0u32; 4];
    for (i, slot) in pool.iter_mut().enumerate() {
        *slot = hashmix(words.get(i).copied().unwrap_or(0), &mut hash_const);
    }
    for src in 0..4 {
        for dst in 0..4 {
            if src != dst {
                let h = hashmix(pool[src], &mut hash_const);
                pool[dst] = mix(pool[dst], h);
            }
        }
    }
    for &w in words.iter().skip(4) {
        for dst in 0..4 {
            let h = hashmix(w, &mut hash_const);
            pool[dst] = mix(pool[dst], h);
        }
    }
    let mut hash_b = INIT_B;
    let mut state32 = Vec::with_capacity(2 * n_words);
    for i in 0..2 * n_words {
        let mut v = pool[i % 4] ^ hash_b;
        hash_b = hash_b.wrapping_mul(MULT_B);
        v = v.wrapping_mul(hash_b);
        v ^= v >> 16;
        state32.push(v);
    }
    state32
        .chunks_exact(2)
        .map(|c| u64::from(c[0]) | (u64::from(c[1]) << 32))
        .collect()
}

const PCG_MULT: u128 = (2549297995355413924u128 << 64) | 4865540595714422341u128;

/// `np.random.default_rng(seed)`: PCG64 with the `Generator` sampling routines used by C4.
pub struct Generator {
    state: u128,
    inc: u128,
    has_uint32: bool,
    uinteger: u32,
}

impl Generator {
    pub fn new(seed: u64) -> Self {
        let words = seed_sequence(seed, 4);
        let initstate = (u128::from(words[0]) << 64) | u128::from(words[1]);
        let initseq = (u128::from(words[2]) << 64) | u128::from(words[3]);
        let mut g = Generator {
            state: 0,
            inc: (initseq << 1) | 1,
            has_uint32: false,
            uinteger: 0,
        };
        g.step();
        g.state = g.state.wrapping_add(initstate);
        g.step();
        g
    }

    fn step(&mut self) {
        self.state = self.state.wrapping_mul(PCG_MULT).wrapping_add(self.inc);
    }

    pub fn next_u64(&mut self) -> u64 {
        self.step();
        let s = self.state;
        let rot = (s >> 122) as u32;
        (((s >> 64) as u64) ^ (s as u64)).rotate_right(rot)
    }

    pub fn next_u32(&mut self) -> u32 {
        if self.has_uint32 {
            self.has_uint32 = false;
            return self.uinteger;
        }
        let next = self.next_u64();
        self.has_uint32 = true;
        self.uinteger = (next >> 32) as u32;
        next as u32
    }

    /// `Generator.random()`.
    pub fn random(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 * (1.0 / 9007199254740992.0)
    }

    /// `random_interval(bitgen, max)`.
    fn interval(&mut self, max: u64) -> u64 {
        if max == 0 {
            return 0;
        }
        let mut mask = max;
        for s in [1, 2, 4, 8, 16, 32] {
            mask |= mask >> s;
        }
        if max <= 0xffff_ffff {
            loop {
                let v = u64::from(self.next_u32()) & mask;
                if v <= max {
                    return v;
                }
            }
        }
        loop {
            let v = self.next_u64() & mask;
            if v <= max {
                return v;
            }
        }
    }

    /// `Generator.permutation(n)`.
    pub fn permutation(&mut self, n: usize) -> Vec<usize> {
        let mut x: Vec<usize> = (0..n).collect();
        for i in (1..n).rev() {
            let j = self.interval(i as u64) as usize;
            x.swap(i, j);
        }
        x
    }

    /// The index sampled by `Generator.choice(len(p), p=p)` for one draw.
    pub fn choice_index(&mut self, cdf: &[f64]) -> usize {
        let u = self.random();
        cdf.partition_point(|&c| c <= u)
    }
}

/// The normalized cumulative distribution `choice` searches, after its validity checks.
pub fn choice_cdf(p: &[f64]) -> Result<Vec<f64>, &'static str> {
    if p.is_empty() {
        return Err("a cannot be empty unless no samples are taken");
    }
    if p.iter().any(|v| !v.is_finite()) {
        return Err("probabilities contain NaN");
    }
    if p.iter().any(|&v| v < 0.0) {
        return Err("probabilities are not non-negative");
    }
    // kahan_sum
    let mut sum = p[0];
    let mut c = 0.0;
    for &v in &p[1..] {
        let y = v - c;
        let t = sum + y;
        c = (t - sum) - y;
        sum = t;
    }
    if (sum - 1.0).abs() > f64::EPSILON.sqrt() {
        return Err("probabilities do not sum to 1");
    }
    let mut cdf = Vec::with_capacity(p.len());
    let mut acc = 0.0;
    for &v in p {
        acc += v;
        cdf.push(acc);
    }
    let last = cdf[cdf.len() - 1];
    for v in cdf.iter_mut() {
        *v /= last;
    }
    Ok(cdf)
}

#[cfg(test)]
mod tests {
    #[test]
    fn small_sums_are_sequential() {
        let a = [1e16, 1.0, -1e16, 1.0];
        assert_eq!(super::pairwise_sum(&a), ((1e16 + 1.0) + -1e16) + 1.0);
    }

    /// Reference values from `np.random.default_rng(18)` (NumPy 2.x).
    #[test]
    fn pcg64_matches_numpy_default_rng() {
        let mut g = super::Generator::new(18);
        assert_eq!(
            [g.next_u64(), g.next_u64(), g.next_u64()],
            [
                7365891331912295379,
                13233964983552139647,
                5180276062207540465
            ]
        );
        let mut g = super::Generator::new(18);
        assert_eq!(g.random(), 0.39930576921757277);
        assert_eq!(g.permutation(7), [2, 3, 4, 0, 5, 6, 1]);
        assert_eq!(g.permutation(300)[..5], [269, 183, 95, 145, 217]);
        assert_eq!(g.random(), 0.4876019911469517);
        let mut g = super::Generator::new(18);
        let cdf = super::choice_cdf(&[0.2, 0.5, 0.3]).unwrap();
        let draws: Vec<usize> = (0..5).map(|_| g.choice_index(&cdf)).collect();
        assert_eq!(draws, [1, 2, 1, 0, 2]);
        assert_eq!(g.choice_index(&cdf), 1);
        assert_eq!(g.random(), 0.6443209621512465);
    }
}
