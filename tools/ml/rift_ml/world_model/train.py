from copy import deepcopy
import os

import lightgbm as lgb
import numpy as np
import torch
from scipy.special import expit
from torch.nn import functional as F
from torch.nn.utils.rnn import pad_sequence

from rift_ml.contracts.metrics import ece, log_loss

from .features import (
    assign_roles,
    fit_role_prior,
    mask_history,
    sample_mask,
    swap,
    tree_features,
)
from .model import World
from .runtime import Runtime, calibrate


def split(games, fraction):
    i = int(len(games) * fraction)
    cutoff = games[i].match["creation_ms"]
    train = [g for g in games[:i] if g.match["end_ms"] < cutoff]
    if not train:
        raise ValueError("No completed games before cutoff")
    return train, games[i:]


def labels(games):
    return np.concatenate([np.full(len(g.x), g.y) for g in games])


def score(runtime, games):
    y = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    p = np.concatenate([q[1:] for q in runtime.probability_many([g.x for g in games])])
    return {"log_loss": log_loss(y, p), "ece": ece(y, p), "frames": len(y)}


@torch.no_grad()
def validation(model, games, device):
    model.eval()
    logits = []
    for i in range(0, len(games), 32):
        group = games[i : i + 32]
        x = pad_sequence([torch.from_numpy(g.x) for g in group], batch_first=True).to(device)
        z = model(x).cpu().numpy()
        logits.extend(a[1 : len(g.x)] for a, g in zip(z, group))
    y = np.concatenate([np.full(len(g.frame_idx), g.y) for g in games])
    return log_loss(y, expit(np.concatenate(logits)))


def train_neural(train, valid, data, rng, d, layers, epochs, batch_size, device):
    model = World(data, train[0].x.shape[-1], d, layers).to(device)
    ema = deepcopy(model).requires_grad_(False)
    opt = torch.optim.AdamW(model.parameters(), lr=0.0008)
    steps = epochs * ((len(train) + batch_size - 1) // batch_size)
    lr = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps)
    gpu = device == "cuda"
    dtype = torch.bfloat16 if gpu and torch.cuda.is_bf16_supported() else torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=gpu and dtype == torch.float16)
    best = np.inf
    for epoch in range(epochs):
        order = rng.permutation(len(train))
        for i in range(0, len(order), batch_size):
            group = [train[j] for j in order[i : i + batch_size]]
            xs, ys = [], []
            for g in group:
                a = mask_history(g.x, sample_mask(rng))
                flip = rng.random() < 0.5
                xs.append(torch.from_numpy(swap(a) if flip else a))
                ys.append(torch.full((len(a),), 1 - g.y if flip else g.y))
            x = pad_sequence(xs, batch_first=True).to(device)
            y = pad_sequence(ys, batch_first=True, padding_value=-1).to(device)
            valid_rows = y >= 0
            opt.zero_grad()
            with torch.autocast(device, dtype=dtype, enabled=gpu):
                loss = F.binary_cross_entropy_with_logits(model(x)[valid_rows], y[valid_rows])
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
    return saved


class MatchRows(lgb.Sequence):
    """Materialize swapped features a match at a time during LightGBM binning."""

    def __init__(self, game, known):
        self.game = game
        self.known = known

    def __len__(self):
        return 2 * len(self.game.x)

    def __getitem__(self, index):
        n = len(self.game.x)
        if isinstance(index, slice):
            x = mask_history(self.game.x, self.known)
            return tree_features(np.concatenate([x, swap(x)])[index])
        row = mask_history(self.game.x[index % n], self.known)
        return tree_features(swap(row) if index >= n else row)[0].astype(np.float64)


def train_trees(train, valid, rng, trees):
    def dataset(games, augment):
        rows = [MatchRows(g, sample_mask(rng) if augment else np.ones(10)) for g in games]
        y = np.concatenate([np.repeat([g.y, 1 - g.y], len(g.x)) for g in games])
        return lgb.Dataset(rows, label=y)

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
        },
        dataset(train, True),
        num_boost_round=trees,
        valid_sets=[dataset(valid, False)],
        callbacks=[lgb.early_stopping(25, verbose=False)],
    )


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
    z = np.concatenate(runtime.neutral_many([g.x for g in cal], device=device))
    minute = np.concatenate([g.x[:, 0, 0] for g in cal])
    runtime.calibrator = calibrate(z, minute, labels(cal))
    return runtime
