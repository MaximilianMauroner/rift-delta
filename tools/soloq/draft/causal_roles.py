"""Causal 5-role inference from unordered champions, leak-free partial-lineup masking, and player Kalman skill."""

from __future__ import annotations

from collections import defaultdict
from itertools import permutations
import math

import numpy as np

ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
_PERMS_5 = np.array(list(permutations(range(5))), dtype=np.int64)  # (120, 5)


class RolePrior:
    """Training-only champion-to-role log-probability table with exact 5! assignment."""

    def __init__(self, counts: dict[int, np.ndarray] | None = None, smoothing: float = 0.5) -> None:
        self.smoothing = float(smoothing)
        self.counts: dict[int, np.ndarray] = {}
        if counts:
            for champ, vec in counts.items():
                arr = np.asarray(vec, dtype=np.float64)
                if arr.shape != (5,) or (arr < 0.0).any():
                    raise ValueError(f"Expected 5 non-negative role counts for champion {champ}")
                self.counts[int(champ)] = arr.copy()
        self._log_probs: dict[int, np.ndarray] = {}

    @classmethod
    def fit(cls, role_ordered_champs: np.ndarray, smoothing: float = 0.5) -> RolePrior:
        """Fit role counts from training games shaped (N, 10) in TOP..UTILITY order per side."""
        arr = np.asarray(role_ordered_champs, dtype=np.int64)
        if arr.ndim != 2 or arr.shape[1] != 10:
            raise ValueError("Expected shape (N, 10) in role order per side")
        counts: dict[int, np.ndarray] = defaultdict(lambda: np.zeros(5, dtype=np.float64))
        for side in (0, 1):
            for role in range(5):
                col = arr[:, side * 5 + role]
                uniq, cnt = np.unique(col[col > 0], return_counts=True)
                for champ, c in zip(uniq.tolist(), cnt.tolist()):
                    counts[champ][role] += c
        return cls(dict(counts), smoothing=smoothing)

    def role_log_probs(self, champ: int) -> np.ndarray:
        c = int(champ)
        cached = self._log_probs.get(c)
        if cached is not None:
            return cached
        raw = self.counts.get(c)
        if raw is None:
            lp = np.full(5, -math.log(5.0), dtype=np.float64)
        else:
            probs = (raw + self.smoothing) / (raw.sum() + 5.0 * self.smoothing)
            lp = np.log(probs)
        self._log_probs[c] = lp
        return lp

    def assign_team(self, champs_unordered: list[int] | np.ndarray) -> tuple[np.ndarray, float]:
        """Assign 5 unordered champions to (TOP, JUNGLE, MIDDLE, BOTTOM, UTILITY).

        Sorting champions before scoring guarantees exact invariance to input slot ordering
        even when ties occur. Returns (assigned_champs[5], assignment_entropy).
        """
        arr = np.asarray(champs_unordered, dtype=np.int64)
        if arr.shape != (5,):
            raise ValueError("Expected 5 champion IDs for one team")
        # Canonicalize order so tie-breaking is strictly permutation-invariant.
        sorted_champs = np.sort(arr)
        mat = np.stack([self.role_log_probs(int(c)) for c in sorted_champs], axis=0)  # (5, 5)
        # Score all 120 bijections: perm[r] is which sorted champion fills role r.
        scores = mat[_PERMS_5, np.arange(5)[None, :]].sum(axis=1)  # (120,)
        best_idx = int(np.argmax(scores))
        assigned = sorted_champs[_PERMS_5[best_idx]]

        shifted = scores - scores[best_idx]
        probs = np.exp(shifted)
        probs /= probs.sum()
        entropy = float(-np.sum(probs * np.log(np.clip(probs, 1e-12, 1.0))))
        return assigned, entropy

    def assign_draft(self, champs10_unordered: list[int] | np.ndarray) -> tuple[np.ndarray, tuple[float, float]]:
        """Assign both teams independently from 10 unordered champion IDs."""
        arr = np.asarray(champs10_unordered, dtype=np.int64)
        if arr.shape != (10,):
            raise ValueError("Expected 10 champion IDs (5 blue, 5 red)")
        blue, ent_b = self.assign_team(arr[:5])
        red, ent_r = self.assign_team(arr[5:])
        return np.concatenate([blue, red]), (ent_b, ent_r)


def mask_unobserved_residuals(
    raw_history: np.ndarray,
    observed_mask: np.ndarray,
    mean: np.ndarray,
    std: np.ndarray,
    clip: float = 5.0,
) -> np.ndarray:
    """Standardize per-slot player history and zero out residuals for unobserved players.

    Zeroing raw features BEFORE subtracting `mean` turns missing players into `-mean/std`
    residuals (injecting a large spurious penalty on one-sided partial lineups). Masking
    AFTER standardization ensures every unobserved player contributes exactly 0.0.
    """
    raw = np.asarray(raw_history, dtype=np.float64)
    obs = np.asarray(observed_mask, dtype=bool)
    mu = np.asarray(mean, dtype=np.float64)
    sd = np.where(np.asarray(std, dtype=np.float64) > 1e-6, std, 1.0)
    if raw.shape[:-1] != obs.shape:
        raise ValueError(f"Mask shape {obs.shape} does not match feature leading dims {raw.shape[:-1]}")
    standardized = np.clip((raw - mu) / sd, -clip, clip)
    return np.where(obs[..., None], standardized, 0.0)


class PlayerKalmanTracker:
    """Strictly causal online opponent-adjusted continuous skill tracker for solo-queue players."""

    def __init__(
        self,
        init_var: float = 1.0,
        obs_var: float = 4.0,
        process_var: float = 0.02,
    ) -> None:
        self.init_var = float(init_var)
        self.obs_var = float(obs_var)
        self.process_var = float(process_var)
        self.mean: dict[str, float] = {}
        self.var: dict[str, float] = {}

    def rating(self, player_id: str) -> tuple[float, float]:
        return self.mean.get(player_id, 0.0), self.var.get(player_id, self.init_var)

    def predict_diff(self, blue_ids: list[str] | tuple[str, ...], red_ids: list[str] | tuple[str, ...]) -> float:
        """Team blue minus red pre-game skill contrast; satisfies f(A, B) == -f(B, A)."""
        if len(blue_ids) != 5 or len(red_ids) != 5:
            raise ValueError("Expected 5 player IDs per team")
        b_sum = sum(self.rating(p)[0] for p in blue_ids)
        r_sum = sum(self.rating(p)[0] for p in red_ids)
        return float((b_sum - r_sum) / 5.0)

    def update(
        self,
        blue_ids: list[str] | tuple[str, ...],
        red_ids: list[str] | tuple[str, ...],
        margin: float,
    ) -> None:
        """Update player ratings strictly AFTER a game ends using signed blue-minus-red margin."""
        if len(blue_ids) != 5 or len(red_ids) != 5:
            raise ValueError("Expected 5 player IDs per team")
        b_states = [self.rating(p) for p in blue_ids]
        r_states = [self.rating(p) for p in red_ids]
        pred = sum(m for m, _ in b_states) / 5.0 - sum(m for m, _ in r_states) / 5.0
        err = float(margin) - pred
        total_var = self.obs_var + sum(v for _, v in b_states) / 25.0 + sum(v for _, v in r_states) / 25.0
        for p, (m, v) in zip(blue_ids, b_states):
            k = (v / 5.0) / total_var
            self.mean[p] = m + k * err
            self.var[p] = max(0.05, (1.0 - k / 5.0) * v + self.process_var)
        for p, (m, v) in zip(red_ids, r_states):
            k = (v / 5.0) / total_var
            self.mean[p] = m - k * err
            self.var[p] = max(0.05, (1.0 - k / 5.0) * v + self.process_var)
