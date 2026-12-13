"""Fit phase-specific residuals on earlier out-of-fold predictions only."""

import hashlib

import numpy as np
from scipy.special import expit, logit

from .map_state import FIELDS

PHASES = (10, 22, 32)


def load_pressure(root, folder):
    digest = hashlib.sha256((root / "index.json").read_bytes()).hexdigest()
    if (folder / "pressure.sha256").read_text() != digest:
        raise ValueError("Pressure features do not match review corpus")
    return np.load(folder / "pressure.npy", mmap_mode="r")


def design(raw, pressure, probability, counts):
    """Lag indices cannot cross the start of a game, even for short timelines."""
    if len(raw) != counts.sum() or len(raw) != len(probability):
        raise ValueError("Inconsistent timeline lengths")
    first = np.repeat(counts.cumsum() - counts, counts)
    z = logit(np.clip(probability, 1e-6, 1 - 1e-6))
    # Gold, cash, XP, kills, dragons, towers, living players and map advancement.
    features = [
        z,
        z[first],
        raw[:, 1] / 1000,
        raw[:, 2] / 1000,
        raw[:, 3] / 1000,
        raw[:, 41],
        raw[:, 42],
        raw[:, 47],
        raw[:, -3],
        raw[:, -2] / 10000,
    ]
    for lag in (1, 4):
        back = np.maximum(first, np.arange(len(raw)) - lag)
        features.extend(
            [
                z - z[back],
                (raw[:, 1] - raw[back, 1]) / 1000,
                (raw[:, 3] - raw[back, 3]) / 1000,
            ]
        )
    if pressure is not None:
        if pressure.shape != (len(raw), len(FIELDS)):
            raise ValueError("Inconsistent pressure shape")
        features.extend(pressure.T)
        # Interactions stay odd under a side swap. A given lead matters more
        # early, while base pressure depends on how many defenders are alive.
        t, gold, xp, kills, alive, advance = (
            raw[:, 0],
            features[2],
            features[4],
            features[5],
            features[8],
            features[9],
        )
        prior = z[first]
        features.extend(
            [
                gold / (5 + t),
                xp / (5 + t),
                prior * np.minimum(t / 10, 1),
                prior * abs(z),
                z * abs(z),
                z * np.exp(-abs(z)),
                np.tanh(z * 2),
                np.tanh(gold),
                np.tanh(xp),
                kills / (5 + t),
                alive * abs(alive),
                advance * abs(alive),
                np.tanh(advance),
                alive * abs(advance),
                raw[:, -4] * abs(advance),
                pressure[:, FIELDS.index("nexusSiege")] * abs(alive),
                pressure[:, FIELDS.index("deepInvaders")] * abs(alive),
            ]
        )
        # Levels and farm, damage, monsters, vision, lane structures, buffs
        # and living gold. Never include role-indexed postgame columns 31:41.
        for block in (
            raw[:, 4:7],
            raw[:, 27:31],
            raw[:, 43:47],
            raw[:, 48:52],
            raw[:, 63:71],
            raw[:, -1:],
        ):
            features.extend(block.T)
    return np.column_stack(features).astype(np.float32, copy=False)


def fit(features, minutes, probability, counts, wins, train):
    """One regularized logistic Newton step about the original calibrated logits."""
    games = np.repeat(np.arange(len(counts)), counts)
    eligible = train[games] & np.isfinite(probability) & (minutes > 0)
    phase = np.searchsorted(PHASES, minutes, side="right")
    slopes = []
    for k in range(len(PHASES) + 1):
        ids = np.flatnonzero(eligible & (phase == k))
        gram = np.zeros((features.shape[1], features.shape[1]))
        gradient = np.zeros(features.shape[1])
        for start in range(0, len(ids), 32768):
            idx = ids[start : start + 32768]
            x = features[idx].astype(float)
            p = probability[idx].astype(float)
            weight = 1 / counts[games[idx]]
            gram += x.T @ ((weight * p * (1 - p))[:, None] * x)
            gradient += x.T @ (weight * (wins[games[idx]] - p))
        scale = (
            np.maximum(1e-4, (features[ids] ** 2).mean(axis=0))
            if len(ids)
            else np.ones(len(gradient))
        )
        slopes.append(np.linalg.solve(gram + np.diag(40 * scale), gradient))
    return np.stack(slopes)


def adjust(probability, minutes, features, slopes):
    phase = np.searchsorted(PHASES, minutes, side="right")
    result = np.array(probability, dtype=float)
    for k, coef in enumerate(slopes):
        idx = (phase == k) & (minutes > 0)
        result[idx] = expit(logit(result[idx]) + features[idx] @ coef)
    return result


def training_inputs(root, folder, pressure_dir):
    raw = np.load(root / "frames.npy", mmap_mode="r")
    probability = np.load(folder / "calibrated.npy", mmap_mode="r")
    with np.load(root / "games.npz") as games:
        counts = games["counts"]
    state = load_pressure(root, pressure_dir) if pressure_dir else None
    return raw, state, probability, design(raw, state, probability, counts)
