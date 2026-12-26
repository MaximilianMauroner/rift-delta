"""Batched CUDA GPU solver for C3 direct overlap-AIPW problems (`probs.bin`).

Matches `worker/ml-choices/src/solve.rs` (`solve_one`) using batched FP32 damped
Newton (`torch.bmm` + `torch.linalg.cholesky_ex`) with FP64 AIPW/influence/variance aggregation,
falling back seamlessly to the native Rust FP64 solver for any ill-conditioned problem.
"""

from __future__ import annotations

import os
import struct
import threading
import time
from typing import NamedTuple

import numpy as np
import torch
import torch.nn.functional as F

_MAGIC = b"C3GP"
_VERSION = 2
# Launching kernels and waiting for results leaves the device idle, so more than one shard
# may use it at once. Every result depends only on its own tensors.
_GPU_LOCK = threading.BoundedSemaphore(max(1, int(os.getenv("RIFT_ML_C3_GPU_JOBS", "").strip() or 2)))
_N_BUCKETS = (256, 512, 1024, 2048, 4096, 8192, 16384, 32768)
_N_STEP = 64  # rows are padded to a multiple of this
_STEP_TOL = 1e-3  # largest Newton step of a converged fit
_Q_BUCKETS = (20, 24, 32, 48, 64, 80, 96, 128)


def _bucket_n(n: int) -> int:
    for b in _N_BUCKETS:
        if n <= b:
            return b
    return n


def _bucket_q(q: int) -> int:
    for b in _Q_BUCKETS:
        if q <= b:
            return b
    return (q + 15) & ~15


class DirectStates(NamedTuple):
    """Distinct decision states shared by a shard's comparisons. The last row is all zero, for padding."""

    controls: np.ndarray  # (S + 1, C) float32
    win: np.ndarray  # (S + 1,) float32
    z0: np.ndarray  # (S + 1,) float32
    inventory: np.ndarray  # (S + 1, slots) item codes; `codes` marks an empty slot
    codes: int


class DirectProblem(NamedTuple):
    patch_idx: int
    champion: int
    option: int
    n: int
    p: int
    columns: np.ndarray  # item code of each inventory column
    states: np.ndarray  # row of `DirectStates` for each decision
    t: np.ndarray
    w: np.ndarray | None
    folds: np.ndarray
    match_codes: np.ndarray
    player_codes: np.ndarray
    pair_codes: np.ndarray


def _parse_probs_bin(path: str):
    """Unpack the `C3GP` file written by `rift-ml-choices --fit-shard` (layout: `write_gpu_probs`)."""
    with open(path, "rb") as f:
        raw = memoryview(f.read())
    if len(raw) < 28 or bytes(raw[:4]) != _MAGIC:
        raise ValueError("Invalid C3GP probs file")
    version, count, n_states, n_ctrl, slots, codes = struct.unpack_from("<6I", raw, 4)
    if version != _VERSION:
        raise ValueError(f"Unsupported C3GP version {version}")
    off = 28

    def take(dtype, size):
        nonlocal off
        out = np.frombuffer(raw, dtype=dtype, count=size, offset=off)
        off += out.nbytes
        return out

    def padded(values, shape, fill=0):
        out = np.full((n_states + 1, *shape), fill, dtype=values.dtype)
        out[:-1] = values.reshape(n_states, *shape)
        return out

    states = DirectStates(
        padded(take("<f4", n_states * n_ctrl), (n_ctrl,)),
        padded(take("<f4", n_states), ()),
        padded(take("<f4", n_states), ()),
        padded(take("<u2", n_states * slots), (slots,), codes).astype(np.int32),
        codes,
    )
    probs = []
    for _ in range(count):
        patch_idx, champ, a_opt, n, p, weighted = struct.unpack_from("<IqIIIB", raw, off)
        off += 25
        probs.append(DirectProblem(
            patch_idx,
            champ,
            a_opt,
            n,
            p,
            take("<u2", p - n_ctrl),
            take("<u4", n),
            take("<f4", n),
            take("<f4", n) if weighted else None,
            take("<i4", n),
            take("<u4", n),
            take("<u4", n),
            take("<u4", n),
        ))
    if off != len(raw):
        raise ValueError("Truncated or oversized C3GP probs file")
    return states, probs


def _dense_x(states: DirectStates, item: DirectProblem):
    """The comparison's own `(n, p)` float32 matrix, for the native fallback."""
    n_ctrl = states.controls.shape[1]
    column = np.full(states.codes + 1, -1)
    column[item.columns] = np.arange(n_ctrl, item.p)
    x = np.zeros((item.n, item.p), dtype=np.float32)
    x[:, :n_ctrl] = states.controls[item.states]
    col = column[states.inventory[item.states]]
    row, slot = np.nonzero(col >= 0)
    np.add.at(x, (row, col[row, slot]), 1.0)
    return x


def _to_device(states: DirectStates, device):
    return DirectStates(*(torch.from_numpy(a).to(device) for a in states[:4]), states.codes)


def _gather_x(states: DirectStates, batch, idx, p_pad: int):
    """Assemble the padded `(B, N, p_pad)` float32 matrices on the device from shared states."""
    B, n_pad = idx.shape
    device = idx.device
    n_ctrl = states.controls.shape[1]
    X = torch.zeros((B, n_pad, p_pad + 1), dtype=torch.float32, device=device)
    X[:, :, :n_ctrl] = states.controls[idx]
    if states.inventory.shape[1] and p_pad > n_ctrl:
        # Empty slots land in one extra column that is dropped. Counts are small whole
        # numbers, so float32 addition is exact in any order.
        column = np.full((B, states.codes + 1), p_pad, dtype=np.int64)
        for b, item in enumerate(batch):
            column[b, item.columns] = np.arange(n_ctrl, item.p)
        codes = states.inventory[idx].long().view(B, -1)
        col = torch.from_numpy(column).to(device).gather(1, codes).view(B, n_pad, -1)
        X.scatter_add_(2, col, torch.ones_like(col, dtype=torch.float32))
    return X[:, :, :p_pad].contiguous()


@torch.no_grad()
def _logistic_batch_cuda(Z, y, base, w_tr, reg_vec, diag_idx, *, n_iters):
    """Batched L2-penalized damped Newton logistic regression on CUDA (`(B, N, Q)` fp32).

    `n_iters` is a limit. A fit whose last two steps were both under the convergence bound is
    finished, as is one that failed, and finished fits stop taking part in the batch.
    """
    B, _, Q = Z.shape
    dev = Z.device
    beta = torch.zeros((B, Q), dtype=torch.float32, device=dev)
    logits = base.clone()
    ok = w_tr.sum(dim=1) > 0
    cur_loss = (w_tr * (F.softplus(logits) - y * logits)).sum(dim=1)
    L = torch.eye(Q, dtype=torch.float32, device=dev).unsqueeze(0).expand(B, Q, Q).clone()
    step_max = torch.full((B,), float("inf"), dtype=torch.float32, device=dev)

    everyone = y, beta, L, logits, ok, step_max
    rows = None  # positions of the fits still in the batch; None while all are

    def store():
        if rows is None:
            return beta, L, logits, ok, step_max
        for full, part in zip(everyone[1:], (beta, L, logits, ok, step_max), strict=True):
            full[rows] = part
        return everyone[1:]

    for it in range(n_iters):
        p = torch.sigmoid(logits)
        v = (w_tr * p * (1.0 - p)).clamp_min_(0.0)
        rw = w_tr * (y - p)
        zt = Z.transpose(1, 2)
        grad = torch.bmm(zt, rw.unsqueeze(-1)).squeeze(-1) - reg_vec * beta
        zw = Z * v.sqrt().unsqueeze(-1)
        H = torch.bmm(zw.transpose(1, 2), zw)
        H[:, diag_idx, diag_idx] += reg_vec
        L_new, info = torch.linalg.cholesky_ex(H)
        good = (info == 0) & ok
        L = torch.where(good[:, None, None], L_new, L)
        ok = good
        step = torch.cholesky_solve(grad.unsqueeze(-1), L).squeeze(-1)
        finite = torch.isfinite(step).all(dim=1) & ok
        ok = finite
        step = torch.where(ok[:, None], step, torch.zeros_like(step))
        was_small = step_max < _STEP_TOL
        step_max = step.abs().amax(dim=1)

        # Damped step from beta=0: full step (1.0) works ~99.9% of the time;
        # keep a single 0.5 fallback for rare extreme steps.
        step_logits = torch.bmm(Z, step.unsqueeze(-1)).squeeze(-1)
        t_logits = logits + step_logits
        t_beta = beta + step
        t_loss = (w_tr * (F.softplus(t_logits) - y * t_logits)).sum(dim=1) + 0.5 * (
            reg_vec * t_beta * t_beta
        ).sum(dim=1)
        tol = 1e-4 * cur_loss.abs().clamp_min(1.0)
        acc = ok & (t_loss <= cur_loss + tol)
        if it < 2:
            t_logits_h = logits + 0.5 * step_logits
            t_beta_h = beta + 0.5 * step
            t_loss_h = (w_tr * (F.softplus(t_logits_h) - y * t_logits_h)).sum(dim=1) + 0.5 * (
                reg_vec * t_beta_h * t_beta_h
            ).sum(dim=1)
            acc_h = ok & (~acc) & (t_loss_h <= cur_loss + tol)
            logits = torch.where(acc[:, None], t_logits, torch.where(acc_h[:, None], t_logits_h, logits))
            beta = torch.where(acc[:, None], t_beta, torch.where(acc_h[:, None], t_beta_h, beta))
            cur_loss = torch.where(acc, t_loss, torch.where(acc_h, t_loss_h, cur_loss))
        else:
            logits = torch.where(acc[:, None], t_logits, logits)
            beta = torch.where(acc[:, None], t_beta, beta)
            cur_loss = torch.where(acc, t_loss, cur_loss)

        if it < 2 or it + 1 == n_iters:
            continue
        left = torch.nonzero(ok & ~(was_small & (step_max < _STEP_TOL))).squeeze(1)
        if not len(left):
            break
        if 2 * len(left) <= len(ok):
            everyone = (everyone[0], *store())
            rows = left if rows is None else rows[left]
            Z, y, w_tr = Z[left], y[left], w_tr[left]
            beta, L, logits, ok = beta[left], L[left], logits[left], ok[left]
            step_max, cur_loss = step_max[left], cur_loss[left]

    beta, L, logits, ok, step_max = store()
    return beta, L, everyone[0] - torch.sigmoid(logits), ok & (step_max < _STEP_TOL)


def _variance_by_code_batch(phi_list, code_list, n_groups_list):
    B = len(phi_list)
    out = np.full(B, np.nan, dtype=np.float64)
    offsets = np.zeros(B + 1, dtype=np.int64)
    for b, ng in enumerate(n_groups_list):
        offsets[b + 1] = offsets[b] + max(1, ng)
    total_g = int(offsets[-1])
    flat_codes = np.concatenate([c.astype(np.int64) + offsets[b] for b, c in enumerate(code_list)])
    flat_phi = np.concatenate(phi_list)
    sums = np.bincount(flat_codes, weights=flat_phi, minlength=total_g)
    sq = sums * sums
    for b, ng in enumerate(n_groups_list):
        if ng > 1:
            s = float(sq[offsets[b] : offsets[b] + ng].sum())
            out[b] = s * ng / (ng - 1)
    return out


def _effective_n_batch(w_list, code_list, n_groups_list):
    B = len(w_list)
    out = np.zeros(B, dtype=np.float64)
    offsets = np.zeros(B + 1, dtype=np.int64)
    for b, ng in enumerate(n_groups_list):
        offsets[b + 1] = offsets[b] + max(1, ng)
    total_g = int(offsets[-1])
    flat_codes = np.concatenate([c.astype(np.int64) + offsets[b] for b, c in enumerate(code_list)])
    flat_w = np.concatenate(w_list)
    sums = np.bincount(flat_codes, weights=flat_w, minlength=total_g)
    for b, ng in enumerate(n_groups_list):
        sl = sums[offsets[b] : offsets[b] + ng]
        s1 = float(sl.sum())
        s2 = float((sl * sl).sum())
        if s2 > 0.0:
            out[b] = (s1 * s1) / s2
    return out


@torch.no_grad()
def _solve_batch_cuda(batch, n_pad: int, q_pad: int, device: torch.device, states: DirectStates):
    B = len(batch)
    p_pad = q_pad - 1
    idx_cpu = np.full((B, n_pad), len(states.win) - 1, dtype=np.int64)
    t_cpu = np.zeros((B, n_pad), dtype=np.float32)
    w_cpu = np.zeros((B, n_pad), dtype=np.float32)
    f_cpu = np.full((B, n_pad), -1, dtype=np.int32)
    ns = np.empty(B, dtype=np.int64)
    ps = np.empty(B, dtype=np.int64)
    max_fold = 0
    for b, item in enumerate(batch):
        n = item.n
        ns[b] = n
        ps[b] = item.p
        idx_cpu[b, :n] = item.states
        t_cpu[b, :n] = item.t
        w_cpu[b, :n] = item.w if item.w is not None else 1.0
        f_cpu[b, :n] = item.folds
        mf = int(item.folds.max()) if n else 0
        if mf > max_fold:
            max_fold = mf
    n_folds = max_fold + 1

    with _GPU_LOCK:
        idx = torch.from_numpy(idx_cpu).to(device)
        X = _gather_x(states, batch, idx, p_pad)
        T = torch.from_numpy(t_cpu).to(device)
        Y = states.win[idx]
        Z0 = states.z0[idx]
        W = torch.from_numpy(w_cpu).to(device)
        Folds = torch.from_numpy(f_cpu).to(device)
        valid = Folds >= 0
        valid_f = valid.to(torch.float32)

        reg_vec = torch.ones((q_pad,), dtype=torch.float32, device=device)
        reg_vec[0] = 0.0
        diag_idx = torch.arange(q_pad, dtype=torch.long, device=device)

        # Solve ALL n_folds simultaneously in one (B * n_folds, N, Q) cold-start batch!
        # Cold-starting from beta=0 keeps p*(1-p)=0.25 well-conditioned on every fold (100% convergence
        # in ~10 steps) and cuts kernel launches by 5x.
        BF = B * n_folds
        fold_ids = torch.arange(n_folds, dtype=torch.int32, device=device).view(1, n_folds, 1)
        is_test_5 = Folds.unsqueeze(1) == fold_ids  # (B, F, N)
        is_train_5 = valid.unsqueeze(1) & (~is_test_5)
        tr_f_5 = is_train_5.to(torch.float32)
        te_f_5 = is_test_5.to(torch.float32)
        tr_cnt_5 = tr_f_5.sum(dim=2).clamp_min(1.0)  # (B, F)

        X_exp = X.unsqueeze(1)  # (B, 1, N, p_pad)
        mean_5 = (X_exp * tr_f_5.unsqueeze(-1)).sum(dim=2) / tr_cnt_5.unsqueeze(-1)  # (B, F, p_pad)
        diff_5 = (X_exp - mean_5.unsqueeze(2)) * tr_f_5.unsqueeze(-1)
        sd_5 = ((diff_5 * diff_5).sum(dim=2) / tr_cnt_5.unsqueeze(-1)).sqrt()
        inv_sd_5 = torch.where(sd_5 > 1e-8, 1.0 / sd_5.clamp_min(1e-8), torch.ones_like(sd_5))

        Z_5 = torch.empty((B, n_folds, n_pad, q_pad), dtype=torch.float32, device=device)
        Z_5[:, :, :, 0] = valid_f.unsqueeze(1)
        Z_5[:, :, :, 1:] = (X_exp - mean_5.unsqueeze(2)) * inv_sd_5.unsqueeze(2)
        Z_5[:, :, :, 1:].mul_(valid_f.unsqueeze(1).unsqueeze(-1))

        Z_bf = Z_5.reshape(BF, n_pad, q_pad)
        zt_bf = Z_bf.transpose(1, 2)
        T_bf = T.unsqueeze(1).expand(B, n_folds, n_pad).reshape(BF, n_pad)
        Y_bf = Y.unsqueeze(1).expand(B, n_folds, n_pad).reshape(BF, n_pad)
        Z0_bf = Z0.unsqueeze(1).expand(B, n_folds, n_pad).reshape(BF, n_pad)
        W_tr_bf = (W.unsqueeze(1) * tr_f_5).reshape(BF, n_pad)
        W_te_bf = (W.unsqueeze(1) * te_f_5).reshape(BF, n_pad)
        zeros_bf = torch.zeros_like(Z0_bf)
        has_test_bf = is_test_5.any(dim=2).reshape(BF)

        e_iters = 10 if q_pad <= 24 else 13
        m_iters = 8 if q_pad <= 24 else 10
        beta_e, L_e, res_e, ok_e = _logistic_batch_cuda(
            Z_bf, T_bf, zeros_bf, W_tr_bf, reg_vec, diag_idx, n_iters=e_iters
        )
        beta_0, L_0, res_0, ok_0 = _logistic_batch_cuda(
            Z_bf, Y_bf, Z0_bf, W_tr_bf * (1.0 - T_bf), reg_vec, diag_idx, n_iters=m_iters
        )
        beta_1, L_1, res_1, ok_1 = _logistic_batch_cuda(
            Z_bf, Y_bf, Z0_bf, W_tr_bf * T_bf, reg_vec, diag_idx, n_iters=m_iters
        )

        all_ok_bf = (ok_e & ok_0 & ok_1) | (~has_test_bf)
        all_ok = all_ok_bf.view(B, n_folds).all(dim=1)

        pred_e = torch.sigmoid(torch.bmm(Z_bf, beta_e.unsqueeze(-1)).squeeze(-1)).view(B, n_folds, n_pad)
        pred_0 = torch.sigmoid(Z0_bf + torch.bmm(Z_bf, beta_0.unsqueeze(-1)).squeeze(-1)).view(B, n_folds, n_pad)
        pred_1 = torch.sigmoid(Z0_bf + torch.bmm(Z_bf, beta_1.unsqueeze(-1)).squeeze(-1)).view(B, n_folds, n_pad)
        e_all = (pred_e * te_f_5).sum(dim=1)
        m0_all = (pred_0 * te_f_5).sum(dim=1)
        m1_all = (pred_1 * te_f_5).sum(dim=1)

        # Exact FP64 AIPW point estimate and influence function.
        valid_d = valid.double()
        W64 = W.double() * valid_d
        T64 = T.double()
        Y64 = Y.double()
        e64 = e_all.double().clamp(1e-6, 1.0 - 1e-6)
        m0_64 = m0_all.double()
        m1_64 = m1_all.double()

        h_val = e64 * (1.0 - e64)
        w1 = T64 * (1.0 - e64)
        w0 = (1.0 - T64) * e64
        numerator = h_val * (m1_64 - m0_64) + w1 * (Y64 - m1_64) - w0 * (Y64 - m0_64)
        mass = (W64 * h_val).sum(dim=1)
        num_sum = (W64 * numerator).sum(dim=1)
        delta = num_sum / mass.clamp_min(1e-30)

        score = W64 * (numerator - delta.unsqueeze(1) * h_val)
        interior = ((e64 > 1e-6) & (e64 < 1.0 - 1e-6)).double()
        de = (
            (1.0 - 2.0 * e64) * (m1_64 - m0_64 - delta.unsqueeze(1))
            - T64 * (Y64 - m1_64)
            - (1.0 - T64) * (Y64 - m0_64)
        )
        deriv_e_bf = (de * h_val * interior).float().unsqueeze(1).expand(B, n_folds, n_pad).reshape(BF, n_pad)
        deriv_0_bf = (e64 * (e64 - T64) * m0_64 * (1.0 - m0_64)).float().unsqueeze(1).expand(B, n_folds, n_pad).reshape(BF, n_pad)
        deriv_1_bf = ((1.0 - e64) * (e64 - T64) * m1_64 * (1.0 - m1_64)).float().unsqueeze(1).expand(B, n_folds, n_pad).reshape(BF, n_pad)

        g_e = torch.bmm(zt_bf, (W_te_bf * deriv_e_bf).unsqueeze(-1))
        dot_e = torch.bmm(Z_bf, torch.cholesky_solve(g_e, L_e)).squeeze(-1)
        g_0 = torch.bmm(zt_bf, (W_te_bf * deriv_0_bf).unsqueeze(-1))
        dot_0 = torch.bmm(Z_bf, torch.cholesky_solve(g_0, L_0)).squeeze(-1)
        g_1 = torch.bmm(zt_bf, (W_te_bf * deriv_1_bf).unsqueeze(-1))
        dot_1 = torch.bmm(Z_bf, torch.cholesky_solve(g_1, L_1)).squeeze(-1)

        inf_bf = (
            W_tr_bf * res_e * dot_e
            + W_tr_bf * (1.0 - T_bf) * res_0 * dot_0
            + W_tr_bf * T_bf * res_1 * dot_1
        ).double()
        score = score + inf_bf.view(B, n_folds, n_pad).sum(dim=1)

        n_t = torch.from_numpy(ns.astype(np.float64)).to(device)
        score_mean = (score * valid_d).sum(dim=1) / n_t
        phi = ((score - score_mean.unsqueeze(1)) / mass.clamp_min(1e-30).unsqueeze(1)) * valid_d

        ww1 = W64 * w1
        ww0 = W64 * w0
        w_sum = W64.sum(dim=1)
        t_w_sum = (W64 * T64).sum(dim=1)
        share_raw = t_w_sum / w_sum.clamp_min(1e-30)
        share = torch.minimum(share_raw, 1.0 - share_raw)
        overlap = 4.0 * mass / w_sum.clamp_min(1e-30)

        ww1_sum = ww1.sum(dim=1).clamp_min(1e-30)
        ww0_sum = ww0.sum(dim=1).clamp_min(1e-30)
        X64 = X.double()
        ma = (X64 * ww1.unsqueeze(-1)).sum(dim=1) / ww1_sum.unsqueeze(-1)
        mb = (X64 * ww0.unsqueeze(-1)).sum(dim=1) / ww0_sum.unsqueeze(-1)
        da = X64 - ma.unsqueeze(1)
        db = X64 - mb.unsqueeze(1)
        va_x = (da * da * ww1.unsqueeze(-1)).sum(dim=1) / ww1_sum.unsqueeze(-1)
        vb_x = (db * db * ww0.unsqueeze(-1)).sum(dim=1) / ww0_sum.unsqueeze(-1)
        smd = (ma - mb).abs() / (0.5 * (va_x + vb_x) + 1e-16).sqrt()
        col_ar = torch.arange(p_pad, device=device).unsqueeze(0)
        p_t = torch.from_numpy(ps).to(device).unsqueeze(1)
        smd = torch.where(col_ar < p_t, smd, torch.zeros_like(smd))
        imbalance = smd.amax(dim=1)

        phi_np = phi.cpu().numpy()
        ww1_np = ww1.cpu().numpy()
        ww0_np = ww0.cpu().numpy()
        delta_np = delta.cpu().numpy()
        share_np = share.cpu().numpy()
        overlap_np = overlap.cpu().numpy()
        imb_np = imbalance.cpu().numpy()
        ok_np = all_ok.cpu().numpy()

    phi_slices = [phi_np[b, : ns[b]] for b in range(B)]
    ww1_slices = [ww1_np[b, : ns[b]] for b in range(B)]
    ww0_slices = [ww0_np[b, : ns[b]] for b in range(B)]
    m_codes_l = [item.match_codes for item in batch]
    p_codes_l = [item.player_codes for item in batch]
    pair_codes_l = [item.pair_codes for item in batch]
    n_m_l = [int(c.max()) + 1 if len(c) else 0 for c in m_codes_l]
    n_p_l = [int(c.max()) + 1 if len(c) else 0 for c in p_codes_l]
    n_pair_l = [int(c.max()) + 1 if len(c) else 0 for c in pair_codes_l]

    va = _variance_by_code_batch(phi_slices, m_codes_l, n_m_l)
    vb = _variance_by_code_batch(phi_slices, p_codes_l, n_p_l)
    vc = _variance_by_code_batch(phi_slices, pair_codes_l, n_pair_l)
    v_tot = va + vb - vc
    v_safe = np.where(v_tot < 0.0, np.maximum(va, vb), v_tot)
    se_np = np.sqrt(np.maximum(v_safe, 0.0))
    se_np = np.where(np.isfinite(va) & np.isfinite(vb) & np.isfinite(vc), se_np, np.nan)

    ne1 = _effective_n_batch(ww1_slices, p_codes_l, n_p_l)
    ne0 = _effective_n_batch(ww0_slices, p_codes_l, n_p_l)
    n_eff_np = np.minimum(ne1, ne0)

    results = []
    fallbacks = []
    for b, item in enumerate(batch):
        patch_idx, champ, a_opt = item[0], item[1], item[2]
        se = float(se_np[b])
        d = float(delta_np[b])
        if bool(ok_np[b]) and np.isfinite(se) and se > 0.0 and np.isfinite(d):
            results.append((
                patch_idx,
                champ,
                a_opt,
                [d, se * se, float(n_eff_np[b]), float(share_np[b]), float(overlap_np[b]), float(imb_np[b])],
            ))
        else:
            fallbacks.append(item)
    return results, fallbacks


def _fallback_cpu(items, native_bin: str, states: DirectStates):
    if not items:
        return []
    import subprocess

    threads = str(max(2, int(os.getenv("RIFT_ML_THREADS", "").strip() or (os.cpu_count() or 2))))
    buf = bytearray()
    buf.extend(b"C3DR")
    buf.extend(struct.pack("<II", 1, len(items)))
    for item in items:
        n, p, t, w, folds = item.n, item.p, item.t, item.w, item.folds
        x, y, z0 = _dense_x(states, item), states.win[item.states], states.z0[item.states]
        m_codes, p_codes, pair_codes = item.match_codes, item.player_codes, item.pair_codes
        weighted = 1 if w is not None else 0
        buf.extend(struct.pack("<IIB", n, p, weighted))
        buf.extend(np.ascontiguousarray(x, dtype="<f8").tobytes())
        buf.extend(np.ascontiguousarray(t, dtype="<f8").tobytes())
        buf.extend(np.ascontiguousarray(y, dtype="<f8").tobytes())
        buf.extend(np.ascontiguousarray(z0, dtype="<f8").tobytes())
        if weighted:
            buf.extend(np.ascontiguousarray(w, dtype="<f8").tobytes())
        buf.extend(np.ascontiguousarray(folds, dtype="<i4").tobytes())
        buf.extend(np.ascontiguousarray(m_codes, dtype="<u4").tobytes())
        buf.extend(np.ascontiguousarray(p_codes, dtype="<u4").tobytes())
        buf.extend(np.ascontiguousarray(pair_codes, dtype="<u4").tobytes())
    proc = subprocess.run(
        [str(native_bin), "--solve-direct", "--threads", threads],
        input=bytes(buf),
        capture_output=True,
        check=True,
    )
    out = memoryview(proc.stdout)
    if len(out) < 12 or bytes(out[:4]) != b"C3DR":
        raise RuntimeError("Invalid C3DR response header from native --solve-direct")
    ver, count = struct.unpack_from("<II", out, 4)
    if ver != 1 or count != len(items) or len(out) < 12 + count * 49:
        raise RuntimeError("Mismatched or truncated C3DR response from native --solve-direct")
    off = 12
    solved = []
    for item in items:
        ok, delta, se, n_eff, share, overlap, imbalance = struct.unpack_from("<Bdddddd", out, off)
        off += 49
        if ok and np.isfinite(se) and se > 0.0:
            solved.append((
                item[0],
                item[1],
                item[2],
                [delta, se * se, n_eff, share, overlap, imbalance],
            ))
    return solved


def solve_probs_file_cuda(probs_path: str, native_bin: str | None = None):
    """Solve all problems in `probs_path` on CUDA GPU and return `[(patch_idx, champ, a_opt, eff6)]`."""
    prof = os.getenv("RIFT_ML_C3_PROFILE") == "1"
    t0 = time.monotonic()
    states, probs = _parse_probs_bin(probs_path)
    t_parse = time.monotonic() - t0
    if not probs:
        return []
    buckets: dict[tuple[int, int], list] = {}
    for item in probs:
        n_b = _bucket_n(item.n)
        q_b = _bucket_q(item.p + 1)
        buckets.setdefault((n_b, q_b), []).append(item)

    device = torch.device("cuda")
    results = []
    fallbacks = []
    n_batches = 0
    t1 = time.monotonic()
    with _GPU_LOCK:
        on_device = _to_device(states, device)
    for (_, q_pad), group in buckets.items():
        # 5 folds are stacked into (5 * B, n_pad, q_pad); bound 5*B*N*Q <= 40M (~160 MB).
        # Similar sizes share a batch, so few of its rows are padding.
        order = sorted(range(len(group)), key=lambda i: -group[i].n)
        solved, failed = [], []
        lo = 0
        while lo < len(order):
            n_pad = -(-max(group[order[lo]].n, 1) // _N_STEP) * _N_STEP
            max_b = max(1, min(128, 8_000_000 // (n_pad * q_pad)))
            batch = [group[i] for i in order[lo : lo + max_b]]
            lo += max_b
            n_batches += 1
            res, fb = _solve_batch_cuda(batch, n_pad, q_pad, device, on_device)
            solved.extend(res)
            failed.extend(fb)
        # Hand results on in the order the comparisons came in.
        place = {(q.patch_idx, q.champion, q.option): i for i, q in enumerate(group)}
        results.extend(sorted(solved, key=lambda r: place[r[:3]]))
        fallbacks.extend(sorted(failed, key=lambda q: place[q[:3]]))
    del on_device
    t_gpu = time.monotonic() - t1
    t2 = time.monotonic()
    if fallbacks:
        if not native_bin:
            raise RuntimeError(f"{len(fallbacks)} GPU direct solves needed CPU fallback but native_bin is None")
        results.extend(_fallback_cpu(fallbacks, native_bin, states))
    t_fb = time.monotonic() - t2
    if prof:
        print(
            f"[c3-gpu] probs={len(probs)} buckets={len(buckets)} batches={n_batches} "
            f"fb={len(fallbacks)} parse={t_parse:.2f}s gpu={t_gpu:.2f}s fb_t={t_fb:.2f}s",
            flush=True,
        )
    return results
