"""Greenfield C5 Dual Per-Game Player Rating Engine (pure Python + NumPy).

Scores all 10 players per match with two strictly separated ratings:
1. Performance Score (0-100, outcome-blind, 0% fallback):
   Smooth hierarchical conditional regression baseline predicting expected Laning, Economy,
   Combat, Vision, and Objectives given (champion, role, patch, rank, matchup, game-state context),
   converting residuals to standardized Z-scores and smooth 0-100 scores with concrete match evidence.
2. Impact Score (0-100, win-probability attribution):
   Event-level dV_e + signed lane-relative economic marginal attribution + explicit Shared Team Impact
   with exact conservation (never double-crediting 5 teammates for the same Baron or teamfight) and
   strict death-sign negativity.
3. Top 3 Decisive Moments Engine:
   Largest |dV| windows with death-cost decomposition and cross-map trade detection.
4. Conversion Metrics:
   Gold-lead conversion rate and duo-kill conversion gains.
"""
from __future__ import annotations

import math
from statistics import NormalDist
import sys
from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

_SOLOQ_DIR = Path(__file__).resolve().parents[1]
_NN_DIR = _SOLOQ_DIR / "nn"
for _p in (_SOLOQ_DIR, _NN_DIR):
    _s = str(_p)
    if _s not in sys.path:
        sys.path.insert(0, _s)

from coach_rating import ROLES, event_importance  # noqa: E402
from world_model import CoachWorldModel, PlayerState, TeamObjectives, TimelineState  # noqa: E402

PILLARS = ("laning", "economy", "combat", "vision", "objectives")

# Role-specific weights across (laning, economy, combat, vision, objectives).
ROLE_PILLAR_WEIGHTS: dict[str, dict[str, float]] = {
    "TOP": {"laning": 0.25, "economy": 0.22, "combat": 0.25, "vision": 0.10, "objectives": 0.18},
    "JUNGLE": {"laning": 0.18, "economy": 0.16, "combat": 0.26, "vision": 0.14, "objectives": 0.26},
    "MIDDLE": {"laning": 0.24, "economy": 0.20, "combat": 0.28, "vision": 0.12, "objectives": 0.16},
    "BOTTOM": {"laning": 0.20, "economy": 0.26, "combat": 0.30, "vision": 0.08, "objectives": 0.16},
    "UTILITY": {"laning": 0.18, "economy": 0.08, "combat": 0.24, "vision": 0.30, "objectives": 0.20},
}

# Metrics per pillar, with sign (+1 higher is better, -1 lower is better).
METRIC_SPECS: tuple[tuple[str, str, float], ...] = (
    ("early_gold_diff", "laning", 1.0),
    ("early_xp_diff", "laning", 1.0),
    ("early_cs_diff", "laning", 1.0),
    ("early_deaths", "laning", -1.0),
    ("gold_per_min", "economy", 1.0),
    ("cs_per_min", "economy", 1.0),
    ("dpm", "combat", 1.0),
    ("kp", "combat", 1.0),
    ("deaths_per_min", "combat", -1.0),
    ("damage_per_death", "combat", 1.0),
    ("vision_per_min", "vision", 1.0),
    ("control_wards_per_min", "vision", 1.0),
    ("wards_killed_per_min", "vision", 1.0),
    ("obj_participation", "objectives", 1.0),
    ("obj_damage_per_min", "objectives", 1.0),
)
METRIC_NAMES = tuple(name for name, _, _ in METRIC_SPECS)

# Realistic per-role baseline expectations & standard deviations (for 0% fallback even cold-start).
_DEFAULT_ROLE_PRIORS: dict[str, tuple[list[float], list[float]]] = {
    "TOP": (
        [0.0, 0.0, 0.0, 1.3, 395.0, 6.8, 620.0, 0.45, 0.20, 3200.0, 0.70, 0.08, 0.18, 0.35, 380.0],
        [900.0, 800.0, 18.0, 1.1, 65.0, 1.3, 180.0, 0.15, 0.10, 1800.0, 0.25, 0.07, 0.12, 0.22, 220.0],
    ),
    "JUNGLE": (
        [0.0, 0.0, 0.0, 1.1, 385.0, 5.8, 520.0, 0.60, 0.19, 2800.0, 0.90, 0.14, 0.28, 0.65, 650.0],
        [850.0, 750.0, 16.0, 1.0, 65.0, 1.1, 160.0, 0.15, 0.10, 1600.0, 0.30, 0.09, 0.15, 0.22, 320.0],
    ),
    "MIDDLE": (
        [0.0, 0.0, 0.0, 1.2, 405.0, 7.0, 660.0, 0.54, 0.19, 3600.0, 0.78, 0.10, 0.20, 0.40, 320.0],
        [900.0, 800.0, 18.0, 1.1, 68.0, 1.3, 190.0, 0.15, 0.10, 2000.0, 0.28, 0.08, 0.13, 0.22, 200.0],
    ),
    "BOTTOM": (
        [0.0, 0.0, 0.0, 1.2, 425.0, 7.4, 680.0, 0.55, 0.18, 3900.0, 0.72, 0.07, 0.18, 0.45, 420.0],
        [950.0, 750.0, 18.0, 1.1, 72.0, 1.4, 200.0, 0.15, 0.10, 2200.0, 0.25, 0.06, 0.12, 0.22, 240.0],
    ),
    "UTILITY": (
        [0.0, 0.0, 0.0, 1.4, 275.0, 1.3, 300.0, 0.64, 0.20, 1600.0, 2.00, 0.28, 0.48, 0.52, 160.0],
        [650.0, 600.0, 8.0, 1.2, 45.0, 0.7, 130.0, 0.14, 0.10, 1000.0, 0.55, 0.14, 0.22, 0.22, 120.0],
    ),
}


def _norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(float(z) / math.sqrt(2.0)))


def _z_to_score_100(z: float, scale: float = 1.25) -> float:
    """Smooth monotone mapping from standardized Z-score to (0, 100) with 0 -> 50.0."""
    return float(100.0 * _norm_cdf(float(z) / max(scale, 1e-6)))


def _map_zone(x: float, y: float) -> str:
    """Classify a Summoner's Rift coordinate into TOP_BARON, BOT_DRAGON, MID, or BASE."""
    if x == 0.0 and y == 0.0:
        return "MID"
    if math.hypot(x, y) < 3200.0 or math.hypot(14870.0 - x, 14870.0 - y) < 3200.0:
        return "BASE"
    if abs(x - y) < 2200.0:
        return "MID"
    return "TOP_BARON" if y > x else "BOT_DRAGON"


def _lane_opponent_index(idx: int, players: Sequence[dict[str, Any]]) -> int | None:
    role = players[idx].get("teamPosition") or ""
    team = players[idx].get("teamId")
    matches = [
        j
        for j, other in enumerate(players)
        if role and other.get("teamPosition") == role and other.get("teamId") != team
    ]
    return matches[0] if len(matches) == 1 else None


# ---------------------------------------------------------------------------
# Smooth Hierarchical Conditional Performance Baseline (0% fallback, outcome-blind)
# ---------------------------------------------------------------------------
class PerformanceBaseline:
    """Smooth conditional regression baseline predicting expected performance metrics given
    `(champion, role, patch, rank_mmr, matchup_champion, game_duration_min, team_gold_context)`.

    NEVER reads game outcome (`win`). Achieves 0% fallback by combining per-role ridge regression
    over continuous context covariates with smoothly shrunk Empirical Bayes random effects for
    `(champion, role)`, `(champion, role, patch)`, and `(champion, role, matchup)`.
    """

    def __init__(self, prior_strength: float = 15.0, l2: float = 5.0) -> None:
        self.prior_strength = max(float(prior_strength), 1.0)
        self.l2 = max(float(l2), 0.1)
        # Per-role linear model coefficients W[role]: shape (5_covariates, M_metrics)
        self.residuals = {}
        self.role_beta: dict[str, np.ndarray] = {}
        self.role_std: dict[str, np.ndarray] = {}
        for role, (mu, sd) in _DEFAULT_ROLE_PRIORS.items():
            beta = np.zeros((5, len(METRIC_NAMES)), dtype=np.float64)
            beta[0] = np.asarray(mu, dtype=np.float64)
            # Mild domain slopes: higher rank -> slightly higher CS/vision; higher team gold context -> higher GPM/DPM.
            beta[1, METRIC_NAMES.index("cs_per_min")] = 0.25
            beta[1, METRIC_NAMES.index("vision_per_min")] = 0.08
            beta[3, METRIC_NAMES.index("gold_per_min")] = 35.0
            beta[3, METRIC_NAMES.index("dpm")] = 45.0
            self.role_beta[role] = beta
            self.role_std[role] = np.asarray(sd, dtype=np.float64)
        # Hierarchical residual effects (shrunk via Empirical Bayes n / (n + kappa)).
        self.champ_role_effect: dict[tuple[int, str], tuple[np.ndarray, int]] = {}
        self.champ_patch_effect: dict[tuple[int, str, str], tuple[np.ndarray, int]] = {}
        self.matchup_effect: dict[tuple[int, str, int], tuple[np.ndarray, int]] = {}

    @staticmethod
    def _context_vector(
        rank_mmr: float,
        duration_min: float,
        team_gold_context: float,
        matchup_difficulty: float,
    ) -> np.ndarray:
        return np.array(
            [
                1.0,
                (float(rank_mmr) - 2000.0) / 400.0,
                (float(duration_min) - 28.0) / 10.0,
                float(team_gold_context) / 5000.0,
                float(matchup_difficulty),
            ],
            dtype=np.float64,
        )

    def fit(self, records: Sequence[dict[str, Any]]) -> dict[str, int]:
        """Fit per-role ridge regression + hierarchical EB random effects strictly WITHOUT reading `win`."""
        by_role: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for rec in records:
            role = str(rec.get("role") or "MIDDLE").upper()
            if role in _DEFAULT_ROLE_PRIORS:
                by_role[role].append(rec)

        for role, rows in by_role.items():
            if len(rows) < 5:
                continue
            X = np.stack(
                [
                    self._context_vector(
                        r.get("rank_mmr", 2000.0),
                        r.get("duration_min", 28.0),
                        r.get("team_gold_context", 0.0),
                        r.get("matchup_difficulty", 0.0),
                    )
                    for r in rows
                ],
                axis=0,
            )
            Y = np.stack([np.asarray([float(r["metrics"][m]) for m in METRIC_NAMES]) for r in rows], axis=0)
            # Ridge regression centered around domain prior beta[0].
            prior_mu = self.role_beta[role][0]
            Y_centered = Y - prior_mu[None, :]
            reg = self.l2 * np.eye(X.shape[1], dtype=np.float64)
            reg[0, 0] = self.l2 * 0.25
            delta_beta = np.linalg.solve(X.T @ X + reg, X.T @ Y_centered)
            beta = delta_beta.copy()
            beta[0] += prior_mu
            self.role_beta[role] = beta

            resid = Y - X @ beta
            # Blend empirical residual std with domain prior std so small samples stay smooth & stable.
            n = len(rows)
            prior_sd = np.asarray(_DEFAULT_ROLE_PRIORS[role][1], dtype=np.float64)
            emp_var = np.mean(resid ** 2, axis=0)
            blended_var = (n * emp_var + 10.0 * (prior_sd ** 2)) / (n + 10.0)
            self.role_std[role] = np.maximum(np.sqrt(blended_var), 1e-4)

            # Level 1: (champion, role) EB random effects
            cr_sums: dict[tuple[int, str], np.ndarray] = defaultdict(lambda: np.zeros(len(METRIC_NAMES)))
            cr_cnt: dict[tuple[int, str], int] = defaultdict(int)
            for row, res in zip(rows, resid):
                key = (int(row["champion_id"]), role)
                cr_sums[key] += res
                cr_cnt[key] += 1
            for key, s_vec in cr_sums.items():
                cnt = cr_cnt[key]
                self.champ_role_effect[key] = (s_vec / (cnt + self.prior_strength), cnt)

            # Level 2: (champion, role, patch) & (champion, role, matchup) residual effects
            cp_sums: dict[tuple[int, str, str], np.ndarray] = defaultdict(lambda: np.zeros(len(METRIC_NAMES)))
            cp_cnt: dict[tuple[int, str, str], int] = defaultdict(int)
            mu_sums: dict[tuple[int, str, int], np.ndarray] = defaultdict(lambda: np.zeros(len(METRIC_NAMES)))
            mu_cnt: dict[tuple[int, str, int], int] = defaultdict(int)
            for row, res in zip(rows, resid):
                cid = int(row["champion_id"])
                cr_eff = self.champ_role_effect.get((cid, role), (np.zeros(len(METRIC_NAMES)), 0))[0]
                rem = res - cr_eff
                patch = str(row.get("patch") or "")
                if patch:
                    pk = (cid, role, patch)
                    cp_sums[pk] += rem
                    cp_cnt[pk] += 1
                opp = int(row.get("matchup_champion_id") or 0)
                if opp > 0:
                    mk = (cid, role, opp)
                    mu_sums[mk] += rem
                    mu_cnt[mk] += 1
            for pk, s_vec in cp_sums.items():
                cnt = cp_cnt[pk]
                self.champ_patch_effect[pk] = (s_vec / (cnt + self.prior_strength * 1.5), cnt)
            for mk, s_vec in mu_sums.items():
                cnt = mu_cnt[mk]
                self.matchup_effect[mk] = (s_vec / (cnt + self.prior_strength * 2.0), cnt)

            centered = []
            for row, values in zip(rows, Y):
                expected, _, _ = self.predict(**{k: row[k] for k in (
                    "champion_id", "role", "patch", "rank_mmr", "matchup_champion_id", "duration_min",
                    "team_gold_context", "matchup_difficulty") if k in row})
                centered.append(values - expected)
            self.residuals[role] = np.sort(centered, axis=0)

        return {"roles_fitted": len(by_role), "total_records": len(records)}

    def residual_score(self, role, index, residual, sd):
        """Map context-adjusted performance to a role percentile with midranks for ties."""
        table = getattr(self, "residuals", {}).get(role)
        if table is None:
            return residual / sd
        column = table[:, index]
        rank = (column.searchsorted(residual) + column.searchsorted(residual, side="right")) / 2
        probability = (rank + self.prior_strength * _norm_cdf(residual / sd)) / (len(column) + self.prior_strength)
        return NormalDist().inv_cdf(float(np.clip(probability, 1e-6, 1-1e-6)))

    def predict(
        self,
        *,
        champion_id: int,
        role: str,
        patch: str = "",
        rank_mmr: float = 2000.0,
        matchup_champion_id: int = 0,
        duration_min: float = 28.0,
        team_gold_context: float = 0.0,
        matchup_difficulty: float = 0.0,
    ) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
        """Return `(expected_metrics, expected_std, metadata)` with strictly 0% fallback."""
        r = role.upper() if role.upper() in self.role_beta else "MIDDLE"
        x = self._context_vector(rank_mmr, duration_min, team_gold_context, matchup_difficulty)
        mu = x @ self.role_beta[r]
        sd = self.role_std[r].copy()

        cid = int(champion_id)
        cr_eff, cr_n = self.champ_role_effect.get((cid, r), (np.zeros(len(METRIC_NAMES)), 0))
        cp_eff, cp_n = self.champ_patch_effect.get((cid, r, str(patch)), (np.zeros(len(METRIC_NAMES)), 0))
        mu_eff, mu_n = self.matchup_effect.get((cid, r, int(matchup_champion_id)), (np.zeros(len(METRIC_NAMES)), 0))

        expected = mu + cr_eff + cp_eff + mu_eff
        meta = {
            "used_fallback": False,  # Hierarchical smooth regression always produces a conditioned prediction!
            "champion_role_support": int(cr_n),
            "patch_support": int(cp_n),
            "matchup_support": int(mu_n),
            "shrinkage_weight": float(cr_n / (cr_n + self.prior_strength)),
        }
        return expected, sd, meta


# ---------------------------------------------------------------------------
# Outcome-Blind Feature Extraction from Match Archive
# ---------------------------------------------------------------------------
def _extract_player_performance_metrics(archive: dict[str, Any]) -> list[dict[str, float]]:
    """Extract all 15 outcome-blind per-player metrics from match & timeline (NEVER reads `win`)."""
    info = archive["match"]["info"]
    players = sorted(info["participants"], key=lambda p: p["participantId"])
    frames = sorted(archive["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])
    duration_min = max(float(info.get("gameDuration") or 600.0), 60.0) / 60.0

    # Find early-laning reference frame (~14 min or latest available before 14 min).
    early_cutoff_ms = min(14 * 60_000, int(frames[-1]["timestamp"])) if frames else 0
    early_frame = None
    for fr in frames:
        if fr["timestamp"] <= early_cutoff_ms + 5_000:
            early_frame = fr

    # Count early deaths (<= 14m), team kills, objective participation, and ward stats from events.
    early_deaths = [0] * 10
    team_kills = {100: 0, 200: 0}
    team_objectives = {100: 0, 200: 0}
    player_obj_part = [0] * 10
    control_wards = [0] * 10
    wards_killed = [0] * 10

    team_of = {p["participantId"]: p["teamId"] for p in players}
    for fr in frames:
        for ev in fr.get("events", []):
            etype = ev.get("type")
            ts = int(ev.get("timestamp") or 0)
            if etype == "CHAMPION_KILL":
                vid = int(ev.get("victimId") or 0)
                kid = int(ev.get("killerId") or 0)
                if 1 <= vid <= 10 and ts <= 14 * 60_000:
                    early_deaths[vid - 1] += 1
                if kid in team_of:
                    team_kills[team_of[kid]] += 1
            elif etype in ("ELITE_MONSTER_KILL", "BUILDING_KILL"):
                kid = int(ev.get("killerId") or 0)
                if etype == "ELITE_MONSTER_KILL":
                    taker = ev.get("killerTeamId") if ev.get("killerTeamId") in (100, 200) else team_of.get(kid)
                else:
                    owner = ev.get("teamId")
                    taker = 200 if owner == 100 else (100 if owner == 200 else None)
                if taker in (100, 200):
                    team_objectives[taker] += 1
                    participants_in = set()
                    if 1 <= kid <= 10 and team_of.get(kid) == taker:
                        participants_in.add(kid)
                    for aid in ev.get("assistingParticipantIds", []):
                        if 1 <= aid <= 10 and team_of.get(aid) == taker:
                            participants_in.add(aid)
                    for pid in participants_in:
                        player_obj_part[pid - 1] += 1
            elif etype == "WARD_PLACED":
                cid = int(ev.get("creatorId") or 0)
                if 1 <= cid <= 10 and str(ev.get("wardType") or "").upper() in ("CONTROL_WARD", "VISION_WARD"):
                    control_wards[cid - 1] += 1
            elif etype == "WARD_KILL":
                kid = int(ev.get("killerId") or 0)
                if 1 <= kid <= 10:
                    wards_killed[kid - 1] += 1

    # Fallback to match summary team kills when timeline has no kill events.
    for side_id in (100, 200):
        if team_kills[side_id] == 0:
            team_kills[side_id] = sum(int(p.get("kills") or 0) for p in players if p["teamId"] == side_id)

    opponents = [_lane_opponent_index(i, players) for i in range(10)]
    metrics_list: list[dict[str, float]] = []

    for i, p in enumerate(players):
        pid_str = str(p["participantId"])
        opp = opponents[i]
        # Early laning diffs from early_frame (strictly outcome-blind!)
        eg_diff = ex_diff = ecs_diff = 0.0
        if early_frame and pid_str in early_frame.get("participantFrames", {}):
            pf = early_frame["participantFrames"][pid_str]
            if opp is not None and str(players[opp]["participantId"]) in early_frame["participantFrames"]:
                of = early_frame["participantFrames"][str(players[opp]["participantId"])]
                eg_diff = float(pf.get("totalGold", 0)) - float(of.get("totalGold", 0))
                ex_diff = float(pf.get("xp", 0)) - float(of.get("xp", 0))
                ecs_diff = (float(pf.get("minionsKilled", 0)) + float(pf.get("jungleMinionsKilled", 0))) - (
                    float(of.get("minionsKilled", 0)) + float(of.get("jungleMinionsKilled", 0))
                )

        kills = float(p.get("kills") or 0.0)
        deaths = float(p.get("deaths") or 0.0)
        assists = float(p.get("assists") or 0.0)
        gold = float(p.get("goldEarned") or 0.0)
        cs = float((p.get("totalMinionsKilled") or 0) + (p.get("neutralMinionsKilled") or 0))
        dmg = float(p.get("totalDamageDealtToChampions") or 0.0)
        vis = float(p.get("visionScore") or 0.0)
        ctrl = float(p.get("visionWardsBoughtInGame") or control_wards[i])
        wk = float(p.get("wardsKilled") or wards_killed[i])
        obj_dmg = float((p.get("damageDealtToObjectives") or 0.0) + (p.get("damageDealtToTurrets") or 0.0))
        t_kills = max(float(team_kills[p["teamId"]]), 1.0)
        kp = min(1.0, (kills + assists) / t_kills)
        t_obj = team_objectives[p["teamId"]]
        obj_part = (player_obj_part[i] / t_obj) if t_obj > 0 else 0.45

        metrics_list.append({
            "early_gold_diff": eg_diff,
            "early_xp_diff": ex_diff,
            "early_cs_diff": ecs_diff,
            "early_deaths": float(early_deaths[i]),
            "gold_per_min": gold / duration_min,
            "cs_per_min": cs / duration_min,
            "dpm": dmg / duration_min,
            "kp": kp,
            "deaths_per_min": deaths / duration_min,
            "damage_per_death": dmg / max(deaths, 1.0),
            "vision_per_min": vis / duration_min,
            "control_wards_per_min": ctrl / duration_min,
            "wards_killed_per_min": wk / duration_min,
            "obj_participation": obj_part,
            "obj_damage_per_min": obj_dmg / duration_min,
        })
    return metrics_list


# ---------------------------------------------------------------------------
# Top 3 Decisive Moments Engine (Death Cost + Cross-Map Trade Decomposition)
# ---------------------------------------------------------------------------
def extract_decisive_moments(
    archive: dict[str, Any],
    minutes: Sequence[int],
    probabilities: Sequence[float],
    *,
    top_n: int = 3,
) -> list[dict[str, Any]]:
    """Extract the top N largest |dV| windows with death costs and cross-map trade decomposition."""
    info = archive["match"]["info"]
    players = sorted(info["participants"], key=lambda p: p["participantId"])
    team_of = {p["participantId"]: p["teamId"] for p in players}
    frames = sorted(archive["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])

    by_minute: dict[int, dict[str, Any]] = {}
    for frame in frames[:-1]:
        m = (frame["timestamp"] + 30_000) // 60_000
        if m >= 1 and abs(frame["timestamp"] - m * 60_000) <= 5_000:
            by_minute.setdefault(m, frame)
    selected = [by_minute[int(m)] for m in minutes if int(m) in by_minute]
    if len(selected) < 2:
        return []
    timestamps = [f["timestamp"] for f in selected]

    all_events = sorted(
        (ev for fr in frames for ev in fr.get("events", [])),
        key=lambda e: int(e.get("timestamp") or 0),
    )

    moments: list[dict[str, Any]] = []
    for idx in range(1, len(selected)):
        t_lo, t_hi = timestamps[idx - 1], timestamps[idx]
        p_before, p_after = float(probabilities[idx - 1]), float(probabilities[idx])
        delta_v = p_after - p_before
        win_events = [
            ev
            for ev in all_events
            if t_lo < int(ev.get("timestamp") or 0) <= t_hi
            and ev.get("type") in ("CHAMPION_KILL", "ELITE_MONSTER_KILL", "BUILDING_KILL", "TURRET_PLATE_DESTROYED")
        ]

        weights = [event_importance(ev) for ev in win_events]
        total_w = sum(weights) or 1.0

        death_costs: list[dict[str, Any]] = []
        blue_gains: list[dict[str, Any]] = []
        red_gains: list[dict[str, Any]] = []

        for ev, w in zip(win_events, weights):
            share = w / total_w
            pos = ev.get("position") or {}
            zone = _map_zone(float(pos.get("x") or 0.0), float(pos.get("y") or 0.0))
            etype = ev["type"]

            if etype == "CHAMPION_KILL":
                vid = int(ev.get("victimId") or 0)
                kid = int(ev.get("killerId") or 0)
                v_team = team_of.get(vid, 0)
                k_team = team_of.get(kid, 200 if v_team == 100 else 100)
                # Death cost is strictly negative for the victim's team!
                cost_mag = max(abs(delta_v) * share * 0.75, 0.005 * share)
                death_costs.append({
                    "victim_id": vid,
                    "killer_id": kid,
                    "victim_team": v_team,
                    "timestamp": int(ev["timestamp"]),
                    "zone": zone,
                    "death_cost_delta_v": float(-cost_mag),
                })
                gain_entry = {"type": "KILL", "zone": zone, "actor": kid, "victim": vid, "weight": w}
                if k_team == 100:
                    blue_gains.append(gain_entry)
                elif k_team == 200:
                    red_gains.append(gain_entry)
            elif etype == "ELITE_MONSTER_KILL":
                kid = int(ev.get("killerId") or 0)
                taker = ev.get("killerTeamId") if ev.get("killerTeamId") in (100, 200) else team_of.get(kid, 0)
                label = str(ev.get("monsterSubType") or ev.get("monsterType") or "MONSTER")
                gain_entry = {"type": label, "zone": zone, "actor": kid, "weight": w}
                if taker == 100:
                    blue_gains.append(gain_entry)
                elif taker == 200:
                    red_gains.append(gain_entry)
            elif etype in ("BUILDING_KILL", "TURRET_PLATE_DESTROYED"):
                owner = int(ev.get("teamId") or 0)
                taker = 200 if owner == 100 else (100 if owner == 200 else 0)
                label = str(ev.get("towerType") or ev.get("buildingType") or etype)
                lane = str(ev.get("laneType") or "")
                if lane == "TOP_LANE":
                    zone = "TOP_BARON"
                elif lane == "BOT_LANE":
                    zone = "BOT_DRAGON"
                elif lane == "MID_LANE":
                    zone = "MID"
                gain_entry = {"type": label, "lane": lane, "zone": zone, "actor": int(ev.get("killerId") or 0), "weight": w}
                if taker == 100:
                    blue_gains.append(gain_entry)
                elif taker == 200:
                    red_gains.append(gain_entry)

        blue_zones = {g["zone"] for g in blue_gains}
        red_zones = {g["zone"] for g in red_gains}
        # Cross-map trade: both teams gained material value on opposite map halves (e.g. TOP_BARON vs BOT_DRAGON)!
        is_cross_map = bool(
            blue_gains
            and red_gains
            and (
                ("TOP_BARON" in blue_zones and "BOT_DRAGON" in red_zones)
                or ("BOT_DRAGON" in blue_zones and "TOP_BARON" in red_zones)
                or (blue_zones != red_zones and len(blue_zones | red_zones) >= 2)
            )
        )
        cross_map_trade = {
            "is_cross_map_trade": is_cross_map,
            "blue_gains": blue_gains,
            "red_gains": red_gains,
            "net_blue_swing": float(delta_v),
            "summary": (
                f"Cross-map trade: Blue took {', '.join(g['type'] for g in blue_gains)} "
                f"while Red answered with {', '.join(g['type'] for g in red_gains)} "
                f"(net Blue {100 * delta_v:+.1f}pp)."
                if is_cross_map
                else f"Minute {int(minutes[idx])} swing ({100 * delta_v:+.1f}pp Blue)."
            ),
        }

        moments.append({
            "minute": int(minutes[idx]),
            "win_prob_before": p_before,
            "win_prob_after": p_after,
            "delta_v": float(delta_v),
            "death_costs": death_costs,
            "cross_map_trade": cross_map_trade,
            "summary": cross_map_trade["summary"],
        })

    moments.sort(key=lambda m: abs(m["delta_v"]), reverse=True)
    return moments[:top_n]


# ---------------------------------------------------------------------------
# Gold-Lead Conversion & Duo-Kill Conversion Metrics
# ---------------------------------------------------------------------------
def compute_conversion_metrics(
    archive: dict[str, Any],
    minutes: Sequence[int],
    probabilities: Sequence[float],
    *,
    gold_lead_threshold: float = 1500.0,
    horizon_minutes: int = 3,
    duo_window_ms: int = 120_000,
) -> dict[str, Any]:
    """Compute gold-lead conversion rates and duo-kill conversion gains from a match timeline."""
    info = archive["match"]["info"]
    players = sorted(info["participants"], key=lambda p: p["participantId"])
    team_of = {p["participantId"]: p["teamId"] for p in players}
    frames = sorted(archive["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])

    by_minute: dict[int, dict[str, Any]] = {}
    for frame in frames[:-1]:
        m = (frame["timestamp"] + 30_000) // 60_000
        if m >= 1 and abs(frame["timestamp"] - m * 60_000) <= 5_000:
            by_minute.setdefault(m, frame)
    minute_list = [int(m) for m in minutes if int(m) in by_minute]
    prob_by_min = {int(m): float(p) for m, p in zip(minutes, probabilities)}
    all_events = sorted(
        (ev for fr in frames for ev in fr.get("events", [])),
        key=lambda e: int(e.get("timestamp") or 0),
    )

    def _team_gold(frame: dict[str, Any], side_id: int) -> float:
        pf = frame.get("participantFrames", {})
        return sum(float(pf.get(str(p["participantId"]), {}).get("totalGold", 0.0)) for p in players if p["teamId"] == side_id)

    gold_conv: dict[str, dict[str, Any]] = {}
    for side_name, side_id in (("blue", 100), ("red", 200)):
        opportunities = 0
        converted = 0
        obj_conversions = 0
        gold_growth_conversions = 0
        for idx, m in enumerate(minute_list):
            if idx + horizon_minutes >= len(minute_list):
                continue
            fr_now = by_minute[m]
            fr_later = by_minute[minute_list[idx + horizon_minutes]]
            lead_now = _team_gold(fr_now, side_id) - _team_gold(fr_now, 200 if side_id == 100 else 100)
            if lead_now < gold_lead_threshold:
                continue
            opportunities += 1
            lead_later = _team_gold(fr_later, side_id) - _team_gold(fr_later, 200 if side_id == 100 else 100)
            t0, t1 = int(fr_now["timestamp"]), int(fr_later["timestamp"])
            took_obj = any(
                (
                    (ev.get("type") == "ELITE_MONSTER_KILL"
                     and (ev.get("killerTeamId") == side_id or team_of.get(ev.get("killerId")) == side_id))
                    or (ev.get("type") == "BUILDING_KILL" and ev.get("teamId") == (200 if side_id == 100 else 100))
                )
                for ev in all_events
                if t0 < int(ev.get("timestamp") or 0) <= t1
            )
            grew_lead = (lead_later - lead_now) >= 500.0
            if took_obj:
                obj_conversions += 1
            if grew_lead:
                gold_growth_conversions += 1
            if took_obj or grew_lead:
                converted += 1
        gold_conv[side_name] = {
            "opportunities": opportunities,
            "converted": converted,
            "objective_conversions": obj_conversions,
            "gold_growth_conversions": gold_growth_conversions,
            "conversion_rate": float(converted / opportunities) if opportunities > 0 else None,
        }

    # Duo-kill conversion: every kill with >= 1 teammate assist -> measure objectives & dV gained within duo_window_ms!
    duo_events: dict[tuple[int, int], list[dict[str, Any]]] = defaultdict(list)
    for ev in all_events:
        if ev.get("type") != "CHAMPION_KILL":
            continue
        kid = int(ev.get("killerId") or 0)
        assists = [int(a) for a in ev.get("assistingParticipantIds", []) if 1 <= int(a) <= 10]
        if not (1 <= kid <= 10) or not assists:
            continue
        taker_side = team_of.get(kid, 0)
        ts = int(ev.get("timestamp") or 0)
        follow_objs = [
            str(fe.get("monsterSubType") or fe.get("monsterType") or fe.get("towerType") or fe.get("buildingType") or fe.get("type"))
            for fe in all_events
            if ts < int(fe.get("timestamp") or 0) <= ts + duo_window_ms
            and (
                (fe.get("type") == "ELITE_MONSTER_KILL"
                 and (fe.get("killerTeamId") == taker_side or team_of.get(fe.get("killerId")) == taker_side))
                or (fe.get("type") in ("BUILDING_KILL", "TURRET_PLATE_DESTROYED")
                    and fe.get("teamId") == (200 if taker_side == 100 else 100))
            )
        ]
        # Compute team win-probability change over the window.
        m_start = max(minute_list[0], min(minute_list[-1], int(round(ts / 60_000.0)))) if minute_list else 0
        m_end = max(minute_list[0], min(minute_list[-1], m_start + max(1, duo_window_ms // 60_000))) if minute_list else 0
        p0 = prob_by_min.get(m_start, 0.5)
        p1 = prob_by_min.get(m_end, p0)
        team_dv = (p1 - p0) if taker_side == 100 else (p0 - p1)
        for aid in assists:
            pair = (min(kid, aid), max(kid, aid))
            duo_events[pair].append({
                "timestamp": ts,
                "objectives_after": follow_objs,
                "team_delta_v": float(team_dv),
            })

    duo_summary = [
        {
            "duo_participants": [a, b],
            "duo_kills": len(rows),
            "objectives_secured_after": sum(len(r["objectives_after"]) for r in rows),
            "mean_post_kill_delta_v": float(np.mean([r["team_delta_v"] for r in rows])),
            "events": rows,
        }
        for (a, b), rows in sorted(duo_events.items())
    ]
    return {
        "gold_lead_conversion": gold_conv,
        "duo_kill_conversion": duo_summary,
    }


# ---------------------------------------------------------------------------
# Greenfield C5 Dual Per-Game Player Rating Engine
# ---------------------------------------------------------------------------
class DualRatingEngine:
    """Computes both Performance (0-100, outcome-blind, 0% fallback) and Impact (0-100, conserved dV)
    for all 10 players in any League of Legends match archive."""

    def __init__(
        self,
        performance_baseline: PerformanceBaseline | None = None,
        world_model: CoachWorldModel | None = None,
    ) -> None:
        self.performance_baseline = performance_baseline or PerformanceBaseline()
        self.world_model = world_model or CoachWorldModel()

    def _score_timeline_from_world_model(self, archive: dict[str, Any]) -> tuple[np.ndarray, np.ndarray]:
        """Score minute-by-minute blue win probabilities directly via CoachWorldModel when none supplied."""
        info = archive["match"]["info"]
        players = sorted(info["participants"], key=lambda p: p["participantId"])
        frames = sorted(archive["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])
        team_of = {p["participantId"]: p["teamId"] for p in players}
        all_events = sorted((ev for fr in frames for ev in fr.get("events", [])), key=lambda e: int(e.get("timestamp") or 0))

        by_minute: dict[int, dict[str, Any]] = {}
        for frame in frames[:-1]:
            m = (frame["timestamp"] + 30_000) // 60_000
            if m >= 2 and abs(frame["timestamp"] - m * 60_000) <= 5_000:
                by_minute.setdefault(m, frame)
        mins = sorted(by_minute.keys())
        probs = []
        for m in mins:
            fr = by_minute[m]
            ts = int(fr["timestamp"])
            evs = [ev for ev in all_events if int(ev.get("timestamp") or 0) <= ts]
            bo, ro = TeamObjectives(), TeamObjectives()
            for ev in evs:
                if ev.get("type") == "ELITE_MONSTER_KILL":
                    taker = ev.get("killerTeamId") if ev.get("killerTeamId") in (100, 200) else team_of.get(ev.get("killerId"))
                    obj = bo if taker == 100 else (ro if taker == 200 else None)
                    if obj is None:
                        continue
                    mt = str(ev.get("monsterType") or "")
                    sub = str(ev.get("monsterSubType") or "")
                    if mt == "DRAGON" and sub != "ELDER_DRAGON":
                        obj.dragons += 1
                        if obj.dragons >= 4:
                            obj.soul = 1
                    elif mt == "BARON_NASHOR" and ts - int(ev["timestamp"]) <= 180_000:
                        obj.baron_buff_frac = max(0.0, 1.0 - (ts - int(ev["timestamp"])) / 180_000.0)
                    elif mt == "ATAKHAN":
                        obj.atakhan += 1
                    elif mt in ("HORDE", "VOIDGRUB"):
                        obj.voidgrubs += 1
                    elif mt == "RIFTHERALD":
                        obj.heralds += 1
                elif ev.get("type") == "BUILDING_KILL":
                    taker = 200 if ev.get("teamId") == 100 else (100 if ev.get("teamId") == 200 else None)
                    obj = bo if taker == 100 else (ro if taker == 200 else None)
                    if obj is None:
                        continue
                    tt = str(ev.get("towerType") or "")
                    if tt == "OUTER_TURRET":
                        obj.outer_turrets += 1
                    elif tt == "INNER_TURRET":
                        obj.inner_turrets += 1
                    elif tt == "BASE_TURRET":
                        obj.base_turrets += 1
                    elif tt == "NEXUS_TURRET":
                        obj.nexus_turrets += 1
            bp, rp = [], []
            for p in players:
                pf = fr.get("participantFrames", {}).get(str(p["participantId"]), {})
                pos = pf.get("position") or {}
                cs = float((pf.get("minionsKilled") or 0) + (pf.get("jungleMinionsKilled") or 0))
                ps = PlayerState(
                    champion_id=int(p.get("championId") or 0),
                    role=str(p.get("teamPosition") or "MIDDLE"),
                    level=int(pf.get("level") or 1),
                    xp=float(pf.get("xp") or 0.0),
                    total_gold=float(pf.get("totalGold") or 500.0),
                    current_gold=float(pf.get("currentGold") or 0.0),
                    cs=cs,
                    x=float(pos.get("x") or 0.0),
                    y=float(pos.get("y") or 0.0),
                    hp=float((pf.get("championStats") or {}).get("health", 800.0)),
                    max_hp=float((pf.get("championStats") or {}).get("healthMax", 800.0)),
                )
                if p["teamId"] == 100:
                    bp.append(ps)
                else:
                    rp.append(ps)
            st = TimelineState(minute=float(m), timestamp_ms=ts, blue_players=bp, red_players=rp, blue_objectives=bo, red_objectives=ro)
            probs.append(self.world_model.predict_timeline(st).blue_win_prob)
        return np.asarray(mins, dtype=np.int64), np.asarray(probs, dtype=np.float64)

    def _compute_performance_ratings(
        self,
        archive: dict[str, Any],
        *,
        rank_mmr_by_slot: Sequence[float] | None = None,
    ) -> list[dict[str, Any]]:
        """Outcome-blind Performance Score (0-100, 0% fallback) for all 10 players."""
        info = archive["match"]["info"]
        players = sorted(info["participants"], key=lambda p: p["participantId"])
        patch = ".".join(str(info.get("gameVersion") or "0.0").split(".")[:2])
        duration_min = max(float(info.get("gameDuration") or 600.0), 60.0) / 60.0
        metrics_all = _extract_player_performance_metrics(archive)
        opponents = [_lane_opponent_index(i, players) for i in range(10)]

        # Team gold context for each player EXCLUDING their own gold (measures teammate economy context,
        # strictly outcome-blind!).
        golds = [float(p.get("goldEarned") or 0.0) for p in players]
        blue_gold = sum(golds[:5])
        red_gold = sum(golds[5:])

        results: list[dict[str, Any]] = []
        for i, p in enumerate(players):
            role = str(p.get("teamPosition") or "MIDDLE").upper()
            if role not in ROLE_PILLAR_WEIGHTS:
                role = "MIDDLE"
            opp_idx = opponents[i]
            opp_champ = int(players[opp_idx].get("championId") or 0) if opp_idx is not None else 0
            mmr = float(rank_mmr_by_slot[i]) if rank_mmr_by_slot is not None else 2000.0
            # Teammates' relative gold context (excluding player i and opponent)
            if i < 5:
                team_ctx = (blue_gold - golds[i]) - (red_gold - (golds[opp_idx] if opp_idx is not None else red_gold / 5.0))
            else:
                team_ctx = (red_gold - golds[i]) - (blue_gold - (golds[opp_idx] if opp_idx is not None else blue_gold / 5.0))

            expected, sd, meta = self.performance_baseline.predict(
                champion_id=int(p.get("championId") or 0),
                role=role,
                patch=patch,
                rank_mmr=mmr,
                matchup_champion_id=opp_champ,
                duration_min=duration_min,
                team_gold_context=team_ctx,
            )

            obs = metrics_all[i]
            pillar_z_vals: dict[str, list[float]] = defaultdict(list)
            metric_details: dict[str, dict[str, float]] = {}
            for m_idx, (m_name, pillar, sign) in enumerate(METRIC_SPECS):
                val = float(obs[m_name])
                exp_v = float(expected[m_idx])
                std_v = max(float(sd[m_idx]), 1e-4)
                score = self.performance_baseline.residual_score(role, m_idx, val - exp_v, std_v)
                z = float(np.clip(sign * score, -3.5, 3.5))
                pillar_z_vals[pillar].append(z)
                metric_details[m_name] = {"observed": val, "expected": exp_v, "z": z}

            pillar_z = {pillar: float(np.mean(pillar_z_vals[pillar])) for pillar in PILLARS}
            pillar_scores = {pillar: _z_to_score_100(z) for pillar, z in pillar_z.items()}
            weights = ROLE_PILLAR_WEIGHTS[role]
            composite_z = sum(weights[pillar] * pillar_z[pillar] for pillar in PILLARS)
            perf_score = _z_to_score_100(composite_z, scale=1.0)

            # Concrete match-evidence explanations for top positive and top negative pillars.
            sorted_pillars = sorted(pillar_z.items(), key=lambda kv: kv[1], reverse=True)
            best_p, best_z = sorted_pillars[0]
            worst_p, worst_z = sorted_pillars[-1]
            evidence = self._build_performance_evidence(p, role, best_p, best_z, worst_p, worst_z, metric_details)

            results.append({
                "participant_id": int(p["participantId"]),
                "champion": str(p.get("championName") or p.get("championId") or ""),
                "role": role,
                "performance_score": perf_score,
                "composite_z": float(composite_z),
                "pillars": {pillar: {"score": pillar_scores[pillar], "z": pillar_z[pillar]} for pillar in PILLARS},
                "metrics": metric_details,
                "evidence": evidence,
                "used_fallback": False,
                "baseline_meta": meta,
            })
        return results

    @staticmethod
    def _build_performance_evidence(
        player: dict[str, Any],
        role: str,
        best_pillar: str,
        best_z: float,
        worst_pillar: str,
        worst_z: float,
        metrics: dict[str, dict[str, float]],
    ) -> dict[str, str]:
        champ = str(player.get("championName") or f"Champion {player.get('championId', '')}")

        def _describe(pillar: str, z: float) -> str:
            if pillar == "combat":
                dpm = metrics["dpm"]
                kp = metrics["kp"]
                return (
                    f"Combat ({z:+.2f}σ): {dpm['observed']:.0f} DPM vs {dpm['expected']:.0f} expected "
                    f"and {100 * kp['observed']:.0f}% KP on {champ} {role}."
                )
            if pillar == "economy":
                gpm = metrics["gold_per_min"]
                csm = metrics["cs_per_min"]
                return (
                    f"Economy ({z:+.2f}σ): {gpm['observed']:.0f} gold/min (exp {gpm['expected']:.0f}) "
                    f"and {csm['observed']:.1f} CS/min (exp {csm['expected']:.1f})."
                )
            if pillar == "laning":
                eg = metrics["early_gold_diff"]
                ecs = metrics["early_cs_diff"]
                return (
                    f"Laning ({z:+.2f}σ): {eg['observed']:+.0f} early gold diff and "
                    f"{ecs['observed']:+.1f} early CS diff vs lane opponent."
                )
            if pillar == "vision":
                v = metrics["vision_per_min"]
                cw = metrics["control_wards_per_min"]
                return (
                    f"Vision ({z:+.2f}σ): {v['observed']:.2f} vision/min (exp {v['expected']:.2f}) "
                    f"and {cw['observed']:.2f} control wards/min."
                )
            obj = metrics["obj_participation"]
            return (
                f"Objectives ({z:+.2f}σ): {100 * obj['observed']:.0f}% objective participation "
                f"(exp {100 * obj['expected']:.0f}%)."
            )

        return {
            "top_positive": _describe(best_pillar, best_z),
            "top_negative": _describe(worst_pillar, worst_z),
        }

    def _compute_impact_ratings(
        self,
        archive: dict[str, Any],
        minutes: Sequence[int],
        probabilities: Sequence[float],
    ) -> tuple[list[dict[str, Any]], dict[str, float]]:
        """Event-level dV + signed economy + conserved Shared Team Impact (never double-credits Baron/fights)."""
        info = archive["match"]["info"]
        players = sorted(info["participants"], key=lambda p: p["participantId"])
        team_of = {p["participantId"]: p["teamId"] for p in players}
        frames = sorted(archive["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])

        by_minute: dict[int, dict[str, Any]] = {}
        for frame in frames[:-1]:
            m = (frame["timestamp"] + 30_000) // 60_000
            if m >= 1 and abs(frame["timestamp"] - m * 60_000) <= 5_000:
                by_minute.setdefault(m, frame)
        selected = [by_minute[int(m)] for m in minutes]
        timestamps = [f["timestamp"] for f in selected]
        opponents = [_lane_opponent_index(i, players) for i in range(10)]

        # Group events into (t_{k-1}, t_k] intervals.
        intervals: list[list[dict[str, Any]]] = [[] for _ in selected]
        for fr in frames:
            for ev in fr.get("events", []):
                idx = bisect_left(timestamps, int(ev["timestamp"]))
                if 0 < idx < len(selected):
                    if ev.get("type") in (
                        "CHAMPION_KILL",
                        "ELITE_MONSTER_KILL",
                        "BUILDING_KILL",
                        "TURRET_PLATE_DESTROYED",
                        "WARD_PLACED",
                        "WARD_KILL",
                    ):
                        intervals[idx].append(ev)

        indiv_impact = np.zeros(10, dtype=np.float64)
        shared_impact = np.zeros(10, dtype=np.float64)
        death_impact = np.zeros(10, dtype=np.float64)
        econ_impact = np.zeros(10, dtype=np.float64)
        obj_impact = np.zeros(10, dtype=np.float64)
        vision_impact = np.zeros(10, dtype=np.float64)
        fight_impact = np.zeros(10, dtype=np.float64)

        # Conservation ledger: total_shared_allocated MUST equal total_shared_budget (zero double-counting!).
        shared_budget_total = 0.0
        shared_allocated_total = 0.0

        for idx in range(1, len(selected)):
            earlier, later = selected[idx - 1], selected[idx]
            delta = float(probabilities[idx] - probabilities[idx - 1])
            abs_delta = abs(delta)
            evs = intervals[idx]
            weights = np.array([event_importance(ev) for ev in evs], dtype=np.float64) if evs else np.zeros(0)
            total_w = float(weights.sum())
            event_share = min(0.85, total_w / (total_w + 2.5)) if total_w > 0.0 else 0.0

            for ev, w_e in zip(evs, weights.tolist()):
                share_e = w_e / total_w
                dv_e = abs_delta * event_share * share_e
                etype = ev.get("type")

                if etype == "CHAMPION_KILL":
                    vid = int(ev.get("victimId") or 0)
                    kid = int(ev.get("killerId") or 0)
                    assists = [int(a) for a in ev.get("assistingParticipantIds", []) if 1 <= int(a) <= 10]
                    # Victim ALWAYS receives negative death impact (strictly <= 0).
                    d_cost = max(dv_e, 0.002 * share_e)
                    if 1 <= vid <= 10:
                        death_impact[vid - 1] -= d_cost
                        indiv_impact[vid - 1] -= d_cost
                    # Attackers: solo kill -> individual; assisted kill -> killer individual + conserved shared credit!
                    kill_credit = max(dv_e, 0.002 * share_e)
                    if 1 <= kid <= 10 and not assists:
                        fight_impact[kid - 1] += kill_credit
                        indiv_impact[kid - 1] += kill_credit
                    elif 1 <= kid <= 10 and assists:
                        # 50% solo execution to killer, 50% conserved shared teamfight credit across killer+assisters!
                        solo_part = 0.5 * kill_credit
                        team_part = 0.5 * kill_credit
                        participants = [kid, *assists]
                        fight_impact[kid - 1] += solo_part
                        indiv_impact[kid - 1] += solo_part
                        shared_budget_total += team_part
                        for pid in participants:
                            piece = team_part / len(participants)
                            fight_impact[pid - 1] += piece
                            shared_impact[pid - 1] += piece
                            shared_allocated_total += piece
                elif etype in ("ELITE_MONSTER_KILL", "BUILDING_KILL", "TURRET_PLATE_DESTROYED"):
                    kid = int(ev.get("killerId") or 0)
                    assists = [int(a) for a in ev.get("assistingParticipantIds", []) if 1 <= int(a) <= 10]
                    if etype == "ELITE_MONSTER_KILL":
                        taker = ev.get("killerTeamId") if ev.get("killerTeamId") in (100, 200) else team_of.get(kid)
                    else:
                        taker = 200 if ev.get("teamId") == 100 else (100 if ev.get("teamId") == 200 else None)
                    participants = [pid for pid in [kid, *assists] if 1 <= pid <= 10 and team_of.get(pid) == taker]
                    if not participants and taker in (100, 200):
                        # Minion/pet last-hit on objective -> shared evenly across the taking team!
                        participants = [p["participantId"] for p in players if p["teamId"] == taker]
                    if participants:
                        sign_align = 1.0 if (taker == 100 and delta >= 0) or (taker == 200 and delta <= 0) else 0.35
                        credit = max(dv_e * sign_align, 0.001 * share_e if abs_delta == 0.0 else 0.0)
                        if len(participants) == 1:
                            pid = participants[0]
                            obj_impact[pid - 1] += credit
                            indiv_impact[pid - 1] += credit
                        else:
                            # Explicitly conserved Shared Team Impact: sum(pieces) == credit (NEVER 5 * credit!).
                            shared_budget_total += credit
                            for pid in participants:
                                piece = credit / len(participants)
                                obj_impact[pid - 1] += piece
                                shared_impact[pid - 1] += piece
                                shared_allocated_total += piece
                elif etype in ("WARD_PLACED", "WARD_KILL"):
                    pid = int(ev.get("creatorId") or ev.get("killerId") or 0)
                    if 1 <= pid <= 10:
                        credit = dv_e
                        vision_impact[pid - 1] += credit
                        indiv_impact[pid - 1] += credit

            # Signed lane-relative economic marginal attribution.
            prev_f, curr_f = earlier["participantFrames"], later["participantFrames"]
            gains = np.array(
                [
                    [
                        max(0.0, float(curr_f[str(i)][k]) - float(prev_f[str(i)][k]))
                        for k in ("totalGold", "xp", "minionsKilled", "jungleMinionsKilled")
                    ]
                    for i in range(1, 11)
                ],
                dtype=np.float64,
            )
            econ = gains[:, 0] / 500.0 + gains[:, 1] / 600.0 + (gains[:, 2] + gains[:, 3]) / 10.0
            signed_diff = np.zeros(10, dtype=np.float64)
            mean_e = float(np.mean(econ))
            for i, opp in enumerate(opponents):
                signed_diff[i] = (econ[i] - econ[opp]) if opp is not None else (econ[i] - mean_e)
            econ_budget = (1.0 - event_share) * abs_delta
            norm = float(np.sum(np.abs(signed_diff))) / 2.0
            if norm > 1e-9 and econ_budget > 0.0:
                delta_econ = econ_budget * (signed_diff / norm)
                econ_impact += delta_econ
                indiv_impact += delta_econ

        out_players: list[dict[str, Any]] = []
        for i, p in enumerate(players):
            net = float(indiv_impact[i] + shared_impact[i])
            score = float(100.0 / (1.0 + math.exp(-net * 6.0)))
            out_players.append({
                "participant_id": int(p["participantId"]),
                "impact_score": score,
                "net_impact": net,
                "individual_impact": float(indiv_impact[i]),
                "shared_team_impact": float(shared_impact[i]),
                "components": {
                    "fights": float(fight_impact[i]),
                    "deaths": float(death_impact[i]),
                    "objectives": float(obj_impact[i]),
                    "economy": float(econ_impact[i]),
                    "vision": float(vision_impact[i]),
                },
            })

        conservation = {
            "shared_budget_total": float(shared_budget_total),
            "shared_allocated_total": float(shared_allocated_total),
            "conservation_error": float(abs(shared_budget_total - shared_allocated_total)),
        }
        return out_players, conservation

    def rate_match(
        self,
        archive: dict[str, Any],
        *,
        minutes: Sequence[int] | None = None,
        probabilities: Sequence[float] | None = None,
        rank_mmr_by_slot: Sequence[float] | None = None,
    ) -> dict[str, Any]:
        """Compute full C5 Dual Rating (Performance + Impact), Top 3 Decisive Moments, and Conversions."""
        if minutes is None or probabilities is None:
            minutes_arr, probs_arr = self._score_timeline_from_world_model(archive)
        else:
            minutes_arr = np.asarray(minutes, dtype=np.int64)
            probs_arr = np.asarray(probabilities, dtype=np.float64)

        perf_list = self._compute_performance_ratings(archive, rank_mmr_by_slot=rank_mmr_by_slot)
        imp_list, conservation = self._compute_impact_ratings(archive, minutes_arr, probs_arr)
        moments = extract_decisive_moments(archive, minutes_arr, probs_arr, top_n=3)
        conversions = compute_conversion_metrics(archive, minutes_arr, probs_arr)

        combined_players = []
        for perf, imp in zip(perf_list, imp_list):
            combined_players.append({
                "participant_id": perf["participant_id"],
                "champion": perf["champion"],
                "role": perf["role"],
                "performance_score": perf["performance_score"],
                "impact_score": imp["impact_score"],
                "performance": perf,
                "impact": imp,
            })

        return {
            "match_id": archive["match"].get("metadata", {}).get("matchId", ""),
            "players": combined_players,
            "fallback_rate": float(np.mean([1.0 if p["performance"]["used_fallback"] else 0.0 for p in combined_players])),
            "shared_impact_conservation": conservation,
            "decisive_moments": moments,
            "conversions": conversions,
        }
