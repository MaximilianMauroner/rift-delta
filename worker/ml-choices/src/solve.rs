//! Native parallel batch solver for C3 direct overlap-AIPW item comparisons.
//!
//! Protocol (`rift-ml-choices --solve-direct [--threads N]`):
//! Reads a binary stream from stdin and writes fixed-size binary results to stdout.
//!
//! Request header:
//!   magic: [u8; 4] = b"C3DR"
//!   version: u32 LE = 1
//!   count: u32 LE (number of independent problems)
//!
//! Each problem:
//!   n: u32 LE
//!   p: u32 LE
//!   weighted: u8 (0 = all weights 1.0, 1 = f64[n] weights follow)
//!   x: f64[n * p] LE (row-major)
//!   t: f64[n] LE (0.0 or 1.0)
//!   y: f64[n] LE (0.0 or 1.0)
//!   z0: f64[n] LE
//!   w: f64[n] LE (only if weighted == 1)
//!   folds: i32[n] LE
//!   match_codes: u32[n] LE
//!   player_codes: u32[n] LE
//!   pair_codes: u32[n] LE
//!
//! Response:
//!   magic: [u8; 4] = b"C3DR"
//!   version: u32 LE = 1
//!   count: u32 LE
//!   For each problem (in input order):
//!     ok: u8 (1 = finite se > 0, 0 = failed/invalid)
//!     delta: f64 LE
//!     se: f64 LE
//!     n_eff: f64 LE
//!     share: f64 LE
//!     overlap: f64 LE
//!     imbalance: f64 LE

use std::io::{self, BufReader, BufWriter, Read, Write};

use anyhow::{Context, Result, bail};
use rayon::prelude::*;

#[cfg(target_os = "linux")]
mod blas {
    use std::ffi::{c_char, c_int, c_void};
    use std::sync::OnceLock;

    const RTLD_LAZY: c_int = 1;
    const RTLD_LOCAL: c_int = 0;
    const CBLAS_ROW_MAJOR: c_int = 101;
    const CBLAS_NO_TRANS: c_int = 111;
    const CBLAS_TRANS: c_int = 112;
    const CBLAS_LOWER: c_int = 122;

    type DsyrkFn = unsafe extern "C" fn(
        order: c_int,
        uplo: c_int,
        trans: c_int,
        n: c_int,
        k: c_int,
        alpha: f64,
        a: *const f64,
        lda: c_int,
        beta: f64,
        c: *mut f64,
        ldc: c_int,
    );
    type DgemvFn = unsafe extern "C" fn(
        order: c_int,
        trans: c_int,
        m: c_int,
        n: c_int,
        alpha: f64,
        a: *const f64,
        lda: c_int,
        x: *const f64,
        incx: c_int,
        beta: f64,
        y: *mut f64,
        incy: c_int,
    );
    type SetThreadsFn = unsafe extern "C" fn(c_int);

    #[link(name = "dl")]
    unsafe extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> c_int;
    }

    struct Api {
        dsyrk: DsyrkFn,
        dgemv: DgemvFn,
    }

    unsafe impl Send for Api {}
    unsafe impl Sync for Api {}

    static API: OnceLock<Option<Api>> = OnceLock::new();

    fn api() -> Option<&'static Api> {
        API.get_or_init(|| {
            if std::env::var("RIFT_ML_DISABLE_BLAS").ok().as_deref() == Some("1") {
                return None;
            }
            const CANDIDATES: &[&[u8]] = &[
                b"libopenblas.so.0\0",
                b"libopenblas.so\0",
                b"/lib/x86_64-linux-gnu/libopenblas.so.0\0",
                b"/usr/lib/x86_64-linux-gnu/libopenblas.so.0\0",
            ];
            unsafe {
                let mut handle = std::ptr::null_mut();
                for name in CANDIDATES {
                    handle = dlopen(name.as_ptr().cast(), RTLD_LAZY | RTLD_LOCAL);
                    if !handle.is_null() {
                        break;
                    }
                }
                if handle.is_null() {
                    return None;
                }
                let set_thr = dlsym(handle, c"openblas_set_num_threads".as_ptr());
                if !set_thr.is_null() {
                    let f: SetThreadsFn = std::mem::transmute::<*mut c_void, SetThreadsFn>(set_thr);
                    f(1);
                }
                let p_syrk = dlsym(handle, c"cblas_dsyrk".as_ptr());
                let p_gemv = dlsym(handle, c"cblas_dgemv".as_ptr());
                if p_syrk.is_null() || p_gemv.is_null() {
                    dlclose(handle);
                    return None;
                }
                Some(Api {
                    dsyrk: std::mem::transmute::<*mut c_void, DsyrkFn>(p_syrk),
                    dgemv: std::mem::transmute::<*mut c_void, DgemvFn>(p_gemv),
                })
            }
        })
        .as_ref()
    }

    pub(crate) fn available() -> bool {
        api().is_some()
    }

    /// Computes lower triangle of `h = a^T * a` where `a` is `(m, q)` row-major with stride `lda`.
    pub(crate) fn dsyrk_lower(m: usize, q: usize, a: &[f64], lda: usize, h: &mut [f64]) -> bool {
        let Some(api) = api() else {
            return false;
        };
        if m == 0 || q == 0 || lda < q {
            return false;
        }
        let (Ok(mi), Ok(qi), Ok(ldai)) =
            (c_int::try_from(m), c_int::try_from(q), c_int::try_from(lda))
        else {
            return false;
        };
        let Some(a_need) = m.checked_mul(lda) else {
            return false;
        };
        let Some(h_need) = q.checked_mul(q) else {
            return false;
        };
        if a.len() < a_need || h.len() < h_need {
            return false;
        }
        unsafe {
            (api.dsyrk)(
                CBLAS_ROW_MAJOR,
                CBLAS_LOWER,
                CBLAS_TRANS,
                qi,
                mi,
                1.0,
                a.as_ptr(),
                ldai,
                0.0,
                h.as_mut_ptr(),
                qi,
            );
        }
        true
    }

    /// Computes `y = alpha * a * x + beta * y` where `a` is `(m, q)` row-major with stride `lda`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn dgemv_notrans(
        m: usize,
        q: usize,
        alpha: f64,
        a: &[f64],
        lda: usize,
        x: &[f64],
        beta: f64,
        y: &mut [f64],
    ) -> bool {
        let Some(api) = api() else {
            return false;
        };
        if m == 0 || q == 0 || lda < q {
            return false;
        }
        let (Ok(mi), Ok(qi), Ok(ldai)) =
            (c_int::try_from(m), c_int::try_from(q), c_int::try_from(lda))
        else {
            return false;
        };
        let Some(a_need) = m.checked_mul(lda) else {
            return false;
        };
        if a.len() < a_need || x.len() < q || y.len() < m {
            return false;
        }
        unsafe {
            (api.dgemv)(
                CBLAS_ROW_MAJOR,
                CBLAS_NO_TRANS,
                mi,
                qi,
                alpha,
                a.as_ptr(),
                ldai,
                x.as_ptr(),
                1,
                beta,
                y.as_mut_ptr(),
                1,
            );
        }
        true
    }

    /// Computes `y = a^T * x` where `a` is `(m, q)` row-major with stride `lda`.
    pub(crate) fn dgemv_trans(
        m: usize,
        q: usize,
        a: &[f64],
        lda: usize,
        x: &[f64],
        y: &mut [f64],
    ) -> bool {
        let Some(api) = api() else {
            return false;
        };
        if m == 0 || q == 0 || lda < q {
            return false;
        }
        let (Ok(mi), Ok(qi), Ok(ldai)) =
            (c_int::try_from(m), c_int::try_from(q), c_int::try_from(lda))
        else {
            return false;
        };
        let Some(a_need) = m.checked_mul(lda) else {
            return false;
        };
        if a.len() < a_need || x.len() < m || y.len() < q {
            return false;
        }
        unsafe {
            (api.dgemv)(
                CBLAS_ROW_MAJOR,
                CBLAS_TRANS,
                mi,
                qi,
                1.0,
                a.as_ptr(),
                ldai,
                x.as_ptr(),
                1,
                0.0,
                y.as_mut_ptr(),
                1,
            );
        }
        true
    }
}

#[cfg(not(target_os = "linux"))]
mod blas {
    pub(crate) fn available() -> bool {
        false
    }
    pub(crate) fn dsyrk_lower(
        _m: usize,
        _q: usize,
        _a: &[f64],
        _lda: usize,
        _h: &mut [f64],
    ) -> bool {
        false
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn dgemv_notrans(
        _m: usize,
        _q: usize,
        _alpha: f64,
        _a: &[f64],
        _lda: usize,
        _x: &[f64],
        _beta: f64,
        _y: &mut [f64],
    ) -> bool {
        false
    }
    pub(crate) fn dgemv_trans(
        _m: usize,
        _q: usize,
        _a: &[f64],
        _lda: usize,
        _x: &[f64],
        _y: &mut [f64],
    ) -> bool {
        false
    }
}

const MAGIC: &[u8; 4] = b"C3DR";
const VERSION: u32 = 1;

pub(crate) struct Problem {
    pub(crate) n: usize,
    pub(crate) p: usize,
    pub(crate) x: Vec<f64>,
    pub(crate) t: Vec<f64>,
    pub(crate) y: Vec<f64>,
    pub(crate) z0: Vec<f64>,
    pub(crate) w: Vec<f64>,
    pub(crate) folds: Vec<i32>,
    pub(crate) match_codes: Vec<u32>,
    pub(crate) player_codes: Vec<u32>,
    pub(crate) pair_codes: Vec<u32>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct SolveResult {
    pub(crate) ok: u8,
    pub(crate) delta: f64,
    pub(crate) se: f64,
    pub(crate) n_eff: f64,
    pub(crate) share: f64,
    pub(crate) overlap: f64,
    pub(crate) imbalance: f64,
}

fn read_u32<R: Read>(r: &mut R) -> Result<u32> {
    let mut buf = [0u8; 4];
    r.read_exact(&mut buf)?;
    Ok(u32::from_le_bytes(buf))
}

fn read_u8<R: Read>(r: &mut R) -> Result<u8> {
    let mut buf = [0u8; 1];
    r.read_exact(&mut buf)?;
    Ok(buf[0])
}

fn read_f64_vec<R: Read>(r: &mut R, len: usize) -> Result<Vec<f64>> {
    let mut bytes = vec![0u8; len * 8];
    r.read_exact(&mut bytes)?;
    let (chunks, _) = bytes.as_chunks::<8>();
    Ok(chunks.iter().map(|c| f64::from_le_bytes(*c)).collect())
}

fn read_i32_vec<R: Read>(r: &mut R, len: usize) -> Result<Vec<i32>> {
    let mut bytes = vec![0u8; len * 4];
    r.read_exact(&mut bytes)?;
    let (chunks, _) = bytes.as_chunks::<4>();
    Ok(chunks.iter().map(|c| i32::from_le_bytes(*c)).collect())
}

fn read_u32_vec<R: Read>(r: &mut R, len: usize) -> Result<Vec<u32>> {
    let mut bytes = vec![0u8; len * 4];
    r.read_exact(&mut bytes)?;
    let (chunks, _) = bytes.as_chunks::<4>();
    Ok(chunks.iter().map(|c| u32::from_le_bytes(*c)).collect())
}

#[inline]
pub(crate) fn expit(v: f64) -> f64 {
    if v >= 0.0 {
        1.0 / (1.0 + (-v).exp())
    } else {
        let e = v.exp();
        e / (1.0 + e)
    }
}

#[inline]
fn logaddexp0(v: f64) -> f64 {
    if v > 0.0 {
        v + (-v).exp().ln_1p()
    } else {
        v.exp().ln_1p()
    }
}

/// Solve symmetric positive-definite `A x = b` via Cholesky `L L^T = A`.
/// Falls back to Gaussian elimination with partial pivoting if Cholesky fails.
fn solve_spd(a: &[f64], b: &[f64], q: usize) -> Option<Vec<f64>> {
    if let Some(l) = cholesky(a, q) {
        return Some(cholesky_solve(&l, b, q));
    }
    solve_lu(a, b, q)
}

fn cholesky(a: &[f64], q: usize) -> Option<Vec<f64>> {
    let mut l = vec![0.0f64; q * q];
    for i in 0..q {
        for j in 0..=i {
            let mut sum = a[i * q + j];
            let li = &l[i * q..i * q + j];
            let lj = &l[j * q..j * q + j];
            for k in 0..j {
                sum -= li[k] * lj[k];
            }
            if i == j {
                if !sum.is_finite() || sum <= 0.0 {
                    return None;
                }
                l[i * q + j] = sum.sqrt();
            } else {
                l[i * q + j] = sum / l[j * q + j];
            }
        }
    }
    Some(l)
}

fn cholesky_solve(l: &[f64], b: &[f64], q: usize) -> Vec<f64> {
    let mut y = vec![0.0f64; q];
    for i in 0..q {
        let mut sum = b[i];
        let li = &l[i * q..i * q + i];
        for j in 0..i {
            sum -= li[j] * y[j];
        }
        y[i] = sum / l[i * q + i];
    }
    let mut x = vec![0.0f64; q];
    for i in (0..q).rev() {
        let mut sum = y[i];
        for j in (i + 1)..q {
            sum -= l[j * q + i] * x[j];
        }
        x[i] = sum / l[i * q + i];
    }
    x
}

fn solve_lu(a: &[f64], b: &[f64], q: usize) -> Option<Vec<f64>> {
    let mut mat = a.to_vec();
    let mut rhs = b.to_vec();
    for col in 0..q {
        let mut pivot = col;
        let mut best = mat[col * q + col].abs();
        for row in (col + 1)..q {
            let v = mat[row * q + col].abs();
            if v > best {
                best = v;
                pivot = row;
            }
        }
        if !best.is_finite() || best == 0.0 {
            return None;
        }
        if pivot != col {
            for k in col..q {
                mat.swap(col * q + k, pivot * q + k);
            }
            rhs.swap(col, pivot);
        }
        let diag = mat[col * q + col];
        for row in (col + 1)..q {
            let factor = mat[row * q + col] / diag;
            if factor == 0.0 {
                continue;
            }
            for k in (col + 1)..q {
                mat[row * q + k] -= factor * mat[col * q + k];
            }
            rhs[row] -= factor * rhs[col];
        }
    }
    let mut x = vec![0.0f64; q];
    for row in (0..q).rev() {
        let mut sum = rhs[row];
        for k in (row + 1)..q {
            sum -= mat[row * q + k] * x[k];
        }
        let v = sum / mat[row * q + row];
        if !v.is_finite() {
            return None;
        }
        x[row] = v;
    }
    Some(x)
}

/// Damped Newton logistic regression matching `estimator.logistic` with `penalty=1.0`, `reg[0]=0.0`.
/// `z_all` has shape `(n_total, q)` row-major; `indices` selects the training rows.
pub(crate) fn logistic_newton(
    z_all: &[f64],
    q: usize,
    indices: &[usize],
    label_all: &[f64],
    base_all: Option<&[f64]>,
    w_all: &[f64],
) -> Option<(Vec<f64>, Vec<f64>, Vec<f64>)> {
    let (beta, _l, h, res) = logistic_newton_warm(
        z_all, q, indices, label_all, base_all, w_all, None, None, true,
    )?;
    Some((beta, h, res))
}

/// Fast exact L2-penalized logistic regression using OpenBLAS `dsyrk`/`dgemv` (when available)
/// with warm-started Chord steps from fold-0 Cholesky `L` followed by exact Newton polish.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub(crate) fn logistic_newton_warm(
    z_all: &[f64],
    q: usize,
    indices: &[usize],
    label_all: &[f64],
    base_all: Option<&[f64]>,
    w_all: &[f64],
    init_beta: Option<&[f64]>,
    init_chol: Option<&[f64]>,
    mirror_h: bool,
) -> Option<(Vec<f64>, Option<Vec<f64>>, Vec<f64>, Vec<f64>)> {
    let m = indices.len();
    let use_blas = blas::available() && m >= 16;
    let q_pad = if use_blas { q } else { (q + 7) & !7 };
    let mut z_tr = vec![0.0f64; m * q_pad];
    let mut y_tr = Vec::with_capacity(m);
    let mut w_tr = Vec::with_capacity(m);
    let mut logits = Vec::with_capacity(m);
    for (k, &idx) in indices.iter().enumerate() {
        z_tr[k * q_pad..k * q_pad + q].copy_from_slice(&z_all[idx * q..(idx + 1) * q]);
        y_tr.push(label_all[idx]);
        w_tr.push(w_all[idx]);
        logits.push(base_all.map_or(0.0, |b| b[idx]));
    }
    let mut beta = vec![0.0f64; q];
    if let Some(b0) = init_beta
        && b0.len() == q
    {
        beta.copy_from_slice(b0);
        if !use_blas || !blas::dgemv_notrans(m, q, 1.0, &z_tr, q_pad, &beta, 1.0, &mut logits) {
            for k in 0..m {
                let row = &z_tr[k * q_pad..k * q_pad + q];
                let mut dot = 0.0f64;
                for j in 0..q {
                    dot += row[j] * beta[j];
                }
                logits[k] += dot;
            }
        }
    }

    let loss_fn = |lgs: &[f64], b: &[f64]| -> f64 {
        let mut total = 0.0f64;
        for k in 0..m {
            let lg = lgs[k];
            total += w_tr[k] * (logaddexp0(lg) - y_tr[k] * lg);
        }
        let mut reg_term = 0.0f64;
        for &bv in &b[1..] {
            reg_term += bv * bv;
        }
        total + 0.5 * reg_term
    };

    let mut initial: Option<f64> = None;
    let mut h_pad = if use_blas {
        Vec::new()
    } else {
        vec![0.0f64; q * q_pad]
    };
    let mut zw = if use_blas {
        vec![0.0f64; m * q]
    } else {
        Vec::new()
    };
    let mut h = vec![0.0f64; q * q];
    let mut grad = vec![0.0f64; q_pad];
    let mut p_vec = vec![0.0f64; m];
    let mut v_vec = vec![0.0f64; m];
    let mut rw_vec = vec![0.0f64; m];
    let mut step_logits = vec![0.0f64; m];
    let mut trial_logits = vec![0.0f64; m];
    let mut trial_beta = vec![0.0f64; q];

    // Phase 1A: Warm Cholesky chord steps when fold-0 L is available (O(m*q + q^2), zero Hessians).
    // With OpenBLAS `dsyrk`, 3-4 chord steps get within ~1e-5 so Phase 2 finishes in 1 single dsyrk.
    if let Some(l_warm) = init_chol {
        if l_warm.len() == q * q {
            let mut cur_loss = loss_fn(&logits, &beta);
            initial = Some(cur_loss);
            let max_chord = if use_blas { 4 } else { 10 };
            let chord_tol = if use_blas { 1e-4 } else { 1e-6 };
            for _ in 0..max_chord {
                for k in 0..m {
                    let p = expit(logits[k]);
                    p_vec[k] = p;
                    rw_vec[k] = w_tr[k] * (y_tr[k] - p);
                }
                if !use_blas || !blas::dgemv_trans(m, q, &z_tr, q_pad, &rw_vec, &mut grad[..q]) {
                    grad.fill(0.0);
                    for k in 0..m {
                        let r_w = rw_vec[k];
                        let row = &z_tr[k * q_pad..(k + 1) * q_pad];
                        for j in 0..q_pad {
                            grad[j] += r_w * row[j];
                        }
                    }
                }
                for i in 1..q {
                    grad[i] -= beta[i];
                }
                let step = cholesky_solve(l_warm, &grad[..q], q);
                let mut step_size = 0.0f64;
                let mut gdot = 0.0f64;
                for i in 0..q {
                    let s = step[i];
                    if !s.is_finite() {
                        step_size = f64::NAN;
                        break;
                    }
                    step_size = step_size.max(s.abs());
                    gdot += grad[i] * s;
                }
                if !step_size.is_finite() || gdot <= 0.0 || step_size < chord_tol {
                    break;
                }
                if !use_blas
                    || !blas::dgemv_notrans(m, q, 1.0, &z_tr, q_pad, &step, 0.0, &mut step_logits)
                {
                    for k in 0..m {
                        let row = &z_tr[k * q_pad..k * q_pad + q];
                        let mut dot = 0.0f64;
                        for i in 0..q {
                            dot += row[i] * step[i];
                        }
                        step_logits[k] = dot;
                    }
                }
                let tol = 1e-12 * cur_loss.abs().max(1.0);
                let mut scale = 1.0f64;
                let mut accepted = false;
                for _ in 0..6 {
                    for k in 0..m {
                        trial_logits[k] = logits[k] + scale * step_logits[k];
                    }
                    for i in 0..q {
                        trial_beta[i] = beta[i] + scale * step[i];
                    }
                    let trial_loss = loss_fn(&trial_logits, &trial_beta);
                    if trial_loss <= cur_loss + tol {
                        logits.copy_from_slice(&trial_logits);
                        beta.copy_from_slice(&trial_beta);
                        cur_loss = trial_loss;
                        initial = Some(cur_loss);
                        accepted = true;
                        break;
                    }
                    scale *= 0.5;
                }
                if !accepted || scale < 0.25 {
                    break;
                }
            }
        }
    } else if !use_blas && q >= 12 {
        // Phase 1B (pure-Rust fallback only): Cold-start two-loop L-BFGS avoids naive O(m*q^2) Hessians.
        // When OpenBLAS `dsyrk` is active, 4-5 pure damped Newton steps are much faster than 30 L-BFGS steps.
        const M_HIST: usize = 6;
        let mut s_hist: Vec<Vec<f64>> = Vec::with_capacity(M_HIST);
        let mut y_hist: Vec<Vec<f64>> = Vec::with_capacity(M_HIST);
        let mut rho_hist: Vec<f64> = Vec::with_capacity(M_HIST);
        let mut cur_loss = loss_fn(&logits, &beta);
        initial = Some(cur_loss);

        // Compute initial minimization gradient g = -grad_ascent.
        let mut g_cur = vec![0.0f64; q];
        grad.fill(0.0);
        for k in 0..m {
            let p = expit(logits[k]);
            let r_w = w_tr[k] * (p - y_tr[k]);
            let row = &z_tr[k * q_pad..(k + 1) * q_pad];
            for j in 0..q_pad {
                grad[j] += r_w * row[j];
            }
        }
        g_cur[0] = grad[0];
        for i in 1..q {
            g_cur[i] = grad[i] + beta[i];
        }
        let mut q_vec = vec![0.0f64; q];
        let mut d_vec = vec![0.0f64; q];
        let mut alpha_arr = [0.0f64; M_HIST];
        let mut g_new = vec![0.0f64; q];

        for iter in 0..35 {
            let g_inf = g_cur.iter().fold(0.0f64, |a, &v| a.max(v.abs()));
            if g_inf < 1e-6 {
                break;
            }
            // Two-loop L-BFGS direction d = -H_inv * g_cur.
            q_vec.copy_from_slice(&g_cur);
            let k_len = s_hist.len();
            for i in (0..k_len).rev() {
                let mut dot = 0.0f64;
                for j in 0..q {
                    dot += s_hist[i][j] * q_vec[j];
                }
                let a = rho_hist[i] * dot;
                alpha_arr[i] = a;
                for j in 0..q {
                    q_vec[j] -= a * y_hist[i][j];
                }
            }
            let gamma = if k_len > 0 {
                let last = k_len - 1;
                let mut sy = 0.0f64;
                let mut yy = 0.0f64;
                for j in 0..q {
                    sy += s_hist[last][j] * y_hist[last][j];
                    yy += y_hist[last][j] * y_hist[last][j];
                }
                if yy > 0.0 && sy > 0.0 { sy / yy } else { 1.0 }
            } else {
                // Initial inverse curvature scale ~ 1 / (0.25 * m + 1).
                1.0 / (0.25 * (m as f64) + 1.0)
            };
            for j in 0..q {
                d_vec[j] = gamma * q_vec[j];
            }
            for i in 0..k_len {
                let mut dot = 0.0f64;
                for j in 0..q {
                    dot += y_hist[i][j] * d_vec[j];
                }
                let b = rho_hist[i] * dot;
                let diff = alpha_arr[i] - b;
                for j in 0..q {
                    d_vec[j] += s_hist[i][j] * diff;
                }
            }
            let mut gdot = 0.0f64;
            for j in 0..q {
                d_vec[j] = -d_vec[j];
                gdot += g_cur[j] * d_vec[j];
            }
            if !gdot.is_finite() || gdot >= 0.0 {
                // Reset to steepest descent once, else hand off to Newton.
                if iter > 0 && k_len > 0 {
                    s_hist.clear();
                    y_hist.clear();
                    rho_hist.clear();
                    continue;
                }
                break;
            }
            for k in 0..m {
                let row = &z_tr[k * q_pad..k * q_pad + q];
                let mut dot = 0.0f64;
                for j in 0..q {
                    dot += row[j] * d_vec[j];
                }
                step_logits[k] = dot;
            }
            let mut scale = 1.0f64;
            let mut accepted = false;
            for _ in 0..12 {
                for k in 0..m {
                    trial_logits[k] = logits[k] + scale * step_logits[k];
                }
                for j in 0..q {
                    trial_beta[j] = beta[j] + scale * d_vec[j];
                }
                let trial_loss = loss_fn(&trial_logits, &trial_beta);
                if trial_loss <= cur_loss + 1e-4 * scale * gdot {
                    let mut s_v = vec![0.0f64; q];
                    for j in 0..q {
                        s_v[j] = trial_beta[j] - beta[j];
                    }
                    logits.copy_from_slice(&trial_logits);
                    beta.copy_from_slice(&trial_beta);
                    cur_loss = trial_loss;
                    initial = Some(cur_loss);

                    grad.fill(0.0);
                    for k in 0..m {
                        let p = expit(logits[k]);
                        let r_w = w_tr[k] * (p - y_tr[k]);
                        let row = &z_tr[k * q_pad..(k + 1) * q_pad];
                        for j in 0..q_pad {
                            grad[j] += r_w * row[j];
                        }
                    }
                    g_new[0] = grad[0];
                    for j in 1..q {
                        g_new[j] = grad[j] + beta[j];
                    }
                    let mut y_v = vec![0.0f64; q];
                    let mut sy = 0.0f64;
                    for j in 0..q {
                        y_v[j] = g_new[j] - g_cur[j];
                        sy += s_v[j] * y_v[j];
                    }
                    g_cur.copy_from_slice(&g_new);
                    if sy > 1e-12 {
                        if s_hist.len() == M_HIST {
                            s_hist.remove(0);
                            y_hist.remove(0);
                            rho_hist.remove(0);
                        }
                        s_hist.push(s_v);
                        y_hist.push(y_v);
                        rho_hist.push(1.0 / sy);
                    }
                    accepted = true;
                    break;
                }
                scale *= 0.5;
            }
            if !accepted {
                break;
            }
        }
    }

    // Phase 2: Exact damped Newton polish (normally 1 iteration after Phase 1A, 4-5 with OpenBLAS cold start).
    for _ in 0..80 {
        for k in 0..m {
            let p = expit(logits[k]);
            p_vec[k] = p;
            let wi = w_tr[k];
            v_vec[k] = (wi * p * (1.0 - p)).max(0.0);
            rw_vec[k] = wi * (y_tr[k] - p);
        }
        if !use_blas || !blas::dgemv_trans(m, q, &z_tr, q_pad, &rw_vec, &mut grad[..q]) {
            grad.fill(0.0);
            for k in 0..m {
                let row = &z_tr[k * q_pad..(k + 1) * q_pad];
                let r_w = rw_vec[k];
                for j in 0..q_pad {
                    grad[j] += r_w * row[j];
                }
            }
        }
        for i in 1..q {
            grad[i] -= beta[i];
        }

        // Exact lower-triangle Hessian build: OpenBLAS `dsyrk` (AVX-512 blocked) or pure-Rust fallback.
        if use_blas {
            for k in 0..m {
                let sv = v_vec[k].sqrt();
                let src = &z_tr[k * q..(k + 1) * q];
                let dst = &mut zw[k * q..(k + 1) * q];
                for j in 0..q {
                    dst[j] = sv * src[j];
                }
            }
            blas::dsyrk_lower(m, q, &zw, q, &mut h);
        } else {
            h_pad.fill(0.0);
            for k in 0..m {
                let row = &z_tr[k * q_pad..(k + 1) * q_pad];
                let v = v_vec[k];
                for i in 0..q {
                    let vzi = v * row[i];
                    let end_j = (i + 8) & !7;
                    let h_row = &mut h_pad[i * q_pad..i * q_pad + end_j];
                    let r_slice = &row[..end_j];
                    for j in 0..end_j {
                        h_row[j] += vzi * r_slice[j];
                    }
                }
            }
            for i in 0..q {
                let src = &h_pad[i * q_pad..i * q_pad + i + 1];
                h[i * q..i * q + i + 1].copy_from_slice(src);
            }
        }
        for i in 1..q {
            h[i * q + i] += 1.0;
        }

        let chol = cholesky(&h, q);
        let step = if let Some(ref l) = chol {
            cholesky_solve(l, &grad[..q], q)
        } else {
            for i in 0..q {
                for j in 0..i {
                    h[j * q + i] = h[i * q + j];
                }
            }
            solve_lu(&h, &grad[..q], q)?
        };
        let mut step_size = 0.0f64;
        for &s in &step {
            if !s.is_finite() {
                return None;
            }
            let a = s.abs();
            if a > step_size {
                step_size = a;
            }
        }
        if step_size < 1e-9 {
            if mirror_h {
                for i in 0..q {
                    for j in 0..i {
                        h[j * q + i] = h[i * q + j];
                    }
                }
            }
            let residual: Vec<f64> = (0..m).map(|k| y_tr[k] - p_vec[k]).collect();
            return Some((beta, chol, h, residual));
        }

        let init_loss = match initial {
            Some(v) => v,
            None => loss_fn(&logits, &beta),
        };
        let tol = 1e-12 * init_loss.abs().max(1.0);
        let decrement: f64 = grad[..q]
            .iter()
            .zip(step.iter())
            .map(|(g, s)| g * s)
            .sum::<f64>()
            .abs();

        if !use_blas || !blas::dgemv_notrans(m, q, 1.0, &z_tr, q_pad, &step, 0.0, &mut step_logits)
        {
            for k in 0..m {
                let row = &z_tr[k * q_pad..k * q_pad + q];
                let mut dot = 0.0f64;
                for i in 0..q {
                    dot += row[i] * step[i];
                }
                step_logits[k] = dot;
            }
        }

        let mut scale = 1.0f64;
        loop {
            for k in 0..m {
                trial_logits[k] = logits[k] + scale * step_logits[k];
            }
            for i in 0..q {
                trial_beta[i] = beta[i] + scale * step[i];
            }
            let trial_loss = loss_fn(&trial_logits, &trial_beta);
            if trial_loss <= init_loss + tol {
                logits.copy_from_slice(&trial_logits);
                beta.copy_from_slice(&trial_beta);
                initial = Some(trial_loss);
                // Quadratic convergence: a full Newton step < 1e-7 puts beta within ~1e-14
                // and H within ~1e-7 of exact optimum — preserving < 1e-10 SE parity.
                if scale == 1.0 && step_size < 1e-7 {
                    if mirror_h {
                        for i in 0..q {
                            for j in 0..i {
                                h[j * q + i] = h[i * q + j];
                            }
                        }
                    }
                    let residual: Vec<f64> = (0..m).map(|k| y_tr[k] - expit(logits[k])).collect();
                    return Some((beta, chol, h, residual));
                }
                break;
            }
            scale *= 0.5;
            if step_size * scale < 1e-12 {
                if decrement <= 1e-8 * init_loss.abs().max(1.0) {
                    if mirror_h {
                        for i in 0..q {
                            for j in 0..i {
                                h[j * q + i] = h[i * q + j];
                            }
                        }
                    }
                    let residual: Vec<f64> = (0..m).map(|k| y_tr[k] - p_vec[k]).collect();
                    return Some((beta, chol, h, residual));
                }
                return None;
            }
        }
    }
    None
}

fn totals_by_code(values: &[f64], codes: &[u32], n_groups: usize) -> Vec<f64> {
    let mut sums = vec![0.0f64; n_groups];
    for (&v, &c) in values.iter().zip(codes.iter()) {
        sums[c as usize] += v;
    }
    sums
}

pub(crate) fn effective_n(weights: &[f64], codes: &[u32], n_groups: usize) -> f64 {
    let w = totals_by_code(weights, codes, n_groups);
    let mut sum = 0.0f64;
    let mut sq = 0.0f64;
    for &v in &w {
        sum += v;
        sq += v * v;
    }
    if sq > 0.0 { (sum * sum) / sq } else { 0.0 }
}

pub(crate) fn variance_by_code(phi: &[f64], codes: &[u32], n_groups: usize) -> f64 {
    if n_groups <= 1 {
        return f64::NAN;
    }
    let sums = totals_by_code(phi, codes, n_groups);
    let sq: f64 = sums.iter().map(|&s| s * s).sum();
    sq * (n_groups as f64) / ((n_groups - 1) as f64)
}

pub(crate) fn solve_one(prob: &Problem) -> SolveResult {
    let n = prob.n;
    let p = prob.p;
    let q = p + 1;
    if n < 2 {
        return SolveResult::default();
    }

    // Validate binary t and y, find unique folds, check fold support.
    let mut max_fold = 0i32;
    for i in 0..n {
        if (prob.t[i] != 0.0 && prob.t[i] != 1.0) || (prob.y[i] != 0.0 && prob.y[i] != 1.0) {
            return SolveResult::default();
        }
        if prob.folds[i] < 0 {
            return SolveResult::default();
        }
        if prob.folds[i] > max_fold {
            max_fold = prob.folds[i];
        }
    }
    let n_folds = (max_fold as usize) + 1;
    let mut cell_counts = vec![0u32; n_folds * 4];
    let mut fold_present = vec![false; n_folds];
    for i in 0..n {
        let f = prob.folds[i] as usize;
        fold_present[f] = true;
        let c = (prob.t[i] as usize) * 2 + (prob.y[i] as usize);
        cell_counts[f * 4 + c] += 1;
    }
    for c in 0..4 {
        let mut distinct = 0usize;
        for f in 0..n_folds {
            if cell_counts[f * 4 + c] > 0 {
                distinct += 1;
            }
        }
        if distinct < 2 {
            return SolveResult::default();
        }
    }

    let mut e = vec![0.0f64; n];
    let mut m0 = vec![0.0f64; n];
    let mut m1 = vec![0.0f64; n];

    struct FoldFit {
        arm: u8, // 0 = m0, 1 = m1, 2 = e
        idx: Vec<usize>,
        test: Vec<usize>,
        fold_pos: usize,
        chol: Option<Vec<f64>>,
        hessian: Vec<f64>,
        residual: Vec<f64>,
    }

    let mut fold_z: Vec<Vec<f64>> = Vec::with_capacity(n_folds);
    let mut fits: Vec<FoldFit> = Vec::with_capacity(n_folds * 3);
    // Warm-start folds 1..k from fold 0's converged (beta, cholesky_L).
    type WarmState = (Vec<f64>, Option<Vec<f64>>);
    let mut warm_e: Option<WarmState> = None;
    let mut warm_m: [Option<WarmState>; 2] = [None, None];

    for (f, &present) in fold_present.iter().enumerate() {
        if !present {
            continue;
        }
        let fold_pos = fold_z.len();
        let mut train = Vec::with_capacity(n);
        let mut test = Vec::with_capacity(n / n_folds.max(1) + 1);
        for (i, &fold_i) in prob.folds.iter().enumerate() {
            if fold_i as usize == f {
                test.push(i);
            } else {
                train.push(i);
            }
        }

        // Standardize x on train.
        let m_tr = train.len() as f64;
        let mut mean = vec![0.0f64; p];
        for &i in &train {
            let row = &prob.x[i * p..(i + 1) * p];
            for j in 0..p {
                mean[j] += row[j];
            }
        }
        for m in &mut mean {
            *m /= m_tr;
        }
        let mut var = vec![0.0f64; p];
        for &i in &train {
            let row = &prob.x[i * p..(i + 1) * p];
            for j in 0..p {
                let d = row[j] - mean[j];
                var[j] += d * d;
            }
        }
        let mut inv_sd = vec![1.0f64; p];
        for j in 0..p {
            let sd = (var[j] / m_tr).sqrt();
            if sd > 1e-8 {
                inv_sd[j] = 1.0 / sd;
            }
        }

        let mut z = vec![0.0f64; n * q];
        for i in 0..n {
            let x_row = &prob.x[i * p..(i + 1) * p];
            let z_row = &mut z[i * q..(i + 1) * q];
            z_row[0] = 1.0;
            for j in 0..p {
                z_row[1 + j] = (x_row[j] - mean[j]) * inv_sd[j];
            }
        }

        // Arm 2: propensity e (train, label=t, base=0)
        let (we_b, we_l) = match warm_e {
            Some((ref b, ref l)) => (Some(b.as_slice()), l.as_deref()),
            None => (None, None),
        };
        let Some((beta_e, chol_e, h_e, res_e)) = logistic_newton_warm(
            &z, q, &train, &prob.t, None, &prob.w, we_b, we_l, false,
        )
        .or_else(|| logistic_newton_warm(&z, q, &train, &prob.t, None, &prob.w, None, None, false)) else {
            return SolveResult::default();
        };
        if warm_e.is_none() {
            warm_e = Some((beta_e.clone(), chol_e.clone()));
        }
        for &i in &test {
            let row = &z[i * q..(i + 1) * q];
            let mut dot = 0.0f64;
            for j in 0..q {
                dot += row[j] * beta_e[j];
            }
            e[i] = expit(dot);
        }
        fits.push(FoldFit {
            arm: 2,
            idx: train.clone(),
            test: test.clone(),
            fold_pos,
            chol: chol_e,
            hessian: h_e,
            residual: res_e,
        });

        // Arm 0 & Arm 1: outcome m0, m1
        for arm in 0u8..=1u8 {
            let target = arm as f64;
            let idx: Vec<usize> = train
                .iter()
                .copied()
                .filter(|&i| prob.t[i] == target)
                .collect();
            let (wm_b, wm_l) = match warm_m[arm as usize] {
                Some((ref b, ref l)) => (Some(b.as_slice()), l.as_deref()),
                None => (None, None),
            };
            let Some((beta_m, chol_m, h_m, res_m)) = logistic_newton_warm(
                &z,
                q,
                &idx,
                &prob.y,
                Some(&prob.z0),
                &prob.w,
                wm_b,
                wm_l,
                false,
            )
            .or_else(|| {
                logistic_newton_warm(
                    &z,
                    q,
                    &idx,
                    &prob.y,
                    Some(&prob.z0),
                    &prob.w,
                    None,
                    None,
                    false,
                )
            }) else {
                return SolveResult::default();
            };
            if warm_m[arm as usize].is_none() {
                warm_m[arm as usize] = Some((beta_m.clone(), chol_m.clone()));
            }
            let pred = if arm == 0 { &mut m0 } else { &mut m1 };
            for &i in &test {
                let row = &z[i * q..(i + 1) * q];
                let mut dot = prob.z0[i];
                for j in 0..q {
                    dot += row[j] * beta_m[j];
                }
                pred[i] = expit(dot);
            }
            fits.push(FoldFit {
                arm,
                idx,
                test: test.clone(),
                fold_pos,
                chol: chol_m,
                hessian: h_m,
                residual: res_m,
            });
        }

        fold_z.push(z);
    }

    // Overlap AIPW point estimate and influence function.
    let mut h_val = vec![0.0f64; n];
    let mut w1 = vec![0.0f64; n];
    let mut w0 = vec![0.0f64; n];
    let mut numerator = vec![0.0f64; n];
    let mut mass = 0.0f64;
    let mut num_sum = 0.0f64;

    for i in 0..n {
        let ei = e[i].clamp(1e-6, 1.0 - 1e-6);
        e[i] = ei;
        let hi = ei * (1.0 - ei);
        h_val[i] = hi;
        let w1i = prob.t[i] * (1.0 - ei);
        let w0i = (1.0 - prob.t[i]) * ei;
        w1[i] = w1i;
        w0[i] = w0i;
        let numi = hi * (m1[i] - m0[i]) + w1i * (prob.y[i] - m1[i]) - w0i * (prob.y[i] - m0[i]);
        numerator[i] = numi;
        mass += prob.w[i] * hi;
        num_sum += prob.w[i] * numi;
    }
    let delta = num_sum / mass;

    let mut score = vec![0.0f64; n];
    let mut deriv_e = vec![0.0f64; n];
    let mut deriv_0 = vec![0.0f64; n];
    let mut deriv_1 = vec![0.0f64; n];

    for i in 0..n {
        let ei = e[i];
        let ti = prob.t[i];
        let yi = prob.y[i];
        score[i] = prob.w[i] * (numerator[i] - delta * h_val[i]);
        let de = (1.0 - 2.0 * ei) * (m1[i] - m0[i] - delta)
            - ti * (yi - m1[i])
            - (1.0 - ti) * (yi - m0[i]);
        let interior = if ei > 1e-6 && ei < 1.0 - 1e-6 {
            1.0
        } else {
            0.0
        };
        deriv_e[i] = de * h_val[i] * interior;
        deriv_0[i] = ei * (ei - ti) * m0[i] * (1.0 - m0[i]);
        deriv_1[i] = (1.0 - ei) * (ei - ti) * m1[i] * (1.0 - m1[i]);
    }

    for fit in &fits {
        let z = &fold_z[fit.fold_pos];
        let deriv = match fit.arm {
            0 => &deriv_0,
            1 => &deriv_1,
            _ => &deriv_e,
        };
        let mut grad = vec![0.0f64; q];
        for &i in &fit.test {
            let factor = prob.w[i] * deriv[i];
            let row = &z[i * q..(i + 1) * q];
            for j in 0..q {
                grad[j] += factor * row[j];
            }
        }
        let v = if let Some(ref l) = fit.chol {
            cholesky_solve(l, &grad, q)
        } else {
            let Some(wv) = solve_spd(&fit.hessian, &grad, q) else {
                return SolveResult::default();
            };
            wv
        };
        for (k, &i) in fit.idx.iter().enumerate() {
            let row = &z[i * q..(i + 1) * q];
            let mut dot = 0.0f64;
            for j in 0..q {
                dot += row[j] * v[j];
            }
            score[i] += prob.w[i] * fit.residual[k] * dot;
        }
    }

    let score_mean = score.iter().sum::<f64>() / (n as f64);
    let phi: Vec<f64> = score.iter().map(|&s| (s - score_mean) / mass).collect();

    let n_matches = prob
        .match_codes
        .iter()
        .copied()
        .max()
        .map_or(0, |m| (m as usize) + 1);
    let n_players = prob
        .player_codes
        .iter()
        .copied()
        .max()
        .map_or(0, |m| (m as usize) + 1);
    let n_pairs = prob
        .pair_codes
        .iter()
        .copied()
        .max()
        .map_or(0, |m| (m as usize) + 1);

    let va = variance_by_code(&phi, &prob.match_codes, n_matches);
    let vb = variance_by_code(&phi, &prob.player_codes, n_players);
    let vc = variance_by_code(&phi, &prob.pair_codes, n_pairs);
    let v_total = va + vb - vc;
    let se = (if v_total < 0.0 { va.max(vb) } else { v_total }).sqrt();

    if !se.is_finite() || se <= 0.0 {
        return SolveResult::default();
    }

    let ww1: Vec<f64> = prob.w.iter().zip(w1.iter()).map(|(a, b)| a * b).collect();
    let ww0: Vec<f64> = prob.w.iter().zip(w0.iter()).map(|(a, b)| a * b).collect();
    let n_eff = effective_n(&ww1, &prob.player_codes, n_players).min(effective_n(
        &ww0,
        &prob.player_codes,
        n_players,
    ));

    let w_sum: f64 = prob.w.iter().sum();
    let t_w_sum: f64 = prob.w.iter().zip(prob.t.iter()).map(|(a, b)| a * b).sum();
    let share_raw = t_w_sum / w_sum;
    let share = share_raw.min(1.0 - share_raw);
    let overlap = 4.0 * mass / w_sum;

    // Max standardized mean difference across x columns (row-major cache-friendly pass).
    let ww1_sum: f64 = ww1.iter().sum();
    let ww0_sum: f64 = ww0.iter().sum();
    if ww1_sum <= 0.0 || ww0_sum <= 0.0 {
        return SolveResult::default();
    }
    let mut ma_v = vec![0.0f64; p];
    let mut mb_v = vec![0.0f64; p];
    for i in 0..n {
        let w1i = ww1[i];
        let w0i = ww0[i];
        let row = &prob.x[i * p..(i + 1) * p];
        for j in 0..p {
            let xij = row[j];
            ma_v[j] += w1i * xij;
            mb_v[j] += w0i * xij;
        }
    }
    for j in 0..p {
        ma_v[j] /= ww1_sum;
        mb_v[j] /= ww0_sum;
    }
    let mut va_v = vec![0.0f64; p];
    let mut vb_v = vec![0.0f64; p];
    for i in 0..n {
        let w1i = ww1[i];
        let w0i = ww0[i];
        let row = &prob.x[i * p..(i + 1) * p];
        for j in 0..p {
            let xij = row[j];
            let da = xij - ma_v[j];
            let db = xij - mb_v[j];
            va_v[j] += w1i * da * da;
            vb_v[j] += w0i * db * db;
        }
    }
    let mut imbalance = 0.0f64;
    for j in 0..p {
        let smd = (ma_v[j] - mb_v[j]).abs()
            / (0.5 * (va_v[j] / ww1_sum + vb_v[j] / ww0_sum) + 1e-16).sqrt();
        if smd > imbalance {
            imbalance = smd;
        }
    }

    SolveResult {
        ok: 1,
        delta,
        se,
        n_eff,
        share,
        overlap,
        imbalance,
    }
}

pub fn run_solve_direct(threads: usize) -> Result<()> {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()?;

    let stdin = io::stdin();
    let mut reader = BufReader::with_capacity(1 << 20, stdin.lock());
    let stdout = io::stdout();
    let mut writer = BufWriter::with_capacity(1 << 16, stdout.lock());

    loop {
        let mut magic = [0u8; 4];
        match reader.read_exact(&mut magic) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e).context("read header magic"),
        }
        if &magic != MAGIC {
            bail!("invalid magic");
        }
        let version = read_u32(&mut reader)?;
        if version != VERSION {
            bail!("unsupported version {version}");
        }
        let count = read_u32(&mut reader)? as usize;
        let mut problems = Vec::with_capacity(count);
        for _ in 0..count {
            let n = read_u32(&mut reader)? as usize;
            let p = read_u32(&mut reader)? as usize;
            let weighted = read_u8(&mut reader)?;
            let np = n.checked_mul(p).context("problem dimensions overflow")?;
            let x = read_f64_vec(&mut reader, np)?;
            let t = read_f64_vec(&mut reader, n)?;
            let y = read_f64_vec(&mut reader, n)?;
            let z0 = read_f64_vec(&mut reader, n)?;
            let w = if weighted != 0 {
                read_f64_vec(&mut reader, n)?
            } else {
                vec![1.0f64; n]
            };
            let folds = read_i32_vec(&mut reader, n)?;
            let match_codes = read_u32_vec(&mut reader, n)?;
            let player_codes = read_u32_vec(&mut reader, n)?;
            let pair_codes = read_u32_vec(&mut reader, n)?;
            problems.push(Problem {
                n,
                p,
                x,
                t,
                y,
                z0,
                w,
                folds,
                match_codes,
                player_codes,
                pair_codes,
            });
        }

        let results: Vec<SolveResult> =
            pool.install(|| problems.par_iter().map(solve_one).collect());

        writer.write_all(MAGIC)?;
        writer.write_all(&VERSION.to_le_bytes())?;
        writer.write_all(&(count as u32).to_le_bytes())?;
        for r in results {
            writer.write_all(&[r.ok])?;
            writer.write_all(&r.delta.to_le_bytes())?;
            writer.write_all(&r.se.to_le_bytes())?;
            writer.write_all(&r.n_eff.to_le_bytes())?;
            writer.write_all(&r.share.to_le_bytes())?;
            writer.write_all(&r.overlap.to_le_bytes())?;
            writer.write_all(&r.imbalance.to_le_bytes())?;
        }
        writer.flush()?;
    }
    Ok(())
}

const PLACEBO_MAGIC: &[u8; 4] = b"C3PL";

/// Parallel native solver for `validation.random_item_placebo`.
///
/// Protocol (`rift-ml-choices --solve-placebo [--threads N]`):
///   Request:
///     magic: [u8; 4] = b"C3PL"
///     version: u32 LE = 1
///     n: u32 LE, p: u32 LE, draws: u32 LE
///     x: f64[n * p] LE
///     y: f64[n] LE
///     offset: f64[n] LE
///     folds: i32[n] LE
///     perms: u8[draws * n] (0 or 1)
///   Response:
///     magic: [u8; 4] = b"C3PL"
///     version: u32 LE = 1
///     ok: u8 (1 = all draws succeeded, 0 = failed)
///     effects: f64[draws] LE
pub fn run_solve_placebo(threads: usize) -> Result<()> {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()?;

    let stdin = io::stdin();
    let mut reader = BufReader::with_capacity(1 << 20, stdin.lock());
    let stdout = io::stdout();
    let mut writer = BufWriter::with_capacity(1 << 16, stdout.lock());

    let mut magic = [0u8; 4];
    reader
        .read_exact(&mut magic)
        .context("read placebo magic")?;
    if &magic != PLACEBO_MAGIC {
        bail!("invalid placebo magic");
    }
    let version = read_u32(&mut reader)?;
    if version != VERSION {
        bail!("unsupported placebo version {version}");
    }
    let n = read_u32(&mut reader)? as usize;
    let p = read_u32(&mut reader)? as usize;
    let draws = read_u32(&mut reader)? as usize;
    let np = n.checked_mul(p).context("placebo x dimensions overflow")?;
    let dn = draws
        .checked_mul(n)
        .context("placebo perms dimensions overflow")?;
    let x = read_f64_vec(&mut reader, np)?;
    let y = read_f64_vec(&mut reader, n)?;
    let offset = read_f64_vec(&mut reader, n)?;
    let folds = read_i32_vec(&mut reader, n)?;
    if folds.iter().any(|&f| f < 0) {
        bail!("negative fold id in placebo input");
    }
    let mut perms = vec![0u8; dn];
    reader.read_exact(&mut perms)?;

    let max_fold = folds.iter().copied().max().unwrap_or(-1);
    let n_folds = (max_fold + 1).max(0) as usize;
    let q = p + 1;

    struct PlaceboFold {
        train: Vec<usize>,
        test: Vec<usize>,
        z: Vec<f64>,
    }

    let mut fold_cache = Vec::with_capacity(n_folds);
    for f in 0..n_folds {
        let mut train = Vec::with_capacity(n);
        let mut test = Vec::with_capacity(n / n_folds.max(1) + 1);
        for (i, &fi) in folds.iter().enumerate() {
            if fi as usize == f {
                test.push(i);
            } else {
                train.push(i);
            }
        }
        if test.is_empty() || train.is_empty() {
            continue;
        }
        let m_tr = train.len() as f64;
        let mut mean = vec![0.0f64; p];
        for &i in &train {
            let row = &x[i * p..(i + 1) * p];
            for j in 0..p {
                mean[j] += row[j];
            }
        }
        for m in &mut mean {
            *m /= m_tr;
        }
        let mut var = vec![0.0f64; p];
        for &i in &train {
            let row = &x[i * p..(i + 1) * p];
            for j in 0..p {
                let d = row[j] - mean[j];
                var[j] += d * d;
            }
        }
        let mut inv_sd = vec![1.0f64; p];
        for j in 0..p {
            let sd = (var[j] / m_tr).sqrt();
            if sd > 1e-8 {
                inv_sd[j] = 1.0 / sd;
            }
        }
        let mut z = vec![0.0f64; n * q];
        for i in 0..n {
            let xr = &x[i * p..(i + 1) * p];
            let zr = &mut z[i * q..(i + 1) * q];
            zr[0] = 1.0;
            for j in 0..p {
                zr[1 + j] = (xr[j] - mean[j]) * inv_sd[j];
            }
        }
        fold_cache.push(PlaceboFold { train, test, z });
    }

    let ones = vec![1.0f64; n];
    let results: Vec<Option<f64>> = pool.install(|| {
        (0..draws)
            .into_par_iter()
            .map(|d| {
                let t_bytes = &perms[d * n..(d + 1) * n];
                let t: Vec<f64> = t_bytes
                    .iter()
                    .map(|&b| if b != 0 { 1.0 } else { 0.0 })
                    .collect();
                let mut e = vec![0.0f64; n];
                let mut m0 = vec![0.0f64; n];
                let mut m1 = vec![0.0f64; n];
                for fc in &fold_cache {
                    let mut n0 = 0usize;
                    let mut n1 = 0usize;
                    for &i in &fc.train {
                        if t_bytes[i] != 0 {
                            n1 += 1;
                        } else {
                            n0 += 1;
                        }
                    }
                    if n0 == 0 || n1 == 0 {
                        return None;
                    }
                    let (beta_e, _, _) = logistic_newton(&fc.z, q, &fc.train, &t, None, &ones)?;
                    for &i in &fc.test {
                        let row = &fc.z[i * q..(i + 1) * q];
                        let mut dot = 0.0f64;
                        for j in 0..q {
                            dot += row[j] * beta_e[j];
                        }
                        e[i] = expit(dot);
                    }
                    for arm in 0u8..=1u8 {
                        let idx: Vec<usize> = fc
                            .train
                            .iter()
                            .copied()
                            .filter(|&i| (t_bytes[i] != 0) as u8 == arm)
                            .collect();
                        let mut y0 = false;
                        let mut y1 = false;
                        for &i in &idx {
                            if y[i] > 0.5 {
                                y1 = true;
                            } else {
                                y0 = true;
                            }
                        }
                        if !(y0 && y1) {
                            return None;
                        }
                        let (beta_m, _, _) =
                            logistic_newton(&fc.z, q, &idx, &y, Some(&offset), &ones)?;
                        let pred = if arm == 0 { &mut m0 } else { &mut m1 };
                        for &i in &fc.test {
                            let row = &fc.z[i * q..(i + 1) * q];
                            let mut dot = offset[i];
                            for j in 0..q {
                                dot += row[j] * beta_m[j];
                            }
                            pred[i] = expit(dot);
                        }
                    }
                }
                let mut num = 0.0f64;
                let mut den = 0.0f64;
                for i in 0..n {
                    let ei = e[i].clamp(1e-6, 1.0 - 1e-6);
                    let hi = ei * (1.0 - ei);
                    let w1i = t[i] * (1.0 - ei);
                    let w0i = (1.0 - t[i]) * ei;
                    num += hi * (m1[i] - m0[i]) + w1i * (y[i] - m1[i]) - w0i * (y[i] - m0[i]);
                    den += hi;
                }
                let val = num / den;
                val.is_finite().then_some(val)
            })
            .collect()
    });

    let ok = results.iter().all(Option::is_some);
    writer.write_all(PLACEBO_MAGIC)?;
    writer.write_all(&VERSION.to_le_bytes())?;
    writer.write_all(&[if ok { 1 } else { 0 }])?;
    for r in results {
        writer.write_all(&r.unwrap_or(0.0).to_le_bytes())?;
    }
    writer.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn solve_one_converges_and_rejects_degenerate() {
        let n = 100usize;
        let p = 3usize;
        let mut x = Vec::with_capacity(n * p);
        let mut t = Vec::with_capacity(n);
        let mut y = Vec::with_capacity(n);
        let mut z0 = Vec::with_capacity(n);
        let mut folds = Vec::with_capacity(n);
        let mut match_codes = Vec::with_capacity(n);
        let mut player_codes = Vec::with_capacity(n);
        let mut pair_codes = Vec::with_capacity(n);
        for i in 0..n {
            let f = (i % 5) as i32;
            let ti = if (i * 7 + 3) % 10 < 5 { 1.0 } else { 0.0 };
            let yi = if (i * 11 + 2) % 10 < 5 { 1.0 } else { 0.0 };
            x.push(((i % 13) as f64 - 6.0) / 3.0);
            x.push(((i % 7) as f64 - 3.0) / 2.0);
            x.push(if i % 3 == 0 { 1.0 } else { -1.0 });
            t.push(ti);
            y.push(yi);
            z0.push(0.1 * ((i % 5) as f64 - 2.0));
            folds.push(f);
            match_codes.push((i / 2) as u32);
            player_codes.push((i % 25) as u32);
            pair_codes.push(i as u32);
        }
        let ok_res = solve_one(&Problem {
            n,
            p,
            x: x.clone(),
            t: t.clone(),
            y,
            z0: z0.clone(),
            w: vec![1.0; n],
            folds: folds.clone(),
            match_codes: match_codes.clone(),
            player_codes: player_codes.clone(),
            pair_codes: pair_codes.clone(),
        });
        assert_eq!(ok_res.ok, 1);
        assert!(ok_res.delta.is_finite());
        assert!(ok_res.se.is_finite() && ok_res.se > 0.0);
        assert!(ok_res.n_eff > 1.0);
        assert!(ok_res.share > 0.0 && ok_res.share <= 0.5);
        assert!(ok_res.overlap > 0.0 && ok_res.overlap <= 1.0);

        let bad_res = solve_one(&Problem {
            n,
            p,
            x,
            t,
            y: vec![1.0; n],
            z0,
            w: vec![1.0; n],
            folds,
            match_codes,
            player_codes,
            pair_codes,
        });
        assert_eq!(bad_res.ok, 0);
    }
}
