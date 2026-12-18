import gc
import logging
import math
import os
import time
from copy import deepcopy

import lightgbm as lgb
import numpy as np
import torch
from scipy.special import expit
from torch.nn import functional as F
from torch.nn.utils.rnn import pad_sequence

from rift_ml.contracts.metrics import ece, log_loss

from .features import (
    DERIVED_PLAYER,
    DERIVED_TEAM,
    FIELDS,
    FORM_COLUMNS_X,
    HISTORY,
    IDX_LEGENDARIES,
    IDX_TOTAL_GOLD,
    IDX_TURRET0,
    INDEX,
    NEXUS_LOST_COLUMNS_X,
    ROLE_COLUMNS,
    STRUCTURE_COLUMNS_X,
    assign_roles,
    drop_sources,
    fit_role_prior,
    mask_history,
    sample_mask,
    swap,
    tree_features,
)
from .model import AUX, World
from .runtime import Runtime, _ml_threads, calibrate, calibrate_pregame, fit_blend

log = logging.getLogger(__name__)

# Contiguous column blocks for compact GPU-resident packing (exact partition of FIELDS).
_N_FIELDS = len(FIELDS)
_ROLE_START, _ROLE_STOP = ROLE_COLUMNS.start, ROLE_COLUMNS.stop
_N_ROLES = _ROLE_STOP - _ROLE_START
_N_HISTORY = _N_FIELDS - HISTORY
_N_STATIC = _N_ROLES + _N_HISTORY
_N_PLAYER_STATS = IDX_TURRET0 - IDX_TOTAL_GOLD
_IDX_DERIVED_TEAM = INDEX[DERIVED_TEAM[0]]
_N_LEG_AND_DP = _IDX_DERIVED_TEAM - IDX_LEGENDARIES
_N_PLAYER_DYN = 2 + _N_PLAYER_STATS + _N_LEG_AND_DP
_N_TEAM_EXTRA = IDX_LEGENDARIES - IDX_TURRET0
_N_DERIVED_TEAM = HISTORY - _IDX_DERIVED_TEAM
_N_SIDE_DYN = _N_TEAM_EXTRA + _N_DERIVED_TEAM
_OFF_ROLE_IDX = INDEX["off_role"]
_SC_OFF_ROLE = _N_ROLES + (_OFF_ROLE_IDX - HISTORY)
_SC_FORM_SLICE = slice(_N_ROLES + (FORM_COLUMNS_X.start - HISTORY), _N_ROLES + (FORM_COLUMNS_X.stop - HISTORY))
_SD_STRUCT_SLICE = slice(STRUCTURE_COLUMNS_X.start - IDX_TURRET0, STRUCTURE_COLUMNS_X.stop - IDX_TURRET0)
_SD_NEXUS_OWN = _N_TEAM_EXTRA + (NEXUS_LOST_COLUMNS_X[0] - _IDX_DERIVED_TEAM)
_SD_NEXUS_ENEMY = _N_TEAM_EXTRA + (NEXUS_LOST_COLUMNS_X[1] - _IDX_DERIVED_TEAM)

assert _ROLE_START == 9 and IDX_TOTAL_GOLD == _ROLE_STOP
assert _IDX_DERIVED_TEAM == IDX_LEGENDARIES + 1 + len(DERIVED_PLAYER)
assert HISTORY == _IDX_DERIVED_TEAM + len(DERIVED_TEAM)
assert 1 + 6 + _N_STATIC + _N_PLAYER_DYN + _N_SIDE_DYN == _N_FIELDS


def split(games, fraction):
    i = int(len(games) * fraction)
    cutoff = games[i].match["creation_ms"]
    train = [g for g in games[:i] if g.match["end_ms"] < cutoff]
    if not train:
        raise ValueError("No completed games before cutoff")
    return train, games[i:]


def labels(games):
    return np.concatenate([np.full(len(g.x), g.y) for g in games])


def score(runtime, games, device=None):
    y = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    p = np.concatenate(
        [q[1:] for q in runtime.probability_many([g.x for g in games], device=device, derived=True)]
    )
    return {"log_loss": log_loss(y, p), "ece": ece(y, p), "frames": len(y)}


HORIZON = 5
AUX_WEIGHT = 0.1
SOURCE_DROPOUT = 0.1


def aux_targets(x):
    """Blue-minus-red team gold change over the next HORIZON frames, and minutes left in the game.

    Training targets only: they read later rows, so they never enter model inputs.
    """
    gold = x[:, :5, INDEX["total_gold"]].sum(1) - x[:, 5:, INDEX["total_gold"]].sum(1)
    n = len(x)
    ahead = np.minimum(np.arange(n) + HORIZON, n - 1)
    delta = np.where(np.arange(n) + HORIZON < n, gold[ahead] - gold, np.nan)
    remaining = (x[-1, 0, INDEX["minute"]] - x[:, 0, INDEX["minute"]]) / 30
    return np.stack([delta, remaining], -1).astype(np.float32)


def augment(game, rng):
    a = mask_history(game.x, sample_mask(rng))
    return drop_sources(a, rng.random() < SOURCE_DROPOUT, rng.random() < SOURCE_DROPOUT)


def _use_bf16(gpu):
    """Use BF16 only on Ampere+ (sm_80+) with native Tensor Cores; T4 (sm_75) emulates BF16 slowly."""
    return bool(
        gpu
        and torch.cuda.is_available()
        and torch.cuda.get_device_capability()[0] >= 8
        and torch.cuda.is_bf16_supported()
    )


class _PackedGames:
    """Compact length-sorted tensor store that deduplicates static and team-level columns.

    Packs ~146k games into ~6.7 GB (int16 IDs + fp16/bf16 continuous values) so the entire
    corpus stays resident in GPU VRAM (or pinned CPU RAM if VRAM is smaller), eliminating
    per-game Python loops, disk page faults, and PCIe bottlenecks.
    """

    def __init__(self, games, device="cpu", *, include_targets=False):
        gpu = device == "cuda" and torch.cuda.is_available()
        cont_dtype = (
            torch.bfloat16
            if _use_bf16(gpu)
            else (torch.float16 if gpu else torch.float32)
        )
        np_cont = np.float16 if cont_dtype == torch.float16 else np.float32

        # Sort by sequence length so jittered length-bucketing minimizes padding waste.
        order = np.argsort([len(g.x) for g in games], kind="stable")
        n_games = len(order)
        lengths = np.empty(n_games, dtype=np.int64)
        offsets = np.empty(n_games, dtype=np.int64)
        ys = np.empty(n_games, dtype=np.float32)
        cursor = 0
        for pos, gi in enumerate(order):
            g = games[int(gi)]
            n = len(g.x)
            lengths[pos] = n
            offsets[pos] = cursor
            ys[pos] = g.y
            cursor += n
        total_rows = cursor

        champ = np.empty((n_games, 10), dtype=np.int16)
        static_cont = np.empty((n_games, 10, _N_STATIC), dtype=np_cont)
        items = np.empty((total_rows, 10, 6), dtype=np.int16)
        player_dyn = np.empty((total_rows, 10, _N_PLAYER_DYN), dtype=np_cont)
        side_dyn = np.empty((total_rows, 2, _N_SIDE_DYN), dtype=np_cont)
        aux = np.empty((total_rows, len(AUX)), dtype=np_cont) if include_targets else None

        p_stat_end = 2 + _N_PLAYER_STATS
        inv_order = np.empty(n_games, dtype=np.int64)
        inv_order[order] = np.arange(n_games, dtype=np.int64)
        # Iterate games in original file order (sequential memmap scan) while writing into length-sorted slots.
        for gi, g in enumerate(games):
            pos = int(inv_order[gi])
            x = g.x
            o = int(offsets[pos])
            e = o + int(lengths[pos])
            champ[pos] = x[0, :, 2]
            static_cont[pos, :, :_N_ROLES] = x[0, :, _ROLE_START:_ROLE_STOP]
            static_cont[pos, :, _N_ROLES:] = x[0, :, HISTORY:]
            items[o:e] = x[:, :, 3:9]
            player_dyn[o:e, :, :2] = x[:, :, :2]
            player_dyn[o:e, :, 2:p_stat_end] = x[:, :, IDX_TOTAL_GOLD:IDX_TURRET0]
            player_dyn[o:e, :, p_stat_end:] = x[:, :, IDX_LEGENDARIES:_IDX_DERIVED_TEAM]
            side_dyn[o:e, :, :_N_TEAM_EXTRA] = x[:, (0, 5), IDX_TURRET0:IDX_LEGENDARIES]
            side_dyn[o:e, :, _N_TEAM_EXTRA:] = x[:, (0, 5), _IDX_DERIVED_TEAM:HISTORY]
            if aux is not None:
                aux[o:e] = aux_targets(x)

        elem = 2 if cont_dtype in (torch.float16, torch.bfloat16) else 4
        est_bytes = (
            champ.nbytes
            + n_games * 10 * _N_STATIC * elem
            + items.nbytes
            + total_rows * 10 * _N_PLAYER_DYN * elem
            + total_rows * 2 * _N_SIDE_DYN * elem
            + (total_rows * len(AUX) * elem if include_targets else 0)
        )
        on_gpu = False
        if gpu:
            free_vram, _ = torch.cuda.mem_get_info()
            on_gpu = est_bytes < int(0.72 * free_vram)

        self.device = "cuda" if on_gpu else "cpu"
        self.on_gpu = on_gpu
        self.n_games = n_games
        self.lengths_np = lengths

        def _move(arr, dtype=None):
            t = torch.from_numpy(arr)
            if dtype is not None and t.dtype != dtype:
                t = t.to(dtype)
            if on_gpu:
                return t.to("cuda", non_blocking=False)
            return t.pin_memory() if gpu else t

        self.lengths = _move(lengths)
        self.offsets = _move(offsets)
        self.ys = _move(ys)
        self.champ = _move(champ)
        self.static_cont = _move(static_cont, cont_dtype)
        self.items = _move(items)
        self.player_dyn = _move(player_dyn, cont_dtype)
        self.side_dyn = _move(side_dyn, cont_dtype)
        self.aux = _move(aux, cont_dtype) if aux is not None else None
        log.info(
            "packed %d games (%d rows, %.2f GiB) on %s (%s)",
            n_games,
            total_rows,
            est_bytes / (1024**3),
            self.device,
            str(cont_dtype).removeprefix("torch."),
        )

    def gather_batch(self, idx_np, target_device, *, pad_multiple=1, gen=None):
        """Reconstruct a `(B, T, 10, F)` float32 batch on `target_device`, optionally augmented."""
        idx = torch.as_tensor(idx_np, dtype=torch.long, device=self.device)
        lens = self.lengths[idx]
        max_t = int(lens.max().item())
        pad_t = ((max_t + pad_multiple - 1) // pad_multiple) * pad_multiple if pad_multiple > 1 else max_t
        offs = self.offsets[idx]
        t_grid = torch.arange(pad_t, device=self.device)
        valid_mask = t_grid.unsqueeze(0) < lens.unsqueeze(1)
        row_idx = torch.minimum(
            offs.unsqueeze(1) + t_grid.unsqueeze(0),
            (offs + lens - 1).unsqueeze(1),
        )

        nb = (not self.on_gpu) and (target_device == "cuda")
        c = self.champ[idx].to(target_device, non_blocking=nb)
        sc = self.static_cont[idx].to(target_device, dtype=torch.float32, non_blocking=nb)
        it = self.items[row_idx].to(target_device, non_blocking=nb)
        pd = self.player_dyn[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
        sd = self.side_dyn[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
        y_g = self.ys[idx].to(target_device, non_blocking=nb)
        vm = valid_mask.to(target_device, non_blocking=nb)
        aux_b = (
            self.aux[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
            if self.aux is not None
            else None
        )

        bsz = len(idx_np)
        x = torch.empty((bsz, pad_t, 10, _N_FIELDS), dtype=torch.float32, device=target_device)
        p_stat_end = 2 + _N_PLAYER_STATS
        x[..., :2] = pd[..., :2]
        x[..., 2] = c.unsqueeze(1)
        x[..., 3:9] = it
        x[..., _ROLE_START:_ROLE_STOP] = sc[:, None, :, :_N_ROLES]
        x[..., IDX_TOTAL_GOLD:IDX_TURRET0] = pd[..., 2:p_stat_end]
        sd5 = sd.repeat_interleave(5, dim=2)
        x[..., IDX_TURRET0:IDX_LEGENDARIES] = sd5[..., :_N_TEAM_EXTRA]
        x[..., IDX_LEGENDARIES:_IDX_DERIVED_TEAM] = pd[..., p_stat_end:]
        x[..., _IDX_DERIVED_TEAM:HISTORY] = sd5[..., _N_TEAM_EXTRA:]
        x[..., HISTORY:] = sc[:, None, :, _N_ROLES:]

        if gen is not None:
            mode = torch.randint(0, 4, (bsz,), device=target_device, generator=gen)
            side_pick = torch.randint(0, 2, (bsz, 1), device=target_device, generator=gen)
            sides_idx = (torch.arange(10, device=target_device) // 5).unsqueeze(0)
            known = torch.ones((bsz, 10), dtype=torch.bool, device=target_device)
            known = torch.where((mode == 0).unsqueeze(1), False, known)
            known = torch.where((mode == 1).unsqueeze(1), sides_idx == side_pick, known)
            rand_mask = torch.rand((bsz, 10), device=target_device, generator=gen) < 0.5
            known = torch.where((mode == 2).unsqueeze(1), rand_mask, known)
            x[..., HISTORY:] *= known[:, None, :, None]
            blue_all = known[:, :5].all(dim=1, keepdim=True).expand(bsz, 5)
            red_all = known[:, 5:].all(dim=1, keepdim=True).expand(bsz, 5)
            role_keep = torch.cat((blue_all, red_all), dim=1)[:, None, :, None]
            x[..., _ROLE_START:_ROLE_STOP] *= role_keep
            x[..., _OFF_ROLE_IDX : _OFF_ROLE_IDX + 1] *= role_keep

            keep_struct = (
                torch.rand((bsz, 1, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(x.dtype)
            keep_form = (
                torch.rand((bsz, 1, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(x.dtype)
            x[..., STRUCTURE_COLUMNS_X] *= keep_struct
            x[..., NEXUS_LOST_COLUMNS_X[0] : NEXUS_LOST_COLUMNS_X[0] + 1] *= keep_struct
            x[..., NEXUS_LOST_COLUMNS_X[1] : NEXUS_LOST_COLUMNS_X[1] + 1] *= keep_struct
            x[..., FORM_COLUMNS_X] *= keep_form

            flip = torch.rand((bsz,), device=target_device, generator=gen) < 0.5
            if flip.any():
                x = torch.where(flip[:, None, None, None], torch.roll(x, 5, dims=-2), x)
                y_g = torch.where(flip, 1.0 - y_g, y_g)
                if aux_b is not None:
                    aux_b = aux_b.clone()
                    aux_b[..., 0] = torch.where(flip[:, None], -aux_b[..., 0], aux_b[..., 0])

        y_seq = y_g.unsqueeze(1).expand(bsz, pad_t)
        return x, y_seq, aux_b, vm, lens.to("cpu", non_blocking=False).numpy()

    def gather_packed(self, idx_np, target_device, *, pad_multiple=1, gen=None):
        """Gather compact tensors directly for `World.forward_packed` without expanding to 170 cols."""
        idx = torch.as_tensor(idx_np, dtype=torch.long, device=self.device)
        lens = self.lengths[idx]
        max_t = int(lens.max().item())
        pad_t = ((max_t + pad_multiple - 1) // pad_multiple) * pad_multiple if pad_multiple > 1 else max_t
        offs = self.offsets[idx]
        t_grid = torch.arange(pad_t, device=self.device)
        valid_mask = t_grid.unsqueeze(0) < lens.unsqueeze(1)
        row_idx = torch.minimum(
            offs.unsqueeze(1) + t_grid.unsqueeze(0),
            (offs + lens - 1).unsqueeze(1),
        )

        nb = (not self.on_gpu) and (target_device == "cuda")
        c = self.champ[idx].to(target_device, non_blocking=nb)
        sc = self.static_cont[idx].to(target_device, non_blocking=nb)
        it = self.items[row_idx].to(target_device, non_blocking=nb)
        pd = self.player_dyn[row_idx].to(target_device, non_blocking=nb)
        sd = self.side_dyn[row_idx].to(target_device, non_blocking=nb)
        y_g = self.ys[idx].to(target_device, non_blocking=nb)
        vm = valid_mask.to(target_device, non_blocking=nb)
        aux_b = (
            self.aux[row_idx].to(target_device, dtype=torch.float32, non_blocking=nb)
            if self.aux is not None
            else None
        )

        bsz = len(idx_np)
        if gen is not None:
            sc = sc.clone()
            sd = sd.clone()
            mode = torch.randint(0, 4, (bsz,), device=target_device, generator=gen)
            side_pick = torch.randint(0, 2, (bsz, 1), device=target_device, generator=gen)
            sides_idx = (torch.arange(10, device=target_device) // 5).unsqueeze(0)
            known = torch.ones((bsz, 10), dtype=torch.bool, device=target_device)
            known = torch.where((mode == 0).unsqueeze(1), False, known)
            known = torch.where((mode == 1).unsqueeze(1), sides_idx == side_pick, known)
            rand_mask = torch.rand((bsz, 10), device=target_device, generator=gen) < 0.5
            known = torch.where((mode == 2).unsqueeze(1), rand_mask, known)
            sc[..., _N_ROLES:] *= known.unsqueeze(-1)
            blue_all = known[:, :5].all(dim=1, keepdim=True).expand(bsz, 5)
            red_all = known[:, 5:].all(dim=1, keepdim=True).expand(bsz, 5)
            role_keep = torch.cat((blue_all, red_all), dim=1).unsqueeze(-1)
            sc[..., :_N_ROLES] *= role_keep
            sc[..., _SC_OFF_ROLE : _SC_OFF_ROLE + 1] *= role_keep

            keep_struct = (
                torch.rand((bsz, 1, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(sd.dtype)
            keep_form = (
                torch.rand((bsz, 1, 1), device=target_device, generator=gen) >= SOURCE_DROPOUT
            ).to(sc.dtype)
            sd[..., _SD_STRUCT_SLICE] *= keep_struct
            sd[..., _SD_NEXUS_OWN : _SD_NEXUS_OWN + 1] *= keep_struct
            sd[..., _SD_NEXUS_ENEMY : _SD_NEXUS_ENEMY + 1] *= keep_struct
            sc[..., _SC_FORM_SLICE] *= keep_form

            flip = torch.rand((bsz,), device=target_device, generator=gen) < 0.5
            if flip.any():
                c = torch.where(flip[:, None], torch.roll(c, 5, dims=-1), c)
                sc = torch.where(flip[:, None, None], torch.roll(sc, 5, dims=-2), sc)
                it = torch.where(flip[:, None, None, None], torch.roll(it, 5, dims=-2), it)
                pd = torch.where(flip[:, None, None, None], torch.roll(pd, 5, dims=-2), pd)
                sd = torch.where(flip[:, None, None, None], torch.flip(sd, dims=(-2,)), sd)
                y_g = torch.where(flip, 1.0 - y_g, y_g)
                if aux_b is not None:
                    aux_b = aux_b.clone()
                    aux_b[..., 0] = torch.where(flip[:, None], -aux_b[..., 0], aux_b[..., 0])

        y_seq = y_g.unsqueeze(1).expand(bsz, pad_t)
        return (c, sc, it, pd, sd), y_seq, aux_b, vm, lens.to("cpu", non_blocking=False).numpy()


class _PackedWorld(torch.nn.Module):
    """Thin nn.Module adapter so `torch.compile` compiles `World.forward_packed` cleanly."""

    def __init__(self, world):
        super().__init__()
        self.world = world

    def forward(self, c, sc, it, pd, sd):
        return self.world.forward_packed(c, sc, it, pd, sd)


@torch.no_grad()
def outputs(model, xs, device, batch=32):
    """All heads for each sequence, batched with right padding (invisible to causal attention)."""
    model.eval()
    gpu = device == "cuda" and torch.cuda.is_available()
    dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
    out = []
    for i in range(0, len(xs), batch):
        group = xs[i : i + batch]
        x = pad_sequence([torch.from_numpy(a) for a in group], batch_first=True).to(device)
        with torch.autocast(device, dtype=dtype, enabled=gpu):
            z = model(x).float().cpu().numpy()
        out.extend(z[j, : len(a)] for j, a in enumerate(group))
    return out


def _validation_packed(model, packed, device, batch=256):
    model.eval()
    gpu = device == "cuda" and torch.cuda.is_available()
    dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
    y_live, p_live, y_pre, p_pre = [], [], [], []
    with torch.no_grad():
        for i in range(0, packed.n_games, batch):
            idx = np.arange(i, min(i + batch, packed.n_games))
            inputs, y_seq, _, _, lens = packed.gather_packed(
                idx, device, pad_multiple=8 if gpu else 1
            )
            with torch.autocast(device, dtype=dtype, enabled=gpu):
                z = model.forward_packed(*inputs)[..., 0].float().cpu().numpy()
            ys = y_seq[:, 0].cpu().numpy()
            y_pre.append(ys.astype(np.float64))
            p_pre.append(expit(z[:, 0].astype(np.float64)))
            for j, n in enumerate(lens):
                if n > 1:
                    y_live.append(np.full(int(n) - 1, float(ys[j])))
                    p_live.append(expit(z[j, 1 : int(n)].astype(np.float64)))
    return 0.85 * log_loss(np.concatenate(y_live), np.concatenate(p_live)) + 0.15 * log_loss(
        np.concatenate(y_pre), np.concatenate(p_pre)
    )


def validation(model, games, device):
    z = outputs(model, [g.x for g in games], device, batch=256 if device == "cuda" else 32)
    y_live = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    p_live = expit(np.concatenate([a[1:, 0] for a in z]))
    y_pre = np.array([g.y for g in games], dtype=np.float64)
    p_pre = expit(np.array([a[0, 0] for a in z], dtype=np.float64))
    return 0.85 * log_loss(y_live, p_live) + 0.15 * log_loss(y_pre, p_pre)


def _length_bucket_batches(lengths_np, batch_size, rng):
    """Jittered length-sorted batching: keeps padding waste <6% while shuffling partners every epoch."""
    n = len(lengths_np)
    if n < 8 * batch_size:
        order = rng.permutation(n)
        return [order[i : i + batch_size] for i in range(0, n, batch_size)]
    noisy = lengths_np + rng.uniform(-4.0, 4.0, size=n)
    order = np.argsort(noisy, kind="mergesort")
    batches = [order[i : i + batch_size] for i in range(0, n, batch_size)]
    perm = rng.permutation(len(batches))
    return [batches[int(k)] for k in perm]


def train_neural(train, valid, data, rng, d, layers, epochs, batch_size, device, aux_weight=AUX_WEIGHT):
    t0 = time.monotonic()
    gpu = device == "cuda" and torch.cuda.is_available()
    model = World(data, train[0].x.shape[-1], d, layers).to(device)
    ema = deepcopy(model).requires_grad_(False)
    base_lr = 0.0008 * min(2.0, math.sqrt(max(batch_size, 1) / 32.0))
    opt = torch.optim.AdamW(model.parameters(), lr=base_lr, fused=gpu)
    steps = epochs * ((len(train) + batch_size - 1) // batch_size)
    lr = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps)
    dtype = torch.bfloat16 if _use_bf16(gpu) else torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=gpu and dtype == torch.float16)

    packed_train = _PackedGames(train, device, include_targets=True)
    packed_valid = _PackedGames(valid, device, include_targets=False)

    packed_model = _PackedWorld(model)
    train_fn = packed_model
    if gpu and os.getenv("RIFT_ML_COMPILE", "1") != "0" and hasattr(torch, "compile"):
        try:
            train_fn = torch.compile(packed_model)
        except Exception as exc:
            log.warning("torch.compile unavailable (%s); continuing eager", exc)
            train_fn = packed_model

    gen = torch.Generator(device=device)
    gen.manual_seed(int(rng.integers(0, 2**31 - 1)))
    ema_params = list(ema.parameters())
    model_params = list(model.parameters())
    pad_mult = 8 if gpu else 1

    best = np.inf
    last = 0
    saved = None
    step = 0
    try:
        for epoch in range(epochs):
            ep_t0 = time.monotonic()
            model.train()
            batches = _length_bucket_batches(packed_train.lengths_np, batch_size, rng)
            for idx in batches:
                step += 1
                inputs, y, aux, valid_rows, _ = packed_train.gather_packed(
                    idx, device, pad_multiple=pad_mult, gen=gen
                )
                opt.zero_grad(set_to_none=True)
                with torch.autocast(device, dtype=dtype, enabled=gpu):
                    z = train_fn(*inputs).float()
                loss = F.binary_cross_entropy_with_logits(z[..., 0][valid_rows], y[valid_rows])
                if aux_weight and aux is not None:
                    for k in range(len(AUX)):
                        known = valid_rows & torch.isfinite(aux[..., k])
                        if known.any():
                            loss = loss + aux_weight * F.smooth_l1_loss(
                                z[..., 1 + k][known], aux[..., k][known]
                            )
                scaler.scale(loss).backward()
                scaler.step(opt)
                scaler.update()
                lr.step()
                with torch.no_grad():
                    torch._foreach_lerp_(ema_params, model_params, max(0.1, 1.0 / step))
            loss = _validation_packed(ema, packed_valid, device, batch=256 if gpu else 64)
            log.info(
                "train_neural epoch %d/%d val_loss=%.5f best=%.5f (%.1fs)",
                epoch + 1,
                epochs,
                loss,
                min(best, loss),
                time.monotonic() - ep_t0,
            )
            if not np.isfinite(loss):
                raise ValueError("Non-finite validation loss")
            if loss < best:
                best = loss
                saved = deepcopy(ema).cpu()
                last = epoch
            elif epoch - last >= 4:
                break
    finally:
        del packed_train, packed_valid
        gc.collect()
        if gpu:
            torch.cuda.empty_cache()
    log.info("train_neural total %.1fs", time.monotonic() - t0)
    return saved.eval()


def _select_frame_indices(n_rows, stride, rng):
    """Always keep pregame row 0; sample in-game rows with random phase when stride > 1."""
    if stride <= 1 or n_rows <= 2:
        return np.arange(n_rows, dtype=np.int64)
    offset = int(rng.integers(stride))
    live = np.arange(1 + offset, n_rows, stride, dtype=np.int64)
    if not len(live):
        live = np.array([n_rows - 1], dtype=np.int64)
    return np.concatenate(([0], live))


def _augment_tree_rows_inplace(a, known, drop_struct, drop_form):
    """In-place zero-masking equivalent to drop_sources(mask_history(x, known), ...)."""
    known_b = np.asarray(known, bool)
    if not known_b.all():
        a[..., HISTORY:] *= known_b.reshape(1, 10, 1)
        for start in (0, 5):
            if not known_b[start : start + 5].all():
                a[..., start : start + 5, ROLE_COLUMNS] = 0
                a[..., start : start + 5, _OFF_ROLE_IDX] = 0
    if drop_struct:
        a[..., STRUCTURE_COLUMNS_X] = 0
        a[..., NEXUS_LOST_COLUMNS_X[0]] = 0
        a[..., NEXUS_LOST_COLUMNS_X[1]] = 0
    if drop_form:
        a[..., FORM_COLUMNS_X] = 0


def tree_dataset(games, rng, augment_rows, reference=None, *, stride=1, single_flip=False):
    """Vectorized bulk feature matrix for LightGBM (avoids slow scalar lgb.Sequence callbacks)."""
    selections = [_select_frame_indices(len(g.x), stride, rng) for g in games]
    mult = 1 if single_flip else 2
    total_rows = sum(len(sel) * mult for sel in selections)
    width = 10 * _N_FIELDS + _N_FIELDS - IDX_TOTAL_GOLD
    x_mat = np.empty((total_rows, width), dtype=np.float32)
    y_vec = np.empty(total_rows, dtype=np.float32)

    # Process in chunks to keep temporary buffers small while staying fully vectorized.
    chunk_x = []
    chunk_y = []
    chunk_rows = 0
    cursor = 0
    chunk_limit = 8192

    def flush():
        nonlocal cursor, chunk_rows
        if not chunk_x:
            return
        cat = np.concatenate(chunk_x, axis=0)
        x_mat[cursor : cursor + len(cat)] = tree_features(cat)
        y_vec[cursor : cursor + len(cat)] = np.concatenate(chunk_y, axis=0)
        cursor += len(cat)
        chunk_x.clear()
        chunk_y.clear()
        chunk_rows = 0

    for g, sel in zip(games, selections, strict=True):
        a = np.array(g.x[sel], dtype=np.float32, copy=True)
        if augment_rows:
            _augment_tree_rows_inplace(
                a,
                sample_mask(rng),
                rng.random() < SOURCE_DROPOUT,
                rng.random() < SOURCE_DROPOUT,
            )
        if single_flip:
            flip = rng.random() < 0.5
            chunk_x.append(swap(a) if flip else a)
            chunk_y.append(np.full(len(a), 1.0 - g.y if flip else g.y, dtype=np.float32))
            chunk_rows += len(a)
        else:
            chunk_x.append(a)
            chunk_x.append(swap(a))
            chunk_y.append(np.full(len(a), g.y, dtype=np.float32))
            chunk_y.append(np.full(len(a), 1.0 - g.y, dtype=np.float32))
            chunk_rows += 2 * len(a)
        if chunk_rows >= chunk_limit:
            flush()
    flush()
    return lgb.Dataset(x_mat, label=y_vec, reference=reference, free_raw_data=True)


def train_trees(train, valid, rng, trees):
    """Independent LightGBM on the rows alone, early stopped on later games.

    The v0.2 residual variant boosted the Transformer logit on the games it had just fit, so the
    in-sample residual was near zero and early stopping kept about ten trees.
    """
    t0 = time.monotonic()
    max_games = int(os.getenv("RIFT_ML_MAX_TREE_GAMES", "0"))
    if max_games > 0 and len(train) > max_games:
        train = train[-max_games:]
    medium = len(train) >= 20_000
    large = len(train) >= 120_000
    stride_env = os.getenv("RIFT_ML_TREE_STRIDE", "").strip()
    train_stride = int(stride_env) if stride_env else (4 if large else (2 if medium else 1))
    valid_stride = 2 if len(valid) >= 10_000 else 1
    single_flip = medium
    max_bin = 63 if large else (127 if medium else 255)
    log.info(
        "train_trees start: train=%d valid=%d stride=%d/%d single_flip=%s max_bin=%d",
        len(train),
        len(valid),
        train_stride,
        valid_stride,
        single_flip,
        max_bin,
    )
    train_set = tree_dataset(train, rng, True, stride=train_stride, single_flip=single_flip)
    valid_set = tree_dataset(
        valid, rng, False, reference=train_set, stride=valid_stride, single_flip=single_flip
    )
    booster = lgb.train(
        {
            "objective": "binary",
            "metric": "binary_logloss",
            "max_bin": max_bin,
            "bin_construct_sample_cnt": 100000 if large else 200000,
            "num_threads": _ml_threads(),
            "force_col_wise": True,
            "verbosity": -1,
            "num_leaves": 63 if medium and trees >= 300 else (31 if trees >= 300 else 15),
            "learning_rate": 0.05,
            "feature_fraction": 0.35 if large else (0.4 if medium and trees >= 300 else 0.5),
            "min_data_in_leaf": 150 if medium else 100,
            **({"bagging_fraction": 0.8, "bagging_freq": 1} if large else {}),
        },
        train_set,
        num_boost_round=trees,
        valid_sets=[valid_set],
        callbacks=[lgb.early_stopping(25, verbose=False)],
    )
    log.info("train_trees done: num_trees=%d (%.1fs)", booster.num_trees(), time.monotonic() - t0)
    return booster


def blend_rows(runtime, games, device=None):
    parts = runtime.neutral_parts_many([g.x for g in games], device=device, derived=True)
    in_game = np.concatenate([g.x[:, 0, 1] for g in games]) > 0.5
    return np.concatenate([np.stack(p, -1) for p in parts]), labels(games), in_game


def fit(
    games, data, *, d=128, layers=4, epochs=20, batch_size=32, trees=1000, device="cpu", seed=42
):
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    earlier, cal = split(games, 0.9)
    train, valid = split(earlier, 0.85)
    if data["training_end_ms"] >= valid[0].match["creation_ms"]:
        raise ValueError("C1 overlaps validation")
    prior = fit_role_prior(train)
    for game in games:
        assign_roles(game, prior)
    neural = train_neural(train, valid, data, rng, d, layers, epochs, batch_size, device)
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    runtime = Runtime(neural, train_trees(train, valid, rng, trees))
    runtime.role_prior = prior
    # valid is disjoint from train (both learners only early stop on it), so the weights are
    # learned separately for in-game and pregame rows; the later cal games fit separate in-game
    # and pregame calibrators so minute-0 never inherits cubic extrapolation from in-game frames.
    parts, valid_y, valid_live = blend_rows(runtime, valid, device)
    blend = fit_blend(parts[valid_live], valid_y[valid_live])
    pregame_blend = fit_blend(
        parts[~valid_live],
        valid_y[~valid_live],
        ridge=5e-2,
        prior=(blend["neural"], blend["tree"]),
    )
    runtime.calibrator = {"blend": blend, "pregame_blend": pregame_blend}
    z = np.concatenate(runtime.neutral_many([g.x for g in cal], device=device, derived=True))
    minute = np.concatenate([g.x[:, 0, 0] for g in cal])
    cal_live = np.concatenate([g.x[:, 0, 1] for g in cal]) > 0.5
    cal_y = labels(cal)
    live_cal = calibrate(z[cal_live], minute[cal_live], cal_y[cal_live])
    runtime.calibrator = dict(
        live_cal,
        blend=blend,
        pregame_blend=pregame_blend,
        pregame=calibrate_pregame(
            z[~cal_live],
            cal_y[~cal_live],
            prior_intercept=live_cal["intercept"][0],
        ),
    )
    return runtime
