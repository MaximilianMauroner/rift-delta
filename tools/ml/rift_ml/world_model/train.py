import os
from copy import deepcopy

import lightgbm as lgb
import numpy as np
import torch
from scipy.special import expit
from torch.nn import functional as F
from torch.nn.utils.rnn import pad_sequence

from rift_ml.contracts.metrics import ece, log_loss

from .features import (
    INDEX,
    assign_roles,
    drop_sources,
    fit_role_prior,
    mask_history,
    sample_mask,
    swap,
    tree_features,
)
from .model import AUX, World
from .runtime import Runtime, calibrate, fit_blend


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
    p = np.concatenate([q[1:] for q in runtime.probability_many([g.x for g in games], device=device)])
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


@torch.no_grad()
def outputs(model, xs, device, batch=32):
    """All heads for each sequence, batched with right padding (invisible to causal attention)."""
    model.eval()
    out = []
    for i in range(0, len(xs), batch):
        group = xs[i : i + batch]
        x = pad_sequence([torch.from_numpy(a) for a in group], batch_first=True).to(device)
        z = model(x).float().cpu().numpy()
        out.extend(z[j, : len(a)] for j, a in enumerate(group))
    return out


def validation(model, games, device):
    z = outputs(model, [g.x for g in games], device)
    y = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    return log_loss(y, expit(np.concatenate([a[1:, 0] for a in z])))


def train_neural(train, valid, data, rng, d, layers, epochs, batch_size, device, aux_weight=AUX_WEIGHT):
    model = World(data, train[0].x.shape[-1], d, layers).to(device)
    ema = deepcopy(model).requires_grad_(False)
    opt = torch.optim.AdamW(model.parameters(), lr=0.0008)
    steps = epochs * ((len(train) + batch_size - 1) // batch_size)
    lr = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps)
    gpu = device == "cuda"
    dtype = torch.bfloat16 if gpu and torch.cuda.is_bf16_supported() else torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=gpu and dtype == torch.float16)
    targets = [aux_targets(g.x) for g in train]
    best = np.inf
    for epoch in range(epochs):
        model.train()
        order = rng.permutation(len(train))
        for i in range(0, len(order), batch_size):
            xs, ys, aux = [], [], []
            for j in order[i : i + batch_size]:
                g = train[j]
                a = augment(g, rng)
                flip = rng.random() < 0.5
                xs.append(torch.from_numpy(swap(a) if flip else a))
                ys.append(torch.full((len(a),), 1 - g.y if flip else g.y))
                t = targets[j].copy()
                if flip:
                    t[:, 0] *= -1
                aux.append(torch.from_numpy(t))
            x = pad_sequence(xs, batch_first=True).to(device)
            y = pad_sequence(ys, batch_first=True, padding_value=-1).to(device)
            aux = pad_sequence(aux, batch_first=True, padding_value=float("nan")).to(device)
            valid_rows = y >= 0
            opt.zero_grad()
            with torch.autocast(device, dtype=dtype, enabled=gpu):
                z = model(x).float()
            loss = F.binary_cross_entropy_with_logits(z[..., 0][valid_rows], y[valid_rows])
            if aux_weight:
                for k in range(len(AUX)):
                    known = torch.isfinite(aux[..., k])
                    # An empty selection averages to NaN (e.g. a batch of short games).
                    if known.any():
                        loss = loss + aux_weight * F.smooth_l1_loss(
                            z[..., 1 + k][known], aux[..., k][known]
                        )
            scaler.scale(loss).backward()
            scaler.step(opt)
            scaler.update()
            lr.step()
            with torch.no_grad():
                for average, param in zip(ema.parameters(), model.parameters(), strict=True):
                    average.lerp_(param, 0.1)
        loss = validation(ema, valid, device)
        if not np.isfinite(loss):
            raise ValueError("Non-finite validation loss")
        if loss < best:
            best = loss
            saved = deepcopy(ema).cpu()
            last = epoch
        elif epoch - last >= 3:
            break
    return saved.eval()


class MatchRows(lgb.Sequence):
    """Materialize one match's (x, swap(x)) tree rows under its sampled mask during binning."""

    def __init__(self, game, known, drops):
        self.game = game
        self.known = known
        self.drops = drops

    def rows(self):
        return drop_sources(mask_history(self.game.x, self.known), *self.drops)

    def __len__(self):
        return 2 * len(self.game.x)

    def __getitem__(self, index):
        x = self.rows()
        if isinstance(index, slice):
            return tree_features(np.concatenate([x, swap(x)])[index])
        n = len(x)
        row = x[index % n]
        return tree_features(swap(row) if index >= n else row)[0].astype(np.float64)


def tree_dataset(games, rng, augment_rows, reference=None):
    rows = []
    for g in games:
        known = sample_mask(rng) if augment_rows else np.ones(10)
        drops = (
            (rng.random() < SOURCE_DROPOUT, rng.random() < SOURCE_DROPOUT)
            if augment_rows
            else (False, False)
        )
        rows.append(MatchRows(g, known, drops))
    y = np.concatenate([np.repeat([g.y, 1 - g.y], len(g.x)) for g in games])
    return lgb.Dataset(rows, label=y, reference=reference)


def train_trees(train, valid, rng, trees):
    """Independent LightGBM on the rows alone, early stopped on later games.

    The v0.2 residual variant boosted the Transformer logit on the games it had just fit, so the
    in-sample residual was near zero and early stopping kept about ten trees.
    """
    train_set = tree_dataset(train, rng, True)
    return lgb.train(
        {
            "objective": "binary",
            "metric": "binary_logloss",
            "max_bin": 255,
            "bin_construct_sample_cnt": 200000,
            "num_threads": os.cpu_count() or 2,
            "force_col_wise": True,
            "verbosity": -1,
            "num_leaves": 31 if trees >= 300 else 15,
            "learning_rate": 0.05,
            "feature_fraction": 0.5,
            "min_data_in_leaf": 100,
        },
        train_set,
        num_boost_round=trees,
        valid_sets=[tree_dataset(valid, rng, False, train_set)],
        callbacks=[lgb.early_stopping(25, verbose=False)],
    )


def blend_rows(runtime, games, device=None):
    parts = runtime.neutral_parts_many([g.x for g in games], device=device)
    return np.concatenate([np.stack(p, -1) for p in parts]), labels(games)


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
    runtime = Runtime(neural, train_trees(train, valid, rng, trees))
    runtime.role_prior = prior
    # valid is disjoint from train (both learners only early stop on it), so the weights are
    # learned there; the later cal games fit the calibrator on the blended logit.
    blend = fit_blend(*blend_rows(runtime, valid, device))
    runtime.calibrator = {"blend": blend}
    z = np.concatenate(runtime.neutral_many([g.x for g in cal], device=device))
    minute = np.concatenate([g.x[:, 0, 0] for g in cal])
    runtime.calibrator = dict(calibrate(z, minute, labels(cal)), blend=blend)
    return runtime
