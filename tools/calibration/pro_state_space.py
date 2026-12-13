"""Unified Multi-Tier Dynamic Hierarchical State-Space Pro Engine.

Decomposes lineup latent strength:
    theta_L(t) = mu_league(t) + alpha_team(t) + sum_{r=1}^5 w_r * beta_{player_r, r}(t)

Features:
- Continuous-time Kalman process noise across days, patches, splits, and roster turnover.
- Rao-Blackwellized continuous dominance (xWin from @10/@15/@20/@25, GSPD, objectives).
- Native patch-level blue-side + first-pick advantage + regularized team side affinity.
- MacKay Bayesian logistic variance attenuation (shared domestic league variance cancels).
- Correlated Matchday-Shock series forecasting (Bo1/Bo2/Bo3/Bo5 with loser-picks-side DP).
- Strict walk-forward causality and exact team-swap antisymmetry.
"""

from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field
from typing import Sequence

import numpy as np

from pro_dominance import mackay_attenuate, sigmoid
from pro_lake import (
    GameRecord,
    ProLake,
    ROLES,
    SeriesRecord,
    TIER1_LEAGUES,
    compute_game_xwin,
)

# 15-point Gauss-Hermite quadrature nodes/weights for N(0, 1).
_GH_X, _GH_W = np.polynomial.hermite.hermgauss(15)
_STD_NORMAL_Z = _GH_X * math.sqrt(2.0)
_STD_NORMAL_W = _GH_W / math.sqrt(math.pi)


@dataclass(slots=True)
class GaussianState:
    mean: float
    var: float
    last_days: float = math.nan
    last_patch: str = ""
    last_split: str = ""
    games: int = 0


@dataclass(slots=True)
class StateSpaceConfig:
    # Initial prior variances
    init_league_var: float = 0.30
    init_team_var: float = 0.65
    init_player_var: float = 0.55
    init_side_aff_var: float = 0.06
    tier1_league_prior: float = 0.65
    tier2_league_prior: float = -0.45

    # Continuous-time process noise & mean-reversion
    q_day_league: float = 0.0004
    q_day_team: float = 0.0022
    q_day_player: float = 0.0014
    q_patch_team: float = 0.018
    q_patch_player: float = 0.010
    q_split_team: float = 0.12
    q_split_player: float = 0.04
    q_roster_team: float = 0.32
    roster_alpha_shrink: float = 0.42
    decay_days_team: float = 210.0
    decay_days_player: float = 340.0
    decay_days_league: float = 300.0
    offseason_gap_days: float = 35.0

    # Variance floors & ceilings
    min_var: float = 0.03
    max_var: float = 2.0
    max_league_var: float = 0.55

    # Role weights (Top, Jungle, Mid, Bot, Support) summing to 1.0
    role_weights: tuple[float, float, float, float, float] = (0.18, 0.22, 0.24, 0.21, 0.15)
    player_scale: float = 0.60

    # Observation model (Rao-Blackwellized xWin blend)
    xwin_weight: float = 0.55
    obs_precision: float = 0.85
    playoff_obs_boost: float = 1.15
    cross_league_obs_boost: float = 1.10

    # Patch blue-side & first-pick online tracking
    side_prior_logit: float = 0.11
    side_prior_strength: float = 28.0
    fp_prior_logit: float = 0.04
    fp_prior_strength: float = 32.0
    side_affinity_scale: float = 0.28

    # MacKay attenuation & calibration
    mackay_k_var: float = 0.39269908169872414  # pi / 8
    temperature: float = 1.00

    # Correlated Matchday-Shock standard deviation (logit scale) for series
    series_shock_std: float = 0.42


@dataclass(slots=True)
class GameForecast:
    game_id: str
    series_id: str
    date: str
    league: str
    league_tier: str
    blue_team: str
    red_team: str
    blue_won: bool
    prob_blue: float
    prob_neutral: float
    raw_logit: float
    neutral_logit: float
    side_logit: float
    total_variance: float
    blue_strength: float
    red_strength: float
    blue_league_strength: float
    red_league_strength: float
    blue_team_residual: float
    red_team_residual: float
    blue_player_sum: float
    red_player_sum: float


@dataclass(slots=True)
class SeriesForecast:
    series_id: str
    date: str
    league: str
    league_tier: str
    team_a: str
    team_b: str
    best_of: int
    prob_a_win: float
    prob_draw: float
    prob_b_win: float
    expected_score_a: float
    actual_score_a: float
    actual_a_won: bool | None  # None for 1-1 Bo2 tie
    series_format: str = "unknown"


def _binary_metrics(probs: np.ndarray, y: np.ndarray, eps: float = 1e-6) -> dict[str, float]:
    n = len(y)
    if n == 0:
        return {"count": 0, "log_loss": math.nan, "brier": math.nan, "accuracy": math.nan, "ece10": math.nan}
    p = np.clip(probs, eps, 1.0 - eps)
    ll = float(-np.mean(y * np.log(p) + (1.0 - y) * np.log(1.0 - p)))
    brier = float(np.mean((probs - y) ** 2))
    acc = float(np.mean((probs >= 0.5) == (y >= 0.5)))
    ece = 0.0
    for b in range(10):
        lo = b / 10.0
        hi = (b + 1) / 10.0
        mask = (probs >= lo) & (probs < hi if b < 9 else probs <= hi)
        cnt = int(mask.sum())
        if cnt > 0:
            ece += (cnt / n) * abs(float(probs[mask].mean()) - float(y[mask].mean()))
    return {
        "count": n,
        "log_loss": ll,
        "brier": brier,
        "accuracy": acc,
        "ece10": float(ece),
    }


def series_win_probability_correlated(
    neutral_logit_a: float,
    total_variance: float,
    best_of: int,
    *,
    side_logit_blue: float = 0.11,
    game1_a_side: str | None = "blue",
    shock_std: float = 0.42,
    mackay_k_var: float = 0.39269908169872414,
    temperature: float = 1.02,
) -> tuple[float, float, float]:
    """Compute (P(A wins series), P(draw), P(B wins series)) under Matchday-Shock + side alternation.

    Game 1 uses `game1_a_side` ('blue', 'red', or None for 50/50 neutral coin flip).
    Subsequent games follow LoL pro loser-picks-side rules (loser chooses the favorable side).
    Exact antisymmetry: swapping A<->B and flipping game1_a_side swaps P(A) and P(B) to 1e-12.
    """
    if best_of not in (1, 2, 3, 5):
        best_of = 3 if best_of > 2 else 1

    scale = temperature / math.sqrt(1.0 + mackay_k_var * max(0.0, total_variance))
    favorable_blue = side_logit_blue >= 0.0
    blue_shift = side_logit_blue if favorable_blue else -side_logit_blue

    if game1_a_side == "blue":
        init_side_modes = ((1.0, 1.0),)  # (weight, +1 if A is blue else -1)
    elif game1_a_side == "red":
        init_side_modes = ((1.0, -1.0),)
    else:
        init_side_modes = ((0.5, 1.0), (0.5, -1.0))

    p_win_total = 0.0
    p_draw_total = 0.0
    p_loss_total = 0.0

    for mode_w, g1_sign in init_side_modes:
        z_nodes = neutral_logit_a + shock_std * _STD_NORMAL_Z
        p_a_blue = sigmoid(scale * (z_nodes + side_logit_blue))
        p_a_red = sigmoid(scale * (z_nodes - side_logit_blue))
        p_a_fav = p_a_blue if favorable_blue else p_a_red
        p_a_unfav = p_a_red if favorable_blue else p_a_blue
        p_g1 = p_a_blue if g1_sign > 0 else p_a_red

        if best_of == 1:
            pw = float(np.dot(_STD_NORMAL_W, p_g1))
            pd = 0.0
            pl = 1.0 - pw
        elif best_of == 2:
            # Bo2 always swaps sides between game 1 and game 2.
            p_g2 = p_a_red if g1_sign > 0 else p_a_blue
            pw = float(np.dot(_STD_NORMAL_W, p_g1 * p_g2))
            pl = float(np.dot(_STD_NORMAL_W, (1.0 - p_g1) * (1.0 - p_g2)))
            pd = max(0.0, 1.0 - pw - pl)
        else:
            target = (best_of // 2) + 1
            # DP over (wins_a, wins_b, a_has_side_choice) where a_has_side_choice in {0, 1}.
            # After game 1: if A wins, B chooses favorable side (a_has_choice=0 -> p_a_unfav);
            # if A loses, A chooses favorable side (a_has_choice=1 -> p_a_fav).
            # State tensor shape: (target+1, target+1, 2, n_nodes)
            n_nodes = len(_STD_NORMAL_Z)
            dp = np.zeros((target + 1, target + 1, 2, n_nodes), dtype=np.float64)
            # After game 1
            dp[1, 0, 0, :] = p_g1
            dp[0, 1, 1, :] = 1.0 - p_g1
            for total_g in range(1, best_of):
                for wa in range(min(total_g, target - 1) + 1):
                    wb = total_g - wa
                    if wb < 0 or wb >= target:
                        continue
                    # Case 0: B picks side -> A gets unfavorable side (p_a_unfav)
                    mass0 = dp[wa, wb, 0, :]
                    if np.any(mass0):
                        dp[wa + 1, wb, 0, :] += mass0 * p_a_unfav
                        dp[wa, wb + 1, 1, :] += mass0 * (1.0 - p_a_unfav)
                    # Case 1: A picks side -> A gets favorable side (p_a_fav)
                    mass1 = dp[wa, wb, 1, :]
                    if np.any(mass1):
                        dp[wa + 1, wb, 0, :] += mass1 * p_a_fav
                        dp[wa, wb + 1, 1, :] += mass1 * (1.0 - p_a_fav)
            win_nodes = dp[target, :target, :, :].sum(axis=(0, 1))
            loss_nodes = dp[:target, target, :, :].sum(axis=(0, 1))
            pw = float(np.dot(_STD_NORMAL_W, win_nodes))
            pl = float(np.dot(_STD_NORMAL_W, loss_nodes))
            pd = 0.0

        p_win_total += mode_w * pw
        p_draw_total += mode_w * pd
        p_loss_total += mode_w * pl

    # Normalize tiny floating-point drift while preserving exact symmetry.
    norm = p_win_total + p_draw_total + p_loss_total
    if norm > 0:
        p_win_total /= norm
        p_draw_total /= norm
        p_loss_total /= norm
    _ = blue_shift  # retained for clarity
    return (p_win_total, p_draw_total, p_loss_total)


class ProStateSpaceEngine:
    """Strictly causal Dynamic Hierarchical Kalman / Bradley-Terry Pro Engine."""

    def __init__(self, config: StateSpaceConfig | None = None) -> None:
        self.config = config or StateSpaceConfig()
        self.leagues: dict[str, GaussianState] = {}
        self.teams: dict[str, GaussianState] = {}
        self.players: dict[tuple[str, str], GaussianState] = {}
        self.side_affinity: dict[str, GaussianState] = {}
        self.latest_lineups = {}
        self.team_last_roster: dict[str, frozenset[str]] = {}
        self.patch_side_wins: dict[str, list[float]] = {}  # [blue_wins, total_games]
        self.patch_fp_wins: dict[str, list[float]] = {}    # [fp_wins, total_games]
        self.global_side_wins: list[float] = [0.0, 0.0]
        self.global_fp_wins: list[float] = [0.0, 0.0]

    def _league_prior(self, league: str) -> float:
        return self.config.tier1_league_prior if league in TIER1_LEAGUES else self.config.tier2_league_prior

    def _get_league(self, league: str) -> GaussianState:
        st = self.leagues.get(league)
        if st is None:
            st = GaussianState(mean=self._league_prior(league), var=self.config.init_league_var)
            self.leagues[league] = st
        return st

    def _get_team(self, team: str) -> GaussianState:
        st = self.teams.get(team)
        if st is None:
            st = GaussianState(mean=0.0, var=self.config.init_team_var)
            self.teams[team] = st
        return st

    def _get_player(self, player_id: str, role: str) -> GaussianState:
        key = (player_id, role)
        st = self.players.get(key)
        if st is None:
            st = GaussianState(mean=0.0, var=self.config.init_player_var)
            self.players[key] = st
        return st

    def _get_side_affinity(self, team: str) -> GaussianState:
        st = self.side_affinity.get(team)
        if st is None:
            st = GaussianState(mean=0.0, var=self.config.init_side_aff_var)
            self.side_affinity[team] = st
        return st

    def _evolve_state(
        self,
        st: GaussianState,
        t_days: float,
        patch: str,
        split: str,
        *,
        q_day: float,
        q_patch: float,
        q_split: float,
        decay_days: float,
        prior_mean: float = 0.0,
        max_var: float | None = None,
        mutate: bool,
    ) -> tuple[float, float]:
        """Apply continuous-time Kalman prediction step (pure if mutate=False)."""
        mean = st.mean
        var = st.var
        v_cap = self.config.max_var if max_var is None else max_var
        if math.isfinite(st.last_days) and math.isfinite(t_days):
            dt = max(0.0, t_days - st.last_days)
            if dt > 0.0:
                mean = prior_mean + (mean - prior_mean) * math.exp(-dt / decay_days)
                var += q_day * dt
            if patch and st.last_patch and patch != st.last_patch:
                var += q_patch
            if (split and st.last_split and split != st.last_split) or dt >= self.config.offseason_gap_days:
                var += q_split
            var = min(v_cap, max(self.config.min_var, var))
        if mutate:
            st.mean = mean
            st.var = var
            if math.isfinite(t_days):
                st.last_days = t_days
            if patch:
                st.last_patch = patch
            if split:
                st.last_split = split
        return mean, var

    def _roster_turnover_adjust(
        self,
        team: str,
        roster_ids: frozenset[str],
        mean: float,
        var: float,
    ) -> tuple[float, float]:
        prev = self.team_last_roster.get(team)
        if not prev or not roster_ids:
            return mean, var
        union = len(prev | roster_ids)
        jaccard = len(prev & roster_ids) / union if union > 0 else 1.0
        turnover = 1.0 - jaccard
        if turnover <= 0.0:
            return mean, var
        mean_adj = mean * (1.0 - self.config.roster_alpha_shrink * turnover)
        var_adj = min(self.config.max_var, var + self.config.q_roster_team * turnover)
        return mean_adj, var_adj

    def patch_side_logit(self, patch: str) -> float:
        cfg = self.config
        g_w, g_n = self.global_side_wins
        g_prior_p = float(sigmoid(cfg.side_prior_logit))
        g_p = (g_w + 40.0 * g_prior_p) / (g_n + 40.0)
        p_w, p_n = self.patch_side_wins.get(patch, (0.0, 0.0))
        eff_p = (p_w + cfg.side_prior_strength * g_p) / (p_n + cfg.side_prior_strength)
        eff_p = min(0.95, max(0.05, eff_p))
        return math.log(eff_p / (1.0 - eff_p))

    def patch_first_pick_logit(self, patch: str) -> float:
        cfg = self.config
        g_w, g_n = self.global_fp_wins
        g_prior_p = float(sigmoid(cfg.fp_prior_logit))
        g_p = (g_w + 50.0 * g_prior_p) / (g_n + 50.0)
        p_w, p_n = self.patch_fp_wins.get(patch, (0.0, 0.0))
        eff_p = (p_w + cfg.fp_prior_strength * g_p) / (p_n + cfg.fp_prior_strength)
        eff_p = min(0.95, max(0.05, eff_p))
        return math.log(eff_p / (1.0 - eff_p))

    def _lineup_components(
        self,
        team: str,
        home_league: str,
        players: Sequence[tuple[str, str]],
        t_days: float,
        patch: str,
        split: str,
        *,
        mutate: bool = False,
    ) -> tuple[float, float, float, float, float, float, list[tuple[tuple[str, str], float, float, float]]]:
        """Return (mu_l, v_l, alpha_t, v_t, player_sum, player_var, player_entries)."""
        cfg = self.config
        l_st = self._get_league(home_league)
        t_st = self._get_team(team)
        mu_l, v_l = self._evolve_state(
            l_st, t_days, patch, split,
            q_day=cfg.q_day_league, q_patch=0.0, q_split=0.0,
            decay_days=cfg.decay_days_league,
            prior_mean=self._league_prior(home_league),
            max_var=cfg.max_league_var,
            mutate=mutate,
        )
        alpha_t, v_t = self._evolve_state(
            t_st, t_days, patch, split,
            q_day=cfg.q_day_team, q_patch=cfg.q_patch_team, q_split=cfg.q_split_team,
            decay_days=cfg.decay_days_team, mutate=mutate,
        )
        roster_ids = frozenset(pid for pid, _ in players if pid)
        alpha_t, v_t = self._roster_turnover_adjust(team, roster_ids, alpha_t, v_t)
        if mutate:
            t_st.mean = alpha_t
            t_st.var = v_t

        p_sum = 0.0
        p_var = 0.0
        entries: list[tuple[tuple[str, str], float, float, float]] = []
        role_idx_map = {r: i for i, r in enumerate(ROLES)}
        for pid, role in players:
            if not pid or role not in role_idx_map:
                continue
            w_r = cfg.role_weights[role_idx_map[role]] * cfg.player_scale
            p_st = self._get_player(pid, role)
            pm, pv = self._evolve_state(
                p_st, t_days, patch, split,
                q_day=cfg.q_day_player, q_patch=cfg.q_patch_player, q_split=cfg.q_split_player,
                decay_days=cfg.decay_days_player, mutate=mutate,
            )
            p_sum += w_r * pm
            p_var += (w_r ** 2) * pv
            entries.append(((pid, role), w_r, pm, pv))
        return mu_l, v_l, alpha_t, v_t, p_sum, p_var, entries

    def predict_matchup(
        self,
        blue_team: str,
        red_team: str,
        *,
        blue_home_league: str,
        red_home_league: str,
        blue_players: Sequence[tuple[str, str]] = (),
        red_players: Sequence[tuple[str, str]] = (),
        t_days: float = math.nan,
        patch: str = "",
        split: str = "",
        first_pick_side: str = "blue",
        include_side: bool = True,
    ) -> dict[str, float]:
        """Pure (non-mutating) pregame prediction for a blue vs red matchup."""
        cfg = self.config
        b_mu, b_vl, b_al, b_vt, b_ps, b_pv, _ = self._lineup_components(
            blue_team, blue_home_league, blue_players, t_days, patch, split, mutate=False
        )
        r_mu, r_vl, r_al, r_vt, r_ps, r_pv, _ = self._lineup_components(
            red_team, red_home_league, red_players, t_days, patch, split, mutate=False
        )

        same_league = blue_home_league == red_home_league
        league_diff = 0.0 if same_league else (b_mu - r_mu)
        league_var = 0.0 if same_league else (b_vl + r_vl)

        blue_strength = b_mu + b_al + b_ps
        red_strength = r_mu + r_al + r_ps
        neutral_logit = league_diff + (b_al - r_al) + (b_ps - r_ps)

        side_logit = 0.0
        side_var = 0.0
        if include_side:
            # Patch blue-side advantage + decoupled first-pick adjustment when red has first pick.
            s_base = self.patch_side_logit(patch)
            fp_adj = 0.0
            if first_pick_side == "red":
                fp_adj = -2.0 * self.patch_first_pick_logit(patch)
            b_aff = self._get_side_affinity(blue_team)
            r_aff = self._get_side_affinity(red_team)
            # Side affinity: positive means team overperforms on blue relative to red.
            # On blue, team A gets +eta_A; on red, team B gets -eta_B -> diff is eta_A + eta_B?
            # Wait: check antisymmetry! If A is blue and B is red:
            # A's blue-side edge is +eta_A; B's red-side edge is -eta_B; net blue-minus-red is +eta_A - (-eta_B) = eta_A + eta_B?
            # Careful: if we swap who is blue and who is red (B on blue, A on red):
            # net blue-minus-red is eta_B + eta_A (NOT negated unless A and B are swapped in perspective).
            # In blue-minus-red space, team-swap (A blue vs B red -> B blue vs A red) keeps blue advantage +s_base,
            # while label-swap of the SAME physical game (reporting P(red wins) = 1 - P(blue wins)) negates the whole logit!
            # Under neutral team-swap (B vs A with identical strength), eta_A + eta_B is symmetric when side is held fixed,
            # which is physically right: if A is a blue-side merchant (+eta_A) and B is a blue-side merchant (+eta_B),
            # then A on blue vs B on red has A getting its preferred side (+eta_A) AND B stuck on its weak side (+eta_B)!
            aff_logit = cfg.side_affinity_scale * (b_aff.mean + r_aff.mean)
            side_logit = s_base + fp_adj + aff_logit
            side_var = (cfg.side_affinity_scale ** 2) * (b_aff.var + r_aff.var)

        raw_logit = neutral_logit + side_logit
        total_var = league_var + b_vt + r_vt + b_pv + r_pv + side_var
        prob_blue = float(mackay_attenuate(raw_logit, total_var, cfg.mackay_k_var, cfg.temperature))
        prob_neutral = float(mackay_attenuate(neutral_logit, league_var + b_vt + r_vt + b_pv + r_pv, cfg.mackay_k_var, cfg.temperature))
        return {
            "prob_blue": prob_blue,
            "prob_neutral": prob_neutral,
            "raw_logit": raw_logit,
            "neutral_logit": neutral_logit,
            "side_logit": side_logit,
            "total_variance": total_var,
            "blue_strength": blue_strength,
            "red_strength": red_strength,
            "blue_league_strength": b_mu,
            "red_league_strength": r_mu,
            "blue_team_residual": b_al,
            "red_team_residual": r_al,
            "blue_player_sum": b_ps,
            "red_player_sum": r_ps,
        }

    def predict_game(self, game: GameRecord) -> GameForecast:
        b_players = tuple((p.player_id, p.role) for p in game.blue_players)
        r_players = tuple((p.player_id, p.role) for p in game.red_players)
        pred = self.predict_matchup(
            game.blue_team,
            game.red_team,
            blue_home_league=game.blue_home_league,
            red_home_league=game.red_home_league,
            blue_players=b_players,
            red_players=r_players,
            t_days=game.timestamp_days,
            patch=game.patch,
            split=game.split,
            first_pick_side=game.draft.first_pick_side or "blue",
            include_side=True,
        )
        return GameForecast(
            game_id=game.game_id,
            series_id=game.series_id,
            date=game.date,
            league=game.league,
            league_tier=game.league_tier,
            blue_team=game.blue_team,
            red_team=game.red_team,
            blue_won=game.blue_won,
            **pred,
        )

    def predict_series(
        self,
        series: SeriesRecord,
        games: Sequence[GameRecord],
        *,
        game1_side_known: bool = True,
    ) -> SeriesForecast:
        g1 = games[series.game_indices[0]]
        a_is_blue = g1.blue_team == series.team_a
        b_players = tuple((p.player_id, p.role) for p in g1.blue_players)
        r_players = tuple((p.player_id, p.role) for p in g1.red_players)
        a_players = b_players if a_is_blue else r_players
        b_opp_players = r_players if a_is_blue else b_players

        pred = self.predict_matchup(
            series.team_a,
            series.team_b,
            blue_home_league=series.team_a_home_league,
            red_home_league=series.team_b_home_league,
            blue_players=a_players,
            red_players=b_opp_players,
            t_days=series.start_days,
            patch=g1.patch,
            split=series.split,
            include_side=False,
        )
        if series.team_a_wins > series.team_b_wins:
            actual_score = 1.0
            actual_won: bool | None = True
        elif series.team_b_wins > series.team_a_wins:
            actual_score = 0.0
            actual_won = False
        else:
            actual_score = 0.5
            actual_won = None

        if series.series_format == "unknown" or series.best_of not in (1, 2, 3, 5):
            return SeriesForecast(
                series_id=series.series_id,
                date=series.date,
                league=series.league,
                league_tier=series.league_tier,
                team_a=series.team_a,
                team_b=series.team_b,
                best_of=0,
                prob_a_win=math.nan,
                prob_draw=math.nan,
                prob_b_win=math.nan,
                expected_score_a=math.nan,
                actual_score_a=actual_score,
                actual_a_won=actual_won,
                series_format="unknown",
            )

        side_logit = self.patch_side_logit(g1.patch)
        g1_side = ("blue" if a_is_blue else "red") if game1_side_known else None
        p_win, p_draw, p_loss = series_win_probability_correlated(
            pred["neutral_logit"],
            pred["total_variance"],
            series.best_of,
            side_logit_blue=side_logit,
            game1_a_side=g1_side,
            shock_std=self.config.series_shock_std,
            mackay_k_var=self.config.mackay_k_var,
            temperature=self.config.temperature,
        )

        return SeriesForecast(
            series_id=series.series_id,
            date=series.date,
            league=series.league,
            league_tier=series.league_tier,
            team_a=series.team_a,
            team_b=series.team_b,
            best_of=series.best_of,
            prob_a_win=p_win,
            prob_draw=p_draw,
            prob_b_win=p_loss,
            expected_score_a=p_win + 0.5 * p_draw,
            actual_score_a=actual_score,
            actual_a_won=actual_won,
            series_format=series.series_format,
        )

    def update_game(self, game: GameRecord) -> None:
        """Apply Laplace-Kalman update from a completed game (strictly causal)."""
        cfg = self.config
        b_players = tuple((p.player_id, p.role) for p in game.blue_players)
        r_players = tuple((p.player_id, p.role) for p in game.red_players)

        b_mu, b_vl, b_al, b_vt, b_ps, b_pv, b_entries = self._lineup_components(
            game.blue_team, game.blue_home_league, b_players,
            game.timestamp_days, game.patch, game.split, mutate=True,
        )
        r_mu, r_vl, r_al, r_vt, r_ps, r_pv, r_entries = self._lineup_components(
            game.red_team, game.red_home_league, r_players,
            game.timestamp_days, game.patch, game.split, mutate=True,
        )

        same_league = game.blue_home_league == game.red_home_league
        league_diff = 0.0 if same_league else (b_mu - r_mu)
        league_var = 0.0 if same_league else (b_vl + r_vl)

        s_base = self.patch_side_logit(game.patch)
        fp_side = game.draft.first_pick_side or "blue"
        fp_adj = -2.0 * self.patch_first_pick_logit(game.patch) if fp_side == "red" else 0.0
        b_aff = self._get_side_affinity(game.blue_team)
        r_aff = self._get_side_affinity(game.red_team)
        aff_logit = cfg.side_affinity_scale * (b_aff.mean + r_aff.mean)
        side_var = (cfg.side_affinity_scale ** 2) * (b_aff.var + r_aff.var)

        z_raw = league_diff + (b_al - r_al) + (b_ps - r_ps) + s_base + fp_adj + aff_logit
        p_hat = float(sigmoid(z_raw))
        hess = max(0.02, p_hat * (1.0 - p_hat))

        y_bin = 1.0 if game.blue_won else 0.0
        y_xwin = compute_game_xwin(game)
        y_eff = (1.0 - cfg.xwin_weight) * y_bin + cfg.xwin_weight * y_xwin
        err = y_eff - p_hat

        w_obs = cfg.obs_precision
        if game.playoffs:
            w_obs *= cfg.playoff_obs_boost
        if not same_league:
            w_obs *= cfg.cross_league_obs_boost

        total_var = league_var + b_vt + r_vt + b_pv + r_pv + side_var
        denom = 1.0 + w_obs * hess * total_var
        step_scale = (w_obs * err) / denom
        info_scale = (w_obs * hess) / denom

        def apply(st: GaussianState, coef: float) -> None:
            v = st.var
            st.mean += v * coef * step_scale
            st.var = max(cfg.min_var, v * (1.0 - info_scale * (coef ** 2) * v))
            st.games += 1

        if not same_league:
            apply(self._get_league(game.blue_home_league), 1.0)
            apply(self._get_league(game.red_home_league), -1.0)
        apply(self._get_team(game.blue_team), 1.0)
        apply(self._get_team(game.red_team), -1.0)
        for (pid, role), w_r, _, _ in b_entries:
            apply(self._get_player(pid, role), w_r)
        for (pid, role), w_r, _, _ in r_entries:
            apply(self._get_player(pid, role), -w_r)

        # Gentle side-affinity update (decayed toward 0).
        b_aff.mean *= 0.995
        r_aff.mean *= 0.995
        apply(b_aff, cfg.side_affinity_scale)
        apply(r_aff, cfg.side_affinity_scale)

        self.latest_lineups[game.blue_team] = (game.blue_home_league, b_players)
        self.latest_lineups[game.red_team] = (game.red_home_league, r_players)
        # Record rosters for turnover tracking.
        b_ids = frozenset(pid for pid, _ in b_players if pid)
        r_ids = frozenset(pid for pid, _ in r_players if pid)
        if b_ids:
            self.team_last_roster[game.blue_team] = b_ids
        if r_ids:
            self.team_last_roster[game.red_team] = r_ids

        # Update patch blue-side & first-pick trackers using neutral-strength-adjusted binary outcomes.
        # Note: raw empirical blue win rate on the patch (since both sides are roughly balanced in expectation).
        self.global_side_wins[0] += y_bin
        self.global_side_wins[1] += 1.0
        ps = self.patch_side_wins.setdefault(game.patch, [0.0, 0.0])
        ps[0] += y_bin
        ps[1] += 1.0

        if fp_side in ("blue", "red"):
            fp_won = y_bin if fp_side == "blue" else (1.0 - y_bin)
            self.global_fp_wins[0] += fp_won
            self.global_fp_wins[1] += 1.0
            pf = self.patch_fp_wins.setdefault(game.patch, [0.0, 0.0])
            pf[0] += fp_won
            pf[1] += 1.0

    def walk_forward(
        self,
        lake: ProLake,
        *,
        update_granularity: str = "series",
    ) -> tuple[list[GameForecast], list[SeriesForecast]]:
        """Run strictly causal walk-forward evaluation across all games and series.

        When `update_granularity == "series"` (default), all games in a series are
        predicted before the series begins, and state updates are committed only
        when the series completes (zero intra-series leakage).
        When `update_granularity == "game"`, each game updates state after it finishes.
        """
        if update_granularity not in ("series", "game"):
            raise ValueError(f"Unsupported update_granularity: {update_granularity!r}")

        game_forecasts: list[GameForecast | None] = [None] * len(lake.games)
        series_forecasts: list[SeriesForecast | None] = [None] * len(lake.series)

        if update_granularity == "series":
            pending_series: list[tuple[float, int, list[GameRecord]]] = []
            for s_idx, series in enumerate(lake.series):
                while pending_series and pending_series[0][0] < series.start_days:
                    _, _, s_games = heapq.heappop(pending_series)
                    for gm in s_games:
                        self.update_game(gm)
                series_forecasts[s_idx] = self.predict_series(series, lake.games, game1_side_known=True)
                for g_idx in series.game_indices:
                    game_forecasts[g_idx] = self.predict_game(lake.games[g_idx])
                heapq.heappush(
                    pending_series,
                    (series.completed_days, s_idx, [lake.games[i] for i in series.game_indices]),
                )
            while pending_series:
                _, _, s_games = heapq.heappop(pending_series)
                for gm in s_games:
                    self.update_game(gm)
        else:
            # Strict chronological event queue across ALL series and games:
            # defer each game's state update until completion (start + duration) strictly precedes the next start.
            events: list[tuple[float, int, int]] = []
            for s_idx, series in enumerate(lake.series):
                events.append((series.start_days, 0, s_idx))
            for g_idx, gm in enumerate(lake.games):
                events.append((gm.timestamp_days, 1, g_idx))
            events.sort(key=lambda item: (item[0], item[1], item[2]))

            pending_games: list[tuple[float, int, GameRecord]] = []
            for event_days, kind, idx in events:
                while pending_games and pending_games[0][0] < event_days:
                    _, _, completed_gm = heapq.heappop(pending_games)
                    self.update_game(completed_gm)
                if kind == 0:
                    series_forecasts[idx] = self.predict_series(lake.series[idx], lake.games, game1_side_known=True)
                else:
                    gm = lake.games[idx]
                    game_forecasts[idx] = self.predict_game(gm)
                    duration_days = (
                        gm.game_length_s / 86400.0
                        if math.isfinite(gm.game_length_s) and gm.game_length_s > 0
                        else 3600.0 / 86400.0
                    )
                    heapq.heappush(pending_games, (gm.timestamp_days + duration_days, idx, gm))
            while pending_games:
                _, _, completed_gm = heapq.heappop(pending_games)
                self.update_game(completed_gm)

        return (
            [gf for gf in game_forecasts if gf is not None],
            [sf for sf in series_forecasts if sf is not None],
        )

    def leaderboard(self, top_n: int = 20) -> list[dict[str, object]]:
        """Return current team power ratings (home_league + team_residual + latest roster)."""
        rows: list[dict[str, object]] = []
        for team, t_st in self.teams.items():
            if t_st.games < 5:
                continue
            league, roster = self.latest_lineups[team]
            mu, _, alpha, _, players, _, _ = self._lineup_components(team, league, roster, math.nan, "", "")
            rows.append({
                "team": team,
                "league": league,
                "strength": round(mu + alpha + players, 4),
                "league_strength": round(mu, 4),
                "roster_strength": round(players, 4),
                "team_residual": round(t_st.mean, 4),
                "team_var": round(t_st.var, 4),
                "games": t_st.games,
            })
        rows.sort(key=lambda r: float(r["strength"]), reverse=True)
        return rows[:top_n]


def evaluate_state_space(
    lake: ProLake,
    *,
    eval_start_date: str = "2025-07-01",
    config: StateSpaceConfig | None = None,
    update_granularity: str = "series",
) -> dict[str, object]:
    """Run strictly causal walk-forward evaluation and report exact Game & Series metrics."""
    engine = ProStateSpaceEngine(config=config)
    game_fc, series_fc = engine.walk_forward(lake, update_granularity=update_granularity)

    def score_games(items: Sequence[GameForecast]) -> dict[str, float]:
        p = np.array([g.prob_blue for g in items], dtype=np.float64)
        y = np.array([1.0 if g.blue_won else 0.0 for g in items], dtype=np.float64)
        return _binary_metrics(p, y)

    def score_series(items: Sequence[SeriesForecast]) -> dict[str, float]:
        decisive = [
            s for s in items
            if s.actual_a_won is not None and s.series_format != "unknown" and math.isfinite(s.prob_a_win)
        ]
        p = np.array([s.prob_a_win / max(1e-9, s.prob_a_win + s.prob_b_win) for s in decisive], dtype=np.float64)
        y = np.array([1.0 if s.actual_a_won else 0.0 for s in decisive], dtype=np.float64)
        return _binary_metrics(p, y)

    eval_games = [g for g in game_fc if g.date >= eval_start_date]
    eval_series = [s for s in series_fc if s.date >= eval_start_date]
    games_2026 = [g for g in game_fc if g.date >= "2026-01-01"]
    series_2026 = [s for s in series_fc if s.date >= "2026-01-01"]

    return {
        "eval_start_date": eval_start_date,
        "update_granularity": update_granularity,
        "all_games": score_games(game_fc),
        "eval_games": score_games(eval_games),
        "eval_games_tier1": score_games([g for g in eval_games if g.league_tier == "tier1"]),
        "eval_games_tier2": score_games([g for g in eval_games if g.league_tier == "tier2"]),
        "eval_games_intl": score_games([g for g in eval_games if g.league_tier == "international"]),
        "eval_games_2026": score_games(games_2026),
        "all_series": score_series(series_fc),
        "eval_series": score_series(eval_series),
        "eval_series_tier1": score_series([s for s in eval_series if s.league_tier == "tier1"]),
        "eval_series_intl": score_series([s for s in eval_series if s.league_tier == "international"]),
        "eval_series_2026": score_series(series_2026),
        "league_strengths": {
            lg: round(st.mean, 4)
            for lg, st in sorted(engine.leagues.items(), key=lambda kv: kv[1].mean, reverse=True)[:15]
        },
    }


if __name__ == "__main__":
    import json
    import time
    from pro_lake import load_pro_lake

    t0 = time.perf_counter()
    lake = load_pro_lake()
    t1 = time.perf_counter()
    res = evaluate_state_space(lake, eval_start_date="2025-07-01", update_granularity="series")
    t2 = time.perf_counter()
    print(f"Load: {t1 - t0:.2f}s | Walk-forward 16,154 games: {t2 - t1:.2f}s")
    print(json.dumps(res, indent=2))
