"""Unified, strictly causal, side-antisymmetric Coach World Model (pure Python + NumPy).

Integrates:
- `tools/soloq/nn/pressure/live_features.py` (living-force pressure, death timers, buff decay)
- `tools/soloq/draft/causal_roles.py` (5! Hungarian role inference, leak-free residual masking, Kalman skill)
- Strictly causal pre-game `lobby_ranks` (`asOf < gameCreation`)
- Rich combat, damage-split, item, and history features

Capabilities:
1. Three strictly separate win-probability modes:
   - `predict_champions_only`: 10 champions alone
   - `predict_with_history`: 10 champions + partial/full player history + causal lobby ranks
   - `predict_timeline` / `predict_timeline_series`: minute-by-minute & event-level timeline
   Every mode preserves exact team-swap antisymmetry: V(S) + V(swap(S)) == 1.0.
2. Empirical Bayes champion scaling curves across standardized even / ahead / behind strata.
3. Conditional gold-holder value (dV / d_gold_r holding board state fixed) and state-conditioned objective value.
4. Counterfactual match simulation ("what if champion X or item Y was swapped at minute t?"), flagged `isSimulation: True`.
"""

from __future__ import annotations

import copy
import math
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

import numpy as np

_SOLOQ_DIR = Path(__file__).resolve().parent
_DRAFT_DIR = _SOLOQ_DIR / "draft"
_PRESSURE_DIR = _SOLOQ_DIR / "nn" / "pressure"
for _path in (_DRAFT_DIR, _PRESSURE_DIR):
    _s = str(_path)
    if _s not in sys.path:
        sys.path.insert(0, _s)

from causal_roles import ROLES, PlayerKalmanTracker, RolePrior, mask_unobserved_residuals  # noqa: E402
from live_features import (  # noqa: E402
    BARON_BUFF_MS,
    INHIB_RESPAWN_MS,
    MAP_SIZE,
    active_buff_remaining_fraction,
    living_force_pressure,
    remaining_death_timer_seconds,
)

# Numeric MMR scale for League of Legends ranked tiers and divisions (400 per tier, 100 per division).
TIER_BASE_MMR: dict[str, float] = {
    "IRON": 0.0,
    "BRONZE": 400.0,
    "SILVER": 800.0,
    "GOLD": 1200.0,
    "PLATINUM": 1600.0,
    "EMERALD": 2000.0,
    "DIAMOND": 2400.0,
    "MASTER": 2800.0,
    "GRANDMASTER": 3000.0,
    "CHALLENGER": 3200.0,
}
DIVISION_OFFSET: dict[str, float] = {"IV": 0.0, "III": 100.0, "II": 200.0, "I": 300.0}
APEX_TIERS = frozenset({"MASTER", "GRANDMASTER", "CHALLENGER"})

# Default role gold-value multipliers (carries scale stronger per marginal 1k gold than supports).
DEFAULT_ROLE_GOLD_WEIGHTS = np.array([1.05, 0.95, 1.15, 1.30, 0.55], dtype=np.float64)

# Standardized gold-diff strata boundaries (from the player's team perspective).
DEFAULT_STRATA_THRESHOLDS = (-1500.0, 1500.0)


def _sigmoid(z: float | np.ndarray) -> Any:
    arr = np.clip(z, -35.0, 35.0)
    out = 1.0 / (1.0 + np.exp(-arr))
    return float(out) if np.isscalar(z) else out


def _logit(p: float) -> float:
    q = min(1.0 - 1e-12, max(1e-12, float(p)))
    return math.log(q / (1.0 - q))


def _mirror_xy(x: float, y: float) -> tuple[float, float]:
    if x == 0.0 and y == 0.0:
        return 0.0, 0.0
    return float(MAP_SIZE) - float(y), float(MAP_SIZE) - float(x)


def rank_to_mmr(entry: dict[str, Any] | None) -> float | None:
    """Convert a Riot solo-queue rank entry into a continuous MMR scale."""
    if not entry:
        return None
    tier = str(entry.get("tier") or "").upper()
    if tier not in TIER_BASE_MMR:
        return None
    lp = float(entry.get("leaguePoints") or 0.0)
    if tier in APEX_TIERS:
        return TIER_BASE_MMR["MASTER"] + max(0.0, lp)
    division = str(entry.get("rank") or "IV").upper()
    return TIER_BASE_MMR[tier] + DIVISION_OFFSET.get(division, 0.0) + max(0.0, min(100.0, lp))


def _parse_timestamp_ms(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, (int, float, np.integer, np.floating)):
        v = int(value)
        return v if v >= 0 else None
    if isinstance(value, str):
        # Accept ISO-8601 UTC strings like "2026-11-30T12:00:00Z" or integer ms strings.
        s = value.strip()
        if s.isdigit():
            return int(s)
        from datetime import datetime, timezone

        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(round(dt.timestamp() * 1000.0))
        except ValueError:
            return None
    return None


def extract_causal_lobby_ranks(
    rank_records: Sequence[dict[str, Any]],
    puuids: Sequence[str],
    game_creation_ms: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Extract strictly causal pre-game lobby MMRs (`asOf < game_creation_ms`) for 10 players.

    Any record with timestamp >= `game_creation_ms` (or missing timestamp) is strictly ignored
    so post-game rank updates can never leak into pre-game predictions.
    Returns `(mmr_array[10], observed_mask[10])`.
    """
    if len(puuids) != 10:
        raise ValueError("Expected exactly 10 player PUUIDs (5 blue, 5 red)")
    wanted = set(puuids)
    best: dict[str, tuple[int, float]] = {}
    cutoff = int(game_creation_ms)
    for rec in rank_records:
        pid = rec.get("puuid")
        if pid not in wanted:
            continue
        as_of = _parse_timestamp_ms(rec.get("asOf") if "asOf" in rec else rec.get("asOfMs"))
        if as_of is None or as_of >= cutoff:
            continue
        mmr = rank_to_mmr(rec.get("entry") if "entry" in rec else rec)
        if mmr is None:
            continue
        prev = best.get(pid)
        if prev is None or as_of > prev[0]:
            best[pid] = (as_of, mmr)
    mmr_out = np.zeros(10, dtype=np.float64)
    obs_out = np.zeros(10, dtype=bool)
    for i, pid in enumerate(puuids):
        hit = best.get(pid)
        if hit is not None:
            mmr_out[i] = hit[1]
            obs_out[i] = True
    return mmr_out, obs_out


@dataclass
class PlayerState:
    """Per-player state at a timeline snapshot (all strictly causal up to timestamp_ms)."""

    champion_id: int
    role: str = "TOP"
    level: int = 1
    xp: float = 0.0
    total_gold: float = 500.0
    current_gold: float = 500.0
    cs: float = 0.0
    kills: int = 0
    deaths: int = 0
    assists: int = 0
    x: float = 0.0
    y: float = 0.0
    hp: float = 600.0
    max_hp: float = 600.0
    last_death_age_ms: float = 1e9
    attack_damage: float = 60.0
    ability_power: float = 0.0
    armor: float = 35.0
    magic_resist: float = 32.0
    ability_haste: float = 0.0
    attack_speed: float = 100.0
    crit: float = 0.0
    armor_pen: float = 0.0
    armor_pen_pct: float = 0.0
    magic_pen: float = 0.0
    magic_pen_pct: float = 0.0
    lifesteal: float = 0.0
    omnivamp: float = 0.0
    movement_speed: float = 335.0
    power: float = 300.0
    power_max: float = 300.0
    physical_dmg_to_champs: float = 0.0
    magic_dmg_to_champs: float = 0.0
    true_dmg_to_champs: float = 0.0
    wards_placed: int = 0
    control_wards_placed: int = 0
    wards_killed: int = 0
    items: list[int] = field(default_factory=list)
    item_combat_score: float = 0.0

    @property
    def itemized_gold(self) -> float:
        return max(0.0, float(self.total_gold) - float(self.current_gold))


@dataclass
class TeamObjectives:
    """Cumulative and active objective / structure state for one team."""

    dragons: int = 0
    soul: int = 0  # 1 if team holds dragon soul
    elder_active: float = 0.0  # remaining fraction in [0, 1]
    baron_buff_frac: float = 0.0  # remaining fraction in [0, 1]
    voidgrubs: int = 0
    heralds: int = 0
    atakhan: int = 0
    plates: int = 0
    outer_turrets: int = 0
    inner_turrets: int = 0
    base_turrets: int = 0
    nexus_turrets: int = 0
    # Per-lane enemy inhibitors currently down (top, mid, bot) as 0/1 flags.
    inhibs_down_lanes: tuple[int, int, int] = (0, 0, 0)

    @property
    def inhibs_down(self) -> int:
        return int(sum(self.inhibs_down_lanes))


@dataclass
class TimelineState:
    """Full causal match snapshot at a given minute/timestamp."""

    minute: float
    timestamp_ms: int
    blue_players: list[PlayerState]
    red_players: list[PlayerState]
    blue_objectives: TeamObjectives = field(default_factory=TeamObjectives)
    red_objectives: TeamObjectives = field(default_factory=TeamObjectives)
    # Optional pre-game player history shaped (10, H) and boolean observed mask shaped (10,).
    player_history: np.ndarray | None = None
    history_observed: np.ndarray | None = None
    # Optional strictly causal pre-game lobby MMR shaped (10,) and observed mask shaped (10,).
    lobby_mmr: np.ndarray | None = None
    lobby_observed: np.ndarray | None = None
    side: int = 1  # 1 = blue perspective, 0 = red perspective


def swap_timeline_state(state: TimelineState) -> TimelineState:
    """Exact side swap involution: blue <-> red, positions mirrored across SR anti-diagonal."""
    def _mirror_players(players: list[PlayerState]) -> list[PlayerState]:
        out: list[PlayerState] = []
        for p in players:
            cp = copy.deepcopy(p)
            cp.x, cp.y = _mirror_xy(p.x, p.y)
            out.append(cp)
        return out

    hist = None
    if state.player_history is not None:
        arr = np.asarray(state.player_history, dtype=np.float64)
        hist = np.concatenate([arr[5:], arr[:5]], axis=0)
    h_obs = None
    if state.history_observed is not None:
        arr = np.asarray(state.history_observed, dtype=bool)
        h_obs = np.concatenate([arr[5:], arr[:5]], axis=0)
    l_mmr = None
    if state.lobby_mmr is not None:
        arr = np.asarray(state.lobby_mmr, dtype=np.float64)
        l_mmr = np.concatenate([arr[5:], arr[:5]], axis=0)
    l_obs = None
    if state.lobby_observed is not None:
        arr = np.asarray(state.lobby_observed, dtype=bool)
        l_obs = np.concatenate([arr[5:], arr[:5]], axis=0)

    return TimelineState(
        minute=state.minute,
        timestamp_ms=state.timestamp_ms,
        blue_players=_mirror_players(state.red_players),
        red_players=_mirror_players(state.blue_players),
        blue_objectives=copy.deepcopy(state.red_objectives),
        red_objectives=copy.deepcopy(state.blue_objectives),
        player_history=hist,
        history_observed=h_obs,
        lobby_mmr=l_mmr,
        lobby_observed=l_obs,
        side=0 if state.side == 1 else 1,
    )


@dataclass
class WinProbEstimate:
    """Structured output for any of the three strictly separate win-probability modes."""

    mode: str
    blue_win_prob: float
    red_win_prob: float
    logit: float
    inferred_roles: tuple[int, ...] | None = None
    role_entropy: tuple[float, float] | None = None
    missing_histories: list[int] = field(default_factory=list)
    history_coverage: float = 0.0
    lobby_rank_coverage: float = 0.0
    minute: float | None = None
    components: dict[str, float] = field(default_factory=dict)


@dataclass
class ScalingPoint:
    minute_bucket: int
    stratum: str
    win_rate: float
    raw_win_rate: float
    se: float
    n: int
    shrinkage_weight: float


@dataclass
class ChampionScalingCurve:
    champion_id: int
    role: str
    strata: dict[str, list[ScalingPoint]]
    scaling_slope: float  # late minus early win rate on the "even" stratum
    peak_minute: int
    total_observations: int


def _fit_ridge_logistic(
    X: np.ndarray,
    y: np.ndarray,
    l2: float = 1.0,
    max_iter: int = 35,
    sample_weight: np.ndarray | None = None,
) -> np.ndarray:
    """Pure-NumPy Newton-IRLS L2-regularized logistic regression (no intercept bias for antisymmetry)."""
    X = np.asarray(X, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    n, d = X.shape
    w = np.zeros(d, dtype=np.float64)
    weights = 1.0 if sample_weight is None else sample_weight / np.mean(sample_weight)
    reg = float(l2) * np.eye(d, dtype=np.float64)
    for _ in range(max_iter):
        z = np.clip(X @ w, -30.0, 30.0)
        p = 1.0 / (1.0 + np.exp(-z))
        grad = X.T @ (weights * (p - y)) + float(l2) * w
        curv = weights * np.maximum(p * (1.0 - p), 1e-6)
        hess = (X.T * curv) @ X + reg
        try:
            step = np.linalg.solve(hess, grad)
        except np.linalg.LinAlgError:
            step = np.linalg.lstsq(hess, grad, rcond=None)[0]
        w_new = w - step
        if float(np.max(np.abs(step))) < 1e-7:
            w = w_new
            break
        w = w_new
    return w


class CoachWorldModel:
    """Unified, strictly causal, antisymmetric Coach World Model across all 3 win-probability modes."""

    TIMELINE_FEATURE_NAMES: tuple[str, ...] = (
        "gold_diff_k",
        "gold_diff_share",
        "itemized_gold_diff_k",
        "role_weighted_gold_diff_k",
        "xp_diff_k",
        "level_diff",
        "cs_diff_100",
        "kda_kill_diff",
        "alive_diff",
        "hp_weighted_alive_diff",
        "living_force_diff",
        "enemy_base_pressure_diff",
        "death_timer_gold_diff",
        "pit_presence_diff",
        "dragons_diff",
        "soul_diff",
        "elder_diff",
        "baron_buff_diff",
        "voidgrubs_diff",
        "heralds_diff",
        "atakhan_diff",
        "plates_diff",
        "outer_turrets_diff",
        "inner_turrets_diff",
        "base_turrets_diff",
        "nexus_turrets_diff",
        "inhibs_down_diff",
        "damage_output_diff_k",
        "damage_diversity_diff",
        "armor_mr_effective_diff",
        "pen_vamp_diff",
        "mobility_diff",
        "vision_control_diff",
        "item_combat_diff",
        "pregame_champ_prior_decayed",
        "pregame_history_prior_decayed",
    )

    def __init__(
        self,
        role_prior: RolePrior | None = None,
        champion_strength: dict[tuple[int, str], float] | None = None,
        champion_scaling_slope: dict[int, float] | None = None,
        champion_gold_multiplier: dict[int, float] | None = None,
        synergy_weights: dict[tuple[int, int], float] | None = None,
        matchup_weights: dict[tuple[int, int], float] | None = None,
        history_mean: np.ndarray | None = None,
        history_std: np.ndarray | None = None,
        history_weights: np.ndarray | None = None,
        mmr_mean: float = 2000.0,
        mmr_std: float = 400.0,
        mmr_weight: float = 0.22,
        timeline_weights: np.ndarray | None = None,
        kalman_tracker: PlayerKalmanTracker | None = None,
    ) -> None:
        self.role_prior = role_prior or RolePrior()
        self.champion_strength: dict[tuple[int, str], float] = dict(champion_strength or {})
        self.champion_scaling_slope: dict[int, float] = dict(champion_scaling_slope or {})
        self.champion_gold_multiplier: dict[int, float] = dict(champion_gold_multiplier or {})
        self.synergy_weights: dict[tuple[int, int], float] = dict(synergy_weights or {})
        self.matchup_weights: dict[tuple[int, int], float] = dict(matchup_weights or {})
        self.history_mean = np.asarray(history_mean, dtype=np.float64) if history_mean is not None else None
        self.history_std = np.asarray(history_std, dtype=np.float64) if history_std is not None else None
        self.history_weights = np.asarray(history_weights, dtype=np.float64) if history_weights is not None else None
        self.mmr_mean = float(mmr_mean)
        self.mmr_std = max(float(mmr_std), 1.0)
        self.mmr_weight = float(mmr_weight)
        self.kalman_tracker = kalman_tracker or PlayerKalmanTracker()
        self.timeline_weights = (
            np.asarray(timeline_weights, dtype=np.float64)
            if timeline_weights is not None
            else self._default_timeline_weights()
        )
        if len(self.timeline_weights) != len(self.TIMELINE_FEATURE_NAMES):
            raise ValueError(
                f"Expected {len(self.TIMELINE_FEATURE_NAMES)} timeline weights, got {len(self.timeline_weights)}"
            )

    @classmethod
    def _default_timeline_weights(cls) -> np.ndarray:
        """Domain-calibrated, strictly positive-oriented weights for antisymmetric blue-minus-red features."""
        weights = {
            "gold_diff_k": 0.24,
            "gold_diff_share": 3.40,
            "itemized_gold_diff_k": 0.14,
            "role_weighted_gold_diff_k": 0.12,
            "xp_diff_k": 0.08,
            "level_diff": 0.12,
            "cs_diff_100": 0.10,
            "kda_kill_diff": 0.05,
            "alive_diff": 0.16,
            "hp_weighted_alive_diff": 0.14,
            "living_force_diff": 0.22,
            "enemy_base_pressure_diff": 0.35,
            "death_timer_gold_diff": -0.20,  # more enemy death timer gold = good, more blue = bad
            "pit_presence_diff": 0.04,
            "dragons_diff": 0.18,
            "soul_diff": 0.95,
            "elder_diff": 1.45,
            "baron_buff_diff": 0.90,
            "voidgrubs_diff": 0.07,
            "heralds_diff": 0.12,
            "atakhan_diff": 0.42,
            "plates_diff": 0.04,
            "outer_turrets_diff": 0.18,
            "inner_turrets_diff": 0.28,
            "base_turrets_diff": 0.45,
            "nexus_turrets_diff": 0.75,
            "inhibs_down_diff": 0.70,
            "damage_output_diff_k": 0.03,
            "damage_diversity_diff": 0.15,
            "armor_mr_effective_diff": 0.12,
            "pen_vamp_diff": 0.08,
            "mobility_diff": 0.06,
            "vision_control_diff": 0.06,
            "item_combat_diff": 0.12,
            "pregame_champ_prior_decayed": 0.85,
            "pregame_history_prior_decayed": 0.85,
        }
        return np.array([weights[name] for name in cls.TIMELINE_FEATURE_NAMES], dtype=np.float64)

    # ------------------------------------------------------------------
    # Mode 1: 10-champions-only win probability
    # ------------------------------------------------------------------
    def _champions_logit(self, blue_champs: Sequence[int], red_champs: Sequence[int], minute: float = 15.0) -> float:
        """Strictly side-antisymmetric champion-only logit (zero player history)."""
        logit = 0.0
        time_scale = (float(minute) - 20.0) / 15.0
        for r_idx, role in enumerate(ROLES):
            cb = int(blue_champs[r_idx])
            cr = int(red_champs[r_idx])
            if cb > 0:
                logit += self.champion_strength.get((cb, role), 0.0)
                logit += self.champion_scaling_slope.get(cb, 0.0) * time_scale
            if cr > 0:
                logit -= self.champion_strength.get((cr, role), 0.0)
                logit -= self.champion_scaling_slope.get(cr, 0.0) * time_scale

        # Ally synergies (10 pairs per team, Blue minus Red).
        for i in range(5):
            for j in range(i + 1, 5):
                b1, b2 = int(blue_champs[i]), int(blue_champs[j])
                if b1 > 0 and b2 > 0:
                    key = (min(b1, b2), max(b1, b2))
                    logit += self.synergy_weights.get(key, 0.0)
                r1, r2 = int(red_champs[i]), int(red_champs[j])
                if r1 > 0 and r2 > 0:
                    key = (min(r1, r2), max(r1, r2))
                    logit -= self.synergy_weights.get(key, 0.0)

        # All 25 enemy matchups (5 same-role + 20 cross-role), strictly skew-symmetric.
        for b in blue_champs:
            bi = int(b)
            if bi <= 0:
                continue
            for r in red_champs:
                ri = int(r)
                if ri <= 0:
                    continue
                logit += self.matchup_weights.get((bi, ri), 0.0) - self.matchup_weights.get((ri, bi), 0.0)
        return float(logit)

    def predict_champions_only(
        self,
        champs10: Sequence[int],
        *,
        infer_roles: bool = False,
    ) -> WinProbEstimate:
        """Mode 1: Win probability from the 10 champions alone (strictly zero history)."""
        arr = np.asarray(champs10, dtype=np.int64)
        if arr.shape != (10,):
            raise ValueError("Expected 10 champion IDs (5 blue, 5 red)")
        entropy: tuple[float, float] | None = None
        if infer_roles:
            assigned, entropy = self.role_prior.assign_draft(arr)
        else:
            assigned = arr
        # Explicit antisymmetrization: 0.5 * (f(B, R) - f(R, B)).
        z_fwd = self._champions_logit(assigned[:5], assigned[5:])
        z_rev = self._champions_logit(assigned[5:], assigned[:5])
        z = 0.5 * (z_fwd - z_rev)
        p_blue = float(_sigmoid(z))
        return WinProbEstimate(
            mode="champions_only",
            blue_win_prob=p_blue,
            red_win_prob=1.0 - p_blue,
            logit=z,
            inferred_roles=tuple(int(c) for c in assigned.tolist()),
            role_entropy=entropy,
            missing_histories=list(range(10)),
            history_coverage=0.0,
            lobby_rank_coverage=0.0,
            components={"champions_logit": z},
        )

    # ------------------------------------------------------------------
    # Mode 2: 10 champions + partial/full player history + causal lobby ranks
    # ------------------------------------------------------------------
    def _history_and_rank_logit(
        self,
        player_history: np.ndarray | None,
        history_observed: np.ndarray | None,
        lobby_mmr: np.ndarray | None,
        lobby_observed: np.ndarray | None,
    ) -> tuple[float, list[int], float, float]:
        """Compute strictly side-antisymmetric history + lobby-rank logit without missing-slot bias."""
        logit = 0.0
        missing_histories = list(range(10))
        hist_cov = 0.0
        if player_history is not None:
            raw = np.asarray(player_history, dtype=np.float64)
            if raw.ndim != 2 or raw.shape[0] != 10:
                raise ValueError("player_history must have shape (10, H)")
            if history_observed is None:
                obs = np.any(np.isfinite(raw) & (raw != 0.0), axis=1)
            else:
                obs = np.asarray(history_observed, dtype=bool)
                if obs.shape != (10,):
                    raise ValueError("history_observed must have shape (10,)")
            missing_histories = [i for i in range(10) if not obs[i]]
            hist_cov = float(obs.mean())
            mu = self.history_mean if self.history_mean is not None else np.zeros(raw.shape[1], dtype=np.float64)
            sd = self.history_std if self.history_std is not None else np.ones(raw.shape[1], dtype=np.float64)
            # Zero out unobserved players AFTER standardization (from causal_roles.py).
            masked = mask_unobserved_residuals(raw, obs, mu, sd, clip=5.0)
            w = self.history_weights if self.history_weights is not None else np.full(raw.shape[1], 0.06, dtype=np.float64)
            contrast = masked[:5].sum(axis=0) - masked[5:].sum(axis=0)
            logit += float(np.dot(contrast, w))

        rank_cov = 0.0
        if lobby_mmr is not None:
            mmr = np.asarray(lobby_mmr, dtype=np.float64)
            if mmr.shape != (10,):
                raise ValueError("lobby_mmr must have shape (10,)")
            obs_r = np.asarray(lobby_observed, dtype=bool) if lobby_observed is not None else (mmr > 0.0)
            rank_cov = float(obs_r.mean())
            standardized_mmr = mask_unobserved_residuals(
                mmr[:, None],
                obs_r,
                np.array([self.mmr_mean]),
                np.array([self.mmr_std]),
                clip=4.0,
            )[:, 0]
            logit += self.mmr_weight * float(standardized_mmr[:5].sum() - standardized_mmr[5:].sum()) / 5.0

        return float(logit), missing_histories, hist_cov, rank_cov

    def predict_with_history(
        self,
        champs10: Sequence[int],
        player_history: np.ndarray | None = None,
        history_observed: np.ndarray | None = None,
        *,
        lobby_rank_records: Sequence[dict[str, Any]] | None = None,
        puuids: Sequence[str] | None = None,
        game_creation_ms: int | None = None,
        lobby_mmr: np.ndarray | None = None,
        lobby_observed: np.ndarray | None = None,
        infer_roles: bool = False,
    ) -> WinProbEstimate:
        """Mode 2: Pre-game win probability adding strictly causal player history and lobby ranks."""
        champ_est = self.predict_champions_only(champs10, infer_roles=infer_roles)
        if lobby_rank_records is not None and puuids is not None and game_creation_ms is not None:
            lobby_mmr, lobby_observed = extract_causal_lobby_ranks(lobby_rank_records, puuids, game_creation_ms)
        hist_logit, missing, hist_cov, rank_cov = self._history_and_rank_logit(
            player_history, history_observed, lobby_mmr, lobby_observed
        )
        # Include Kalman tracker contrast if PUUIDs are tracked.
        kalman_logit = 0.0
        if puuids is not None and len(puuids) == 10:
            kalman_logit = 0.15 * self.kalman_tracker.predict_diff(list(puuids[:5]), list(puuids[5:]))
        z = champ_est.logit + hist_logit + kalman_logit
        p_blue = float(_sigmoid(z))
        return WinProbEstimate(
            mode="champions_and_history",
            blue_win_prob=p_blue,
            red_win_prob=1.0 - p_blue,
            logit=z,
            inferred_roles=champ_est.inferred_roles,
            role_entropy=champ_est.role_entropy,
            missing_histories=missing,
            history_coverage=hist_cov,
            lobby_rank_coverage=rank_cov,
            components={
                "champions_logit": champ_est.logit,
                "history_and_rank_logit": hist_logit,
                "kalman_logit": kalman_logit,
            },
        )

    # ------------------------------------------------------------------
    # Mode 3: Minute-by-minute & event-level timeline win probability
    # ------------------------------------------------------------------
    def extract_timeline_features(self, state: TimelineState) -> np.ndarray:
        """Extract 36 strictly causal, side-antisymmetric timeline features from `state`."""
        if len(state.blue_players) != 5 or len(state.red_players) != 5:
            raise ValueError("TimelineState requires exactly 5 blue and 5 red players")
        bp, rp = state.blue_players, state.red_players
        bo, ro = state.blue_objectives, state.red_objectives

        # Prepare (1, 2, 5) arrays for live_features.py!
        def _side_arr(fn) -> np.ndarray:
            return np.array([[[fn(p) for p in bp], [fn(p) for p in rp]]], dtype=np.float32)

        x = _side_arr(lambda p: p.x)
        y = _side_arr(lambda p: p.y)
        gold = _side_arr(lambda p: p.total_gold)
        hp = _side_arr(lambda p: p.hp)
        max_hp = _side_arr(lambda p: max(p.max_hp, 1.0))
        lvl = _side_arr(lambda p: p.level)
        death_age = _side_arr(lambda p: p.last_death_age_ms)
        minute_arr = np.array([max(state.minute, 1.0)], dtype=np.float32)

        rem_timer_s, is_dead = remaining_death_timer_seconds(lvl, minute_arr, death_age, hp)
        pressure = living_force_pressure(x, y, gold, hp, max_hp, rem_timer_s, is_dead)[0]  # (2, 14)
        p_diff = pressure[0] - pressure[1]  # blue minus red across 14 live pressure channels

        # Economy & role-weighted gold (accounting for champion gold multiplier + alive discount).
        b_gold = sum(p.total_gold for p in bp)
        r_gold = sum(p.total_gold for p in rp)
        gold_diff = b_gold - r_gold
        gold_sum = max(b_gold + r_gold, 1.0)

        item_gold_diff = sum(p.itemized_gold for p in bp) - sum(p.itemized_gold for p in rp)

        def _role_weighted_gold(players: list[PlayerState], dead_flags: np.ndarray) -> float:
            total = 0.0
            for idx, p in enumerate(players):
                role_idx = ROLES.index(p.role) if p.role in ROLES else idx
                champ_mult = self.champion_gold_multiplier.get(p.champion_id, 1.0)
                alive_factor = 0.72 if bool(dead_flags[idx]) else 1.0
                total += p.total_gold * float(DEFAULT_ROLE_GOLD_WEIGHTS[role_idx]) * champ_mult * alive_factor
            return total

        rw_gold_diff = _role_weighted_gold(bp, is_dead[0, 0]) - _role_weighted_gold(rp, is_dead[0, 1])

        xp_diff = sum(p.xp for p in bp) - sum(p.xp for p in rp)
        level_diff = sum(p.level for p in bp) - sum(p.level for p in rp)
        cs_diff = sum(p.cs for p in bp) - sum(p.cs for p in rp)
        kill_diff = sum(p.kills for p in bp) - sum(p.kills for p in rp)

        # Rich combat & damage-split alignment.
        def _team_damage_profile(players: list[PlayerState]) -> tuple[float, float, float, float]:
            phys = sum(p.physical_dmg_to_champs for p in players)
            mag = sum(p.magic_dmg_to_champs for p in players)
            true_d = sum(p.true_dmg_to_champs for p in players)
            tot = phys + mag + true_d
            if tot <= 1.0:
                return 0.0, 0.5, 0.5, 0.0
            return tot, phys / tot, mag / tot, true_d / tot

        b_dmg_tot, b_phys_s, b_mag_s, b_true_s = _team_damage_profile(bp)
        r_dmg_tot, r_phys_s, r_mag_s, r_true_s = _team_damage_profile(rp)

        # Entropy of damage split (balanced phys/magic/true damage is harder to itemize against).
        def _entropy(shares: tuple[float, float, float]) -> float:
            return -sum(s * math.log(max(s, 1e-9)) for s in shares if s > 0.0)

        dmg_div_diff = _entropy((b_phys_s, b_mag_s, b_true_s)) - _entropy((r_phys_s, r_mag_s, r_true_s))

        # Effective resistance matched against the OPPONENT's actual damage split!
        b_armor = float(np.mean([p.armor for p in bp]))
        b_mr = float(np.mean([p.magic_resist for p in bp]))
        r_armor = float(np.mean([p.armor for p in rp]))
        r_mr = float(np.mean([p.magic_resist for p in rp]))
        b_eff_res = (b_armor * r_phys_s + b_mr * r_mag_s) / 100.0
        r_eff_res = (r_armor * b_phys_s + r_mr * b_mag_s) / 100.0
        eff_res_diff = b_eff_res - r_eff_res

        def _pen_vamp(players: list[PlayerState]) -> float:
            return sum(
                p.armor_pen / 50.0
                + p.armor_pen_pct / 100.0
                + p.magic_pen / 50.0
                + p.magic_pen_pct / 100.0
                + (p.lifesteal + p.omnivamp) / 40.0
                + p.crit / 100.0
                for p in players
            )

        pen_vamp_diff = _pen_vamp(bp) - _pen_vamp(rp)
        mobility_diff = (sum(p.movement_speed for p in bp) - sum(p.movement_speed for p in rp)) / 100.0
        vision_diff = sum(p.control_wards_placed * 1.5 + p.wards_killed + p.wards_placed * 0.4 for p in bp) - sum(
            p.control_wards_placed * 1.5 + p.wards_killed + p.wards_placed * 0.4 for p in rp
        )
        item_combat_diff = sum(p.item_combat_score for p in bp) - sum(p.item_combat_score for p in rp)

        # Pre-game priors decay smoothly as in-game state accumulates.
        decay = math.exp(-max(0.0, state.minute) / 22.0)
        b_champs = [p.champion_id for p in bp]
        r_champs = [p.champion_id for p in rp]
        champ_prior = self._champions_logit(b_champs, r_champs, minute=state.minute)
        hist_prior, _, _, _ = self._history_and_rank_logit(
            state.player_history, state.history_observed, state.lobby_mmr, state.lobby_observed
        )

        # Map live_features channels:
        # 0: live count, 1: live*hp_frac, 2: living force, 6: death timer*gold_share/30,
        # 10: exponential enemy base pressure, 12+13: baron+dragon pit presence.
        return np.array(
            [
                gold_diff / 1000.0,
                gold_diff / gold_sum,
                item_gold_diff / 1000.0,
                rw_gold_diff / 1000.0,
                xp_diff / 1000.0,
                float(level_diff),
                cs_diff / 100.0,
                float(kill_diff),
                float(p_diff[0]),
                float(p_diff[1]),
                float(p_diff[2]),
                float(p_diff[10]),
                float(p_diff[6]),
                float(p_diff[12] + p_diff[13]),
                float(bo.dragons - ro.dragons),
                float(bo.soul - ro.soul),
                float(bo.elder_active - ro.elder_active),
                float(bo.baron_buff_frac - ro.baron_buff_frac),
                float(bo.voidgrubs - ro.voidgrubs),
                float(bo.heralds - ro.heralds),
                float(bo.atakhan - ro.atakhan),
                float(bo.plates - ro.plates),
                float(bo.outer_turrets - ro.outer_turrets),
                float(bo.inner_turrets - ro.inner_turrets),
                float(bo.base_turrets - ro.base_turrets),
                float(bo.nexus_turrets - ro.nexus_turrets),
                float(bo.inhibs_down - ro.inhibs_down),
                (b_dmg_tot - r_dmg_tot) / 1000.0,
                dmg_div_diff,
                eff_res_diff,
                pen_vamp_diff,
                mobility_diff,
                vision_diff / 5.0,
                item_combat_diff,
                champ_prior * decay,
                hist_prior * decay,
            ],
            dtype=np.float64,
        )

    def predict_timeline(self, state: TimelineState) -> WinProbEstimate:
        """Mode 3: Minute-by-minute / event-level win probability with exact V(S) + V(swap(S)) == 1."""
        feat_fwd = self.extract_timeline_features(state)
        feat_rev = self.extract_timeline_features(swap_timeline_state(state))
        # Exact antisymmetrization guarantees V(S) + V(swap(S)) == 1.0 to floating-point precision.
        z_fwd = float(np.dot(feat_fwd, self.timeline_weights))
        z_rev = float(np.dot(feat_rev, self.timeline_weights))
        z = 0.5 * (z_fwd - z_rev)
        p_blue = float(_sigmoid(z))
        missing = (
            [i for i in range(10) if not bool(state.history_observed[i])]
            if state.history_observed is not None
            else (list(range(10)) if state.player_history is None else [])
        )
        return WinProbEstimate(
            mode="timeline",
            blue_win_prob=p_blue,
            red_win_prob=1.0 - p_blue,
            logit=z,
            minute=float(state.minute),
            missing_histories=missing,
            history_coverage=float(1.0 - len(missing) / 10.0),
            lobby_rank_coverage=float(np.mean(state.lobby_observed)) if state.lobby_observed is not None else 0.0,
            components={
                name: float(0.5 * (feat_fwd[i] - feat_rev[i]) * self.timeline_weights[i])
                for i, name in enumerate(self.TIMELINE_FEATURE_NAMES)
                if abs(feat_fwd[i] - feat_rev[i]) > 1e-12
            },
        )

    def predict_timeline_series(self, states: Sequence[TimelineState]) -> list[WinProbEstimate]:
        """Score a chronological sequence of timeline states strictly causally."""
        return [self.predict_timeline(st) for st in states]

    def fit_timeline(
        self,
        states: Sequence[TimelineState],
        blue_wins: Sequence[int | float],
        *,
        l2: float = 2.0,
    ) -> dict[str, float]:
        """Fit timeline weights in pure NumPy on augmented (S, swap(S)) pairs for exact antisymmetry."""
        y = np.asarray(blue_wins, dtype=np.float64)
        if len(states) != len(y) or len(states) == 0:
            raise ValueError("states and blue_wins must be non-empty and have the same length")
        X_fwd = np.stack([self.extract_timeline_features(s) for s in states], axis=0)
        X_rev = np.stack([self.extract_timeline_features(swap_timeline_state(s)) for s in states], axis=0)
        X_aug = np.concatenate([X_fwd, X_rev], axis=0)
        y_aug = np.concatenate([y, 1.0 - y], axis=0)
        self.timeline_weights = _fit_ridge_logistic(X_aug, y_aug, l2=l2)
        probs = _sigmoid(X_fwd @ self.timeline_weights)
        eps = 1e-12
        ll = float(-np.mean(y * np.log(np.clip(probs, eps, 1.0 - eps)) + (1.0 - y) * np.log(np.clip(1.0 - probs, eps, 1.0 - eps))))
        brier = float(np.mean((probs - y) ** 2))
        return {"log_loss": ll, "brier": brier, "n": int(len(states))}

    # ------------------------------------------------------------------
    # Capability (b): Champion Scaling Curves across even / ahead / behind strata
    # ------------------------------------------------------------------
    @staticmethod
    def classify_gold_stratum(
        team_gold_diff: float,
        thresholds: tuple[float, float] = DEFAULT_STRATA_THRESHOLDS,
    ) -> str:
        lo, hi = thresholds
        if team_gold_diff < lo:
            return "behind"
        if team_gold_diff > hi:
            return "ahead"
        return "even"

    @classmethod
    def estimate_scaling_curves(
        cls,
        observations: Sequence[dict[str, Any]],
        *,
        minute_buckets: Sequence[int] = (10, 15, 20, 25, 30, 35),
        prior_strength: float = 25.0,
        thresholds: tuple[float, float] = DEFAULT_STRATA_THRESHOLDS,
    ) -> dict[tuple[int, str], ChampionScalingCurve]:
        """Compute Empirical Bayes smoothed champion scaling curves across even / ahead / behind strata.

        Each observation dict needs: `champion_id`, `role`, `minute`, `team_gold_diff`, `won` (0/1).
        """
        buckets = tuple(sorted(int(m) for m in minute_buckets))

        def _snap_minute(m: float) -> int:
            return min(buckets, key=lambda b: abs(b - m))

        # Global stratum-minute priors and champion-role overall priors.
        stratum_wins: dict[tuple[str, int], float] = defaultdict(float)
        stratum_n: dict[tuple[str, int], int] = defaultdict(int)
        champ_wins: dict[tuple[int, str], float] = defaultdict(float)
        champ_n: dict[tuple[int, str], int] = defaultdict(int)
        cell_wins: dict[tuple[int, str, str, int], float] = defaultdict(float)
        cell_n: dict[tuple[int, str, str, int], int] = defaultdict(int)

        for obs in observations:
            cid = int(obs["champion_id"])
            role = str(obs["role"])
            mb = _snap_minute(float(obs["minute"]))
            st = cls.classify_gold_stratum(float(obs["team_gold_diff"]), thresholds=thresholds)
            won = float(obs["won"])
            stratum_wins[(st, mb)] += won
            stratum_n[(st, mb)] += 1
            champ_wins[(cid, role)] += won
            champ_n[(cid, role)] += 1
            cell_wins[(cid, role, st, mb)] += won
            cell_n[(cid, role, st, mb)] += 1

        # Compute stratum baseline rates (default sensible priors if a stratum is empty).
        default_stratum_p = {"behind": 0.25, "even": 0.50, "ahead": 0.75}
        stratum_prior: dict[tuple[str, int], float] = {}
        for st in ("behind", "even", "ahead"):
            for mb in buckets:
                n_sm = stratum_n[(st, mb)]
                stratum_prior[(st, mb)] = (
                    (stratum_wins[(st, mb)] + 5.0 * default_stratum_p[st]) / (n_sm + 5.0)
                )

        kappa = max(float(prior_strength), 1.0)
        curves: dict[tuple[int, str], ChampionScalingCurve] = {}
        for (cid, role), total_n in sorted(champ_n.items()):
            champ_overall = (champ_wins[(cid, role)] + 10.0 * 0.5) / (total_n + 10.0)
            champ_offset_logit = _logit(champ_overall)  # 0.0 when champion is 50% overall
            strata_out: dict[str, list[ScalingPoint]] = {}
            for st in ("behind", "even", "ahead"):
                pts: list[ScalingPoint] = []
                for mb in buckets:
                    n = cell_n[(cid, role, st, mb)]
                    w = cell_wins[(cid, role, st, mb)]
                    # Hierarchical prior combines stratum baseline with shrunk champion strength.
                    prior_p = float(_sigmoid(_logit(stratum_prior[(st, mb)]) + 0.5 * champ_offset_logit))
                    post_p = (w + kappa * prior_p) / (n + kappa)
                    raw_p = (w / n) if n > 0 else prior_p
                    se = math.sqrt(max(post_p * (1.0 - post_p), 1e-6) / (n + kappa))
                    pts.append(
                        ScalingPoint(
                            minute_bucket=mb,
                            stratum=st,
                            win_rate=float(post_p),
                            raw_win_rate=float(raw_p),
                            se=float(se),
                            n=int(n),
                            shrinkage_weight=float(n / (n + kappa)),
                        )
                    )
                strata_out[st] = pts
            even_pts = strata_out["even"]
            slope = float(even_pts[-1].win_rate - even_pts[0].win_rate) if len(even_pts) >= 2 else 0.0
            peak = max(even_pts, key=lambda pt: pt.win_rate).minute_bucket
            curves[(cid, role)] = ChampionScalingCurve(
                champion_id=cid,
                role=role,
                strata=strata_out,
                scaling_slope=slope,
                peak_minute=int(peak),
                total_observations=int(total_n),
            )
        return curves

    # ------------------------------------------------------------------
    # Capability (c): Conditional Gold-Holder Value & State-Conditioned Objective Value
    # ------------------------------------------------------------------
    def gold_holder_values(
        self,
        state: TimelineState,
        *,
        delta_gold: float = 500.0,
    ) -> dict[str, list[dict[str, Any]]]:
        """Compute marginal dV / d_gold_r (per +1,000 gold) for all 10 slots holding board state fixed."""
        if delta_gold <= 0.0:
            raise ValueError("delta_gold must be positive")
        scale = 1000.0 / (2.0 * float(delta_gold))
        out: dict[str, list[dict[str, Any]]] = {"blue": [], "red": []}
        for side_name, team_sign in (("blue", 1.0), ("red", -1.0)):
            players = state.blue_players if side_name == "blue" else state.red_players
            for idx, p in enumerate(players):
                plus = copy.deepcopy(state)
                minus = copy.deepcopy(state)
                tp = plus.blue_players[idx] if side_name == "blue" else plus.red_players[idx]
                tm = minus.blue_players[idx] if side_name == "blue" else minus.red_players[idx]
                tp.total_gold += delta_gold
                tm.total_gold = max(0.0, tm.total_gold - delta_gold)
                est_plus = self.predict_timeline(plus)
                est_minus = self.predict_timeline(minus)
                dv_per_1k = team_sign * (est_plus.blue_win_prob - est_minus.blue_win_prob) * scale
                dl_per_1k = team_sign * (est_plus.logit - est_minus.logit) * scale
                out[side_name].append(
                    {
                        "slot": idx if side_name == "blue" else 5 + idx,
                        "role": p.role,
                        "champion_id": p.champion_id,
                        "dv_per_1000_gold": float(dv_per_1k),
                        "dv_pct_per_1000_gold": float(100.0 * dv_per_1k),
                        "d_logit_per_1000_gold": float(dl_per_1k),
                    }
                )
        return out

    def objective_values(self, state: TimelineState) -> dict[str, dict[str, float]]:
        """State-conditioned win-probability delta for taking each major objective for Blue and Red."""
        base_blue = self.predict_timeline(state).blue_win_prob
        objectives = (
            "dragon",
            "soul",
            "elder",
            "voidgrub",
            "herald",
            "baron",
            "atakhan",
            "outer_turret",
            "inner_turret",
            "inhibitor",
        )
        result: dict[str, dict[str, float]] = {"blue": {}, "red": {}}

        def _apply_objective(st: TimelineState, side: str, kind: str) -> TimelineState:
            nxt = copy.deepcopy(st)
            obj = nxt.blue_objectives if side == "blue" else nxt.red_objectives
            players = nxt.blue_players if side == "blue" else nxt.red_players
            if kind == "dragon":
                obj.dragons += 1
                if obj.dragons >= 4:
                    obj.soul = 1
            elif kind == "soul":
                obj.dragons = max(obj.dragons, 4)
                obj.soul = 1
            elif kind == "elder":
                obj.elder_active = 1.0
            elif kind == "voidgrub":
                obj.voidgrubs += 1
            elif kind == "herald":
                obj.heralds += 1
            elif kind == "baron":
                # Baron buff value scales with how many players are alive to carry the buff!
                alive_share = sum(1 for p in players if p.hp > 0 and p.last_death_age_ms > 60_000) / 5.0
                obj.baron_buff_frac = max(0.2, alive_share)
                for p in players:
                    p.total_gold += 300.0
            elif kind == "atakhan":
                obj.atakhan += 1
            elif kind == "outer_turret":
                obj.outer_turrets += 1
                for p in players:
                    p.total_gold += 150.0
            elif kind == "inner_turret":
                obj.inner_turrets += 1
                for p in players:
                    p.total_gold += 175.0
            elif kind == "inhibitor":
                lanes = list(obj.inhibs_down_lanes)
                for i in range(3):
                    if lanes[i] == 0:
                        lanes[i] = 1
                        break
                obj.inhibs_down_lanes = (lanes[0], lanes[1], lanes[2])
            return nxt

        for kind in objectives:
            after_b = self.predict_timeline(_apply_objective(state, "blue", kind)).blue_win_prob
            after_r = self.predict_timeline(_apply_objective(state, "red", kind)).red_win_prob
            result["blue"][kind] = float(after_b - base_blue)
            result["red"][kind] = float(after_r - (1.0 - base_blue))
        return result

    # ------------------------------------------------------------------
    # Capability (d): Counterfactual Match Simulation (explicitly flagged isSimulation: True)
    # ------------------------------------------------------------------
    def simulate_counterfactual(
        self,
        states: Sequence[TimelineState],
        *,
        slot: int,
        at_minute: float = 0.0,
        new_champion_id: int | None = None,
        old_item_id: int | None = None,
        new_item_id: int | None = None,
        item_combat_delta: float = 0.0,
        gold_delta: float = 0.0,
        stat_deltas: dict[str, float] | None = None,
    ) -> dict[str, Any]:
        """Simulate swapping a champion or item from `at_minute` onward; explicitly flagged `isSimulation: True`."""
        if not 0 <= slot < 10:
            raise ValueError("slot must be in 0..9")
        if new_champion_id is None and new_item_id is None and item_combat_delta == 0.0 and not stat_deltas:
            raise ValueError("Specify a champion swap, item swap, or stat delta for counterfactual simulation")

        observed_curve: list[dict[str, float]] = []
        simulated_curve: list[dict[str, float]] = []
        deltas: list[float] = []
        side_is_blue = slot < 5
        local_idx = slot if side_is_blue else slot - 5

        for st in states:
            obs_est = self.predict_timeline(st)
            observed_curve.append({"minute": float(st.minute), "blue_win_prob": obs_est.blue_win_prob})
            if st.minute < at_minute:
                sim_prob = obs_est.blue_win_prob
            else:
                sim_state = copy.deepcopy(st)
                player = sim_state.blue_players[local_idx] if side_is_blue else sim_state.red_players[local_idx]
                if new_champion_id is not None:
                    player.champion_id = int(new_champion_id)
                if new_item_id is not None:
                    if old_item_id is not None and old_item_id in player.items:
                        idx = player.items.index(old_item_id)
                        player.items[idx] = int(new_item_id)
                    else:
                        player.items.append(int(new_item_id))
                player.item_combat_score += float(item_combat_delta)
                player.total_gold = max(0.0, player.total_gold + float(gold_delta))
                for attr, delta in (stat_deltas or {}).items():
                    if hasattr(player, attr):
                        setattr(player, attr, float(getattr(player, attr)) + float(delta))
                sim_prob = self.predict_timeline(sim_state).blue_win_prob
            simulated_curve.append({"minute": float(st.minute), "blue_win_prob": sim_prob})
            deltas.append(float(sim_prob - obs_est.blue_win_prob))

        max_idx = int(np.argmax(np.abs(deltas))) if deltas else 0
        return {
            "isSimulation": True,
            "intervention": {
                "slot": int(slot),
                "at_minute": float(at_minute),
                "new_champion_id": new_champion_id,
                "old_item_id": old_item_id,
                "new_item_id": new_item_id,
                "item_combat_delta": float(item_combat_delta),
                "gold_delta": float(gold_delta),
            },
            "observed_curve": observed_curve,
            "simulated_curve": simulated_curve,
            "delta_curve": deltas,
            "max_abs_delta": float(abs(deltas[max_idx])) if deltas else 0.0,
            "max_swing_minute": float(states[max_idx].minute) if states else 0.0,
            "caveat": "Counterfactual simulation holding subsequent events fixed; observational model estimate.",
        }
