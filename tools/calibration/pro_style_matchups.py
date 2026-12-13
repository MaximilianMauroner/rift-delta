"""Opponent-Adjusted Latent Style Factors & Skew-Symmetric Style-Matchup Upset Engine.

Computes 5 strictly causal, opponent-and-patch-adjusted latent team playstyle axes
from the 165-column Oracle's Elixir lake:
  0. Early Tempo
  1. Objective Priority
  2. Teamfight Aggression
  3. Scaling/Late Conversion
  4. Side-Lane/Map Pressure

Fits an L2-regularized skew-symmetric bilinear style-interaction residual:
    delta_style(A, B) = s_A^T M s_B,   with M^T = -M
strictly on top of the P1 pregame logit so exact team-swap antisymmetry holds
(delta_style(B, A) == -delta_style(A, B) to machine precision).

Detects genuine pre-match upset threats with plain-language style mismatch drivers.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Sequence

import numpy as np

from pro_dominance import logit, sigmoid
from pro_lake import GameRecord, ProLake, compute_game_xwin
from pro_state_space import ProStateSpaceEngine, StateSpaceConfig

STYLE_AXES: tuple[str, ...] = (
    "Early Tempo",
    "Objective Priority",
    "Teamfight Aggression",
    "Scaling/Late Conversion",
    "Side-Lane/Map Pressure",
)

N_AXES = len(STYLE_AXES)
# Upper-triangular index pairs (i, j) with i < j for the 5x5 skew-symmetric matrix M (10 params).
_SKEW_PAIRS: tuple[tuple[int, int], ...] = tuple(
    (i, j) for i in range(N_AXES) for j in range(i + 1, N_AXES)
)


@dataclass(slots=True)
class StyleConfig:
    ewma_alpha: float = 0.14
    prior_shrink_games: float = 6.0
    patch_prior_games: float = 25.0
    reg_bilinear: float = 120.0
    clip_axis: float = 3.0


@dataclass(slots=True)
class StyleDriver:
    axis_a: str
    axis_b: str
    team_a_axis_val: float
    team_b_axis_val: float
    logit_contribution: float
    description: str


@dataclass(slots=True)
class StyleMatchupReport:
    team_a: str
    team_b: str
    pregame_prob_a: float
    style_adjusted_prob_a: float
    style_logit_a: float
    style_wp_shift_a: float
    team_a_style: dict[str, float]
    team_b_style: dict[str, float]
    underdog: str
    underdog_upset_shift: float
    upset_threat_level: str
    drivers: list[StyleDriver]


def _safe_diff(a: float, b: float) -> float:
    return (a - b) if (math.isfinite(a) and math.isfinite(b)) else math.nan


def _safe_avg(a: float, b: float) -> float:
    if math.isfinite(a) and math.isfinite(b):
        return 0.5 * (a + b)
    if math.isfinite(a):
        return a
    if math.isfinite(b):
        return b
    return math.nan


def _raw_side_style_signals(game: GameRecord) -> tuple[np.ndarray, np.ndarray]:
    """Extract raw per-side 5-axis style observables from 165-col telemetry (blue, red).

    Signals are explicitly residualized against overall game outcome/xWin where
    appropriate so they capture *style* (how a team wins/plays) rather than raw *strength*.
    """
    b = game.blue_stats
    r = game.red_stats
    dur_min = game.game_length_s / 60.0 if (math.isfinite(game.game_length_s) and game.game_length_s > 60.0) else 32.0
    xw_b = compute_game_xwin(game)
    centered_xw_b = 2.0 * xw_b - 1.0  # in (-1, 1)

    blue_raw = np.full(N_AXES, np.nan, dtype=np.float64)
    red_raw = np.full(N_AXES, np.nan, dtype=np.float64)

    # Axis 0: Early Tempo (early @10/@15 gold/xp lead relative to overall game dominance,
    # first blood, turret plates, early herald/grubs, fast pace).
    gd10 = b.traj[10].gold_diff if 10 in b.traj else math.nan
    gd15 = b.traj[15].gold_diff if 15 in b.traj else math.nan
    xd15 = b.traj[15].xp_diff if 15 in b.traj else math.nan
    early_terms: list[float] = []
    if math.isfinite(gd10):
        early_terms.append(math.tanh(gd10 / 2000.0))
    if math.isfinite(gd15):
        early_terms.append(math.tanh(gd15 / 3200.0))
    if math.isfinite(xd15):
        early_terms.append(0.6 * math.tanh(xd15 / 2600.0))
    fb = _safe_diff(b.first_blood, r.first_blood)
    if math.isfinite(fb):
        early_terms.append(0.45 * fb)
    plates = _safe_diff(b.turret_plates, r.turret_plates)
    if math.isfinite(plates):
        early_terms.append(0.55 * math.tanh(plates / 4.0))
    if early_terms:
        # Subtract 0.65 * overall xWin so Early Tempo isolates early-game tilt vs late-game tilt!
        tempo_diff = float(np.mean(early_terms)) - 0.65 * centered_xw_b
        # Also include game pace (shorter games tilt positive for fast tempo)
        pace_fast = math.tanh((31.5 - dur_min) / 6.0)
        blue_raw[0] = tempo_diff + 0.25 * pace_fast
        red_raw[0] = -tempo_diff + 0.25 * pace_fast

    # Axis 1: Objective Priority (drakes, grubs, heralds, barons, atakhans relative to gold lead).
    obj_terms: list[float] = []
    for bv, rv, sc, wt in (
        (b.first_dragon, r.first_dragon, 1.0, 0.55),
        (b.elemental_drakes, r.elemental_drakes, 2.0, 0.80),
        (b.void_grubs, r.void_grubs, 3.0, 0.65),
        (b.heralds, r.heralds, 1.0, 0.50),
        (b.barons, r.barons, 1.0, 0.55),
        (b.atakhans, r.atakhans, 1.0, 0.40),
    ):
        d = _safe_diff(bv, rv)
        if math.isfinite(d):
            obj_terms.append(wt * math.tanh(d / sc))
    if obj_terms:
        obj_diff = float(np.mean(obj_terms)) - 0.55 * centered_xw_b
        blue_raw[1] = obj_diff
        red_raw[1] = -obj_diff

    # Axis 2: Teamfight Aggression (CKPM, team KPM, DPM, skirmish/kill density - mostly symmetric pace + side aggression).
    ckpm = _safe_avg(b.ckpm, r.ckpm)
    b_kpm = b.team_kpm if math.isfinite(b.team_kpm) else (b.kills / dur_min if math.isfinite(b.kills) else math.nan)
    r_kpm = r.team_kpm if math.isfinite(r.team_kpm) else (r.kills / dur_min if math.isfinite(r.kills) else math.nan)
    b_agg_parts: list[float] = []
    r_agg_parts: list[float] = []
    if math.isfinite(ckpm):
        # Center around typical pro CKPM ~ 0.78
        c_z = math.tanh((ckpm - 0.78) / 0.30)
        b_agg_parts.append(0.70 * c_z)
        r_agg_parts.append(0.70 * c_z)
    if math.isfinite(b_kpm) and math.isfinite(r_kpm):
        b_agg_parts.append(0.45 * math.tanh((b_kpm - 0.39) / 0.22))
        r_agg_parts.append(0.45 * math.tanh((r_kpm - 0.39) / 0.22))
    if math.isfinite(b.dpm) and math.isfinite(r.dpm):
        b_agg_parts.append(0.35 * math.tanh((b.dpm - 2400.0) / 700.0))
        r_agg_parts.append(0.35 * math.tanh((r.dpm - 2400.0) / 700.0))
    if b_agg_parts:
        blue_raw[2] = float(np.mean(b_agg_parts))
        red_raw[2] = float(np.mean(r_agg_parts))

    # Axis 3: Scaling/Late Conversion (late-game @25-@15 gold acceleration + long-game performance + elder/baron conversion).
    gd25 = b.traj[25].gold_diff if 25 in b.traj else math.nan
    scale_terms: list[float] = []
    if math.isfinite(gd25) and math.isfinite(gd15):
        # Gold acceleration from 15m to 25m
        scale_terms.append(math.tanh((gd25 - gd15) / 3500.0))
    # Outcome over early-15m expectation (did this team convert/comeback after 15m?)
    if math.isfinite(gd15):
        early_exp_b = float(sigmoid(gd15 / 1800.0))
        late_conv_b = (1.0 if game.blue_won else 0.0) - early_exp_b
        scale_terms.append(0.90 * late_conv_b)
    long_bias = math.tanh((dur_min - 31.5) / 6.0)
    if scale_terms:
        sc_diff = float(np.mean(scale_terms))
        blue_raw[3] = sc_diff + 0.30 * long_bias
        red_raw[3] = -sc_diff + 0.30 * long_bias
    else:
        blue_raw[3] = 0.30 * long_bias
        red_raw[3] = 0.30 * long_bias

    # Axis 4: Side-Lane/Map Pressure (tower damage, first-to-3 towers, enemy jungle invades, CS/min, vision control).
    map_b_terms: list[float] = []
    map_r_terms: list[float] = []
    tw_dmg_diff = _safe_diff(b.damage_to_towers, r.damage_to_towers)
    if math.isfinite(tw_dmg_diff):
        d = math.tanh(tw_dmg_diff / 10000.0) - 0.55 * centered_xw_b
        map_b_terms.append(d)
        map_r_terms.append(-d)
    inv_diff = _safe_diff(b.monster_kills_enemy_jungle, r.monster_kills_enemy_jungle)
    if math.isfinite(inv_diff):
        d = 0.8 * math.tanh(inv_diff / 22.0) - 0.45 * centered_xw_b
        map_b_terms.append(d)
        map_r_terms.append(-d)
    if math.isfinite(b.cspm) and math.isfinite(r.cspm):
        map_b_terms.append(0.55 * math.tanh((b.cspm - 32.0) / 3.5))
        map_r_terms.append(0.55 * math.tanh((r.cspm - 32.0) / 3.5))
    if math.isfinite(b.control_wards_bought) and math.isfinite(r.control_wards_bought):
        cw_pm_b = b.control_wards_bought / dur_min
        cw_pm_r = r.control_wards_bought / dur_min
        map_b_terms.append(0.45 * math.tanh((cw_pm_b - 1.15) / 0.35))
        map_r_terms.append(0.45 * math.tanh((cw_pm_r - 1.15) / 0.35))
    if map_b_terms:
        blue_raw[4] = float(np.mean(map_b_terms))
        red_raw[4] = float(np.mean(map_r_terms))

    return blue_raw, red_raw


def skew_features(s_a: np.ndarray, s_b: np.ndarray) -> np.ndarray:
    """Return the 10-dim skew-symmetric bilinear feature vector: (s_a[i]*s_b[j] - s_a[j]*s_b[i])_{i<j}.

    Exact antisymmetry: skew_features(s_b, s_a) == -skew_features(s_a, s_b).
    """
    return np.array(
        [s_a[i] * s_b[j] - s_a[j] * s_b[i] for i, j in _SKEW_PAIRS],
        dtype=np.float64,
    )


def skew_matrix_from_params(params: np.ndarray) -> np.ndarray:
    """Construct the 5x5 skew-symmetric matrix M from its 10 upper-triangular entries."""
    M = np.zeros((N_AXES, N_AXES), dtype=np.float64)
    for idx, (i, j) in enumerate(_SKEW_PAIRS):
        M[i, j] = params[idx]
        M[j, i] = -params[idx]
    return M


class ProStyleTracker:
    """Strictly causal online opponent-and-patch-adjusted 5-axis team style estimator."""

    def __init__(self, config: StyleConfig | None = None) -> None:
        self.config = config or StyleConfig()
        # Running team style means & effective game counts
        self._team_mean: dict[str, np.ndarray] = {}
        self._team_games: dict[str, int] = {}
        # Running patch & global axis means/variances for causal z-scoring
        self._global_sum = np.zeros(N_AXES, dtype=np.float64)
        self._global_sq = np.zeros(N_AXES, dtype=np.float64)
        self._global_n = np.zeros(N_AXES, dtype=np.float64)
        self._patch_sum: dict[str, np.ndarray] = {}
        self._patch_n: dict[str, np.ndarray] = {}

    def get_style(self, team: str) -> np.ndarray:
        """Return current shrunk, standardized 5-axis style vector for `team`."""
        mean = self._team_mean.get(team)
        n = self._team_games.get(team, 0)
        if mean is None or n == 0:
            return np.zeros(N_AXES, dtype=np.float64)
        shrink = n / (n + self.config.prior_shrink_games)
        return np.clip(shrink * mean, -self.config.clip_axis, self.config.clip_axis)

    def _patch_center_and_scale(self, patch: str) -> tuple[np.ndarray, np.ndarray]:
        g_n = np.maximum(self._global_n, 1.0)
        g_mean = self._global_sum / g_n
        g_var = np.maximum(0.04, (self._global_sq / g_n) - g_mean * g_mean)
        g_std = np.sqrt(g_var)
        p_sum = self._patch_sum.get(patch)
        p_n = self._patch_n.get(patch)
        if p_sum is None or p_n is None:
            return g_mean, g_std
        prior_w = self.config.patch_prior_games
        eff_mean = (p_sum + prior_w * g_mean) / (p_n + prior_w)
        return eff_mean, g_std

    def update_game(self, game: GameRecord) -> None:
        """Update team style states & patch normalizers causally after a game completes."""
        b_raw, r_raw = _raw_side_style_signals(game)
        p_mean, p_std = self._patch_center_and_scale(game.patch)

        # Standardize causally against prior patch mean & global std.
        b_z = np.where(np.isfinite(b_raw), (b_raw - p_mean) / p_std, np.nan)
        r_z = np.where(np.isfinite(r_raw), (r_raw - p_mean) / p_std, np.nan)

        # Snapshot pre-update opponent styles for opponent adjustment!
        prev_b = self.get_style(game.blue_team)
        prev_r = self.get_style(game.red_team)

        # Opponent adjustment:
        # - For differential axes (0, 1, 3, 4): opponent pulls the raw diff in the opposite direction (+prev_opp).
        # - For pace axis (2, Teamfight Aggression): both teams add to CKPM, so subtract 0.5 * prev_opp.
        opp_sign = np.array([0.45, 0.45, -0.50, 0.45, 0.45], dtype=np.float64)
        adj_b = b_z + opp_sign * prev_r
        adj_r = r_z + opp_sign * prev_b

        alpha = self.config.ewma_alpha
        for team, adj in ((game.blue_team, adj_b), (game.red_team, adj_r)):
            cur = self._team_mean.get(team)
            if cur is None:
                cur = np.zeros(N_AXES, dtype=np.float64)
                self._team_mean[team] = cur
            n_prev = self._team_games.get(team, 0)
            step = max(alpha, 1.0 / (n_prev + 1.0))
            valid = np.isfinite(adj)
            cur[valid] = (1.0 - step) * cur[valid] + step * np.clip(adj[valid], -4.0, 4.0)
            self._team_games[team] = n_prev + 1

        # Update patch & global normalizers.
        p_sum = self._patch_sum.setdefault(game.patch, np.zeros(N_AXES, dtype=np.float64))
        p_n = self._patch_n.setdefault(game.patch, np.zeros(N_AXES, dtype=np.float64))
        for raw in (b_raw, r_raw):
            valid = np.isfinite(raw)
            self._global_sum[valid] += raw[valid]
            self._global_sq[valid] += raw[valid] * raw[valid]
            self._global_n[valid] += 1.0
            p_sum[valid] += raw[valid]
            p_n[valid] += 1.0

    def walk_forward_styles(self, lake: ProLake) -> tuple[np.ndarray, np.ndarray]:
        """Compute strictly causal pre-series (blue_styles, red_styles) of shape (N, 5)."""
        n = len(lake.games)
        s_blue = np.zeros((n, N_AXES), dtype=np.float64)
        s_red = np.zeros((n, N_AXES), dtype=np.float64)

        pending: list[tuple[float, list[GameRecord]]] = []

        def flush(now_days: float) -> None:
            nonlocal pending
            still: list[tuple[float, list[GameRecord]]] = []
            ready: list[tuple[float, list[GameRecord]]] = []
            for comp_days, grp in pending:
                if comp_days <= now_days:
                    ready.append((comp_days, grp))
                else:
                    still.append((comp_days, grp))
            ready.sort(key=lambda item: item[0])
            for _, grp in ready:
                for gm in grp:
                    self.update_game(gm)
            pending = still

        for series in lake.series:
            flush(series.start_days)
            for g_idx in series.game_indices:
                gm = lake.games[g_idx]
                s_blue[g_idx] = self.get_style(gm.blue_team)
                s_red[g_idx] = self.get_style(gm.red_team)
            pending.append((series.completed_days, [lake.games[i] for i in series.game_indices]))

        flush(float("inf"))
        return s_blue, s_red


class ProStyleMatchupEngine:
    """Skew-symmetric bilinear style-matchup model & upset threat detector."""

    def __init__(self, config: StyleConfig | None = None) -> None:
        self.config = config or StyleConfig()
        self.tracker = ProStyleTracker(config=self.config)
        self.skew_params = np.zeros(len(_SKEW_PAIRS), dtype=np.float64)
        self.M = np.zeros((N_AXES, N_AXES), dtype=np.float64)

    def fit_bilinear(
        self,
        s_blue: np.ndarray,
        s_red: np.ndarray,
        pregame_probs_blue: np.ndarray,
        y_blue: np.ndarray,
    ) -> "ProStyleMatchupEngine":
        """Fit regularized skew-symmetric M via offset logistic regression over P1 pregame logits."""
        n = len(y_blue)
        if n == 0:
            return self
        X = np.array([skew_features(s_blue[i], s_red[i]) for i in range(n)], dtype=np.float64)
        offset = logit(np.clip(pregame_probs_blue, 1e-4, 1.0 - 1e-4))
        reg = self.config.reg_bilinear
        d = X.shape[1]
        w = np.zeros(d, dtype=np.float64)
        for _ in range(30):
            p = sigmoid(offset + X @ w)
            grad = X.T @ (y_blue - p) - reg * w
            H = (X.T * (p * (1.0 - p))) @ X + reg * np.eye(d)
            step = np.linalg.solve(H, grad)
            w += step
            if float(np.linalg.norm(step)) < 1e-8:
                break
        self.skew_params = w
        self.M = skew_matrix_from_params(w)
        return self

    def style_logit(self, s_a: np.ndarray, s_b: np.ndarray) -> float:
        """Compute exact skew-symmetric bilinear style logit s_a^T M s_b."""
        return float(s_a @ self.M @ s_b)

    def predict_matchup(
        self,
        team_a: str,
        team_b: str,
        pregame_prob_a: float,
        *,
        s_a: np.ndarray | None = None,
        s_b: np.ndarray | None = None,
    ) -> StyleMatchupReport:
        """Analyze style matchup, adjusted win probability, upset threat, and plain-language drivers."""
        vec_a = self.tracker.get_style(team_a) if s_a is None else np.asarray(s_a, dtype=np.float64)
        vec_b = self.tracker.get_style(team_b) if s_b is None else np.asarray(s_b, dtype=np.float64)

        pre_z = float(logit(pregame_prob_a))
        dz = self.style_logit(vec_a, vec_b)
        adj_p = float(sigmoid(pre_z + dz))
        wp_shift = adj_p - pregame_prob_a

        # Identify underdog & whether style favors an upset
        if pregame_prob_a < 0.5:
            underdog = team_a
            underdog_shift = wp_shift
        elif pregame_prob_a > 0.5:
            underdog = team_b
            underdog_shift = -wp_shift
        else:
            underdog = team_a if dz >= 0 else team_b
            underdog_shift = abs(wp_shift)

        if underdog_shift >= 0.030:
            threat = "high"
        elif underdog_shift >= 0.015:
            threat = "elevated"
        elif underdog_shift >= 0.005:
            threat = "moderate"
        else:
            threat = "none"

        # Decompose s_a^T M s_b into interpretable axis-pair mismatch drivers.
        drivers: list[StyleDriver] = []
        for idx, (i, j) in enumerate(_SKEW_PAIRS):
            contrib = float(self.skew_params[idx] * (vec_a[i] * vec_b[j] - vec_a[j] * vec_b[i]))
            if abs(contrib) < 1e-4:
                continue
            beneficiary = team_a if contrib > 0 else team_b
            opponent = team_b if contrib > 0 else team_a
            if abs(vec_a[i] * vec_b[j]) >= abs(vec_a[j] * vec_b[i]):
                ax_dom, ax_opp = STYLE_AXES[i], STYLE_AXES[j]
                v_a, v_b = float(vec_a[i]), float(vec_b[j])
            else:
                ax_dom, ax_opp = STYLE_AXES[j], STYLE_AXES[i]
                v_a, v_b = float(vec_a[j]), float(vec_b[i])
            desc = (
                f"{beneficiary} gains style edge ({contrib:+.3f} logit) via "
                f"{ax_dom} vs {opponent}'s {ax_opp} profile"
            )
            drivers.append(
                StyleDriver(
                    axis_a=ax_dom,
                    axis_b=ax_opp,
                    team_a_axis_val=v_a,
                    team_b_axis_val=v_b,
                    logit_contribution=contrib,
                    description=desc,
                )
            )
        drivers.sort(key=lambda d: abs(d.logit_contribution), reverse=True)

        return StyleMatchupReport(
            team_a=team_a,
            team_b=team_b,
            pregame_prob_a=pregame_prob_a,
            style_adjusted_prob_a=adj_p,
            style_logit_a=dz,
            style_wp_shift_a=wp_shift,
            team_a_style={STYLE_AXES[i]: round(float(vec_a[i]), 3) for i in range(N_AXES)},
            team_b_style={STYLE_AXES[i]: round(float(vec_b[i]), 3) for i in range(N_AXES)},
            underdog=underdog,
            underdog_upset_shift=underdog_shift,
            upset_threat_level=threat,
            drivers=drivers[:3],
        )


def validate_style_matchups_chronological(
    lake: ProLake,
    *,
    split_date: str = "2026-01-01",
    config: StyleConfig | None = None,
) -> dict[str, object]:
    """Strictly causal 2025->2026 validation of skew-symmetric style interactions over P1."""
    # P1 causal pregame probabilities
    p1 = ProStateSpaceEngine(StateSpaceConfig())
    game_fc, _ = p1.walk_forward(lake, update_granularity="series")
    pre_probs = np.array([gf.prob_blue for gf in game_fc], dtype=np.float64)
    y_all = np.array([1.0 if g.blue_won else 0.0 for g in lake.games], dtype=np.float64)

    engine = ProStyleMatchupEngine(config=config)
    s_blue, s_red = engine.tracker.walk_forward_styles(lake)

    # Fit skew-symmetric bilinear M strictly on 2025 games after brief warmup (first 200 games).
    train_mask = np.array([g.date < split_date for g in lake.games], dtype=bool)
    train_mask[:min(200, len(lake.games))] = False
    test_mask = np.array([g.date >= split_date for g in lake.games], dtype=bool)

    engine.fit_bilinear(
        s_blue[train_mask],
        s_red[train_mask],
        pre_probs[train_mask],
        y_all[train_mask],
    )

    # Evaluate strictly out-of-sample on 2026.
    pre_te = pre_probs[test_mask]
    y_te = y_all[test_mask]
    sb_te = s_blue[test_mask]
    sr_te = s_red[test_mask]
    dz_te = np.array([engine.style_logit(sb_te[i], sr_te[i]) for i in range(len(y_te))], dtype=np.float64)
    adj_te = sigmoid(logit(np.clip(pre_te, 1e-4, 1.0 - 1e-4)) + dz_te)

    def score(probs: np.ndarray, y: np.ndarray) -> dict[str, float]:
        p = np.clip(probs, 1e-6, 1.0 - 1e-6)
        return {
            "count": int(len(y)),
            "log_loss": float(-np.mean(y * np.log(p) + (1.0 - y) * np.log(1.0 - p))),
            "brier": float(np.mean((probs - y) ** 2)),
            "accuracy": float(np.mean((probs >= 0.5) == (y >= 0.5))),
        }

    # Check upset-threat calibration on matches where style boosts the underdog by >= 1%.
    underdog_is_blue = pre_te < 0.5
    underdog_boost = np.where(underdog_is_blue, adj_te - pre_te, pre_te - adj_te)
    underdog_won = np.where(underdog_is_blue, y_te, 1.0 - y_te)
    underdog_pre_p = np.where(underdog_is_blue, pre_te, 1.0 - pre_te)
    threat_mask = underdog_boost >= 0.01

    return {
        "split_date": split_date,
        "train_games": int(train_mask.sum()),
        "test_games": int(test_mask.sum()),
        "p1_oos": score(pre_te, y_te),
        "p1_plus_style_oos": score(adj_te, y_te),
        "ll_delta": score(adj_te, y_te)["log_loss"] - score(pre_te, y_te)["log_loss"],
        "max_skew_asymmetry": float(np.max(np.abs(engine.M + engine.M.T))),
        "skew_matrix_frobenius": float(np.linalg.norm(engine.M)),
        "upset_threats_flagged": int(threat_mask.sum()),
        "upset_threat_expected_wr": float(underdog_pre_p[threat_mask].mean()) if threat_mask.any() else math.nan,
        "upset_threat_actual_wr": float(underdog_won[threat_mask].mean()) if threat_mask.any() else math.nan,
        "top_skew_interactions": [
            {
                "axis_i": STYLE_AXES[i],
                "axis_j": STYLE_AXES[j],
                "weight": round(float(engine.skew_params[idx]), 4),
            }
            for idx, (i, j) in sorted(enumerate(_SKEW_PAIRS), key=lambda item: abs(engine.skew_params[item[0]]), reverse=True)[:5]
        ],
    }


if __name__ == "__main__":
    import json
    import time
    from pro_lake import load_pro_lake

    t0 = time.perf_counter()
    lake = load_pro_lake()
    t1 = time.perf_counter()
    res = validate_style_matchups_chronological(lake, split_date="2026-01-01")
    t2 = time.perf_counter()
    print(f"Load: {t1 - t0:.2f}s | Style Matchup 2025->2026 validation: {t2 - t1:.2f}s")
    print(json.dumps(res, indent=2))
