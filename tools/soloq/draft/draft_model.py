#!/usr/bin/env python3
"""Pure-NumPy 45-pair regularized factorization draft engine, calibrated conditional pick policy,
and soft flex/hover role inference built on `causal_roles.py`.

Preserves legacy `ROLES`, `features`, `AverageModel`, and `Policy` symbols for backward compatibility.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from functools import cached_property
from itertools import permutations
import math
from typing import Any, Mapping, Sequence

import numpy as np

from causal_roles import ROLES, RolePrior, mask_unobserved_residuals

_PERMS_5 = np.array(list(permutations(range(5))), dtype=np.int64)

# Composition profile keys per champion: (physical_share, magic_share, true_share, cc_score, range_score, tank_score).
COMP_FEATURE_NAMES = (
    "physical_share",
    "magic_share",
    "true_share",
    "damage_balance",
    "cc_score",
    "range_score",
    "tank_score",
)
DEFAULT_COMP_PROFILE = np.array([0.5, 0.45, 0.05, 0.5, 0.5, 0.4], dtype=np.float64)


def _sigmoid(z: float | np.ndarray) -> Any:
    arr = np.clip(z, -35.0, 35.0)
    out = 1.0 / (1.0 + np.exp(-arr))
    return float(out) if np.isscalar(z) else out


# ---------------------------------------------------------------------------
# Legacy helpers preserved for backward compatibility
# ---------------------------------------------------------------------------
def features(champs, history=None):
    """Signed champion, ally pair, and same-role matchup terms for blue log odds."""
    result = {}
    for i, champion in enumerate(champs):
        if champion <= 0:
            continue
        sign = 1 if i < 5 else -1
        role = i % 5
        result[f"c:{role}:{champion}"] = sign
        for j in range((i // 5) * 5, i):
            if champs[j] > 0:
                result[f"a:{j % 5}:{champs[j]}:{role}:{champion}"] = sign
        if i >= 5 and champs[role] > 0:
            result[f"m:{role}:{champs[role]}:{champion}"] = 1
    if history is not None:
        for k in range(history.shape[1]):
            result[f"h:{k}"] = float(history[:5, k].sum() - history[5:, k].sum())
    return result


class AverageModel:
    def __init__(self, models):
        self.models = models
        self.coef_ = np.mean([model.coef_ for model in models], axis=0)

    def predict_proba(self, matrix):
        return np.mean([model.predict_proba(matrix) for model in self.models], axis=0)


class Policy:
    """Legacy role counts with conditional co-occurrence (kept for existing tests)."""

    def __init__(self, rows):
        self.counts = [Counter() for _ in ROLES]
        self.context = [defaultdict(Counter) for _ in ROLES]
        for champs in rows:
            for i, champion in enumerate(champs):
                role = i % 5
                self.counts[role][int(champion)] += 1
                for j, other in enumerate(champs):
                    if i != j:
                        self.context[role][(int(other), int(i // 5 == j // 5))][int(champion)] += 1

    @cached_property
    def _roles(self):
        return [RoleScores(counts, context) for counts, context in zip(self.counts, self.context)]

    def distribution(self, champs, slot, banned=()):
        role = slot % 5
        scores = self._roles[role]
        used = set(champs) | set(banned)
        eligible = [i for i, champion in enumerate(scores.champions) if champion not in used]
        if not eligible:
            raise ValueError(f"No eligible champions for {ROLES[role]}")
        logits = scores.log_prior.copy()
        for i, other in enumerate(champs):
            if other > 0:
                logits += scores.adjustment(int(other), i // 5 == slot // 5)
        logits = logits[eligible]
        weights = np.exp(logits - logits.max())
        return scores.ids[eligible], weights / weights.sum()

    def sample_features(self, partial, remaining, banned, samples, rng, history=None):
        for _ in range(samples):
            filled = partial.copy()
            for slot in remaining:
                options, probabilities = self.distribution(filled, slot, banned)
                filled[slot] = rng.choice(options, p=probabilities)
            yield features(filled, history)


class RoleScores:
    """Keep training order so a fixed seed gives the same sampled drafts."""

    def __init__(self, counts, context):
        self.champions = list(counts)
        self.ids = np.array(self.champions)
        denominator = sum(counts.values()) + len(counts)
        self.priors = [(count + 1) / denominator for count in counts.values()]
        self.log_prior = np.array([math.log(p) for p in self.priors])
        self.context = context
        self.adjustments = {}

    def adjustment(self, other, ally):
        key = (other, ally)
        counts = self.context.get(key)
        if not counts:
            return 0.0
        if key not in self.adjustments:
            total = sum(counts.values())
            self.adjustments[key] = np.array([
                0.15 * math.log((counts[champion] + 30 * prior) / (total + 30) / prior)
                for champion, prior in zip(self.champions, self.priors)
            ])
        return self.adjustments[key]


# ---------------------------------------------------------------------------
# Soft Flex / Hover Role Inference built on causal_roles.RolePrior
# ---------------------------------------------------------------------------
@dataclass
class RoleInferenceResult:
    """Result of 5! Hungarian role assignment with soft flex/hover uncertainty and manual overrides."""

    map_assignment: np.ndarray  # shape (5,), 0 for open slots
    posteriors: list[tuple[np.ndarray, float]]  # top-K (assignment[5], prob) summing to 1.0
    entropy: float
    locked_roles: dict[int, int]


def infer_team_roles_soft(
    role_prior: RolePrior,
    picked_champs: Sequence[int],
    *,
    hovers: Mapping[int, float] | None = None,
    manual_overrides: Mapping[int, int] | None = None,
    top_k: int = 120,
    reserved_role: int | None = None,
) -> RoleInferenceResult:
    """Infer role assignments for a partial or complete team (0..5 picks) with soft flex/hover uncertainty.

    - `picked_champs`: unordered positive champion IDs (duplicates ignored, <= 5).
    - `hovers`: optional `{champion_id: confidence}` (in `(0, 1]`) for unconfirmed hover picks;
      hover log-probabilities are scaled by confidence so tentative hovers carry softer role weight.
    - `manual_overrides`: optional `{role_idx: champion_id}` forcing specific role assignments.
    """
    locked: dict[int, int] = {}
    for role_idx, cid in (manual_overrides or {}).items():
        r = int(role_idx)
        c = int(cid)
        if not 0 <= r < 5 or c <= 0:
            raise ValueError(f"Invalid manual override role={role_idx}, champ={cid}")
        locked[r] = c

    hover_map = {int(c): float(np.clip(conf, 0.05, 1.0)) for c, conf in (hovers or {}).items() if int(c) > 0}
    seen: list[int] = []
    for c in list(picked_champs) + list(locked.values()) + list(hover_map.keys()):
        ci = int(c)
        if ci > 0 and ci not in seen:
            seen.append(ci)
    if len(seen) > 5:
        raise ValueError(f"Team cannot have more than 5 distinct champions, got {len(seen)}")
    # Canonical sort ensures permutation invariance on input order.
    champs_5 = np.array(sorted(seen) + [0] * (5 - len(seen)), dtype=np.int64)

    # Build (5, 5) log-prob table (rows = champs_5, cols = roles 0..4).
    mat = np.zeros((5, 5), dtype=np.float64)
    for row_i, cid in enumerate(champs_5.tolist()):
        if cid > 0:
            scale = hover_map.get(cid, 1.0)
            mat[row_i] = scale * role_prior.role_log_probs(cid)

    # Evaluate all 120 bijections, filtering to those satisfying manual_overrides and deduplicating
    # identical assignments (when multiple 0-placeholders permute).
    score_by_assignment: dict[tuple[int, ...], float] = {}
    for perm in _PERMS_5:
        assigned = champs_5[perm]
        if reserved_role is not None and len(seen) < 5 and reserved_role not in locked and assigned[reserved_role]:
            continue
        ok = True
        for r_idx, req_cid in locked.items():
            if int(assigned[r_idx]) != req_cid:
                ok = False
                break
        if not ok:
            continue
        key = tuple(int(v) for v in assigned.tolist())
        sc = float(mat[perm, np.arange(5)].sum())
        prev = score_by_assignment.get(key)
        if prev is None or sc > prev:
            score_by_assignment[key] = sc

    if not score_by_assignment:
        raise ValueError("No valid role assignment satisfies manual_overrides")

    keys = sorted(score_by_assignment.keys())
    scores = np.array([score_by_assignment[k] for k in keys], dtype=np.float64)
    shifted = scores - scores.max()
    probs = np.exp(shifted)
    probs /= probs.sum()
    entropy = float(-np.sum(probs * np.log(np.clip(probs, 1e-12, 1.0))))

    order = np.argsort(-probs, kind="stable")[: max(1, int(top_k))]
    top_probs = probs[order]
    top_probs = top_probs / top_probs.sum()
    posteriors = [(np.array(keys[i], dtype=np.int64), float(p)) for i, p in zip(order.tolist(), top_probs.tolist())]
    return RoleInferenceResult(
        map_assignment=posteriors[0][0].copy(),
        posteriors=posteriors,
        entropy=entropy,
        locked_roles=locked,
    )


# ---------------------------------------------------------------------------
# Calibrated Conditional Pick Policy P(c_next | board, bans, role)
# ---------------------------------------------------------------------------
class ConditionalPickPolicy:
    """Calibrated conditional pick policy P(c_next | board, bans, role).

    Replaces the hardcoded 0.15 Naive Bayes heuristic by fitting `(alpha_ally, alpha_enemy, temperature)`
    on held-out conditional next-pick cross-entropy while applying empirical-Bayes lift shrinkage.
    """

    def __init__(
        self,
        counts: list[Counter],
        ally_context: list[dict[int, Counter]],
        enemy_context: list[dict[int, Counter]],
        *,
        alpha_ally: float = 0.25,
        alpha_enemy: float = 0.25,
        temperature: float = 1.0,
        shrinkage: float = 25.0,
    ) -> None:
        self.counts = counts
        self.ally_context = ally_context
        self.enemy_context = enemy_context
        self.alpha_ally = float(alpha_ally)
        self.alpha_enemy = float(alpha_enemy)
        self.temperature = max(float(temperature), 0.1)
        self.shrinkage = max(float(shrinkage), 1.0)
        self._build_tables()

    def _build_tables(self) -> None:
        self._role_ids: list[np.ndarray] = []
        self._role_priors: list[np.ndarray] = []
        self._role_log_priors: list[np.ndarray] = []
        self._role_index: list[dict[int, int]] = []
        self._ally_lift_cache: list[dict[int, np.ndarray]] = [{} for _ in range(5)]
        self._enemy_lift_cache: list[dict[int, np.ndarray]] = [{} for _ in range(5)]
        for r in range(5):
            c = self.counts[r]
            ids = np.array(sorted(c.keys()), dtype=np.int64)
            raw = np.array([c[int(cid)] for cid in ids], dtype=np.float64)
            priors = (raw + 1.0) / (raw.sum() + max(len(ids), 1))
            self._role_ids.append(ids)
            self._role_priors.append(priors)
            self._role_log_priors.append(np.log(priors))
            self._role_index.append({int(cid): idx for idx, cid in enumerate(ids.tolist())})

    @classmethod
    def fit(
        cls,
        train_drafts: np.ndarray,
        val_drafts: np.ndarray | None = None,
        *,
        shrinkage: float = 25.0,
        seed: int = 42,
    ) -> ConditionalPickPolicy:
        """Fit role priors and ally/enemy co-occurrence tables, then calibrate weights on held-out NLL."""
        rows = np.asarray(train_drafts, dtype=np.int64)
        if rows.ndim != 2 or rows.shape[1] != 10:
            raise ValueError("Expected train_drafts shaped (N, 10)")
        counts = [Counter() for _ in range(5)]
        ally_ctx: list[dict[int, Counter]] = [defaultdict(Counter) for _ in range(5)]
        enemy_ctx: list[dict[int, Counter]] = [defaultdict(Counter) for _ in range(5)]
        for draft in rows:
            for i in range(10):
                ci = int(draft[i])
                if ci <= 0:
                    continue
                r = i % 5
                counts[r][ci] += 1
                side_i = i // 5
                for j in range(10):
                    if i == j:
                        continue
                    cj = int(draft[j])
                    if cj <= 0:
                        continue
                    if j // 5 == side_i:
                        ally_ctx[r][cj][ci] += 1
                    else:
                        enemy_ctx[r][cj][ci] += 1

        policy = cls(
            counts,
            [dict(d) for d in ally_ctx],
            [dict(d) for d in enemy_ctx],
            shrinkage=shrinkage,
        )
        cal_rows = np.asarray(val_drafts, dtype=np.int64) if val_drafts is not None and len(val_drafts) > 0 else rows
        policy.calibrate(cal_rows, seed=seed)
        return policy

    def _lift_vector(self, role: int, other: int, is_ally: bool) -> np.ndarray:
        cache = self._ally_lift_cache[role] if is_ally else self._enemy_lift_cache[role]
        cached = cache.get(other)
        if cached is not None:
            return cached
        ctx = self.ally_context[role] if is_ally else self.enemy_context[role]
        c_map = ctx.get(other)
        ids = self._role_ids[role]
        if not c_map or len(ids) == 0:
            vec = np.zeros(len(ids), dtype=np.float64)
            cache[other] = vec
            return vec
        priors = self._role_priors[role]
        total = float(sum(c_map.values()))
        obs = np.array([c_map.get(int(cid), 0.0) for cid in ids], dtype=np.float64)
        smoothed_p = (obs + self.shrinkage * priors) / (total + self.shrinkage)
        vec = np.log(np.clip(smoothed_p / np.clip(priors, 1e-12, 1.0), 1e-6, 1e6))
        cache[other] = vec
        return vec

    def distribution(
        self,
        champs: Sequence[int],
        slot: int,
        banned: Sequence[int] | set[int] = (),
    ) -> tuple[np.ndarray, np.ndarray]:
        """Calibrated next-pick distribution P(c | board, bans, role)."""
        role = int(slot) % 5
        ids = self._role_ids[role]
        if len(ids) == 0:
            raise ValueError(f"No champions seen for role {ROLES[role]}")
        used = {int(c) for c in champs if int(c) > 0} | {int(c) for c in banned if int(c) > 0}
        eligible_mask = np.array([int(c) not in used for c in ids], dtype=bool)
        if not eligible_mask.any():
            raise ValueError(f"No eligible champions for {ROLES[role]}")

        logits = self._role_log_priors[role].copy()
        side_slot = int(slot) // 5
        for j, other in enumerate(champs):
            oj = int(other)
            if oj <= 0 or j == slot:
                continue
            is_ally = (j // 5) == side_slot
            w = self.alpha_ally if is_ally else self.alpha_enemy
            if w != 0.0:
                logits += w * self._lift_vector(role, oj, is_ally)

        neural = getattr(self, "neural", {}).get(role)
        if neural is not None:
            lookup, embeddings, bias, output, scale = neural
            inputs = [lookup[j // 5 != side_slot, int(c)] for j, c in enumerate(champs)
                      if j != slot and (j // 5 != side_slot, int(c)) in lookup]
            hidden = np.tanh(bias + embeddings[inputs].sum(axis=0))
            logits += scale * (hidden @ output)
        logits = logits[eligible_mask] / self.temperature
        shifted = logits - logits.max()
        weights = np.exp(shifted)
        return ids[eligible_mask], weights / weights.sum()

    def calibrate(self, drafts: np.ndarray, *, max_probes: int = 300, seed: int = 42) -> dict[str, float]:
        """Grid-calibrate `(alpha_ally, alpha_enemy, temperature)` on held-out masked next-pick NLL."""
        rows = np.asarray(drafts, dtype=np.int64)
        if len(rows) == 0:
            return {"nll": 0.0, "alpha_ally": self.alpha_ally, "alpha_enemy": self.alpha_enemy, "temperature": self.temperature}
        rng = np.random.default_rng(seed)
        probes: list[tuple[np.ndarray, int, int]] = []
        n_samples = min(len(rows), max_probes)
        idxs = rng.choice(len(rows), size=n_samples, replace=False)
        for idx in idxs:
            row = rows[idx]
            order = rng.permutation(10)
            pos = int(rng.integers(1, 10))
            partial = np.zeros(10, dtype=np.int64)
            partial[order[:pos]] = row[order[:pos]]
            target_slot = int(order[pos])
            target_champ = int(row[target_slot])
            if target_champ in self._role_index[target_slot % 5]:
                probes.append((partial, target_slot, target_champ))
        if not probes:
            return {"nll": 0.0, "alpha_ally": self.alpha_ally, "alpha_enemy": self.alpha_enemy, "temperature": self.temperature}

        best_nll = float("inf")
        best_params = (self.alpha_ally, self.alpha_enemy, self.temperature)
        for aa in (0.0, 0.10, 0.25, 0.45):
            for ae in (0.0, 0.10, 0.25, 0.45):
                for temp in (0.75, 1.0, 1.25, 1.6):
                    self.alpha_ally, self.alpha_enemy, self.temperature = aa, ae, temp
                    nll = 0.0
                    for partial, slot, target in probes:
                        ids, probs = self.distribution(partial, slot)
                        hit = np.flatnonzero(ids == target)
                        p = float(probs[hit[0]]) if len(hit) else 1e-6
                        nll -= math.log(max(p, 1e-6))
                    nll /= len(probes)
                    if nll < best_nll:
                        best_nll = nll
                        best_params = (aa, ae, temp)

        self.alpha_ally, self.alpha_enemy, self.temperature = best_params
        return {
            "nll": float(best_nll),
            "alpha_ally": self.alpha_ally,
            "alpha_enemy": self.alpha_enemy,
            "temperature": self.temperature,
        }

    def sample_completions(
        self,
        partial: Sequence[int],
        remaining_slots: Sequence[int],
        banned: Sequence[int] | set[int],
        samples: int,
        rng: np.random.Generator,
    ) -> np.ndarray:
        """Sample `samples` completed 10-champion drafts given a partial board."""
        base = np.asarray(partial, dtype=np.int64)
        out = np.tile(base, (samples, 1))
        for s in range(samples):
            filled = out[s]
            for slot in remaining_slots:
                opts, probs = self.distribution(filled, slot, banned)
                filled[slot] = int(rng.choice(opts, p=probs))
        return out


# ---------------------------------------------------------------------------
# Pure-NumPy 45-Pair Regularized Factorization / Interaction Draft Engine
# ---------------------------------------------------------------------------
class FactorizedDraftModel:
    """Strictly side-antisymmetric 45-pair regularized factorization draft engine.

    Models all 45 pairwise interactions in a 10-champion draft:
      - 10 ally synergies per team (Blue minus Red): sum_{i<j<5} <u_bi, u_bj> - sum_{i<j<5} <u_ri, u_rj>
      - 5 same-role lane matchups (skew-symmetric): sum_r (<a_br, b_rr> - <a_rr, b_br>)
      - 20 cross-role enemy matchups (skew-symmetric): sum_{r1!=r2} (<p_br1, q_rr2> - <p_rr2, q_br1>)
    Plus:
      - Champion-role main effects w[c, r]
      - Team composition features (physical/magic/true damage mix, balance, CC, range, frontline)
      - Optional player-history linear head (using leak-free masked residuals)
    Supports 0-9 masked picks natively via index 0 -> zero vector.
    """

    def __init__(
        self,
        champion_vocab: Sequence[int],
        *,
        rank: int = 8,
        comp_profiles: Mapping[int, Sequence[float]] | None = None,
        history_dim: int = 0,
        seed: int = 42,
    ) -> None:
        uniq = sorted({int(c) for c in champion_vocab if int(c) > 0})
        self.vocab: list[int] = [0, *uniq]  # index 0 = empty/masked slot
        self.champ_to_idx: dict[int, int] = {c: idx for idx, c in enumerate(self.vocab)}
        self.num_champs = len(self.vocab)
        self.rank = int(rank)
        self.history_dim = int(history_dim)

        rng = np.random.default_rng(seed)
        scale = 0.05 / math.sqrt(max(self.rank, 1))
        # Main effects: (C, 5) — row 0 is strictly zero.
        self.W_main = np.zeros((self.num_champs, 5), dtype=np.float64)
        # Ally synergy factors: (C, K) — row 0 is strictly zero.
        self.U_ally = rng.normal(0.0, scale, size=(self.num_champs, self.rank))
        self.U_ally[0] = 0.0
        # Same-role lane matchup skew-symmetric factors: A_lane, B_lane (C, K).
        self.A_lane = rng.normal(0.0, scale, size=(self.num_champs, self.rank))
        self.B_lane = rng.normal(0.0, scale, size=(self.num_champs, self.rank))
        self.A_lane[0] = 0.0
        self.B_lane[0] = 0.0
        # Cross-role enemy matchup skew-symmetric factors: P_cross, Q_cross (C, K).
        self.P_cross = rng.normal(0.0, scale, size=(self.num_champs, self.rank))
        self.Q_cross = rng.normal(0.0, scale, size=(self.num_champs, self.rank))
        self.P_cross[0] = 0.0
        self.Q_cross[0] = 0.0
        # Composition feature weights (blue minus red).
        self.w_comp = np.zeros(len(COMP_FEATURE_NAMES), dtype=np.float64)
        # Pre-computed champion composition profile table (C, 6): phys, mag, true, cc, range, tank.
        self.comp_table = np.zeros((self.num_champs, 6), dtype=np.float64)
        profiles = comp_profiles or {}
        for cid, idx in self.champ_to_idx.items():
            if idx == 0:
                continue
            prof = profiles.get(cid)
            self.comp_table[idx] = np.asarray(prof, dtype=np.float64) if prof is not None else DEFAULT_COMP_PROFILE
        # Optional pre-game history weights + training standardization stats.
        self.w_history = np.zeros(self.history_dim, dtype=np.float64)
        self.history_mean = np.zeros(self.history_dim, dtype=np.float64)
        self.history_std = np.ones(self.history_dim, dtype=np.float64)

    def _encode(self, champs: np.ndarray) -> np.ndarray:
        arr = np.asarray(champs, dtype=np.int64)
        single = arr.ndim == 1
        if single:
            arr = arr[None, :]
        if arr.shape[1] != 10:
            raise ValueError(f"Expected 10 champion slots, got shape {arr.shape}")
        out = np.zeros_like(arr, dtype=np.int64)
        lut = self.champ_to_idx
        for i in range(arr.shape[0]):
            for j in range(10):
                out[i, j] = lut.get(int(arr[i, j]), 0)
        return out[0] if single else out

    def _team_comp_diff(self, idx_blue: np.ndarray, idx_red: np.ndarray) -> np.ndarray:
        """Compute blue-minus-red team composition features (N, 7), strictly antisymmetric."""
        def _side_comp(idx_side: np.ndarray) -> np.ndarray:
            present = (idx_side > 0).astype(np.float64)  # (N, 5)
            cnt = np.maximum(present.sum(axis=1, keepdims=True), 1.0)
            prof = self.comp_table[idx_side] * present[..., None]  # (N, 5, 6)
            mean_prof = prof.sum(axis=1) / cnt  # (N, 6): phys, mag, true, cc, range, tank
            phys = mean_prof[:, 0]
            mag = mean_prof[:, 1]
            true_s = mean_prof[:, 2]
            # Damage balance: 1 - |phys - mag| rewards mixed AD/AP threat (penalizes all-AD/all-AP comps).
            has_any = (present.sum(axis=1) > 0).astype(np.float64)
            balance = (1.0 - np.abs(phys - mag)) * has_any
            return np.stack([phys, mag, true_s, balance, mean_prof[:, 3], mean_prof[:, 4], mean_prof[:, 5]], axis=1)

        return _side_comp(idx_blue) - _side_comp(idx_red)

    def _forward_indexed(
        self,
        idx: np.ndarray,
        history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
    ) -> np.ndarray:
        """Compute strictly antisymmetric blue win logits for batch of indexed drafts `(N, 10)`."""
        b = idx[:, :5]
        r = idx[:, 5:]
        roles = np.arange(5)[None, :]

        # 1. Main effects: sum_role (W[b_r, r] - W[r_r, r])
        z_main = self.W_main[b, roles].sum(axis=1) - self.W_main[r, roles].sum(axis=1)

        # 2. 10 Ally synergies per side: 0.5 * (||sum u||^2 - sum ||u||^2)
        ub = self.U_ally[b]  # (N, 5, K)
        ur = self.U_ally[r]
        syn_b = 0.5 * (np.sum(ub.sum(axis=1) ** 2, axis=1) - np.sum(ub ** 2, axis=(1, 2)))
        syn_r = 0.5 * (np.sum(ur.sum(axis=1) ** 2, axis=1) - np.sum(ur ** 2, axis=(1, 2)))
        z_ally = syn_b - syn_r

        # 3. 5 Same-role lane matchups (strictly skew-symmetric!)
        ab_l, bb_l = self.A_lane[b], self.B_lane[b]
        ar_l, br_l = self.A_lane[r], self.B_lane[r]
        z_lane = np.sum(ab_l * br_l - ar_l * bb_l, axis=(1, 2))

        # 4. 20 Cross-role enemy matchups (all pairs (i, j) with i != j, strictly skew-symmetric!)
        pb_c, qb_c = self.P_cross[b], self.Q_cross[b]
        pr_c, qr_c = self.P_cross[r], self.Q_cross[r]
        # Sum over ALL 25 pairs minus the 5 same-role diagonal pairs = exact 20 cross-role pairs!
        all_25 = np.sum(pb_c.sum(axis=1) * qr_c.sum(axis=1) - pr_c.sum(axis=1) * qb_c.sum(axis=1), axis=1)
        diag_5 = np.sum(pb_c * qr_c - pr_c * qb_c, axis=(1, 2))
        z_cross = all_25 - diag_5

        # 5. Team composition features (blue minus red)
        comp_diff = self._team_comp_diff(b, r)
        z_comp = comp_diff @ self.w_comp

        # 6. Optional history contrast (masked residuals)
        z_hist = np.zeros(len(idx), dtype=np.float64)
        if history is not None and self.history_dim > 0:
            h_arr = np.asarray(history, dtype=np.float64)
            if h_arr.ndim == 2:
                h_arr = h_arr[None, ...]
            if history_observed is None:
                obs = np.any(np.isfinite(h_arr) & (h_arr != 0.0), axis=-1)
            else:
                obs = np.asarray(history_observed, dtype=bool)
                if obs.ndim == 1:
                    obs = obs[None, :]
            masked = mask_unobserved_residuals(h_arr, obs, self.history_mean, self.history_std, clip=5.0)
            contrast = masked[:, :5, :].sum(axis=1) - masked[:, 5:, :].sum(axis=1)
            z_hist = contrast @ self.w_history

        return z_main + z_ally + z_lane + z_cross + z_comp + z_hist

    def predict_logit(
        self,
        champs: np.ndarray | Sequence[int],
        history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
    ) -> np.ndarray:
        arr = np.asarray(champs, dtype=np.int64)
        single = arr.ndim == 1
        idx = self._encode(arr[None, :] if single else arr)
        logits = self._forward_indexed(idx, history=history, history_observed=history_observed)
        return logits[0] if single else logits

    def predict_proba(
        self,
        champs: np.ndarray | Sequence[int],
        history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
    ) -> np.ndarray:
        """Predict `[P(red win), P(blue win)]` (or scalar `P(blue win)` for single 1D draft)."""
        arr = np.asarray(champs, dtype=np.int64)
        single = arr.ndim == 1
        logits = self.predict_logit(arr, history=history, history_observed=history_observed)
        p_blue = _sigmoid(logits)
        if single:
            return float(p_blue)
        return np.stack([1.0 - p_blue, p_blue], axis=1)

    def predict_proba_with_role_uncertainty(
        self,
        blue_picks: Sequence[int],
        red_picks: Sequence[int],
        role_prior: RolePrior,
        *,
        blue_hovers: Mapping[int, float] | None = None,
        red_hovers: Mapping[int, float] | None = None,
        blue_overrides: Mapping[int, int] | None = None,
        red_overrides: Mapping[int, int] | None = None,
        top_k: int = 4,
    ) -> dict[str, Any]:
        """Evaluate win probability marginalizing over soft flex/hover role posteriors from `RolePrior`."""
        b_inf = infer_team_roles_soft(role_prior, blue_picks, hovers=blue_hovers, manual_overrides=blue_overrides, top_k=top_k)
        r_inf = infer_team_roles_soft(role_prior, red_picks, hovers=red_hovers, manual_overrides=red_overrides, top_k=top_k)
        drafts = []
        weights = []
        for b_assign, pb in b_inf.posteriors:
            for r_assign, pr in r_inf.posteriors:
                drafts.append(np.concatenate([b_assign, r_assign]))
                weights.append(pb * pr)
        w = np.asarray(weights, dtype=np.float64)
        w /= w.sum()
        probs = self.predict_proba(np.stack(drafts, axis=0))[:, 1]
        return {
            "blue_win_prob": float(np.dot(w, probs)),
            "blue_map_roles": b_inf.map_assignment.tolist(),
            "red_map_roles": r_inf.map_assignment.tolist(),
            "blue_role_entropy": b_inf.entropy,
            "red_role_entropy": r_inf.entropy,
        }

    def explain_draft(
        self,
        champs: Sequence[int],
        *,
        side: str = "blue",
        focus_slot: int | None = None,
    ) -> list[dict[str, Any]]:
        """Decompose exact logit contributions across main effects, 10 ally pairs, 5 lane & 20 cross-role matchups."""
        idx = self._encode(np.asarray(champs, dtype=np.int64))
        sign = 1.0 if side == "blue" else -1.0
        terms: list[dict[str, Any]] = []
        b = idx[:5]
        r = idx[5:]

        def _involves(slots: tuple[int, ...]) -> bool:
            return focus_slot is None or focus_slot in slots

        # Main effects
        for role_i in range(5):
            if b[role_i] > 0 and _involves((role_i,)):
                val = sign * float(self.W_main[b[role_i], role_i])
                if abs(val) > 1e-6:
                    terms.append({
                        "kind": "main",
                        "slots": [role_i],
                        "champions": [int(champs[role_i])],
                        "log_odds": val,
                        "reason": f"{ROLES[role_i]} champion {int(champs[role_i])} baseline strength",
                    })
            if r[role_i] > 0 and _involves((5 + role_i,)):
                val = -sign * float(self.W_main[r[role_i], role_i])
                if abs(val) > 1e-6:
                    terms.append({
                        "kind": "main",
                        "slots": [5 + role_i],
                        "champions": [int(champs[5 + role_i])],
                        "log_odds": val,
                        "reason": f"{ROLES[role_i]} champion {int(champs[5 + role_i])} baseline strength",
                    })

        # Ally synergies (10 per side)
        for s_off, s_sign in ((0, 1.0), (5, -1.0)):
            arr = b if s_off == 0 else r
            for i in range(5):
                if arr[i] == 0:
                    continue
                for j in range(i + 1, 5):
                    if arr[j] == 0 or not _involves((s_off + i, s_off + j)):
                        continue
                    val = sign * s_sign * float(np.dot(self.U_ally[arr[i]], self.U_ally[arr[j]]))
                    if abs(val) > 1e-6:
                        terms.append({
                            "kind": "ally_synergy",
                            "slots": [s_off + i, s_off + j],
                            "champions": [int(champs[s_off + i]), int(champs[s_off + j])],
                            "log_odds": val,
                            "reason": (
                                f"ally synergy: {ROLES[i]} champion {int(champs[s_off + i])} + "
                                f"{ROLES[j]} champion {int(champs[s_off + j])}"
                            ),
                        })

        # 5 Lane matchups + 20 Cross-role enemy matchups
        for i in range(5):
            if b[i] == 0:
                continue
            for j in range(5):
                if r[j] == 0 or not _involves((i, 5 + j)):
                    continue
                if i == j:
                    eff = float(
                        np.dot(self.A_lane[b[i]], self.B_lane[r[j]])
                        - np.dot(self.A_lane[r[j]], self.B_lane[b[i]])
                    )
                    kind = "lane_matchup"
                    label = "lane matchup"
                else:
                    eff = float(
                        np.dot(self.P_cross[b[i]], self.Q_cross[r[j]])
                        - np.dot(self.P_cross[r[j]], self.Q_cross[b[i]])
                    )
                    kind = "cross_role_matchup"
                    label = "cross-role matchup"
                val = sign * eff
                if abs(val) > 1e-6:
                    terms.append({
                        "kind": kind,
                        "slots": [i, 5 + j],
                        "champions": [int(champs[i]), int(champs[5 + j])],
                        "log_odds": val,
                        "reason": (
                            f"{label}: {ROLES[i]} champion {int(champs[i])} vs "
                            f"{ROLES[j]} champion {int(champs[5 + j])}"
                        ),
                    })

        # Composition balance term
        comp_diff = self._team_comp_diff(b[None, :], r[None, :])[0]
        comp_val = sign * float(np.dot(comp_diff, self.w_comp))
        if abs(comp_val) > 1e-5:
            terms.append({
                "kind": "composition",
                "slots": list(range(10)),
                "champions": [],
                "log_odds": comp_val,
                "reason": "team composition balance (damage mix / CC / range / frontline)",
            })

        terms.sort(key=lambda t: abs(t["log_odds"]), reverse=True)
        return terms

    def fit(
        self,
        drafts: np.ndarray,
        blue_wins: np.ndarray,
        *,
        history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
        epochs: int = 35,
        batch_size: int = 128,
        lr: float = 0.04,
        l2: float = 0.01,
        mask_prob: float = 0.35,
        seed: int = 42,
    ) -> dict[str, float]:
        """Train all 45-pair factorization parameters in pure NumPy with random 0-9 pick-masking."""
        raw_x = np.asarray(drafts, dtype=np.int64)
        y = np.asarray(blue_wins, dtype=np.float64)
        if raw_x.ndim != 2 or raw_x.shape[1] != 10 or len(raw_x) != len(y):
            raise ValueError("Expected drafts shaped (N, 10) matching blue_wins")
        idx_all = self._encode(raw_x)
        n = len(idx_all)

        # Fit history standardization statistics strictly on the training data.
        h_all: np.ndarray | None = None
        h_obs_all: np.ndarray | None = None
        if history is not None and self.history_dim > 0:
            h_all = np.asarray(history, dtype=np.float64)
            h_obs_all = (
                np.asarray(history_observed, dtype=bool)
                if history_observed is not None
                else np.any(np.isfinite(h_all) & (h_all != 0.0), axis=-1)
            )
            valid = h_all[h_obs_all]
            if len(valid) > 0:
                self.history_mean = valid.mean(axis=0)
                self.history_std = np.maximum(valid.std(axis=0), 1e-6)

        # Adam moment accumulators for every parameter array.
        params = [
            "W_main",
            "U_ally",
            "A_lane",
            "B_lane",
            "P_cross",
            "Q_cross",
            "w_comp",
            "w_history",
        ]
        m_state = {name: np.zeros_like(getattr(self, name)) for name in params}
        v_state = {name: np.zeros_like(getattr(self, name)) for name in params}
        beta1, beta2, eps = 0.9, 0.999, 1e-8
        rng = np.random.default_rng(seed)
        step = 0
        roles_row = np.arange(5)[None, :]

        for epoch in range(epochs):
            # Cosine LR decay for smooth convergence.
            cur_lr = lr * 0.5 * (1.0 + math.cos(math.pi * epoch / max(epochs, 1)))
            cur_lr = max(cur_lr, lr * 0.05)
            order = rng.permutation(n)
            for start in range(0, n, batch_size):
                sel = order[start : start + batch_size]
                batch_idx = idx_all[sel].copy()
                batch_y = y[sel].copy()
                batch_h = h_all[sel] if h_all is not None else None
                batch_obs = h_obs_all[sel] if h_obs_all is not None else None

                # Native random pick-masking (0-9 hidden picks) on a fraction of training rows!
                if mask_prob > 0.0:
                    do_mask = rng.random(len(sel)) < mask_prob
                    for row_i in np.flatnonzero(do_mask):
                        # Hide k in 1..9 picks uniformly so 0..9 hidden picks are all represented.
                        k_hide = int(rng.integers(1, 10))
                        hide_slots = rng.choice(10, size=k_hide, replace=False)
                        batch_idx[row_i, hide_slots] = 0

                # Exact side-swap augmentation inside the minibatch.
                swapped_idx = np.concatenate([batch_idx[:, 5:], batch_idx[:, :5]], axis=1)
                bx = np.concatenate([batch_idx, swapped_idx], axis=0)
                by = np.concatenate([batch_y, 1.0 - batch_y], axis=0)
                bh = (
                    np.concatenate([batch_h, np.concatenate([batch_h[:, 5:], batch_h[:, :5]], axis=1)], axis=0)
                    if batch_h is not None
                    else None
                )
                bobs = (
                    np.concatenate([batch_obs, np.concatenate([batch_obs[:, 5:], batch_obs[:, :5]], axis=1)], axis=0)
                    if batch_obs is not None
                    else None
                )

                # Forward pass.
                b = bx[:, :5]
                r = bx[:, 5:]
                logits = self._forward_indexed(bx, history=bh, history_observed=bobs)
                preds = _sigmoid(logits)
                err = (preds - by) / len(bx)  # dL/dz, shape (B,)

                # Analytical gradients for all parameter groups!
                grads = {name: np.zeros_like(getattr(self, name)) for name in params}

                # 1. W_main gradients
                for role_i in range(5):
                    np.add.at(grads["W_main"], (b[:, role_i], role_i), err)
                    np.add.at(grads["W_main"], (r[:, role_i], role_i), -err)

                # 2. U_ally gradients: d/du_bi [sum_{j!=i} <u_bi, u_bj>] = (sum_j u_bj) - u_bi
                ub = self.U_ally[b]  # (B, 5, K)
                ur = self.U_ally[r]
                ub_sum = ub.sum(axis=1, keepdims=True)
                ur_sum = ur.sum(axis=1, keepdims=True)
                g_ub = err[:, None, None] * (ub_sum - ub)
                g_ur = -err[:, None, None] * (ur_sum - ur)
                for s_i in range(5):
                    np.add.at(grads["U_ally"], b[:, s_i], g_ub[:, s_i])
                    np.add.at(grads["U_ally"], r[:, s_i], g_ur[:, s_i])

                # 3. Same-role lane matchup gradients: <A[b], B[r]> - <A[r], B[b]>
                ab_l, bb_l = self.A_lane[b], self.B_lane[b]
                ar_l, br_l = self.A_lane[r], self.B_lane[r]
                for s_i in range(5):
                    np.add.at(grads["A_lane"], b[:, s_i], err[:, None] * br_l[:, s_i])
                    np.add.at(grads["B_lane"], r[:, s_i], err[:, None] * ab_l[:, s_i])
                    np.add.at(grads["A_lane"], r[:, s_i], -err[:, None] * bb_l[:, s_i])
                    np.add.at(grads["B_lane"], b[:, s_i], -err[:, None] * ar_l[:, s_i])

                # 4. Cross-role enemy matchup gradients (all 20 pairs i != j):
                # sum_{j!=i} (<P[b_i], Q[r_j]> - <P[r_j], Q[b_i]>)
                pb_c, qb_c = self.P_cross[b], self.Q_cross[b]
                pr_c, qr_c = self.P_cross[r], self.Q_cross[r]
                pb_sum = pb_c.sum(axis=1, keepdims=True)
                qb_sum = qb_c.sum(axis=1, keepdims=True)
                pr_sum = pr_c.sum(axis=1, keepdims=True)
                qr_sum = qr_c.sum(axis=1, keepdims=True)
                for s_i in range(5):
                    # Opposite-side sum excluding same-role index s_i
                    qr_other = qr_sum[:, 0] - qr_c[:, s_i]
                    pr_other = pr_sum[:, 0] - pr_c[:, s_i]
                    qb_other = qb_sum[:, 0] - qb_c[:, s_i]
                    pb_other = pb_sum[:, 0] - pb_c[:, s_i]
                    np.add.at(grads["P_cross"], b[:, s_i], err[:, None] * qr_other)
                    np.add.at(grads["Q_cross"], r[:, s_i], err[:, None] * pb_other)
                    np.add.at(grads["P_cross"], r[:, s_i], -err[:, None] * qb_other)
                    np.add.at(grads["Q_cross"], b[:, s_i], -err[:, None] * pr_other)

                # 5. Composition weights gradient
                comp_diff = self._team_comp_diff(b, r)
                grads["w_comp"] = comp_diff.T @ err

                # 6. History weights gradient
                if bh is not None and self.history_dim > 0:
                    masked = mask_unobserved_residuals(bh, bobs, self.history_mean, self.history_std, clip=5.0)
                    contrast = masked[:, :5, :].sum(axis=1) - masked[:, 5:, :].sum(axis=1)
                    grads["w_history"] = contrast.T @ err

                # Adam update with L2 weight decay, keeping index 0 strictly zero!
                step += 1
                bc1 = 1.0 - beta1 ** step
                bc2 = 1.0 - beta2 ** step
                for name in params:
                    param = getattr(self, name)
                    g = grads[name] + l2 * param
                    m_state[name] = beta1 * m_state[name] + (1.0 - beta1) * g
                    v_state[name] = beta2 * v_state[name] + (1.0 - beta2) * (g * g)
                    m_hat = m_state[name] / bc1
                    v_hat = v_state[name] / bc2
                    param -= cur_lr * m_hat / (np.sqrt(v_hat) + eps)
                    if param.ndim == 2:
                        param[0] = 0.0

        # Evaluate final full-draft training log loss.
        final_p = np.clip(self.predict_proba(raw_x, history=h_all, history_observed=h_obs_all)[:, 1], 1e-8, 1.0 - 1e-8)
        ll = float(-np.mean(y * np.log(final_p) + (1.0 - y) * np.log(1.0 - final_p)))
        return {"log_loss": ll, "n": int(n)}
