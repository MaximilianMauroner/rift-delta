"""Patch-specific entity vectors and empirical Bayes logit-offset transfer."""

from dataclasses import dataclass
from functools import lru_cache
from itertools import pairwise
import math
import os

import numpy as np
from scipy.linalg.blas import dsyrk
from scipy.optimize import nnls
from scipy.special import expit

from .estimator import _factorize, logistic
from .extract import composition


def _logistic_cuda(z_np, y_np, z0_np, penalty_np, w_np, *, need_hessian=True):
    """Damped Newton logistic solver on CUDA (FP32 matmuls + FP64 Cholesky)."""
    from .gpu_solve import _GPU_LOCK

    with _GPU_LOCK:
        return _logistic_cuda_locked(z_np, y_np, z0_np, penalty_np, w_np, need_hessian=need_hessian)


def _logistic_cuda_locked(z_np, y_np, z0_np, penalty_np, w_np, *, need_hessian=True, z=None):
    """`z` is the same design already on the device as float32; `z_np` may then be a function
    that builds the float64 matrix, called only if the native-precision solver is needed."""
    import torch

    dev = torch.device("cuda")
    if z is None:
        z = torch.as_tensor(np.ascontiguousarray(z_np, dtype=np.float32), device=dev)

    def fallback():
        dense = z_np() if callable(z_np) else z_np
        return logistic(dense, y_np, z0_np, penalty_np, weight=w_np, need_hessian=need_hessian)

    y = torch.as_tensor(np.asarray(y_np, dtype=np.float32), device=dev)
    offset = torch.as_tensor(np.broadcast_to(z0_np, y_np.shape).copy(), dtype=torch.float32, device=dev)
    w = torch.as_tensor(np.asarray(w_np, dtype=np.float32), device=dev)
    reg_np = np.broadcast_to(penalty_np, z.shape[1]).astype(np.float64).copy()
    reg_np[0] = 0.0
    reg = torch.as_tensor(reg_np, dtype=torch.float64, device=dev)
    q = z.shape[1]
    beta = torch.zeros(q, dtype=torch.float64, device=dev)
    logits = offset.clone()
    diag_idx = torch.arange(q, dtype=torch.long, device=dev)
    y64 = y.double()
    w64 = w.double()

    def loss_fn(lg_t, b_t):
        # Compute loss in float64 on GPU for clean line search tolerance.
        lg64 = lg_t.double()
        val = torch.sum(w64 * (torch.nn.functional.softplus(lg64) - y64 * lg64))
        return float((val + 0.5 * torch.dot(reg * b_t, b_t)).item())

    initial = None
    for _ in range(40):
        p = torch.sigmoid(logits)
        wp = torch.clamp(w * p * (1.0 - p), min=0.0)
        h = ((z * wp.unsqueeze(1)).T @ z).double()
        h[diag_idx, diag_idx] += reg
        grad = (z.T @ (w * (y - p))).double() - reg * beta
        chol, info = torch.linalg.cholesky_ex(h)
        if int(info.item()) != 0:
            return fallback()
        step = torch.cholesky_solve(grad.unsqueeze(1), chol).squeeze(1)
        step_size = float(step.abs().max().item())
        if not np.isfinite(step_size):
            return fallback()
        if step_size < 1e-6:
            res = (y - p).double().cpu().numpy()
            return beta.cpu().numpy(), (h.cpu().numpy() if need_hessian else None), res
        if initial is None:
            initial = loss_fn(logits, beta)
        tol = 1e-9 * max(1.0, abs(initial))
        decrement = float(torch.abs(torch.dot(grad, step)).item())
        step_logits = z @ step.float()
        scale = 1.0
        while True:
            trial_logits = logits + scale * step_logits
            trial_beta = beta + scale * step
            trial_loss = loss_fn(trial_logits, trial_beta)
            if trial_loss <= initial + tol:
                logits, beta, initial = trial_logits, trial_beta, trial_loss
                break
            scale *= 0.5
            if step_size * scale < 1e-9:
                if decrement <= 1e-6 * max(1.0, abs(initial)):
                    res = (y - p).double().cpu().numpy()
                    return beta.cpu().numpy(), (h.cpu().numpy() if need_hessian else None), res
                return fallback()
    return fallback()


def _x_on_device(x, dev):
    """Float32 `features()` matrix. Forming the products in float64 on the device and rounding
    once gives the same bits as building them in NumPy, without the wide host copy."""
    import torch

    if not isinstance(x, ActionFeatures):
        return torch.as_tensor(np.ascontiguousarray(x, dtype=np.float32), device=dev)
    n, k = len(x), x.actions.shape[1]
    actions = torch.as_tensor(np.ascontiguousarray(x.actions, dtype=np.float64), device=dev)
    out = torch.empty(x.shape, dtype=torch.float32, device=dev)
    out[:, :k] = actions
    at = k
    for left in (x.champions, x.context):
        if left is None or not left.shape[1]:
            continue
        side = torch.as_tensor(np.ascontiguousarray(left, dtype=np.float64), device=dev)
        width = side.shape[1] * k
        out[:, at : at + width] = (side.unsqueeze(2) * actions.unsqueeze(1)).reshape(n, width)
        at += width
    assert at == x.shape[1] and out.shape[0] == n
    return out


def _cell_sums(x, weight, ids, n_cells, block=32):
    """Weighted column sums by cell, with the same bits on every run.

    CUDA adds floats in `index_add_` in no fixed order, which moved the variance components
    enough to flip gates that sit on their tolerance. Whole numbers add up the same in any
    order, so each block of columns is summed in fixed point that cannot overflow int64.
    """
    import torch

    n_cols = x.shape[1]
    out = torch.empty((n_cells, n_cols), dtype=torch.float64, device=x.device)
    if not x.numel():
        out.zero_()
        return out
    scale_w = weight.double().unsqueeze(1)
    # Compute per-block maxima in a single device-to-host sync instead of syncing every 32 columns.
    col_max = (x.double().abs() * scale_w.abs()).amax(dim=0)
    block_tops = [
        float(v)
        for v in torch.stack(
            [col_max[lo : lo + block].amax() for lo in range(0, n_cols, block)]
        ).cpu().tolist()
    ]
    n_bits = len(x).bit_length()
    for b_idx, lo in enumerate(range(0, n_cols, block)):
        top = block_tops[b_idx]
        if not math.isfinite(top):
            out[:, lo : lo + block] = math.nan
            continue
        rows = x[:, lo : lo + block].double() * scale_w
        scale = 2.0 ** min(1000, 62 - math.frexp(top)[1] - n_bits)
        total = torch.zeros((n_cells, rows.shape[1]), dtype=torch.int64, device=x.device)
        total.index_add_(0, ids, rows.mul_(scale).round_().long())
        out[:, lo : lo + block] = total.double() / scale
    return out


def _unpack_nuisance_cache(nuisance_cache):
    if len(nuisance_cache) == 5:
        return nuisance_cache
    n_mean, n_sd, nuisance, baseline = nuisance_cache
    return n_mean, n_sd, nuisance, baseline, None


def _fit_transfer_cuda(
    x, win, z0, cells, controls, weight, splits, need_hessian, nuisance_cache, gram_cache=None
):
    import torch
    from .gpu_solve import _GPU_LOCK

    dev = torch.device("cuda")
    win = np.asarray(win, float)
    w = np.ones(len(x)) if weight is None else np.asarray(weight, float)
    baseline = z0
    nuisance = np.empty((len(x), 0))
    n_mean = n_sd = np.empty(0)
    beta0 = None
    if controls is not None:
        if nuisance_cache is not None:
            n_mean, n_sd, nuisance, baseline, beta0 = _unpack_nuisance_cache(nuisance_cache)
        else:
            n_mean, n_sd = controls.mean(0), np.maximum(controls.std(0), 1e-8)
            nuisance = (controls - n_mean) / n_sd
            design = np.column_stack((np.ones(len(x)), nuisance))
            with _GPU_LOCK:
                beta0 = _logistic_cuda_locked(design, win, z0, 1.0, w, need_hessian=False)[0]
            baseline = z0 + design @ beta0

    p = expit(baseline)
    residual = win - p
    slope = p * (1 - p)
    edges = [0, *(e for e in splits if e < x.shape[1]), x.shape[1]]
    slices = [(a, b) for a, b in pairwise(edges) if b > a]
    n_dense = len(slices)
    n_blocks = n_dense + 1

    slope2 = slope * slope
    w_slope2 = w * slope2
    w_res = w * residual
    swr = slope * w_res
    w2_res2 = w_res * w_res

    cache_hit = (
        gram_cache is not None
        and gram_cache.get("n_rows") == len(x)
        and gram_cache.get("slices", ())[:n_dense] == slices
    )

    diagonal = []
    gram = np.empty((n_blocks, n_blocks))
    rhs = np.empty(n_blocks)
    x_t = None
    if cache_hit:
        diagonal = list(gram_cache["diagonal"][:n_dense])
        x_swr = gram_cache["x_swr"]
        full_cross = gram_cache["full_cross"]
        cell_x = gram_cache["cell_x"]
        rhs_last = gram_cache["rhs_last"]
        gram_last = gram_cache["gram_last"]
    else:
        ids, n_cells = _factorize(cells)
        if n_dense:
            with _GPU_LOCK:
                x_t = _x_on_device(x, dev)
                slope_t = torch.as_tensor(slope.astype(np.float32), device=dev)
                w_t = torch.as_tensor(w.astype(np.float32), device=dev)
                slope2_t = slope_t * slope_t
                w_slope2_t = w_t * slope2_t
                swr_t = torch.as_tensor(swr.astype(np.float32), device=dev)
                ids_t = torch.as_tensor(ids.astype(np.int64), device=dev)

                x_sq_t = x_t * x_t
                diagonal = [
                    (slope2_t * x_sq_t[:, a:b].sum(dim=1)).double().cpu().numpy() for a, b in slices
                ]
                del x_sq_t

                x_swr = (x_t.T @ swr_t).double().cpu().numpy()
                scale_t = slope_t * torch.sqrt(w_t) if weight is not None else slope_t
                sx_t = x_t * scale_t.unsqueeze(1)
                full_cross = (sx_t.T @ sx_t).double().cpu().numpy()
                del sx_t

                cell_x = _cell_sums(x_t, w_slope2_t, ids_t, n_cells).cpu().numpy()
                del slope_t, w_t, slope2_t, w_slope2_t, swr_t, ids_t
        else:
            x_swr = full_cross = cell_x = None
        cell_swr = np.bincount(ids, weights=swr, minlength=n_cells)
        rhs_last = float(np.sum(cell_swr * cell_swr) - slope2 @ w2_res2)
        cell_diag = np.bincount(ids, weights=w_slope2, minlength=n_cells)
        gram_last = float(np.sum(cell_diag * cell_diag) - w_slope2 @ w_slope2)
        if gram_cache is not None and n_dense:
            gram_cache["n_rows"] = len(x)
            gram_cache["slices"] = slices
            gram_cache["diagonal"] = list(diagonal)
            gram_cache["x_swr"] = x_swr
            gram_cache["full_cross"] = full_cross
            gram_cache["cell_x"] = cell_x
            gram_cache["rhs_last"] = rhs_last
            gram_cache["gram_last"] = gram_last

    if n_dense:
        for i, (a_i, b_i) in enumerate(slices):
            rhs[i] = float(np.sum(x_swr[a_i:b_i] ** 2) - diagonal[i] @ w2_res2)
            w_di = w * diagonal[i]
            for j, (a_j, b_j) in enumerate(slices[: i + 1]):
                c_ij = full_cross[a_i:b_i, a_j:b_j]
                gram[i, j] = gram[j, i] = float(np.sum(c_ij * c_ij) - w_di @ (w * diagonal[j]))
        for j, (a_j, b_j) in enumerate(slices):
            cj = cell_x[:, a_j:b_j]
            gram[-1, j] = gram[j, -1] = float(np.sum(cj * cj) - w_slope2 @ (w * diagonal[j]))

    diagonal.append(slope2)
    rhs[-1] = rhs_last
    gram[-1, -1] = gram_last

    values, vectors = np.linalg.eigh(gram)
    keep = values > values.max() * 1e-10 if len(values) and values.max() > 0 else values > 1e-10
    root = np.sqrt(values[keep])
    tau = (
        nnls(root[:, None] * vectors[:, keep].T, (vectors[:, keep].T @ rhs) / root)[0]
        if keep.any()
        else np.zeros(n_blocks)
    )
    variances = np.repeat(tau[:-1], [b - a for a, b in slices])
    selected = variances > 0
    k = int(selected.sum())
    if k == 0 and not need_hessian and beta0 is not None:
        if x_t is not None:
            del x_t
        return TransferFit(
            np.zeros(x.shape[1]),
            float(tau[-1]),
            None,
            None,
            residual,
            selected,
            float(beta0[0]),
            n_mean,
            n_sd,
            beta0[1:],
            tau[:-1],
        )

    penalty = np.r_[0.0, 1 / variances[selected], np.ones(nuisance.shape[1])]

    def dense_z():
        dense = x.dense() if isinstance(x, ActionFeatures) else x
        return np.column_stack((np.ones(len(x)), dense[:, selected], nuisance))

    with _GPU_LOCK:
        z_t = torch.empty((len(x), len(penalty)), dtype=torch.float32, device=dev)
        z_t[:, 0] = 1.0
        if k:
            if x_t is None:
                x_t = _x_on_device(x, dev)
            z_t[:, 1 : 1 + k] = x_t[:, torch.from_numpy(np.flatnonzero(selected)).to(dev)]
            del x_t
        elif x_t is not None:
            del x_t
        if nuisance.shape[1]:
            z_t[:, 1 + k :] = torch.as_tensor(
                np.ascontiguousarray(nuisance, dtype=np.float32), device=dev
            )
        beta, hessian, errors = _logistic_cuda_locked(
            dense_z, win, z0, penalty, w, need_hessian=need_hessian, z=z_t
        )
        del z_t
    # Only the clustered covariance of a serving fit reads the design again.
    z = dense_z() if need_hessian else None
    weights = np.zeros(x.shape[1])
    k = selected.sum()
    weights[selected] = beta[1 : 1 + k]
    return TransferFit(
        weights,
        float(tau[-1]),
        z,
        hessian,
        errors,
        selected,
        float(beta[0]),
        n_mean,
        n_sd,
        beta[1 + k :],
        tau[:-1],
    )


def _champion_archetype(profile) -> np.ndarray:
    """Six orthogonal, domain-grounded archetype axes for cross-champion pooling."""
    f = profile.features
    return np.array(
        [
            f.get("physical_damage_share", 0.0)
            + 0.5 * f.get("primary_marksman", 0.0)
            + 0.5 * f.get("as_crit_scaling_score", 0.0)
            - f.get("magic_damage_share", 0.0),
            f.get("magic_damage_share", 0.0)
            + 0.5 * f.get("primary_mage", 0.0)
            + 0.5 * f.get("ap_scaling_score", 0.0)
            - f.get("physical_damage_share", 0.0),
            f.get("primary_tank", 0.0)
            + 0.5 * f.get("tag_tank", 0.0)
            + 0.5 * f.get("armor_mr_scaling_score", 0.0)
            + 0.5 * f.get("hp_scaling_score", 0.0),
            f.get("primary_fighter", 0.0)
            + f.get("primary_assassin", 0.0)
            + 0.5 * f.get("is_melee", 0.0)
            - 0.5 * f.get("is_ranged", 0.0),
            f.get("primary_support", 0.0)
            + 0.5 * f.get("ally_heal_score", 0.0)
            + 0.5 * f.get("ally_shield_score", 0.0)
            + 0.5 * f.get("ally_buff_score", 0.0),
            f.get("is_ranged", 0.0)
            - f.get("is_melee", 0.0)
            + 0.5 * f.get("has_cc", 0.0)
            + 0.5 * f.get("has_mobility", 0.0),
        ],
        dtype=float,
    )


def _item_profile(profile) -> np.ndarray:
    """Six orthogonal stat-budget axes aligned with champion archetypes and enemy damage profiles."""
    f = profile.features
    armor = float(f.get("armor", 0.0))
    mr = float(f.get("mr", 0.0))
    return np.array(
        [
            f.get("share_ad", 0.0)
            + f.get("share_crit", 0.0)
            + f.get("share_as", 0.0)
            + f.get("share_leth_armpen", 0.0),
            f.get("share_ap", 0.0)
            + f.get("share_mpen", 0.0)
            + 0.5 * f.get("share_mana_mregen", 0.0),
            armor / 50.0 + (0.5 * f.get("share_resist", 0.0) if armor >= mr and armor > 0 else 0.0),
            mr / 50.0 + f.get("tenacity_pct", 0.0) / 30.0,
            f.get("share_hp", 0.0) + f.get("share_vamp", 0.0) + 0.5 * f.get("share_ah", 0.0),
            f.get("share_hsp", 0.0)
            + f.get("share_ms", 0.0)
            + 0.5 * f.get("share_mana_mregen", 0.0),
        ],
        dtype=float,
    )


class Entities:
    def __init__(self, kits, embeddings=None):
        import threading

        self.kits = kits
        self._lock = threading.Lock()
        self._actions = {}
        self._compositions = {}
        frozen = {}
        if embeddings:
            with np.load(embeddings, allow_pickle=False) as data:
                for kind in ("champions", "items"):
                    for patch, table in zip(data["patches"], data[kind], strict=True):
                        frozen[patch, kind[:-1]] = dict(
                            zip(data[kind + "_ids"], table, strict=True)
                        )
        self.vectors = {}
        for patch, kit in kits.items():
            for kind, catalog, extractor in (
                ("champion", kit.champions, _champion_archetype),
                ("item", kit.items, _item_profile),
            ):
                ids = list(catalog)
                raw = np.stack([extractor(catalog[i]) for i in ids])
                sd = raw.std(axis=0)
                reduced = (raw - raw.mean(axis=0)) / np.where(sd > 1e-8, sd, 1.0)
                if embeddings:
                    table = frozen.get((patch, kind))
                    if table is not None:
                        empty = np.zeros_like(next(iter(table.values())))
                        emb = np.stack([table.get(i, empty) for i in ids])
                        projection = np.random.default_rng(42).normal(size=(emb.shape[1], 6))
                        reduced = reduced + 0.25 * (emb @ projection / np.sqrt(max(1, emb.shape[1])))
                self.vectors[patch, kind] = dict(zip(ids, reduced))

    def champion(self, patch, champion):
        return self.vectors[patch, "champion"][champion]

    def action(self, patch, kind, action):
        # A training worker scores the same option many times over multiple
        # folds. Keep the table local to these exact kits and embeddings.
        key = patch, kind, tuple(action or ())
        with self._lock:
            cached = self._actions.get(key)
        if cached is not None:
            return cached
        vector = self._vector(patch, kind, action)
        vector.flags.writeable = False
        with self._lock:
            if len(self._actions) >= 16384:
                self._actions.clear()
            self._actions[key] = vector
        return vector

    def _vector(self, patch, kind, action):
        if kind in ("spells", "runes"):
            return sum(token(i, v) for i, v in enumerate(action)) / np.sqrt(len(action))
        if not action:
            return np.zeros(6)
        return np.mean([self.vectors[patch, "item"][i] for i in action], axis=0)

    def _composition(self, patch, champion):
        key = patch, champion
        with self._lock:
            cached = self._compositions.get(key)
        if cached is not None:
            return cached
        val = composition(self.kits[patch], [champion])
        with self._lock:
            self._compositions[key] = val
        return val

    def context(self, row):
        ahead = self._composition(row.patch, row.ahead)
        return (
            *row.enemy,
            *row.ally,
            *ahead,
            *self._composition(row.patch, row.opponent),
            *fed_state(self.kits[row.patch], row.ahead, row.ahead_gold, row.ahead == row.opponent,
                       profile=ahead),
        )


COMPOSITION_WIDTH = 12
FED_WIDTH = 3
CONTEXT_WIDTH = COMPOSITION_WIDTH + FED_WIDTH


def fed_state(kits, ahead, gold, lane, *, profile=None):
    """How fed the leading enemy is, whether it is the lane opponent, and
    whether its lead is magic or physical damage. Gold is in thousands."""
    if not ahead or not gold:
        return 0.0, 0.0, 0.0
    magic, physical, _ = profile if profile is not None else composition(kits, [ahead])
    lead = max(float(gold), 0.0) / 1000
    return lead, lead * bool(lane), lead * (magic - physical)


def champion_class(kit, champion):
    """Pure marksmen and mages, the classes checked for kit inversions."""
    profile = kit.champions.get(champion)
    if profile is None or profile.features.get("is_hybrid_scaler", 0):
        return ""
    f = profile.features
    if f.get("primary_marksman") and f.get("physical_damage_share", 0) > f.get("magic_damage_share", 0):
        return "marksman"
    if f.get("primary_mage") and f.get("magic_damage_share", 0) > f.get("physical_damage_share", 0):
        return "mage"
    return ""


def item_alignment(kit, action):
    """'ap' or 'ad' when at least half of the option's stat budget is one side."""
    ap = ad = 0.0
    for item in action or ():
        profile = kit.items.get(item)
        if profile is None:
            continue
        f = profile.features
        ap += f.get("share_ap", 0) + f.get("share_mpen", 0)
        ad += sum(f.get(k, 0) for k in ("share_ad", "share_crit", "share_as", "share_leth_armpen"))
    n = max(1, len(action or ()))
    if ap / n >= 0.5 and ap > ad:
        return "ap"
    if ad / n >= 0.5 and ad > ap:
        return "ad"
    return ""


INVERTED = {"marksman": "ap", "mage": "ad"}
ALIGNED = {"marksman": "ad", "mage": "ap"}


@lru_cache(maxsize=1024)
def token(position, value):
    return np.random.default_rng([position, value]).normal(size=6)


def features(champions, actions, context=None):
    """The first two blocks are the only predictors in hidden-champion tests."""
    blocks = [
        actions,
        (champions[:, :, None] * actions[:, None, :]).reshape(len(actions), -1),
    ]
    if context is not None:
        blocks.append(
            (context[:, :, None] * actions[:, None, :]).reshape(len(actions), -1)
        )
    return np.column_stack(blocks)


@dataclass(frozen=True)
class ActionFeatures:
    """`features(champions, actions, context)` kept as its factors until a solver needs it."""

    champions: np.ndarray
    actions: np.ndarray
    context: np.ndarray | None = None

    def __len__(self):
        return len(self.actions)

    @property
    def shape(self):
        width = 1 + self.champions.shape[1] + (0 if self.context is None else self.context.shape[1])
        return len(self.actions), width * self.actions.shape[1]

    def dense(self):
        return features(self.champions, self.actions, self.context)


def decision_controls(rows):
    """Nuisance main effects cancel when contrasting actions at the same opportunity."""
    return np.array(
        [
            [
                r.z0,
                r.ts / 60000,
                r.available_gold,
                r.inventory_gold,
                r.lead,
                r.component_gold,
                r.kills,
                r.plates,
                r.monsters,
                r.skill,
            ]
            for r in rows
        ],
        dtype=float,
    )


@dataclass
class TransferFit:
    weights: np.ndarray
    tau: float
    z: np.ndarray
    hessian: np.ndarray
    errors: np.ndarray
    selected: np.ndarray
    intercept: float
    nuisance_mean: np.ndarray
    nuisance_sd: np.ndarray
    nuisance_beta: np.ndarray
    block_tau: np.ndarray

    def nuisance(self, controls):
        if controls is None or not len(self.nuisance_beta):
            return 0.0
        return ((controls - self.nuisance_mean) / self.nuisance_sd) @ self.nuisance_beta

    def predict(self, x, z0, controls=None):
        """Held-out logit: offset, intercept, nuisance and shrunken action terms."""
        return z0 + self.intercept + self.nuisance(controls) + x @ self.weights

    def tuple(self):
        return (
            self.weights,
            self.tau,
            self.z,
            self.hessian,
            self.errors,
            self.selected,
            self.intercept,
        )


def fit_transfer(
    x,
    win,
    z0,
    cells,
    controls=None,
    weight=None,
    splits=(6, 42),
    *,
    need_hessian=True,
    nuisance_cache=None,
    gram_cache=None,
):
    """Estimate block and cell variances by matching off-diagonal residual products.

    For disjoint rows i,j the working covariance of offset residuals is
    p'i p'j sum_b tau_b^2 K_b[i,j]. Form the normal equations by traces
    so no n by n kernel or dense identity design is needed. Case weights w
    enter each pair product as w_i w_j and the final penalized fit as weights.
    """
    from scipy.sparse import csr_matrix

    if os.getenv("RIFT_ML_C3_GPU", "1") != "0" and len(x) >= 4096:
        try:
            import torch

            has_cuda = torch.cuda.is_available()
        except ImportError:
            has_cuda = False
        if has_cuda:
            try:
                return _fit_transfer_cuda(
                    x,
                    win,
                    z0,
                    cells,
                    controls,
                    weight,
                    splits,
                    need_hessian,
                    nuisance_cache,
                    gram_cache=gram_cache,
                )
            except (ValueError, np.linalg.LinAlgError):
                pass

    if isinstance(x, ActionFeatures):
        x = x.dense()
    win = np.asarray(win, float)
    w = np.ones(len(x)) if weight is None else np.asarray(weight, float)
    baseline = z0
    nuisance = np.empty((len(x), 0))
    n_mean = n_sd = np.empty(0)
    beta0 = None
    if controls is not None:
        if nuisance_cache is not None:
            n_mean, n_sd, nuisance, baseline, beta0 = _unpack_nuisance_cache(nuisance_cache)
        else:
            n_mean, n_sd = controls.mean(0), np.maximum(controls.std(0), 1e-8)
            nuisance = (controls - n_mean) / n_sd
            design = np.column_stack((np.ones(len(x)), nuisance))
            beta0 = logistic(design, win, z0, weight=w, need_hessian=False)[0]
            baseline = z0 + design @ beta0
    p = expit(baseline)
    residual = win - p
    slope = p * (1 - p)
    edges = [0, *(e for e in splits if e < x.shape[1]), x.shape[1]]
    slices = [(a, b) for a, b in pairwise(edges) if b > a]
    n_dense = len(slices)
    n_blocks = n_dense + 1

    slope2 = slope * slope
    w_slope2 = w * slope2
    w_res = w * residual
    swr = slope * w_res
    w2_res2 = w_res * w_res

    cache_hit = (
        gram_cache is not None
        and gram_cache.get("n_rows") == len(x)
        and gram_cache.get("slices", ())[:n_dense] == slices
    )
    gram = np.empty((n_blocks, n_blocks))
    rhs = np.empty(n_blocks)
    if cache_hit:
        diagonal = list(gram_cache["diagonal"][:n_dense])
        x_swr = gram_cache["x_swr"]
        full_cross = gram_cache["full_cross"]
        cell_x = gram_cache["cell_x"]
        rhs_last = gram_cache["rhs_last"]
        gram_last = gram_cache["gram_last"]
    else:
        ids, n_cells = _factorize(cells)
        x_sq = x * x
        diagonal = [slope2 * np.sum(x_sq[:, a:b], axis=1) for a, b in slices]
        del x_sq
        if n_dense:
            x_swr = x.T @ swr
            sx = x * (slope * np.sqrt(w))[:, None] if weight is not None else x * slope[:, None]
            low = dsyrk(1.0, sx, trans=1, lower=1)
            full_cross = np.tril(low) + np.tril(low, -1).T
            del sx, low
            id_mat = csr_matrix((w_slope2, (ids, np.arange(len(ids)))), shape=(n_cells, len(ids)))
            cell_x = id_mat @ x
            del id_mat
        else:
            x_swr = full_cross = cell_x = None
        cell_swr = np.bincount(ids, weights=swr, minlength=n_cells)
        rhs_last = float(np.sum(cell_swr * cell_swr) - slope2 @ w2_res2)
        cell_diag = np.bincount(ids, weights=w_slope2, minlength=n_cells)
        gram_last = float(np.sum(cell_diag * cell_diag) - w_slope2 @ w_slope2)
        if gram_cache is not None and n_dense:
            gram_cache["n_rows"] = len(x)
            gram_cache["slices"] = slices
            gram_cache["diagonal"] = list(diagonal)
            gram_cache["x_swr"] = x_swr
            gram_cache["full_cross"] = full_cross
            gram_cache["cell_x"] = cell_x
            gram_cache["rhs_last"] = rhs_last
            gram_cache["gram_last"] = gram_last

    if n_dense:
        for i, (a_i, b_i) in enumerate(slices):
            rhs[i] = float(np.sum(x_swr[a_i:b_i] ** 2) - diagonal[i] @ w2_res2)
            w_di = w * diagonal[i]
            for j, (a_j, b_j) in enumerate(slices[: i + 1]):
                c_ij = full_cross[a_i:b_i, a_j:b_j]
                gram[i, j] = gram[j, i] = float(np.sum(c_ij * c_ij) - w_di @ (w * diagonal[j]))
        for j, (a_j, b_j) in enumerate(slices):
            cj = cell_x[:, a_j:b_j]
            gram[-1, j] = gram[j, -1] = float(np.sum(cj * cj) - w_slope2 @ (w * diagonal[j]))

    diagonal.append(slope2)
    rhs[-1] = rhs_last
    gram[-1, -1] = gram_last

    # Solve the constrained quadratic in the identifiable eigenspace.
    values, vectors = np.linalg.eigh(gram)
    # Relative cutoff: the Gram scale grows with rows, so an absolute floor keeps noise at large N.
    keep = values > values.max() * 1e-10 if len(values) and values.max() > 0 else values > 1e-10
    root = np.sqrt(values[keep])
    tau = (
        nnls(root[:, None] * vectors[:, keep].T, (vectors[:, keep].T @ rhs) / root)[0]
        if keep.any()
        else np.zeros(n_blocks)
    )
    variances = np.repeat(tau[:-1], [b - a for a, b in slices])
    selected = variances > 0
    # The moment matrices are no longer needed during the logistic solve.
    del diagonal
    k = int(selected.sum())
    if k == 0 and not need_hessian and beta0 is not None:
        return TransferFit(
            np.zeros(x.shape[1]),
            float(tau[-1]),
            None,
            None,
            residual,
            selected,
            float(beta0[0]),
            n_mean,
            n_sd,
            beta0[1:],
            tau[:-1],
        )
    z = np.column_stack((np.ones(len(x)), x[:, selected], nuisance))
    penalty = np.r_[0.0, 1 / variances[selected], np.ones(nuisance.shape[1])]
    beta, hessian, errors = logistic(z, win, z0, penalty, weight=w, need_hessian=need_hessian)
    weights = np.zeros(x.shape[1])
    weights[selected] = beta[1 : 1 + k]
    return TransferFit(
        weights,
        float(tau[-1]),
        z,
        hessian,
        errors,
        selected,
        float(beta[0]),
        n_mean,
        n_sd,
        beta[1 + k :],
        tau[:-1],
    )


def nuisance_design(rows, champions, context, controls=True):
    """Main effects that the action blocks must not absorb: decision-time
    controls, the champion kit vector and the context. Action vectors are not
    centered, so without these terms champion x action and context x action
    would also carry champion and composition strength."""
    blocks = [decision_controls(rows)] if controls else []
    blocks += [np.asarray(champions, float), np.asarray(context, float)]
    return np.column_stack(blocks)


def grouped_rows(rows, index, groups):
    """Sum matrix rows by group. `bincount` adds each column in row order, so the result has
    the same bits as `np.add.at` on zeros at a fraction of its time."""
    out = np.empty((groups, rows.shape[1]))
    for column in range(rows.shape[1]):
        out[:, column] = np.bincount(index, weights=rows[:, column], minlength=groups)
    return out


def empirical_fit(x, win, z0, cells, controls=None, weight=None, splits=(6, 42)):
    return fit_transfer(x, win, z0, cells, controls, weight, splits).tuple()
