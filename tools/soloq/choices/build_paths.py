"""Survival-aware sequential multi-item build path comparison from the first differing purchase.

Eliminates survivorship bias by explicitly retaining games that ended before build completion
via sequential IPW / Robins g-formula valuation aligned at the fork slot.
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict
from dataclasses import dataclass
from typing import Any, Sequence

import numpy as np

Z90 = 1.6448536269514722


def _sigmoid(z: float) -> float:
    zc = max(-25.0, min(25.0, float(z)))
    return 1.0 / (1.0 + math.exp(-zc))


@dataclass(frozen=True)
class BuildPathObservation:
    """One player-game's completed purchase sequence (possibly truncated by early game end)."""
    match_id: str
    player_id: str
    champion_id: int
    role: str
    items: tuple[int, ...]
    win: int
    # Pre-decision baseline win probability logit at each slot index (0-based).
    slot_z0: tuple[float, ...] = ()
    game_duration_minutes: float = 28.0


def first_differing_slot(path_a: Sequence[int], path_b: Sequence[int]) -> int:
    """Return the 0-based index of the first slot where two build paths diverge."""
    a = tuple(int(x) for x in path_a)
    b = tuple(int(x) for x in path_b)
    if not a or not b:
        raise ValueError('Build paths must be non-empty')
    if a == b:
        raise ValueError('Build paths must differ at least at one slot')
    limit = min(len(a), len(b))
    for idx in range(limit):
        if a[idx] != b[idx]:
            return idx
    return limit


class SurvivalAwareBuildPathEvaluator:
    """Sequential IPW / survival-aware build path comparator aligned at the first differing slot.

    Given a target path P = (a_0, ..., a_{L-1}) and fork index k = first_differing_slot(P_A, P_B):
      1. Condition on the shared pre-fork prefix (items[:k] == P[:k]) and reaching slot k.
      2. Among games entering arm P at slot k (items[k] == a_k):
         - Games that END before slot k+1 (len(items) == k+1) are RETAINED with weight 1.0!
         - Games that reach slot j > k and continue on path P (items[j] == a_j) are RETAINED
           and up-weighted by the stabilized inverse continuation probability
           1 / P(items[j] == a_j | reached slot j, followed P[:j], state z0_j),
           accounting for games that reached slot j and branched off path P!
         - Games that branch off path P at slot j > k contribute to the continuation propensity
           denominator at slot j (never silently discarded before fork k!).
      3. Adjust outcomes for pre-fork state logit z0_k via doubly-robust centering so early
         leads before the fork do not confound the build path comparison.
    """

    def __init__(self, min_continuation_prob: float = 0.08, smooth_prior: float = 8.0) -> None:
        self.min_continuation_prob = float(min_continuation_prob)
        self.smooth_prior = float(smooth_prior)

    def _estimate_path_value(
        self,
        fork_obs: Sequence[BuildPathObservation],
        target_path: tuple[int, ...],
        fork_idx: int,
    ) -> dict[str, Any]:
        # Step 1: Games that actually took this path's item at the fork slot.
        entering = [o for o in fork_obs if len(o.items) > fork_idx and o.items[fork_idx] == target_path[fork_idx]]
        n_entering = len(entering)
        if n_entering == 0:
            return {
                'path': list(target_path),
                'nEntering': 0,
                'nCompleted': 0,
                'unfinishedGamesRetained': 0,
                'completionRate': 0.0,
                'effectiveN': 0.0,
                'survivalAwareWinRate': None,
                'adjustedResidual': 0.0,
                'se': float('inf'),
                'naiveCompletedWinRate': None,
            }

        path_len = len(target_path)
        # Estimate conditional continuation probability at each subsequent slot j = fork_idx+1 .. path_len-1
        # stratified by coarse pre-slot state bucket so state-dependent branching is adjusted.
        cont_probs: dict[tuple[int, int], float] = {}
        global_cont_prob: dict[int, float] = {}
        for j in range(fork_idx + 1, path_len):
            prefix = target_path[:j]
            at_risk = [o for o in entering if len(o.items) > j and o.items[:j] == prefix]
            if not at_risk:
                global_cont_prob[j] = 1.0
                continue
            followed = sum(1 for o in at_risk if o.items[j] == target_path[j])
            g_rate = (followed + 1.0) / (len(at_risk) + 2.0)
            global_cont_prob[j] = max(self.min_continuation_prob, min(1.0, g_rate))

            by_bucket: dict[int, list[int]] = defaultdict(list)
            for o in at_risk:
                z_j = o.slot_z0[j] if j < len(o.slot_z0) else (o.slot_z0[fork_idx] if fork_idx < len(o.slot_z0) else 0.0)
                bucket = int(min(2, max(0, math.floor(_sigmoid(z_j) * 3.0))))
                by_bucket[bucket].append(1 if o.items[j] == target_path[j] else 0)
            for b, vals in by_bucket.items():
                rate = (sum(vals) + self.smooth_prior * g_rate) / (len(vals) + self.smooth_prior)
                cont_probs[(j, b)] = max(self.min_continuation_prob, min(1.0, rate))

        # Step 2: Score every entering trajectory that stayed consistent with target_path until game end or completion.
        retained_weights: list[float] = []
        retained_outcomes: list[float] = []
        retained_z0_probs: list[float] = []
        retained_players: list[str] = []
        n_completed = 0
        n_unfinished_retained = 0
        completed_wins: list[int] = []

        for o in entering:
            alive_len = min(len(o.items), path_len)
            consistent = all(o.items[j] == target_path[j] for j in range(fork_idx, alive_len))
            if not consistent:
                # Deviated off the path at a post-fork slot; already accounted for in continuation IPW weights.
                continue

            weight = 1.0
            for j in range(fork_idx + 1, alive_len):
                z_j = o.slot_z0[j] if j < len(o.slot_z0) else (o.slot_z0[fork_idx] if fork_idx < len(o.slot_z0) else 0.0)
                bucket = int(min(2, max(0, math.floor(_sigmoid(z_j) * 3.0))))
                p_cont = cont_probs.get((j, bucket), global_cont_prob.get(j, 1.0))
                # Stabilized IPW: multiply by marginal / conditional continuation or 1 / conditional for unbiased g-formula.
                weight *= 1.0 / p_cont

            z_fork = o.slot_z0[fork_idx] if fork_idx < len(o.slot_z0) else 0.0
            p0 = _sigmoid(z_fork)
            retained_weights.append(weight)
            retained_outcomes.append(float(o.win))
            retained_z0_probs.append(p0)
            retained_players.append(o.player_id)

            if len(o.items) >= path_len:
                n_completed += 1
                completed_wins.append(int(o.win))
            else:
                n_unfinished_retained += 1

        w = np.array(retained_weights, dtype=np.float64)
        y = np.array(retained_outcomes, dtype=np.float64)
        p0 = np.array(retained_z0_probs, dtype=np.float64)
        w_sum = float(np.sum(w))
        by_buyer: dict[str, float] = defaultdict(float)
        for pid, weight in zip(retained_players, w, strict=True):
            by_buyer[pid] += float(weight)
        w_sq = sum(weight * weight for weight in by_buyer.values())
        eff_n = (w_sum * w_sum / w_sq) if w_sq > 0 else 0.0

        # Doubly-robust pre-fork state adjustment: E_fork[p0] + sum(w * (y - p0)) / sum(w).
        mean_p0_fork = float(np.mean([
            _sigmoid(o.slot_z0[fork_idx] if fork_idx < len(o.slot_z0) else 0.0)
            for o in fork_obs
        ]))
        adj_resid = float(np.sum(w * (y - p0)) / max(1e-9, w_sum))
        surv_wr = float(np.clip(mean_p0_fork + adj_resid, 0.0, 1.0))

        # Player-clustered standard error of the IPW-adjusted residual.
        by_player: dict[str, float] = defaultdict(float)
        for i, pid in enumerate(retained_players):
            by_player[pid] += float(w[i] * ((y[i] - p0[i]) - adj_resid))
        g = len(by_player)
        scale = (g / (g - 1)) if g >= 2 else 1.0
        var = scale * sum(v * v for v in by_player.values()) / max(1e-9, w_sum * w_sum)
        se = math.sqrt(max(1e-8, var))

        naive_wr = float(np.mean(completed_wins)) if completed_wins else None
        return {
            'path': list(target_path),
            'nEntering': n_entering,
            'nCompleted': n_completed,
            'unfinishedGamesRetained': n_unfinished_retained,
            'completionRate': round(n_completed / max(1, n_entering), 4),
            'effectiveN': round(eff_n, 2),
            'players': g,
            'survivalAwareWinRate': round(surv_wr, 4),
            'adjustedResidual': adj_resid,
            'se': se,
            'naiveCompletedWinRate': None if naive_wr is None else round(naive_wr, 4),
        }

    def compare(
        self,
        observations: Sequence[BuildPathObservation],
        path_a: Sequence[int],
        path_b: Sequence[int],
        item_names: dict[int, str] | None = None,
    ) -> dict[str, Any]:
        """Compare path_b against baseline path_a starting from their first differing purchase."""
        pa = tuple(int(x) for x in path_a)
        pb = tuple(int(x) for x in path_b)
        fork_idx = first_differing_slot(pa, pb)
        shared_prefix = pa[:fork_idx]

        # Retain all games reaching the fork slot with the exact shared prefix.
        fork_obs = [
            o for o in observations
            if len(o.items) > fork_idx and o.items[:fork_idx] == shared_prefix
        ]
        res_a = self._estimate_path_value(fork_obs, pa, fork_idx)
        res_b = self._estimate_path_value(fork_obs, pb, fork_idx)

        if res_a['survivalAwareWinRate'] is None or res_b['survivalAwareWinRate'] is None:
            return {
                'forkSlot': fork_idx + 1,
                'sharedPrefix': list(shared_prefix),
                'pathA': res_a,
                'pathB': res_b,
                'survivalAwarePp': 0.0,
                'ci90': [0.0, 0.0],
                'sePp': None,
                'effectiveN': 0.0,
                'unfinishedGamesRetained': res_a['unfinishedGamesRetained'] + res_b['unfinishedGamesRetained'],
                'naiveCompletedOnlyPp': None,
                'survivorshipBiasPp': None,
                'confidenceTier': 'Descriptive',
            }

        delta = float(res_b['adjustedResidual'] - res_a['adjustedResidual'])
        se = math.hypot(float(res_a['se']), float(res_b['se']))
        delta_pp = delta * 100.0
        se_pp = se * 100.0
        ci90 = [round(delta_pp - Z90 * se_pp, 3), round(delta_pp + Z90 * se_pp, 3)]
        min_eff = min(float(res_a['effectiveN']), float(res_b['effectiveN']))

        if ci90[0] > 0 and min_eff >= 150.0 and se_pp <= 3.5:
            tier = 'Strong'
        elif ci90[0] > 0 and min_eff >= 40.0 and se_pp <= 6.0:
            tier = 'Lean'
        else:
            tier = 'Descriptive'

        naive_pp = None
        bias_pp = None
        if res_a['naiveCompletedWinRate'] is not None and res_b['naiveCompletedWinRate'] is not None:
            naive_pp = round((res_b['naiveCompletedWinRate'] - res_a['naiveCompletedWinRate']) * 100.0, 3)
            bias_pp = round(naive_pp - delta_pp, 3)

        names = item_names or {}
        return {
            'forkSlot': fork_idx + 1,
            'sharedPrefix': list(shared_prefix),
            'pathANames': [names.get(i, str(i)) for i in pa],
            'pathBNames': [names.get(i, str(i)) for i in pb],
            'pathA': res_a,
            'pathB': res_b,
            'survivalAwarePp': round(delta_pp, 3),
            'ci90': ci90,
            'sePp': round(se_pp, 3),
            'effectiveN': round(min_eff, 2),
            'unfinishedGamesRetained': res_a['unfinishedGamesRetained'] + res_b['unfinishedGamesRetained'],
            'naiveCompletedOnlyPp': naive_pp,
            'survivorshipBiasPp': bias_pp,
            'confidenceTier': tier,
        }


def compare_build_paths(
    observations: Sequence[BuildPathObservation],
    path_a: Sequence[int],
    path_b: Sequence[int],
    item_names: dict[int, str] | None = None,
) -> dict[str, Any]:
    return SurvivalAwareBuildPathEvaluator().compare(observations, path_a, path_b, item_names=item_names)
