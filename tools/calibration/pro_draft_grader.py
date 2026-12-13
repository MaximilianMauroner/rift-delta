"""Pro Draft Grader & Pre-Draft vs Post-Draft Forecast Engine.

Fits an unconfounded residual draft model strictly on top of pre-draft logits using:
- Patch-shrunk L2-regularized champion-role main effects.
- Low-rank + pairwise Empirical-Bayes champion synergies (ally-ally) and counters (enemy-enemy & lane).
- Player-champion proficiency residuals (shrunk over player & champion baselines).
- Side + decoupled firstPick (2026 rules) + Fearless Draft prior-series ban pool enforcement.

Outputs:
1. Pre-draft win probability.
2. Post-draft win probability (strictly team-swap antisymmetric).
3. Turn-by-turn Draft Grades (20 turns: 10 bans + 10 picks) comparing every pick
   and ban against the exact legal champion pool available at that turn.
"""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass
from typing import Sequence

import numpy as np

from pro_dominance import logit, sigmoid
from pro_lake import GameRecord, ProLake, ROLES, compute_game_xwin
from pro_state_space import ProStateSpaceEngine, StateSpaceConfig


@dataclass(slots=True)
class DraftModelConfig:
    reg_champ_role: float = 24.0
    reg_patch_champ: float = 18.0
    reg_lane_counter: float = 20.0
    reg_synergy: float = 28.0
    reg_counter: float = 28.0
    reg_player_champ: float = 12.0
    low_rank_dim: int = 8
    low_rank_reg: float = 20.0
    xwin_blend: float = 0.45
    # Residual calibration weights fitted on training fold only
    draft_scale_reg: float = 4.0


@dataclass(slots=True)
class DraftTurnGrade:
    turn: int
    phase: str  # "ban1", "pick1", "ban2", "pick2"
    action: str  # "ban" or "pick"
    side: str    # "blue" or "red"
    champion: str
    legal_pool_size: int
    action_score: float
    best_alternative: str
    best_alternative_score: float
    regret_logit: float
    regret_wp: float
    grade: str


@dataclass(slots=True)
class DraftEvaluation:
    game_id: str
    first_pick_side: str
    pre_draft_prob_blue: float
    post_draft_prob_blue: float
    draft_wp_shift_blue: float
    draft_logit_blue: float
    components: dict[str, float]
    blue_draft_grade: str
    red_draft_grade: str
    fearless_excluded_count: int
    turns: list[DraftTurnGrade]


def _score_to_letter_grade(regret_wp: float) -> str:
    if regret_wp <= 0.002:
        return "A+"
    if regret_wp <= 0.006:
        return "A"
    if regret_wp <= 0.012:
        return "B+"
    if regret_wp <= 0.020:
        return "B"
    if regret_wp <= 0.032:
        return "C"
    if regret_wp <= 0.050:
        return "D"
    return "F"


def _draft_turn_schedule(first_pick_side: str) -> list[tuple[str, str, str, int]]:
    """Return the 20 standard Pro draft turns as (phase, action, side, slot_0_to_4)."""
    fp = "red" if first_pick_side == "red" else "blue"
    sp = "blue" if fp == "red" else "red"
    return [
        # Phase 1 Bans (6)
        ("ban1", "ban", fp, 0),
        ("ban1", "ban", sp, 0),
        ("ban1", "ban", fp, 1),
        ("ban1", "ban", sp, 1),
        ("ban1", "ban", fp, 2),
        ("ban1", "ban", sp, 2),
        # Phase 1 Picks (6): 1-2-2-1
        ("pick1", "pick", fp, 0),
        ("pick1", "pick", sp, 0),
        ("pick1", "pick", sp, 1),
        ("pick1", "pick", fp, 1),
        ("pick1", "pick", fp, 2),
        ("pick1", "pick", sp, 2),
        # Phase 2 Bans (4): SP bans first
        ("ban2", "ban", sp, 3),
        ("ban2", "ban", fp, 3),
        ("ban2", "ban", sp, 4),
        ("ban2", "ban", fp, 4),
        # Phase 2 Picks (4): SP-FP-FP-SP
        ("pick2", "pick", sp, 3),
        ("pick2", "pick", fp, 3),
        ("pick2", "pick", fp, 4),
        ("pick2", "pick", sp, 4),
    ]


class ProDraftGrader:
    """Unconfounded residual Pro Draft model + Fearless-aware turn-by-turn grader."""

    def __init__(self, config: DraftModelConfig | None = None) -> None:
        self.config = config or DraftModelConfig()
        # Main effects: (champion, role) -> effect, and (patch, champion, role) -> residual
        self.champ_role_effect: dict[tuple[str, str], float] = {}
        self.patch_champ_role_delta: dict[tuple[str, str, str], float] = {}
        # Pairwise effects (antisymmetric counters, symmetric synergies)
        self.lane_counter: dict[tuple[str, str, str], float] = {}  # (role, champ_a, champ_b)
        self.synergy_pair: dict[tuple[str, str], float] = {}       # sorted (c1, c2)
        self.counter_pair: dict[tuple[str, str], float] = {}       # (c_a, c_b) antisymmetric
        # Low-rank synergy & counter embeddings
        self._champ_to_idx: dict[str, int] = {}
        self._syn_embed: np.ndarray = np.zeros((0, 0), dtype=np.float64)
        self._ctr_u: np.ndarray = np.zeros((0, 0), dtype=np.float64)
        self._ctr_v: np.ndarray = np.zeros((0, 0), dtype=np.float64)
        # Player-champion proficiency residual: (player_id, role, champion) -> effect
        self.player_champ_prof: dict[tuple[str, str, str], float] = {}
        self.player_champ_games: dict[tuple[str, str, str], int] = {}
        # Role candidate universes (champion -> role frequency) for legal-pool grading
        self.role_champions: dict[str, list[str]] = {r: [] for r in ROLES}
        self.champion_primary_role: dict[str, str] = {}
        self.all_champions: set[str] = set()
        # Learned feature weights on [main, patch_delta, synergy, counter, lane_counter, player_prof]
        self.component_weights: np.ndarray = np.array([0.40, 0.25, 0.20, 0.20, 0.25, 0.35], dtype=np.float64)
        self._fitted = False

    def _fit_tables(
        self,
        games: Sequence[GameRecord],
        pre_p: np.ndarray,
    ) -> None:
        """Fit Empirical-Bayes draft tables on `games` using `pre_p` as offset."""
        cfg = self.config
        n = len(games)
        if n == 0:
            return

        y_bin = np.array([1.0 if g.blue_won else 0.0 for g in games], dtype=np.float64)
        y_xw = np.array([compute_game_xwin(g) for g in games], dtype=np.float64)
        y_target = (1.0 - cfg.xwin_blend) * y_bin + cfg.xwin_blend * y_xw
        resid = y_target - pre_p

        # 1. Empirical-Bayes champion-role main effects & role universes.
        cr_num: dict[tuple[str, str], float] = defaultdict(float)
        cr_den: dict[tuple[str, str], float] = defaultdict(float)
        role_champ_counts: dict[str, dict[str, int]] = {r: defaultdict(int) for r in ROLES}
        champ_role_counts: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        self.all_champions = set()

        for i, g in enumerate(games):
            r_val = float(resid[i])
            for side_sign, picks in ((1.0, g.draft.blue_role_picks), (-1.0, g.draft.red_role_picks)):
                for role, champ in zip(ROLES, picks):
                    if not champ:
                        continue
                    key = (champ, role)
                    cr_num[key] += side_sign * r_val
                    cr_den[key] += 1.0
                    role_champ_counts[role][champ] += 1
                    champ_role_counts[champ][role] += 1
                    self.all_champions.add(champ)

        self.champ_role_effect = {
            k: cr_num[k] / (cr_den[k] + cfg.reg_champ_role) for k in cr_den
        }
        for role in ROLES:
            ranked = sorted(role_champ_counts[role].items(), key=lambda kv: kv[1], reverse=True)
            self.role_champions[role] = [c for c, cnt in ranked if cnt >= 2] or [c for c, _ in ranked]
        for champ, rmap in champ_role_counts.items():
            self.champion_primary_role[champ] = max(rmap.items(), key=lambda kv: kv[1])[0]

        # 2. Patch-specific champion-role delta (shrunk toward global champ-role effect).
        pcr_num: dict[tuple[str, str, str], float] = defaultdict(float)
        pcr_den: dict[tuple[str, str, str], float] = defaultdict(float)
        for i, g in enumerate(games):
            if not g.patch:
                continue
            r_val = float(resid[i])
            for side_sign, picks in ((1.0, g.draft.blue_role_picks), (-1.0, g.draft.red_role_picks)):
                for role, champ in zip(ROLES, picks):
                    if not champ:
                        continue
                    base = self.champ_role_effect.get((champ, role), 0.0)
                    key = (g.patch, champ, role)
                    pcr_num[key] += side_sign * r_val - base
                    pcr_den[key] += 1.0
        self.patch_champ_role_delta = {
            k: pcr_num[k] / (pcr_den[k] + cfg.reg_patch_champ) for k in pcr_den
        }

        # 3. Same-role lane counters (exact antisymmetry) + ally synergies + cross-team counters.
        lane_num: dict[tuple[str, str, str], float] = defaultdict(float)
        lane_den: dict[tuple[str, str, str], float] = defaultdict(float)
        syn_num: dict[tuple[str, str], float] = defaultdict(float)
        syn_den: dict[tuple[str, str], float] = defaultdict(float)
        ctr_num: dict[tuple[str, str], float] = defaultdict(float)
        ctr_den: dict[tuple[str, str], float] = defaultdict(float)

        for i, g in enumerate(games):
            main_b = sum(self.champ_role_effect.get((c, r), 0.0) for r, c in zip(ROLES, g.draft.blue_role_picks) if c)
            main_r = sum(self.champ_role_effect.get((c, r), 0.0) for r, c in zip(ROLES, g.draft.red_role_picks) if c)
            r2 = float(resid[i]) - 0.5 * (main_b - main_r)

            for role, cb, cr in zip(ROLES, g.draft.blue_role_picks, g.draft.red_role_picks):
                if cb and cr and cb != cr:
                    if cb < cr:
                        lane_num[(role, cb, cr)] += r2
                        lane_den[(role, cb, cr)] += 1.0
                    else:
                        lane_num[(role, cr, cb)] -= r2
                        lane_den[(role, cr, cb)] += 1.0

            b_champs = [c for c in g.draft.blue_role_picks if c]
            r_champs = [c for c in g.draft.red_role_picks if c]
            for a_i in range(len(b_champs)):
                for b_i in range(a_i + 1, len(b_champs)):
                    c1, c2 = (b_champs[a_i], b_champs[b_i]) if b_champs[a_i] < b_champs[b_i] else (b_champs[b_i], b_champs[a_i])
                    syn_num[(c1, c2)] += r2
                    syn_den[(c1, c2)] += 1.0
            for a_i in range(len(r_champs)):
                for b_i in range(a_i + 1, len(r_champs)):
                    c1, c2 = (r_champs[a_i], r_champs[b_i]) if r_champs[a_i] < r_champs[b_i] else (r_champs[b_i], r_champs[a_i])
                    syn_num[(c1, c2)] -= r2
                    syn_den[(c1, c2)] += 1.0

            for cb in b_champs:
                for cr in r_champs:
                    if cb == cr:
                        continue
                    if cb < cr:
                        ctr_num[(cb, cr)] += r2
                        ctr_den[(cb, cr)] += 1.0
                    else:
                        ctr_num[(cr, cb)] -= r2
                        ctr_den[(cr, cb)] += 1.0

        self.lane_counter = {
            k: lane_num[k] / (lane_den[k] + cfg.reg_lane_counter) for k in lane_den
        }
        self.synergy_pair = {
            k: syn_num[k] / (syn_den[k] + cfg.reg_synergy) for k in syn_den
        }
        self.counter_pair = {
            k: ctr_num[k] / (ctr_den[k] + cfg.reg_counter) for k in ctr_den
        }

        # 4. Low-rank SVD factorization of synergy (symmetric) & counter (skew-symmetric) matrices.
        champs_sorted = sorted(self.all_champions)
        self._champ_to_idx = {c: i for i, c in enumerate(champs_sorted)}
        m = len(champs_sorted)
        if m >= 2:
            k_dim = min(cfg.low_rank_dim, m - 1)
            syn_mat = np.zeros((m, m), dtype=np.float64)
            for (c1, c2), val in self.synergy_pair.items():
                i1, i2 = self._champ_to_idx[c1], self._champ_to_idx[c2]
                syn_mat[i1, i2] = val
                syn_mat[i2, i1] = val
            eigvals, eigvecs = np.linalg.eigh(syn_mat)
            top_idx = np.argsort(np.abs(eigvals))[::-1][:k_dim]
            pos_idx = [idx for idx in top_idx if eigvals[idx] > 0]
            if pos_idx:
                self._syn_embed = eigvecs[:, pos_idx] * np.sqrt(eigvals[pos_idx])[None, :]
            else:
                self._syn_embed = np.zeros((m, 1), dtype=np.float64)

            ctr_mat = np.zeros((m, m), dtype=np.float64)
            for (c1, c2), val in self.counter_pair.items():
                i1, i2 = self._champ_to_idx[c1], self._champ_to_idx[c2]
                ctr_mat[i1, i2] = val
                ctr_mat[i2, i1] = -val
            u, s, vt = np.linalg.svd(ctr_mat, full_matrices=False)
            self._ctr_u = u[:, :k_dim] * np.sqrt(s[:k_dim])[None, :]
            self._ctr_v = vt[:k_dim, :].T * np.sqrt(s[:k_dim])[None, :]

        # 5. Player-champion proficiency residuals (shrunk over player & champion baselines).
        pc_num: dict[tuple[str, str, str], float] = defaultdict(float)
        pc_den: dict[tuple[str, str, str], float] = defaultdict(float)
        self.player_champ_games = defaultdict(int)
        for i, g in enumerate(games):
            r_val = float(resid[i])
            for side_sign, players in ((1.0, g.blue_players), (-1.0, g.red_players)):
                for p in players:
                    if not p.player_id or not p.champion or not p.role:
                        continue
                    c_eff = self.champ_role_effect.get((p.champion, p.role), 0.0)
                    key = (p.player_id, p.role, p.champion)
                    pc_num[key] += side_sign * r_val - c_eff
                    pc_den[key] += 1.0
                    self.player_champ_games[key] += 1
        self.player_champ_prof = {
            k: pc_num[k] / (pc_den[k] + cfg.reg_player_champ) for k in pc_den
        }

    def fit(
        self,
        games: Sequence[GameRecord],
        pre_draft_probs_blue: Sequence[float] | np.ndarray,
    ) -> "ProDraftGrader":
        """Fit all draft effects strictly on training games using out-of-fold weight calibration."""
        cfg = self.config
        n = len(games)
        if n == 0:
            self._fitted = True
            return self
        pre_p = np.clip(np.asarray(pre_draft_probs_blue, dtype=np.float64), 1e-4, 1.0 - 1e-4)
        if len(pre_p) != n:
            raise ValueError("pre_draft_probs_blue length must match games length")

        # Out-of-fold chronological calibration of component weights (strictly zero overlap
        # between table-fitting prefix and weight-calibration suffix).
        cal_split = max(1, int(0.60 * n))
        if n >= 12 and cal_split < n:
            sub = ProDraftGrader(config=cfg)
            sub._fit_tables(games[:cal_split], pre_p[:cal_split])
            X_cal = np.zeros((n - cal_split, 6), dtype=np.float64)
            for j, idx in enumerate(range(cal_split, n)):
                comps = sub.raw_draft_components(games[idx])
                X_cal[j] = [
                    comps["main"],
                    comps["patch_delta"],
                    comps["synergy"],
                    comps["counter"],
                    comps["lane_counter"],
                    comps["player_prof"],
                ]
            offset = logit(pre_p[cal_split:])
            y_cal = np.array([1.0 if g.blue_won else 0.0 for g in games[cal_split:]], dtype=np.float64)
            w = np.zeros(6, dtype=np.float64)
            reg = cfg.draft_scale_reg
            for _ in range(30):
                p_hat = sigmoid(offset + X_cal @ w)
                grad = X_cal.T @ (y_cal - p_hat) - reg * w
                hess = (X_cal.T * (p_hat * (1.0 - p_hat))) @ X_cal + reg * np.eye(6)
                step = np.linalg.solve(hess, grad)
                w += step
                if float(np.linalg.norm(step)) < 1e-8:
                    break
            self.component_weights = np.clip(w, 0.0, 2.5)
        else:
            self.component_weights = np.array([0.40, 0.20, 0.15, 0.15, 0.20, 0.25], dtype=np.float64)

        # Fit final Empirical-Bayes tables on full training set using the OOF-calibrated weights.
        self._fit_tables(games, pre_p)
        self._fitted = True
        return self

    def _synergy_score(self, c1: str, c2: str) -> float:
        if not c1 or not c2 or c1 == c2:
            return 0.0
        a, b = (c1, c2) if c1 < c2 else (c2, c1)
        direct = self.synergy_pair.get((a, b), 0.0)
        low_rank = 0.0
        i1 = self._champ_to_idx.get(c1)
        i2 = self._champ_to_idx.get(c2)
        if i1 is not None and i2 is not None and self._syn_embed.size > 0:
            low_rank = float(np.dot(self._syn_embed[i1], self._syn_embed[i2]))
        return 0.65 * direct + 0.35 * low_rank

    def _counter_score(self, c_ally: str, c_enemy: str) -> float:
        """Strictly antisymmetric counter score: _counter_score(b, a) == -_counter_score(a, b)."""
        if not c_ally or not c_enemy or c_ally == c_enemy:
            return 0.0
        if c_ally < c_enemy:
            direct = self.counter_pair.get((c_ally, c_enemy), 0.0)
        else:
            direct = -self.counter_pair.get((c_enemy, c_ally), 0.0)
        low_rank = 0.0
        i1 = self._champ_to_idx.get(c_ally)
        i2 = self._champ_to_idx.get(c_enemy)
        if i1 is not None and i2 is not None and self._ctr_u.size > 0:
            # Antisymmetrized bilinear form: 0.5 * (u_i^T v_j - u_j^T v_i)
            low_rank = 0.5 * (
                float(np.dot(self._ctr_u[i1], self._ctr_v[i2]))
                - float(np.dot(self._ctr_u[i2], self._ctr_v[i1]))
            )
        return 0.65 * direct + 0.35 * low_rank

    def _lane_counter_score(self, role: str, c_blue: str, c_red: str) -> float:
        if not c_blue or not c_red or c_blue == c_red:
            return 0.0
        if c_blue < c_red:
            return self.lane_counter.get((role, c_blue, c_red), 0.0)
        return -self.lane_counter.get((role, c_red, c_blue), 0.0)

    def raw_draft_components_from_lineups(
        self,
        blue_role_picks: Sequence[str],
        red_role_picks: Sequence[str],
        *,
        patch: str = "",
        blue_player_ids: Sequence[str] = (),
        red_player_ids: Sequence[str] = (),
    ) -> dict[str, float]:
        """Compute strictly team-swap-antisymmetric raw draft feature contrasts (blue minus red)."""
        main = 0.0
        patch_delta = 0.0
        lane_ctr = 0.0
        player_prof = 0.0

        for idx, role in enumerate(ROLES):
            cb = blue_role_picks[idx] if idx < len(blue_role_picks) else ""
            cr = red_role_picks[idx] if idx < len(red_role_picks) else ""
            if cb:
                main += self.champ_role_effect.get((cb, role), 0.0)
                if patch:
                    patch_delta += self.patch_champ_role_delta.get((patch, cb, role), 0.0)
                if idx < len(blue_player_ids) and blue_player_ids[idx]:
                    player_prof += self.player_champ_prof.get((blue_player_ids[idx], role, cb), 0.0)
            if cr:
                main -= self.champ_role_effect.get((cr, role), 0.0)
                if patch:
                    patch_delta -= self.patch_champ_role_delta.get((patch, cr, role), 0.0)
                if idx < len(red_player_ids) and red_player_ids[idx]:
                    player_prof -= self.player_champ_prof.get((red_player_ids[idx], role, cr), 0.0)
            if cb and cr:
                lane_ctr += self._lane_counter_score(role, cb, cr)

        b_list = [c for c in blue_role_picks if c]
        r_list = [c for c in red_role_picks if c]
        syn_b = 0.0
        for i in range(len(b_list)):
            for j in range(i + 1, len(b_list)):
                syn_b += self._synergy_score(b_list[i], b_list[j])
        syn_r = 0.0
        for i in range(len(r_list)):
            for j in range(i + 1, len(r_list)):
                syn_r += self._synergy_score(r_list[i], r_list[j])
        synergy = (syn_b - syn_r) / 10.0

        ctr = 0.0
        for cb in b_list:
            for cr in r_list:
                ctr += self._counter_score(cb, cr)
        counter = ctr / 25.0

        return {
            "main": main,
            "patch_delta": patch_delta,
            "synergy": synergy,
            "counter": counter,
            "lane_counter": lane_ctr,
            "player_prof": player_prof,
        }

    def raw_draft_components(self, game: GameRecord) -> dict[str, float]:
        b_pids = [p.player_id for p in game.blue_players]
        r_pids = [p.player_id for p in game.red_players]
        return self.raw_draft_components_from_lineups(
            game.draft.blue_role_picks,
            game.draft.red_role_picks,
            patch=game.patch,
            blue_player_ids=b_pids,
            red_player_ids=r_pids,
        )

    def draft_logit(self, game: GameRecord) -> tuple[float, dict[str, float]]:
        comps = self.raw_draft_components(game)
        vec = np.array([
            comps["main"],
            comps["patch_delta"],
            comps["synergy"],
            comps["counter"],
            comps["lane_counter"],
            comps["player_prof"],
        ], dtype=np.float64)
        return float(np.dot(self.component_weights, vec)), comps

    def predict_post_draft(self, game: GameRecord, pre_draft_prob_blue: float) -> tuple[float, float, dict[str, float]]:
        """Return (post_draft_prob_blue, draft_logit_blue, components)."""
        pre_z = float(logit(pre_draft_prob_blue))
        d_z, comps = self.draft_logit(game)
        return float(sigmoid(pre_z + d_z)), d_z, comps

    def _marginal_pick_value(
        self,
        champion: str,
        role: str,
        *,
        patch: str,
        player_id: str,
        allies: Sequence[str],
        enemies: Sequence[str],
        enemy_by_role: dict[str, str],
    ) -> float:
        """Marginal draft logit value of picking `champion` into `role` given revealed board state."""
        w = self.component_weights
        val = w[0] * self.champ_role_effect.get((champion, role), 0.0)
        if patch:
            val += w[1] * self.patch_champ_role_delta.get((patch, champion, role), 0.0)
        if allies:
            val += w[2] * (sum(self._synergy_score(champion, a) for a in allies) / 10.0)
        if enemies:
            val += w[3] * (sum(self._counter_score(champion, e) for e in enemies) / 25.0)
        opp_lane = enemy_by_role.get(role)
        if opp_lane:
            val += w[4] * self._lane_counter_score(role, champion, opp_lane)
        if player_id:
            val += w[5] * self.player_champ_prof.get((player_id, role, champion), 0.0)
        return float(val)

    def grade_draft(
        self,
        game: GameRecord,
        pre_draft_prob_blue: float,
        *,
        candidate_cap_per_role: int = 20,
        turn_schedule: Sequence[tuple[str, str, str, int]] | None = None,
    ) -> DraftEvaluation:
        """Produce pre-draft vs post-draft forecast and 20-turn Fearless-legal Draft Grades."""
        post_p, d_z, comps = self.predict_post_draft(game, pre_draft_prob_blue)
        fp_side = game.draft.first_pick_side or "blue"
        schedule = turn_schedule if turn_schedule is not None else _draft_turn_schedule(fp_side)

        # Map each picked champion to its actual played role for both sides.
        blue_champ_role = {c: r for r, c in zip(ROLES, game.draft.blue_role_picks) if c}
        red_champ_role = {c: r for r, c in zip(ROLES, game.draft.red_role_picks) if c}
        blue_pid_by_role = {p.role: p.player_id for p in game.blue_players}
        red_pid_by_role = {p.role: p.player_id for p in game.red_players}

        # Legal pool tracking: starts with Fearless Draft prior-series champions already unavailable!
        unavailable: set[str] = set(game.prior_series_champions)
        blue_picked: list[str] = []
        red_picked: list[str] = []
        blue_picked_by_role: dict[str, str] = {}
        red_picked_by_role: dict[str, str] = {}
        blue_open_roles: list[str] = list(ROLES)
        red_open_roles: list[str] = list(ROLES)

        pre_z = float(logit(pre_draft_prob_blue))
        turns: list[DraftTurnGrade] = []
        blue_regrets: list[float] = []
        red_regrets: list[float] = []

        for t_idx, (phase, action, side, slot) in enumerate(schedule, start=1):
            is_blue = side == "blue"
            if action == "ban":
                bans = game.draft.blue_bans if is_blue else game.draft.red_bans
                actual_champ = bans[slot] if slot < len(bans) else ""
            else:
                picks = game.draft.blue_pick_order if is_blue else game.draft.red_pick_order
                actual_champ = picks[slot] if slot < len(picks) else ""
                if not picks:
                    role_picks = game.draft.blue_role_picks if is_blue else game.draft.red_role_picks
                    actual_champ = role_picks[slot] if slot < len(role_picks) else ""

            legal_universe = self.all_champions - unavailable
            if actual_champ and actual_champ not in unavailable:
                legal_universe.add(actual_champ)
            legal_pool_size = len(legal_universe)

            if not actual_champ:
                continue

            if action == "pick":
                my_open = blue_open_roles if is_blue else red_open_roles
                my_allies = blue_picked if is_blue else red_picked
                opp_enemies = red_picked if is_blue else blue_picked
                opp_by_role = red_picked_by_role if is_blue else blue_picked_by_role
                my_pids = blue_pid_by_role if is_blue else red_pid_by_role
                actual_role = (blue_champ_role if is_blue else red_champ_role).get(
                    actual_champ,
                    self.champion_primary_role.get(actual_champ, my_open[0] if my_open else "Mid"),
                )
                actual_score = self._marginal_pick_value(
                    actual_champ, actual_role,
                    patch=game.patch, player_id=my_pids.get(actual_role, ""),
                    allies=my_allies, enemies=opp_enemies, enemy_by_role=opp_by_role,
                )
                # Evaluate top legal alternatives across the team's open roles.
                best_alt = actual_champ
                best_score = actual_score
                candidate_roles = my_open if my_open else [actual_role]
                for cand_role in candidate_roles:
                    cands = self.role_champions.get(cand_role, [])[:candidate_cap_per_role]
                    for cand in cands:
                        if cand in unavailable:
                            continue
                        sc = self._marginal_pick_value(
                            cand, cand_role,
                            patch=game.patch, player_id=my_pids.get(cand_role, ""),
                            allies=my_allies, enemies=opp_enemies, enemy_by_role=opp_by_role,
                        )
                        if sc > best_score:
                            best_score = sc
                            best_alt = cand

                # Update draft board state
                unavailable.add(actual_champ)
                if is_blue:
                    blue_picked.append(actual_champ)
                    blue_picked_by_role[actual_role] = actual_champ
                    if actual_role in blue_open_roles:
                        blue_open_roles.remove(actual_role)
                else:
                    red_picked.append(actual_champ)
                    red_picked_by_role[actual_role] = actual_champ
                    if actual_role in red_open_roles:
                        red_open_roles.remove(actual_role)
            else:
                # Ban turn: evaluate denial value against opponent's remaining open roles & players.
                opp_open = red_open_roles if is_blue else blue_open_roles
                opp_allies = red_picked if is_blue else blue_picked
                my_enemies = blue_picked if is_blue else red_picked
                my_by_role = blue_picked_by_role if is_blue else red_picked_by_role
                opp_pids = red_pid_by_role if is_blue else blue_pid_by_role

                def denial_value(champ: str) -> float:
                    best_threat = -1e9
                    for o_role in (opp_open or list(ROLES)):
                        sc = self._marginal_pick_value(
                            champ, o_role,
                            patch=game.patch, player_id=opp_pids.get(o_role, ""),
                            allies=opp_allies, enemies=my_enemies, enemy_by_role=my_by_role,
                        )
                        if sc > best_threat:
                            best_threat = sc
                    return 0.65 * max(0.0, best_threat)

                actual_score = denial_value(actual_champ)
                best_alt = actual_champ
                best_score = actual_score
                seen_cands: set[str] = set()
                for o_role in (opp_open or list(ROLES)):
                    for cand in self.role_champions.get(o_role, [])[:candidate_cap_per_role]:
                        if cand in unavailable or cand in seen_cands:
                            continue
                        seen_cands.add(cand)
                        sc = denial_value(cand)
                        if sc > best_score:
                            best_score = sc
                            best_alt = cand

                unavailable.add(actual_champ)

            regret_logit = max(0.0, best_score - actual_score)
            # Convert regret logit to win-probability regret around current pre-draft anchor.
            p_best = float(sigmoid(pre_z + regret_logit))
            p_base = float(sigmoid(pre_z))
            regret_wp = max(0.0, p_best - p_base)
            grade = _score_to_letter_grade(regret_wp)
            if is_blue:
                blue_regrets.append(regret_wp)
            else:
                red_regrets.append(regret_wp)

            turns.append(
                DraftTurnGrade(
                    turn=t_idx,
                    phase=phase,
                    action=action,
                    side=side,
                    champion=actual_champ,
                    legal_pool_size=legal_pool_size,
                    action_score=actual_score,
                    best_alternative=best_alt,
                    best_alternative_score=best_score,
                    regret_logit=regret_logit,
                    regret_wp=regret_wp,
                    grade=grade,
                )
            )

        mean_blue_regret = float(np.mean(blue_regrets)) if blue_regrets else 0.0
        mean_red_regret = float(np.mean(red_regrets)) if red_regrets else 0.0

        return DraftEvaluation(
            game_id=game.game_id,
            first_pick_side=fp_side,
            pre_draft_prob_blue=pre_draft_prob_blue,
            post_draft_prob_blue=post_p,
            draft_wp_shift_blue=post_p - pre_draft_prob_blue,
            draft_logit_blue=d_z,
            components=comps,
            blue_draft_grade=_score_to_letter_grade(mean_blue_regret),
            red_draft_grade=_score_to_letter_grade(mean_red_regret),
            fearless_excluded_count=len(game.prior_series_champions),
            turns=turns,
        )


def validate_draft_grader_chronological(
    lake: ProLake,
    *,
    split_date: str = "2026-01-01",
    config: DraftModelConfig | None = None,
) -> dict[str, object]:
    """Strictly causal 2025->2026 validation comparing Pre-Draft vs Post-Draft win probabilities."""
    # Step 1: Strictly causal pre-draft probabilities from ProStateSpaceEngine across full lake.
    engine = ProStateSpaceEngine(StateSpaceConfig())
    game_fc, _ = engine.walk_forward(lake, update_granularity="series")
    pre_by_id = {gf.game_id: gf.prob_blue for gf in game_fc}

    train_games = [g for g in lake.games if g.date < split_date and any(g.draft.blue_role_picks)]
    test_games = [g for g in lake.games if g.date >= split_date and any(g.draft.blue_role_picks)]
    pre_train = np.array([pre_by_id[g.game_id] for g in train_games], dtype=np.float64)
    pre_test = np.array([pre_by_id[g.game_id] for g in test_games], dtype=np.float64)
    y_test = np.array([1.0 if g.blue_won else 0.0 for g in test_games], dtype=np.float64)

    grader = ProDraftGrader(config=config).fit(train_games, pre_train)

    post_test = np.zeros(len(test_games), dtype=np.float64)
    draft_logits = np.zeros(len(test_games), dtype=np.float64)
    for i, g in enumerate(test_games):
        p_post, dz, _ = grader.predict_post_draft(g, float(pre_test[i]))
        post_test[i] = p_post
        draft_logits[i] = dz

    def score(probs: np.ndarray, y: np.ndarray) -> dict[str, float]:
        p = np.clip(probs, 1e-6, 1.0 - 1e-6)
        return {
            "count": int(len(y)),
            "log_loss": float(-np.mean(y * np.log(p) + (1.0 - y) * np.log(1.0 - p))),
            "brier": float(np.mean((probs - y) ** 2)),
            "accuracy": float(np.mean((probs >= 0.5) == (y >= 0.5))),
        }

    # Grade a sample of 2026 drafts (including Fearless multi-game series games) to verify turn-level grading.
    sample_evals = [grader.grade_draft(g, float(pre_test[i])) for i, g in enumerate(test_games[:50])]
    fearless_games = [g for g in test_games if len(g.prior_series_champions) >= 10]
    fearless_sample = grader.grade_draft(fearless_games[0], pre_by_id[fearless_games[0].game_id]) if fearless_games else None

    return {
        "split_date": split_date,
        "train_drafts": len(train_games),
        "test_drafts": len(test_games),
        "component_weights": {
            name: round(float(w), 4)
            for name, w in zip(("main", "patch_delta", "synergy", "counter", "lane_counter", "player_prof"), grader.component_weights)
        },
        "pre_draft_oos": score(pre_test, y_test),
        "post_draft_oos": score(post_test, y_test),
        "ll_delta": score(post_test, y_test)["log_loss"] - score(pre_test, y_test)["log_loss"],
        "mean_abs_draft_wp_shift": float(np.mean(np.abs(post_test - pre_test))),
        "draft_residual_corr_with_outcome": float(np.corrcoef(draft_logits, y_test - pre_test)[0, 1]),
        "sample_turns_graded": sum(len(ev.turns) for ev in sample_evals),
        "fearless_sample_excluded": fearless_sample.fearless_excluded_count if fearless_sample else 0,
    }


if __name__ == "__main__":
    import json
    import time
    from pro_lake import load_pro_lake

    t0 = time.perf_counter()
    lake = load_pro_lake()
    t1 = time.perf_counter()
    res = validate_draft_grader_chronological(lake, split_date="2026-01-01")
    t2 = time.perf_counter()
    print(f"Load: {t1 - t0:.2f}s | Draft Grader 2025->2026 validation: {t2 - t1:.2f}s")
    print(json.dumps(res, indent=2))
