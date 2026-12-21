//! Bit-exact port of NumPy `np.random.default_rng(0)` (`PCG64`) and `grouped_folds`.

const SEED0_STATE: u128 = 35_399_562_948_360_463_058_890_781_895_381_311_971;
const SEED0_INC: u128 = 87_136_372_517_582_989_555_478_159_403_783_844_777;
const PCG_MULT: u128 = (2_549_297_995_355_413_924u128 << 64) | 4_865_540_595_714_422_341u128;

pub(crate) struct Pcg64 {
    state: u128,
    inc: u128,
    has_u32: bool,
    u32_buf: u32,
}

impl Pcg64 {
    pub(crate) fn seed0() -> Self {
        Self {
            state: SEED0_STATE,
            inc: SEED0_INC,
            has_u32: false,
            u32_buf: 0,
        }
    }

    #[inline]
    pub(crate) fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_mul(PCG_MULT).wrapping_add(self.inc);
        let xorshifted = ((self.state >> 64) as u64) ^ (self.state as u64);
        let rot = (self.state >> 122) as u32;
        xorshifted.rotate_right(rot)
    }

    #[inline]
    fn next_u32(&mut self) -> u32 {
        if self.has_u32 {
            self.has_u32 = false;
            return self.u32_buf;
        }
        let v = self.next_u64();
        self.has_u32 = true;
        self.u32_buf = (v >> 32) as u32;
        v as u32
    }

    /// Exact port of NumPy `random_interval` (32-bit masked rejection when `max <= u32::MAX`).
    #[inline]
    fn random_interval(&mut self, max_inclusive: u64) -> u64 {
        if max_inclusive == 0 {
            return 0;
        }
        if max_inclusive <= u32::MAX as u64 {
            let max32 = max_inclusive as u32;
            let mut mask = max32;
            mask |= mask >> 1;
            mask |= mask >> 2;
            mask |= mask >> 4;
            mask |= mask >> 8;
            mask |= mask >> 16;
            loop {
                let v = self.next_u32() & mask;
                if v <= max32 {
                    return v as u64;
                }
            }
        }
        let mut mask = max_inclusive;
        mask |= mask >> 1;
        mask |= mask >> 2;
        mask |= mask >> 4;
        mask |= mask >> 8;
        mask |= mask >> 16;
        mask |= mask >> 32;
        loop {
            let v = self.next_u64() & mask;
            if v <= max_inclusive {
                return v;
            }
        }
    }

    /// Exact port of `np.random.default_rng(0).permutation(n)`.
    pub(crate) fn permutation(&mut self, n: usize) -> Vec<usize> {
        let mut arr: Vec<usize> = (0..n).collect();
        for i in (1..n).rev() {
            let j = self.random_interval(i as u64) as usize;
            arr.swap(i, j);
        }
        arr
    }
}

/// Exact port of `estimator.grouped_folds(matches, k=5, seed=0)` when `inverse` maps
/// each row to its sorted unique match index `0..n_keys`.
pub(crate) fn grouped_folds_sorted_keys(
    n_keys: usize,
    inverse: &[u32],
    k: usize,
) -> Option<Vec<i32>> {
    if k.min(n_keys) < 2 {
        return None;
    }
    let perm = Pcg64::seed0().permutation(n_keys);
    let fold_of_key: Vec<i32> = perm.into_iter().map(|v| (v % k) as i32).collect();
    Some(
        inverse
            .iter()
            .map(|&idx| fold_of_key[idx as usize])
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_numpy_default_rng_0_permutation() {
        assert_eq!(Pcg64::seed0().permutation(2), vec![0, 1]);
        assert_eq!(Pcg64::seed0().permutation(5), vec![2, 4, 3, 0, 1]);
        assert_eq!(
            Pcg64::seed0().permutation(10),
            vec![4, 6, 2, 7, 3, 5, 9, 0, 8, 1]
        );
        assert_eq!(
            Pcg64::seed0().permutation(17)[..12],
            [2, 10, 3, 11, 0, 4, 7, 5, 16, 12, 13, 6]
        );
        assert_eq!(
            Pcg64::seed0().permutation(100)[..12],
            [82, 36, 20, 5, 93, 16, 94, 52, 72, 90, 83, 13]
        );
    }
}
