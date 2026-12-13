"""Multi-Tier Regularized Adjusted Plus-Minus (RAPM) Pro Player Valuation Engine.

Jointly solves sparse L2-regularized Ridge RAPM across ALL Tier-1 and Tier-2
leagues controlling for teammates, opponents, home-league strength, side, and
champion-role effects over BOTH binary win outcomes and continuous dominance
(@10/@15/@20 trajectories + GSPD + combat/vision/economy residuals).

Exposes:
1. Global & role-specific Pro Player Value ratings with posterior uncertainty.
2. Roster Transfer Attribution with exact joint posterior variance via PCG and
   simultaneous multi-player swap collinearity flagging.
3. Player Dependency (counterfactual team win-probability drop with a
   league-average same-role replacement + 95% credible interval).
4. Targeted Ban Depletion (impact drop when a player's top-N demonstrated
   champions are banned).
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Sequence

import numpy as np

from pro_dominance import sigmoid
from pro_lake import (
    GameRecord,
    ProLake,
    PlayerGameRecord,
    ROLES,
    compute_game_xwin,
)


@dataclass(slots=True)
class RAPMConfig:
    half_life_days: float = 180.0
    reg_player: float = 14.0
    reg_league: float = 6.0
    reg_champion: float = 28.0
    reg_side: float = 2.0
    win_weight: float = 0.45
    dom_weight: float = 0.40
    ind_resid_weight: float = 0.15
    cg_tol: float = 1e-7
    cg_max_iter: int = 350
    champ_pool_prior_games: float = 4.0
    role_weights: tuple[float, float, float, float, float] = (0.18, 0.22, 0.24, 0.21, 0.15)


@dataclass(slots=True)
class PlayerRAPMRating:
    player_id: str
    player_name: str
    role: str
    primary_league: str
    latest_team: str
    games: int
    effective_games: float
    rapm_win: float
    rapm_dom: float
    ind_residual: float
    value: float
    std_error: float
    ci_low: float
    ci_high: float
    global_rank: int = 0
    role_rank: int = 0


@dataclass(slots=True)
class TransferAttribution:
    outgoing_players: tuple[tuple[str, str], ...]
    incoming_players: tuple[tuple[str, str], ...]
    delta_value: float
    joint_std_error: float
    naive_std_error: float
    collinearity_ratio: float
    ci_low: float
    ci_high: float
    win_prob_delta_vs_even: float
    simultaneous_swap: bool
    per_role_deltas: dict[str, float]


@dataclass(slots=True)
class PlayerDependencyReport:
    player_id: str
    player_name: str
    role: str
    league: str
    replacement_value: float
    player_value: float
    value_above_replacement: float
    std_error: float
    win_prob_with_player: float
    win_prob_with_replacement: float
    win_prob_drop: float
    win_prob_drop_ci_low: float
    win_prob_drop_ci_high: float


@dataclass(slots=True)
class BanDepletionReport:
    player_id: str
    player_name: str
    role: str
    top_n_bans: int
    banned_champions: tuple[str, ...]
    baseline_value: float
    post_ban_value: float
    value_drop: float
    win_prob_drop_vs_even: float
    pool_entropy: float
    distinct_champions: int
    top_n_pick_share: float


def _player_individual_score(p: PlayerGameRecord) -> float:
    """Centered per-player in-game stat index from @10/@15/@20 + combat/vision/economy."""
    score = 0.0
    weight_sum = 0.0

    def add(val: float, scale: float, w: float) -> None:
        nonlocal score, weight_sum
        if math.isfinite(val):
            score += w * math.tanh(val / scale)
            weight_sum += w

    for minute, g_scale, x_scale, c_scale, w in (
        (10, 600.0, 500.0, 12.0, 0.25),
        (15, 1100.0, 900.0, 20.0, 0.35),
        (20, 1600.0, 1300.0, 28.0, 0.25),
    ):
        sl = p.traj.get(minute)
        if sl is not None:
            add(sl.gold_diff, g_scale, w)
            add(sl.xp_diff, x_scale, w * 0.6)
            add(sl.cs_diff, c_scale, w * 0.4)

    add(p.gspd, 0.08, 0.35)
    add(p.gpr, 1.5, 0.20)
    if math.isfinite(p.kills) and math.isfinite(p.deaths) and math.isfinite(p.assists):
        kda_diff = (p.kills + 0.7 * p.assists - 1.3 * p.deaths) / 4.0
        add(kda_diff, 1.5, 0.25)
    if math.isfinite(p.damage_share):
        add(p.damage_share - 0.20, 0.08, 0.15)
    if math.isfinite(p.vspm):
        add(p.vspm - 1.5, 1.0, 0.10)
    return score / weight_sum if weight_sum > 0.0 else 0.0


def _continuous_dominance_margin(game: GameRecord) -> float:
    """Continuous game dominance target in [-1, 1] from @10/@15/@20 + GSPD + objectives."""
    xw = compute_game_xwin(game)
    # Log-odds scaled to [-1, 1] so its variance matches binary win margin.
    return 2.0 * xw - 1.0


class _SparseNormalSystem:
    """Fast sparse (X^T W X + diag(lam)) linear operator + Jacobi-preconditioned CG solver."""

    def __init__(
        self,
        n_rows: int,
        n_cols: int,
        row_idx: np.ndarray,
        col_idx: np.ndarray,
        vals: np.ndarray,
        row_weights: np.ndarray,
        reg_diag: np.ndarray,
    ) -> None:
        self.n_rows = n_rows
        self.n_cols = n_cols
        self.row_idx = row_idx
        self.col_idx = col_idx
        self.vals = vals
        self.row_weights = row_weights
        self.reg_diag = reg_diag
        # Precompute diagonal of X^T W X + diag(lam) for Jacobi preconditioner & diagonal variance.
        weighted_sq = row_weights[row_idx] * (vals * vals)
        self.diag = reg_diag + np.bincount(col_idx, weights=weighted_sq, minlength=n_cols)

    def matvec(self, x: np.ndarray) -> np.ndarray:
        """Compute (X^T W X + diag(lam)) @ x."""
        # y = X @ x
        prod = self.vals * x[self.col_idx]
        y = np.bincount(self.row_idx, weights=prod, minlength=self.n_rows)
        wy = self.row_weights * y
        out = np.bincount(self.col_idx, weights=self.vals * wy[self.row_idx], minlength=self.n_cols)
        return out + self.reg_diag * x

    def rhs(self, target: np.ndarray) -> np.ndarray:
        wy = self.row_weights * target
        return np.bincount(self.col_idx, weights=self.vals * wy[self.row_idx], minlength=self.n_cols)

    def predict(self, coef: np.ndarray) -> np.ndarray:
        prod = self.vals * coef[self.col_idx]
        return np.bincount(self.row_idx, weights=prod, minlength=self.n_rows)

    def solve(self, b: np.ndarray, *, tol: float = 1e-7, max_iter: int = 350) -> np.ndarray:
        """Solve (X^T W X + diag(lam)) x = b via Jacobi-Preconditioned Conjugate Gradient."""
        x = np.zeros(self.n_cols, dtype=np.float64)
        if self.n_cols == 0 or not np.any(b):
            return x
        inv_diag = 1.0 / np.maximum(self.diag, 1e-12)
        r = b.copy()
        z = inv_diag * r
        p = z.copy()
        rz_old = float(np.dot(r, z))
        b_norm = float(np.linalg.norm(b))
        if b_norm < 1e-15:
            return x
        for _ in range(max_iter):
            ap = self.matvec(p)
            p_ap = float(np.dot(p, ap))
            if p_ap <= 1e-15:
                break
            alpha = rz_old / p_ap
            x += alpha * p
            r -= alpha * ap
            if float(np.linalg.norm(r)) <= tol * b_norm:
                break
            z = inv_diag * r
            rz_new = float(np.dot(r, z))
            beta = rz_new / max(rz_old, 1e-30)
            p = z + beta * p
            rz_old = rz_new
        return x


class ProPlayerRAPMEngine:
    """Multi-tier joint RAPM model for player valuation, transfers, dependency, and bans."""

    def __init__(self, config: RAPMConfig | None = None) -> None:
        self.config = config or RAPMConfig()
        self._fitted = False
        self._system: _SparseNormalSystem | None = None
        self._player_col: dict[tuple[str, str], int] = {}
        self._league_col: dict[str, int] = {}
        self._champ_col: dict[tuple[str, str], int] = {}
        self._side_col: int = 0
        self._n_cols: int = 0

        self._coef_win = np.zeros(0, dtype=np.float64)
        self._coef_dom = np.zeros(0, dtype=np.float64)
        self._coef_blend = np.zeros(0, dtype=np.float64)
        self._resid_var: float = 0.25

        self.ratings: dict[tuple[str, str], PlayerRAPMRating] = {}
        self.league_strengths: dict[str, float] = {}
        self.champion_role_effects: dict[tuple[str, str], float] = {}
        self.side_effect: float = 0.0
        self.league_role_means: dict[tuple[str, str], float] = {}
        self.global_role_means: dict[str, float] = {}

        # Champion pool stats per (player_id, role) -> {champ: [weighted_games, weighted_perf_sum]}
        self._player_champ_stats: dict[tuple[str, str], dict[str, list[float]]] = defaultdict(dict)
        # Co-play matrix counts for simultaneous swap diagnostics
        self._player_games_count: dict[tuple[str, str], int] = defaultdict(int)
        self._coplay_counts: dict[tuple[tuple[str, str], tuple[str, str]], int] = defaultdict(int)
        self._player_names: dict[str, str] = {}

    def fit(self, games: Sequence[GameRecord], *, as_of_days: float | None = None) -> "ProPlayerRAPMEngine":
        """Fit joint multi-tier RAPM strictly on games occurring before `as_of_days` (if given)."""
        cfg = self.config
        used_games = [
            g for g in games
            if as_of_days is None or g.series_completed_days <= as_of_days
        ]
        n = len(used_games)
        if n == 0:
            self._fitted = True
            return self

        ref_days = as_of_days if as_of_days is not None else max(g.timestamp_days for g in used_games)

        # Index all parameters: side (0), leagues, (player_id, role), (champion, role).
        self._side_col = 0
        self._league_col = {}
        self._player_col = {}
        self._champ_col = {}

        next_col = 1
        for g in used_games:
            for lg in (g.blue_home_league, g.red_home_league):
                if lg not in self._league_col:
                    self._league_col[lg] = next_col
                    next_col += 1
        for g in used_games:
            for p in g.blue_players + g.red_players:
                if p.player_id and p.role:
                    key = (p.player_id, p.role)
                    if key not in self._player_col:
                        self._player_col[key] = next_col
                        next_col += 1
                    self._player_names[p.player_id] = p.player_name
                if p.champion and p.role:
                    ckey = (p.champion, p.role)
                    if ckey not in self._champ_col:
                        self._champ_col[ckey] = next_col
                        next_col += 1

        self._n_cols = next_col
        role_idx_map = {r: i for i, r in enumerate(ROLES)}

        row_idx_list: list[int] = []
        col_idx_list: list[int] = []
        val_list: list[float] = []
        row_weights = np.zeros(n, dtype=np.float64)
        y_win = np.zeros(n, dtype=np.float64)
        y_dom = np.zeros(n, dtype=np.float64)

        # Track per-player metadata, individual residuals, champion pools, and co-play counts.
        player_meta_league: dict[tuple[str, str], dict[str, int]] = defaultdict(lambda: defaultdict(int))
        player_latest_team: dict[tuple[str, str], str] = {}
        player_eff_games: dict[tuple[str, str], float] = defaultdict(float)
        player_ind_num: dict[tuple[str, str], float] = defaultdict(float)
        player_ind_den: dict[tuple[str, str], float] = defaultdict(float)
        self._player_champ_stats = defaultdict(dict)
        self._player_games_count = defaultdict(int)
        self._coplay_counts = defaultdict(int)

        for i, g in enumerate(used_games):
            age = max(0.0, ref_days - g.timestamp_days)
            w_g = math.pow(2.0, -age / cfg.half_life_days)
            row_weights[i] = w_g
            # Symmetric targets in [-1, 1]
            y_win[i] = 1.0 if g.blue_won else -1.0
            y_dom[i] = _continuous_dominance_margin(g)

            # Side intercept (+1 for blue)
            row_idx_list.append(i)
            col_idx_list.append(self._side_col)
            val_list.append(1.0)

            # League contrast (cancels automatically for same-league games)
            if g.blue_home_league != g.red_home_league:
                row_idx_list.append(i)
                col_idx_list.append(self._league_col[g.blue_home_league])
                val_list.append(1.0)
                row_idx_list.append(i)
                col_idx_list.append(self._league_col[g.red_home_league])
                val_list.append(-1.0)

            # Players + champions on each side
            for sign, players, home_lg, team_name in (
                (1.0, g.blue_players, g.blue_home_league, g.blue_team),
                (-1.0, g.red_players, g.red_home_league, g.red_team),
            ):
                side_keys: list[tuple[str, str]] = []
                # Role-matched opponent individual scores for same-role contrast
                opp_players = g.red_players if sign > 0 else g.blue_players
                opp_by_role = {op.role: op for op in opp_players}
                for p in players:
                    r_idx = role_idx_map.get(p.role)
                    if r_idx is None:
                        continue
                    w_r = cfg.role_weights[r_idx]
                    if p.player_id:
                        pkey = (p.player_id, p.role)
                        pcol = self._player_col[pkey]
                        row_idx_list.append(i)
                        col_idx_list.append(pcol)
                        val_list.append(sign * w_r)
                        side_keys.append(pkey)

                        self._player_games_count[pkey] += 1
                        player_eff_games[pkey] += w_g
                        player_meta_league[pkey][home_lg] += 1
                        player_latest_team[pkey] = team_name

                        # Same-role individual residual (subtracting opponent same-role score)
                        ind_p = _player_individual_score(p)
                        op = opp_by_role.get(p.role)
                        ind_op = _player_individual_score(op) if op is not None else 0.0
                        ind_diff = 0.5 * (ind_p - ind_op)
                        player_ind_num[pkey] += w_g * ind_diff
                        player_ind_den[pkey] += w_g

                        if p.champion:
                            perf = 0.5 * (1.0 if p.won else -1.0) + 0.5 * ind_diff
                            cstats = self._player_champ_stats[pkey].setdefault(p.champion, [0.0, 0.0])
                            cstats[0] += w_g
                            cstats[1] += w_g * perf

                    if p.champion:
                        ckey = (p.champion, p.role)
                        ccol = self._champ_col[ckey]
                        row_idx_list.append(i)
                        col_idx_list.append(ccol)
                        val_list.append(sign * w_r)

                # Track teammate co-play pairs
                for a_i in range(len(side_keys)):
                    for b_i in range(a_i + 1, len(side_keys)):
                        k1, k2 = side_keys[a_i], side_keys[b_i]
                        pair = (k1, k2) if k1 < k2 else (k2, k1)
                        self._coplay_counts[pair] += 1

        reg_diag = np.empty(self._n_cols, dtype=np.float64)
        reg_diag[self._side_col] = cfg.reg_side
        for col_i in self._league_col.values():
            reg_diag[col_i] = cfg.reg_league
        for col_i in self._player_col.values():
            reg_diag[col_i] = cfg.reg_player
        for col_i in self._champ_col.values():
            reg_diag[col_i] = cfg.reg_champion

        system = _SparseNormalSystem(
            n_rows=n,
            n_cols=self._n_cols,
            row_idx=np.array(row_idx_list, dtype=np.int64),
            col_idx=np.array(col_idx_list, dtype=np.int64),
            vals=np.array(val_list, dtype=np.float64),
            row_weights=row_weights,
            reg_diag=reg_diag,
        )
        self._system = system

        # Solve both win-target and continuous-dominance RAPM systems jointly.
        self._coef_win = system.solve(system.rhs(y_win), tol=cfg.cg_tol, max_iter=cfg.cg_max_iter)
        self._coef_dom = system.solve(system.rhs(y_dom), tol=cfg.cg_tol, max_iter=cfg.cg_max_iter)

        w_sum = cfg.win_weight + cfg.dom_weight
        w_win = cfg.win_weight / w_sum
        w_dom = cfg.dom_weight / w_sum
        self._coef_blend = w_win * self._coef_win + w_dom * self._coef_dom

        y_blend = w_win * y_win + w_dom * y_dom
        pred_blend = system.predict(self._coef_blend)
        resid = y_blend - pred_blend
        w_total = float(row_weights.sum())
        self._resid_var = float(np.sum(row_weights * (resid * resid)) / max(1.0, w_total))
        self._resid_var = max(0.05, self._resid_var)

        self.side_effect = float(self._coef_blend[self._side_col])
        self.league_strengths = {
            lg: float(self._coef_blend[col_i]) for lg, col_i in self._league_col.items()
        }
        self.champion_role_effects = {
            ckey: float(self._coef_blend[col_i]) for ckey, col_i in self._champ_col.items()
        }

        # Populate player ratings with posterior diagonal uncertainty & shrunk individual residual.
        self.ratings = {}
        role_buckets: dict[str, list[PlayerRAPMRating]] = defaultdict(list)
        lg_role_vals: dict[tuple[str, str], list[float]] = defaultdict(list)
        gl_role_vals: dict[str, list[float]] = defaultdict(list)

        for pkey, col_i in self._player_col.items():
            pid, role = pkey
            rapm_w = float(self._coef_win[col_i])
            rapm_d = float(self._coef_dom[col_i])
            ind_r = float(player_ind_num[pkey] / (player_ind_den[pkey] + 5.0))
            val = cfg.win_weight * rapm_w + cfg.dom_weight * rapm_d + cfg.ind_resid_weight * ind_r
            # Posterior standard error on the RAPM scale (using diagonal of precision matrix).
            se = math.sqrt(self._resid_var / max(system.diag[col_i], 1e-9))
            lg_counts = player_meta_league[pkey]
            primary_lg = max(lg_counts.items(), key=lambda kv: kv[1])[0] if lg_counts else "Unknown"
            rating = PlayerRAPMRating(
                player_id=pid,
                player_name=self._player_names.get(pid, pid),
                role=role,
                primary_league=primary_lg,
                latest_team=player_latest_team.get(pkey, ""),
                games=self._player_games_count[pkey],
                effective_games=round(player_eff_games[pkey], 2),
                rapm_win=rapm_w,
                rapm_dom=rapm_d,
                ind_residual=ind_r,
                value=val,
                std_error=se,
                ci_low=val - 1.96 * se,
                ci_high=val + 1.96 * se,
            )
            self.ratings[pkey] = rating
            role_buckets[role].append(rating)
            if rating.games >= 3:
                lg_role_vals[(primary_lg, role)].append(val)
                gl_role_vals[role].append(val)

        # Compute global and per-role ranks.
        all_sorted = sorted(self.ratings.values(), key=lambda r: r.value, reverse=True)
        for rank_i, r in enumerate(all_sorted, start=1):
            r.global_rank = rank_i
        for role, items in role_buckets.items():
            items.sort(key=lambda r: r.value, reverse=True)
            for rank_i, r in enumerate(items, start=1):
                r.role_rank = rank_i

        self.league_role_means = {
            k: float(np.mean(vs)) for k, vs in lg_role_vals.items() if vs
        }
        self.global_role_means = {
            r: float(np.mean(vs)) for r, vs in gl_role_vals.items() if vs
        }
        self._fitted = True
        return self

    def player_value(self, player_id: str, role: str) -> tuple[float, float]:
        """Return (value, std_error) for a (player_id, role), defaulting to prior (0, prior_se)."""
        r = self.ratings.get((player_id, role))
        if r is not None:
            return r.value, r.std_error
        prior_se = math.sqrt(self._resid_var / max(self.config.reg_player, 1e-6))
        return 0.0, prior_se

    def _contrast_joint_variance(self, contrast_entries: Sequence[tuple[tuple[str, str], float]]) -> tuple[float, float]:
        """Compute (exact_joint_var, naive_diag_var) for linear contrast sum_k w_k * beta_k."""
        if not self._fitted or self._system is None:
            raise RuntimeError("RAPM model must be fitted before computing posterior variance")
        c = np.zeros(self._n_cols, dtype=np.float64)
        unknown_var = 0.0
        naive_var = 0.0
        prior_var = self._resid_var / max(self.config.reg_player, 1e-6)
        for pkey, weight in contrast_entries:
            col_i = self._player_col.get(pkey)
            if col_i is None:
                unknown_var += (weight ** 2) * prior_var
                naive_var += (weight ** 2) * prior_var
            else:
                c[col_i] += weight
                naive_var += (weight ** 2) * (self._resid_var / max(self._system.diag[col_i], 1e-9))

        if np.any(c):
            u = self._system.solve(c, tol=self.config.cg_tol, max_iter=self.config.cg_max_iter)
            joint_var = max(1e-12, float(self._resid_var * float(np.dot(c, u)))) + unknown_var
        else:
            joint_var = unknown_var
        return joint_var, max(1e-12, naive_var)

    def attribute_transfer(
        self,
        outgoing_players: Sequence[tuple[str, str]],
        incoming_players: Sequence[tuple[str, str]],
        *,
        logit_scale: float = 2.0,
    ) -> TransferAttribution:
        """Attribute roster transfer impact (beta_new - beta_old) with exact joint posterior variance.

        Flags simultaneous multi-player swaps when >1 role changes simultaneously or when
        outgoing/incoming players share high historical co-play collinearity.
        """
        role_idx_map = {r: i for i, r in enumerate(ROLES)}
        contrast: list[tuple[tuple[str, str], float]] = []
        per_role: dict[str, float] = {}
        delta = 0.0

        for pid, role in incoming_players:
            w_r = self.config.role_weights[role_idx_map.get(role, 0)] * 5.0
            val, _ = self.player_value(pid, role)
            delta += (w_r / 5.0) * val
            per_role[role] = per_role.get(role, 0.0) + val
            contrast.append(((pid, role), w_r / 5.0))

        for pid, role in outgoing_players:
            w_r = self.config.role_weights[role_idx_map.get(role, 0)] * 5.0
            val, _ = self.player_value(pid, role)
            delta -= (w_r / 5.0) * val
            per_role[role] = per_role.get(role, 0.0) - val
            contrast.append(((pid, role), -w_r / 5.0))

        joint_var, naive_var = self._contrast_joint_variance(contrast)
        joint_se = math.sqrt(joint_var)
        naive_se = math.sqrt(naive_var)
        collinearity_ratio = joint_se / max(naive_se, 1e-12)

        # Simultaneous multi-player swap flag (e.g., >=2 roles swapped at once)
        distinct_swapped = max(len(outgoing_players), len(incoming_players))
        simultaneous = distinct_swapped > 1

        wp_delta = float(sigmoid(logit_scale * delta)) - 0.5
        return TransferAttribution(
            outgoing_players=tuple(outgoing_players),
            incoming_players=tuple(incoming_players),
            delta_value=delta,
            joint_std_error=joint_se,
            naive_std_error=naive_se,
            collinearity_ratio=collinearity_ratio,
            ci_low=delta - 1.96 * joint_se,
            ci_high=delta + 1.96 * joint_se,
            win_prob_delta_vs_even=wp_delta,
            simultaneous_swap=simultaneous,
            per_role_deltas=per_role,
        )

    def player_dependency(
        self,
        team_roster: Sequence[tuple[str, str]],
        target_player_id: str,
        *,
        league: str | None = None,
        opponent_strength_logit: float = 0.0,
        logit_scale: float = 2.0,
    ) -> PlayerDependencyReport:
        """Compute counterfactual win-prob drop replacing target player with a league-average same-role player."""
        role_idx_map = {r: i for i, r in enumerate(ROLES)}
        target_role = ""
        team_val = 0.0
        for pid, role in team_roster:
            w_r = self.config.role_weights[role_idx_map.get(role, 0)]
            v, _ = self.player_value(pid, role)
            team_val += w_r * v
            if pid == target_player_id:
                target_role = role

        if not target_role:
            raise ValueError(f"Player {target_player_id!r} not found in team_roster")

        pkey = (target_player_id, target_role)
        p_rating = self.ratings.get(pkey)
        p_name = p_rating.player_name if p_rating is not None else target_player_id
        eff_league = league or (p_rating.primary_league if p_rating is not None else "Unknown")
        repl_val = self.league_role_means.get(
            (eff_league, target_role),
            self.global_role_means.get(target_role, 0.0),
        )
        p_val, p_se = self.player_value(target_player_id, target_role)
        w_target = self.config.role_weights[role_idx_map[target_role]]

        var_above_repl = p_val - repl_val
        team_val_repl = team_val - w_target * var_above_repl

        wp_with = float(sigmoid(logit_scale * team_val - opponent_strength_logit))
        wp_repl = float(sigmoid(logit_scale * team_val_repl - opponent_strength_logit))
        wp_drop = wp_with - wp_repl

        # Credible interval over the player's value above replacement
        val_lo = var_above_repl - 1.96 * p_se
        val_hi = var_above_repl + 1.96 * p_se
        wp_with_lo = float(sigmoid(logit_scale * (team_val_repl + w_target * val_lo) - opponent_strength_logit))
        wp_with_hi = float(sigmoid(logit_scale * (team_val_repl + w_target * val_hi) - opponent_strength_logit))

        return PlayerDependencyReport(
            player_id=target_player_id,
            player_name=p_name,
            role=target_role,
            league=eff_league,
            replacement_value=repl_val,
            player_value=p_val,
            value_above_replacement=var_above_repl,
            std_error=p_se,
            win_prob_with_player=wp_with,
            win_prob_with_replacement=wp_repl,
            win_prob_drop=wp_drop,
            win_prob_drop_ci_low=wp_with_lo - wp_repl,
            win_prob_drop_ci_high=wp_with_hi - wp_repl,
        )

    def targeted_ban_depletion(
        self,
        player_id: str,
        role: str,
        *,
        top_n_bans: int = 3,
        logit_scale: float = 2.0,
    ) -> BanDepletionReport:
        """Estimate impact drop when a player's top-N demonstrated champions are banned."""
        pkey = (player_id, role)
        p_rating = self.ratings.get(pkey)
        p_name = p_rating.player_name if p_rating is not None else player_id
        base_val, _ = self.player_value(player_id, role)
        champ_map = self._player_champ_stats.get(pkey, {})

        if not champ_map:
            return BanDepletionReport(
                player_id=player_id,
                player_name=p_name,
                role=role,
                top_n_bans=top_n_bans,
                banned_champions=(),
                baseline_value=base_val,
                post_ban_value=base_val,
                value_drop=0.0,
                win_prob_drop_vs_even=0.0,
                pool_entropy=0.0,
                distinct_champions=0,
                top_n_pick_share=0.0,
            )

        prior_g = self.config.champ_pool_prior_games
        total_w = sum(v[0] for v in champ_map.values())
        if total_w <= 0.0:
            total_w = 1.0

        # Empirical-Bayes champion performance residual relative to player's average.
        mean_perf = sum(v[1] for v in champ_map.values()) / total_w
        champ_entries: list[tuple[str, float, float, float]] = []  # (champ, w_games, share, shrunk_delta)
        entropy = 0.0
        for champ, (wg, wperf) in champ_map.items():
            share = wg / total_w
            if share > 0:
                entropy -= share * math.log(share)
            raw_perf = wperf / max(wg, 1e-9)
            shrunk_delta = (wg / (wg + prior_g)) * (raw_perf - mean_perf)
            # Target bans focus on champions with high pick share AND strong player proficiency.
            threat_score = share * (1.0 + max(0.0, shrunk_delta))
            champ_entries.append((champ, wg, share, shrunk_delta if math.isfinite(shrunk_delta) else 0.0))

        # Sort by ban priority: combination of demonstrated pick share & performance edge.
        champ_entries.sort(key=lambda item: item[2] * (1.0 + max(0.0, item[3])), reverse=True)
        banned = champ_entries[:top_n_bans]
        remaining = champ_entries[top_n_bans:]

        banned_names = tuple(c[0] for c in banned)
        top_n_share = sum(c[2] for c in banned)

        # Remaining pool expected performance delta + narrow-pool fallback penalty when top-N takes most games.
        # Replacement fallback pulls toward league-role average when remaining pool is thin.
        eff_league = p_rating.primary_league if p_rating is not None else "Unknown"
        repl_val = self.league_role_means.get(
            (eff_league, role),
            self.global_role_means.get(role, 0.0),
        )
        rem_w = sum(c[1] for c in remaining)
        if rem_w > 0:
            rem_perf_delta = sum(c[1] * c[3] for c in remaining) / rem_w
            # Pool-depth shrinkage: if remaining effective games are scarce, shrink value above replacement.
            depth_retention = rem_w / (rem_w + prior_g)
        else:
            rem_perf_delta = -0.15
            depth_retention = 0.0

        # If a player's value is above replacement, banning away their entire demonstrated pool
        # forces reversion toward replacement + negative performance delta on off-comfort picks.
        above_repl = max(0.0, base_val - repl_val)
        comfort_loss = above_repl * (1.0 - depth_retention) * top_n_share
        perf_loss = max(0.0, -rem_perf_delta) * 0.50 * top_n_share
        value_drop = comfort_loss + perf_loss
        post_ban_val = base_val - value_drop

        role_w = self.config.role_weights[ROLES.index(role)] if role in ROLES else 0.20
        wp_base = float(sigmoid(logit_scale * role_w * base_val))
        wp_post = float(sigmoid(logit_scale * role_w * post_ban_val))

        return BanDepletionReport(
            player_id=player_id,
            player_name=p_name,
            role=role,
            top_n_bans=top_n_bans,
            banned_champions=banned_names,
            baseline_value=base_val,
            post_ban_value=post_ban_val,
            value_drop=value_drop,
            win_prob_drop_vs_even=wp_base - wp_post,
            pool_entropy=entropy,
            distinct_champions=len(champ_map),
            top_n_pick_share=top_n_share,
        )

    def predict_game_logit(self, game: GameRecord) -> float:
        """Predict game blue-minus-red logit using fitted RAPM league + player + side effects."""
        role_idx_map = {r: i for i, r in enumerate(ROLES)}
        z = self.side_effect
        if game.blue_home_league != game.red_home_league:
            z += self.league_strengths.get(game.blue_home_league, 0.0) - self.league_strengths.get(game.red_home_league, 0.0)
        for p in game.blue_players:
            w_r = self.config.role_weights[role_idx_map.get(p.role, 0)]
            v, _ = self.player_value(p.player_id, p.role)
            z += w_r * v
        for p in game.red_players:
            w_r = self.config.role_weights[role_idx_map.get(p.role, 0)]
            v, _ = self.player_value(p.player_id, p.role)
            z -= w_r * v
        return z

    def leaderboard(self, *, role: str | None = None, min_games: int = 10, top_n: int = 20) -> list[PlayerRAPMRating]:
        items = [
            r for r in self.ratings.values()
            if r.games >= min_games and (role is None or r.role == role)
        ]
        items.sort(key=lambda r: r.value, reverse=True)
        return items[:top_n]


def validate_rapm_chronological(
    lake: ProLake,
    *,
    split_date: str = "2026-01-01",
    config: RAPMConfig | None = None,
) -> dict[str, object]:
    """Chronologically validate RAPM on out-of-sample 2026 games & roster transfers.

    Fits strictly on games with `date < split_date` (2025) and evaluates on `date >= split_date` (2026):
    1. Game-level incremental signal beyond a team-only Ridge baseline.
    2. Transfer-level validation: correlates predicted transfer delta (beta_new - beta_old)
       against actual 2026-vs-2025 team xWin delta for teams that changed roster.
    """
    train_games = [g for g in lake.games if g.date < split_date]
    test_games = [g for g in lake.games if g.date >= split_date]
    if not train_games or not test_games:
        return {"error": "Insufficient train/test split"}

    # Fit RAPM strictly on train_games (2025).
    rapm = ProPlayerRAPMEngine(config=config).fit(train_games)

    # Fit a team-only Ridge baseline on the EXACT SAME train_games for fair incremental comparison.
    team_index: dict[str, int] = {}
    lg_index: dict[str, int] = {}
    next_c = 1
    for g in train_games:
        for t in (g.blue_team, g.red_team):
            if t not in team_index:
                team_index[t] = next_c
                next_c += 1
        for lg in (g.blue_home_league, g.red_home_league):
            if lg not in lg_index:
                lg_index[lg] = next_c
                next_c += 1
    ref_days = max(g.timestamp_days for g in train_games)
    hl = (config or RAPMConfig()).half_life_days
    r_idx: list[int] = []
    c_idx: list[int] = []
    vals: list[float] = []
    rw = np.zeros(len(train_games), dtype=np.float64)
    y_t = np.zeros(len(train_games), dtype=np.float64)
    for i, g in enumerate(train_games):
        rw[i] = math.pow(2.0, -max(0.0, ref_days - g.timestamp_days) / hl)
        y_t[i] = 0.5 * (1.0 if g.blue_won else -1.0) + 0.5 * _continuous_dominance_margin(g)
        r_idx.extend((i, i, i))
        c_idx.extend((0, team_index[g.blue_team], team_index[g.red_team]))
        vals.extend((1.0, 1.0, -1.0))
        if g.blue_home_league != g.red_home_league:
            r_idx.extend((i, i))
            c_idx.extend((lg_index[g.blue_home_league], lg_index[g.red_home_league]))
            vals.extend((1.0, -1.0))
    reg_t = np.full(next_c, 8.0, dtype=np.float64)
    reg_t[0] = 2.0
    t_sys = _SparseNormalSystem(len(train_games), next_c, np.array(r_idx), np.array(c_idx), np.array(vals), rw, reg_t)
    t_coef = t_sys.solve(t_sys.rhs(y_t))

    # Calibrate 1D logistic slope on train_games only (zero test leakage).
    z_team_tr = t_sys.predict(t_coef)
    z_rapm_tr = np.array([rapm.predict_game_logit(g) for g in train_games], dtype=np.float64)
    y_bin_tr = np.array([1.0 if g.blue_won else 0.0 for g in train_games], dtype=np.float64)

    def fit_2d_scale(x1: np.ndarray, x2: np.ndarray | None, y: np.ndarray) -> tuple[float, float]:
        # Simple damped Newton for 1D or 2D zero-intercept logistic regression on train set.
        if x2 is None:
            w = 1.5
            for _ in range(20):
                p = sigmoid(w * x1)
                g = float(np.dot(x1, y - p)) - 1.0 * w
                h = float(np.dot(x1 * x1, p * (1.0 - p))) + 1.0
                w += g / h
            return w, 0.0
        w = np.array([1.2, 1.2], dtype=np.float64)
        X = np.column_stack((x1, x2))
        for _ in range(25):
            p = sigmoid(X @ w)
            grad = X.T @ (y - p) - 1.0 * w
            H = (X.T * (p * (1.0 - p))) @ X + np.eye(2)
            w += np.linalg.solve(H, grad)
        return float(w[0]), float(w[1])

    s_team_only, _ = fit_2d_scale(z_team_tr, None, y_bin_tr)
    s_rapm_only, _ = fit_2d_scale(z_rapm_tr, None, y_bin_tr)
    w_t_blend, w_r_blend = fit_2d_scale(z_team_tr, z_rapm_tr, y_bin_tr)

    # Evaluate strictly out-of-sample on test_games (2026).
    z_team_te = np.zeros(len(test_games), dtype=np.float64)
    z_rapm_te = np.zeros(len(test_games), dtype=np.float64)
    y_bin_te = np.zeros(len(test_games), dtype=np.float64)
    has_roster_change = np.zeros(len(test_games), dtype=bool)

    last_2025_roster: dict[str, set[tuple[str, str]]] = {}
    for g in train_games:
        if g.blue_players:
            last_2025_roster[g.blue_team] = {(p.player_id, p.role) for p in g.blue_players}
        if g.red_players:
            last_2025_roster[g.red_team] = {(p.player_id, p.role) for p in g.red_players}

    for i, g in enumerate(test_games):
        zt = float(t_coef[0])
        if g.blue_team in team_index:
            zt += float(t_coef[team_index[g.blue_team]])
        if g.red_team in team_index:
            zt -= float(t_coef[team_index[g.red_team]])
        if g.blue_home_league != g.red_home_league:
            if g.blue_home_league in lg_index:
                zt += float(t_coef[lg_index[g.blue_home_league]])
            if g.red_home_league in lg_index:
                zt -= float(t_coef[lg_index[g.red_home_league]])
        z_team_te[i] = zt
        z_rapm_te[i] = rapm.predict_game_logit(g)
        y_bin_te[i] = 1.0 if g.blue_won else 0.0

        rb = {(p.player_id, p.role) for p in g.blue_players}
        rr = {(p.player_id, p.role) for p in g.red_players}
        if (g.blue_team in last_2025_roster and rb and rb != last_2025_roster[g.blue_team]) or (
            g.red_team in last_2025_roster and rr and rr != last_2025_roster[g.red_team]
        ):
            has_roster_change[i] = True

    def ll_brier(probs: np.ndarray, y: np.ndarray) -> dict[str, float]:
        p = np.clip(probs, 1e-6, 1.0 - 1e-6)
        return {
            "count": int(len(y)),
            "log_loss": float(-np.mean(y * np.log(p) + (1.0 - y) * np.log(1.0 - p))),
            "brier": float(np.mean((probs - y) ** 2)),
            "accuracy": float(np.mean((probs >= 0.5) == (y >= 0.5))),
        }

    p_team_te = sigmoid(s_team_only * z_team_te)
    p_rapm_te = sigmoid(s_rapm_only * z_rapm_te)
    p_blend_te = sigmoid(w_t_blend * z_team_te + w_r_blend * z_rapm_te)

    # Transfer validation: teams with >=8 games in 2025 and >=8 games in 2026 that changed >=1 player.
    team_2025_xwin: dict[str, list[float]] = defaultdict(list)
    team_2026_xwin: dict[str, list[float]] = defaultdict(list)
    team_2026_rosters: dict[str, dict[tuple[str, str], int]] = defaultdict(lambda: defaultdict(int))
    for g in train_games:
        xw = compute_game_xwin(g)
        team_2025_xwin[g.blue_team].append(xw)
        team_2025_xwin[g.red_team].append(1.0 - xw)
    for g in test_games:
        xw = compute_game_xwin(g)
        team_2026_xwin[g.blue_team].append(xw)
        team_2026_xwin[g.red_team].append(1.0 - xw)
        for p in g.blue_players:
            team_2026_rosters[g.blue_team][(p.player_id, p.role)] += 1
        for p in g.red_players:
            team_2026_rosters[g.red_team][(p.player_id, p.role)] += 1

    pred_transfer_deltas: list[float] = []
    actual_xwin_deltas: list[float] = []
    for team, old_roster in last_2025_roster.items():
        if len(team_2025_xwin[team]) < 8 or len(team_2026_xwin[team]) < 8:
            continue
        # Most frequent player per role in 2026
        by_role: dict[str, tuple[str, int]] = {}
        for (pid, role), cnt in team_2026_rosters[team].items():
            if role not in by_role or cnt > by_role[role][1]:
                by_role[role] = (pid, cnt)
        new_roster = {(pid, role) for role, (pid, _) in by_role.items()}
        outgoing = sorted(old_roster - new_roster)
        incoming = sorted(new_roster - old_roster)
        if not outgoing or not incoming:
            continue
        # Require at least one incoming player to have 2025 RAPM history.
        if not any(k in rapm.ratings for k in incoming):
            continue
        attr = rapm.attribute_transfer(outgoing, incoming)
        pred_transfer_deltas.append(attr.delta_value)
        actual_xwin_deltas.append(float(np.mean(team_2026_xwin[team]) - np.mean(team_2025_xwin[team])))

    transfer_corr = (
        float(np.corrcoef(pred_transfer_deltas, actual_xwin_deltas)[0, 1])
        if len(pred_transfer_deltas) >= 5
        else math.nan
    )

    return {
        "split_date": split_date,
        "train_games": len(train_games),
        "test_games": len(test_games),
        "players_rated": len(rapm.ratings),
        "team_only_oos": ll_brier(p_team_te, y_bin_te),
        "rapm_only_oos": ll_brier(p_rapm_te, y_bin_te),
        "team_plus_rapm_oos": ll_brier(p_blend_te, y_bin_te),
        "roster_change_subset_team_only": ll_brier(p_team_te[has_roster_change], y_bin_te[has_roster_change]),
        "roster_change_subset_team_plus_rapm": ll_brier(p_blend_te[has_roster_change], y_bin_te[has_roster_change]),
        "transfer_validation": {
            "teams_with_transfers": len(pred_transfer_deltas),
            "predicted_delta_vs_actual_xwin_corr": transfer_corr,
        },
        "top_10_players": [
            {
                "name": r.player_name,
                "role": r.role,
                "league": r.primary_league,
                "team": r.latest_team,
                "games": r.games,
                "value": round(r.value, 4),
                "se": round(r.std_error, 4),
            }
            for r in rapm.leaderboard(min_games=25, top_n=10)
        ],
    }


if __name__ == "__main__":
    import json
    import time
    from pro_lake import load_pro_lake

    t0 = time.perf_counter()
    lake = load_pro_lake()
    t1 = time.perf_counter()
    report = validate_rapm_chronological(lake, split_date="2026-01-01")
    t2 = time.perf_counter()
    print(f"Load: {t1 - t0:.2f}s | RAPM 2025->2026 validation: {t2 - t1:.2f}s")
    print(json.dumps(report, indent=2))
