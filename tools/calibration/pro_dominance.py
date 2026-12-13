"""Causal team A minus team B dominance and roster-aware contrasts for Pro forecasts."""

from __future__ import annotations

import numpy as np

# Dominance weights calibrated on completed historical pro games (2025 dev).
# Each term is a signed team-A-minus-team-B margin; missing terms fall back to 0.
_DOMINANCE_TERMS: tuple[tuple[str, float, float], ...] = (
    ("gspd", 0.08, 1.35),
    ("gd15", 2500.0, 0.70),
    ("gpr", 0.80, 0.65),
    ("towers", 4.0, 0.90),
    ("conversion", 0.25, 0.55),
)


def sigmoid(z: np.ndarray | float) -> np.ndarray:
    arr = np.asarray(z, dtype=np.float64)
    return np.exp(-np.logaddexp(0.0, -np.clip(arr, -30.0, 30.0)))


def logit(p: np.ndarray | float, eps: float = 1e-6) -> np.ndarray:
    arr = np.clip(np.asarray(p, dtype=np.float64), eps, 1.0 - eps)
    return np.log(arr) - np.log1p(-arr)


def mackay_attenuate(
    logits: np.ndarray | float,
    variance: np.ndarray | float,
    k_var: float,
    temperature: float = 1.0,
) -> np.ndarray:
    """Apply MacKay Bayesian logistic uncertainty attenuation preserving exact antisymmetry."""
    z = np.asarray(logits, dtype=np.float64)
    v = np.asarray(variance, dtype=np.float64)
    if (v < 0.0).any() or not np.isfinite(v).all():
        raise ValueError("Expected finite non-negative posterior variance")
    if k_var < 0.0 or temperature <= 0.0:
        raise ValueError("Expected k_var >= 0 and temperature > 0")
    return sigmoid((temperature * z) / np.sqrt(1.0 + k_var * v))


def antisymmetric_ensemble(
    probabilities: list[np.ndarray] | tuple[np.ndarray, ...],
    weights: list[float] | tuple[float, ...] | None = None,
) -> np.ndarray:
    """Combine team-swap-antisymmetric probabilities in log-odds space with zero intercept."""
    if not probabilities:
        raise ValueError("Expected at least one forecast array")
    arrays = [np.asarray(p, dtype=np.float64) for p in probabilities]
    shape = arrays[0].shape
    if any(a.shape != shape for a in arrays):
        raise ValueError("All forecast arrays must share the same shape")
    if any(not np.isfinite(a).all() or ((a <= 0.0) | (a >= 1.0)).any() for a in arrays):
        raise ValueError("Expected finite interior probabilities in (0, 1)")
    if weights is None:
        w = np.full(len(arrays), 1.0 / len(arrays), dtype=np.float64)
    else:
        w = np.asarray(weights, dtype=np.float64)
        if w.shape != (len(arrays),) or not np.isfinite(w).all() or (w < 0.0).any() or w.sum() <= 0.0:
            raise ValueError("Expected non-negative finite weights summing to a positive value")
        w = w / w.sum()
    combined_logit = np.zeros(shape, dtype=np.float64)
    for weight, arr in zip(w, arrays):
        combined_logit += weight * logit(arr)
    return sigmoid(combined_logit)


def dominance_target(row: dict) -> float:
    """Rao-Blackwellized continuous game dominance in (0, 1); satisfies f(B, A) = 1 - f(A, B)."""
    info = row.get("info") or {}
    actual = float(row["actual"])
    if actual not in (0.0, 1.0):
        raise ValueError(f"Expected binary outcome in {{0, 1}}, got {actual!r}")
    score = 0.0
    used = 0
    for key, scale, weight in _DOMINANCE_TERMS:
        val = info.get(key)
        if val is not None and np.isfinite(val):
            score += weight * float(np.tanh(float(val) / scale))
            used += 1
    if used == 0:
        # Fallback to soft binary win when rich OE telemetry is unavailable.
        return 0.80 if actual >= 0.5 else 0.20
    # Blend continuous game dominance with outcome so upset wins retain positive credit.
    centered_win = 2.0 * actual - 1.0
    return float(sigmoid(0.75 * score + 0.65 * centered_win))


def _ids(rows: list[dict], field: str) -> tuple[np.ndarray, int]:
    index: dict[str, int] = {}
    ids = [[index.setdefault(row[field + side], len(index)) for row in rows] for side in "AB"]
    return np.array(ids, dtype=np.int64), len(index)


def _roster_sets(rows: list[dict]) -> list[tuple[frozenset[str], frozenset[str]]]:
    out: list[tuple[frozenset[str], frozenset[str]]] = []
    for row in rows:
        info = row.get("info") or {}
        ra = info.get("rosterA") or ()
        rb = info.get("rosterB") or ()
        out.append((frozenset(ra), frozenset(rb)))
    return out


def roster_overlap_weight(past_roster: frozenset[str], target_roster: frozenset[str], floor: float = 0.35) -> float:
    """Down-weight historical games when a team's 5-player roster has turned over."""
    if not past_roster or not target_roster:
        return 1.0
    inter = len(past_roster & target_roster)
    union = len(past_roster | target_roster)
    jaccard = inter / union if union > 0 else 0.0
    return float(floor + (1.0 - floor) * jaccard)


def solve_bt_ratings(
    pairs: np.ndarray,
    past: np.ndarray,
    weights: np.ndarray,
    outcomes: np.ndarray,
    size: int,
    reg: float = 1.5,
    steps: int = 36,
) -> np.ndarray:
    """Fit ridge Bradley-Terry team + league effects on weighted (possibly soft) targets."""
    if len(past) == 0:
        return np.zeros(size, dtype=np.float64)
    a, b, home, away = pairs[:, past]
    cross = home != away

    def total(ids: np.ndarray, values: np.ndarray) -> np.ndarray:
        return np.bincount(ids, values, minlength=size)

    curvature = weights * np.where(cross, 1.0, 0.5)
    degree = (
        total(a, curvature)
        + total(b, curvature)
        + total(home, cross * weights)
        + total(away, cross * weights)
    )
    rating = np.zeros(size, dtype=np.float64)
    denom = reg + degree
    for _ in range(steps):
        gap = (rating[a] - rating[b]) + (rating[home] - rating[away])
        error = weights * (outcomes - sigmoid(gap))
        grad = total(a, error) - total(b, error) + total(home, error) - total(away, error) - reg * rating
        rating += grad / denom
    return rating


def solve_damped_linear_ridge(
    pairs: np.ndarray,
    past: np.ndarray,
    weights: np.ndarray,
    values: np.ndarray,
    size: int,
    reg: float = 3.0,
    damp: float = 0.45,
    steps: int = 60,
) -> np.ndarray:
    """Fit opponent-adjusted continuous margin ridge ratings with damped Jacobi updates.

    Undamped diagonal steps can diverge on dense linear least-squares graphs; damping
    at 0.45 guarantees contraction while preserving exact team-swap antisymmetry.
    """
    if len(past) == 0:
        return np.zeros(size, dtype=np.float64)
    valid = np.isfinite(values)
    if not valid.any():
        return np.zeros(size, dtype=np.float64)
    p = past[valid]
    w = weights[valid]
    y = values[valid]
    a, b, home, away = pairs[:, p]
    cross = home != away

    def total(ids: np.ndarray, vals: np.ndarray) -> np.ndarray:
        return np.bincount(ids, vals, minlength=size)

    # Diagonal of X^T W X + reg * I (cross games activate 4 entries -> upper bound factor 2).
    diag = (
        total(a, w * np.where(cross, 2.0, 1.0))
        + total(b, w * np.where(cross, 2.0, 1.0))
        + total(home, cross * w * 2.0)
        + total(away, cross * w * 2.0)
    )
    denom = reg + diag
    rating = np.zeros(size, dtype=np.float64)
    for _ in range(steps):
        pred = (rating[a] - rating[b]) + (rating[home] - rating[away])
        err = w * (y - pred)
        grad = total(a, err) - total(b, err) + total(home, err) - total(away, err) - reg * rating
        rating += damp * (grad / denom)
    return rating


def solve_joint_team_player_bt(
    pairs: np.ndarray,
    player_ids: np.ndarray,
    past: np.ndarray,
    weights: np.ndarray,
    outcomes: np.ndarray,
    n_team_league: int,
    n_players: int,
    reg_team: float = 2.0,
    reg_player: float = 6.0,
    steps: int = 36,
) -> tuple[np.ndarray, np.ndarray]:
    """Joint Bradley-Terry solver for team + league + 5-player roster effects."""
    tl = np.zeros(n_team_league, dtype=np.float64)
    pl = np.zeros(n_players, dtype=np.float64)
    if len(past) == 0:
        return tl, pl
    a, b, home, away = pairs[:, past]
    cross = home != away
    pa = player_ids[past, :5]  # (P, 5) with -1 for unknown
    pb = player_ids[past, 5:]  # (P, 5)

    def tot_tl(ids: np.ndarray, vals: np.ndarray) -> np.ndarray:
        return np.bincount(ids, vals, minlength=n_team_league)

    curv_tl = weights * np.where(cross, 1.0, 0.5)
    deg_tl = (
        tot_tl(a, curv_tl)
        + tot_tl(b, curv_tl)
        + tot_tl(home, cross * weights)
        + tot_tl(away, cross * weights)
    )
    deg_pl = np.zeros(n_players, dtype=np.float64)
    if n_players > 0:
        va_mask = pa >= 0
        vb_mask = pb >= 0
        if va_mask.any():
            np.add.at(deg_pl, pa[va_mask], np.broadcast_to(weights[:, None], pa.shape)[va_mask] * 0.25)
        if vb_mask.any():
            np.add.at(deg_pl, pb[vb_mask], np.broadcast_to(weights[:, None], pb.shape)[vb_mask] * 0.25)

    for _ in range(steps):
        gap = (tl[a] - tl[b]) + (tl[home] - tl[away])
        if n_players > 0:
            sa = np.where(pa >= 0, pl[np.maximum(pa, 0)], 0.0).mean(axis=1)
            sb = np.where(pb >= 0, pl[np.maximum(pb, 0)], 0.0).mean(axis=1)
            gap = gap + (sa - sb)
        err = weights * (outcomes - sigmoid(gap))
        g_tl = tot_tl(a, err) - tot_tl(b, err) + tot_tl(home, err) - tot_tl(away, err) - reg_team * tl
        tl += 0.65 * g_tl / (reg_team + deg_tl)
        if n_players > 0:
            g_pl = -reg_player * pl
            e_s = np.broadcast_to((err * 0.2)[:, None], pa.shape)
            va_mask = pa >= 0
            vb_mask = pb >= 0
            if va_mask.any():
                np.add.at(g_pl, pa[va_mask], e_s[va_mask])
            if vb_mask.any():
                np.add.at(g_pl, pb[vb_mask], -e_s[vb_mask])
            pl += 0.65 * g_pl / (reg_player + deg_pl)
    return tl, pl


def dominance_features(rows: list[dict], half_life_days: float = 120.0) -> dict[str, np.ndarray]:
    """Compute strictly causal, team-swap-antisymmetric Pro dominance & roster contrasts.

    Each row enters history strictly after BOTH its play date and its series completion date
    (`completed < day` and `date < day`). Rows with `completed=None` never enter history.
    """
    n = len(rows)
    keys = ("xwin_bt", "gspd_ridge", "gd15_ridge", "towers_ridge", "joint_player_bt", "roster_bt")
    out = {k: np.zeros(n, dtype=np.float64) for k in keys}
    if n == 0:
        return out

    days = np.array([r["date"] for r in rows], dtype="datetime64[D]")
    # Sentinel far-future date for incomplete/missing completion so it never enters past history.
    comp_raw = [((r.get("info") or {}).get("completed") or "9999-12-31") for r in rows]
    completed = np.array(comp_raw, dtype="datetime64[D]")

    team, n_teams = _ids(rows, "team")
    league, n_leagues = _ids(rows, "league")
    pairs = np.vstack((team, n_teams + league))
    size_tl = n_teams + n_leagues

    rosters = _roster_sets(rows)
    player_index: dict[str, int] = {}
    player_ids = np.full((n, 10), -1, dtype=np.int64)
    for i, (ra, rb) in enumerate(rosters):
        for j, p in enumerate(sorted(ra)[:5]):
            player_ids[i, j] = player_index.setdefault(p, len(player_index))
        for j, p in enumerate(sorted(rb)[:5]):
            player_ids[i, 5 + j] = player_index.setdefault(p, len(player_index))
    n_players = len(player_index)

    xwin = np.full(n, np.nan, dtype=np.float64)
    gspd = np.full(n, np.nan, dtype=np.float64)
    gd15 = np.full(n, np.nan, dtype=np.float64)
    towers = np.full(n, np.nan, dtype=np.float64)

    for day in np.unique(days):
        target = np.flatnonzero(days == day)
        past = np.flatnonzero((completed < day) & (days < day))
        if len(past) == 0:
            continue
        for i in past[np.isnan(xwin[past])]:
            xwin[i] = dominance_target(rows[i])
            info = rows[i].get("info") or {}
            if info.get("gspd") is not None:
                gspd[i] = float(np.tanh(float(info["gspd"]) / 0.08))
            if info.get("gd15") is not None:
                gd15[i] = float(np.tanh(float(info["gd15"]) / 2500.0))
            if info.get("towers") is not None:
                towers[i] = float(np.tanh(float(info["towers"]) / 4.0))

        age = (day - completed[past]).astype(np.float64)
        weights = np.exp2(-age / half_life_days)

        r_xwin = solve_bt_ratings(pairs, past, weights, xwin[past], size_tl, reg=1.5)
        r_gspd = solve_damped_linear_ridge(pairs, past, weights, gspd[past], size_tl, reg=3.0)
        r_gd15 = solve_damped_linear_ridge(pairs, past, weights, gd15[past], size_tl, reg=3.0)
        r_tw = solve_damped_linear_ridge(pairs, past, weights, towers[past], size_tl, reg=3.0)
        tl_j, pl_j = solve_joint_team_player_bt(
            pairs, player_ids, past, weights, xwin[past], size_tl, n_players
        )

        ta, tb, la, lb = pairs[:, target]
        out["xwin_bt"][target] = (r_xwin[ta] - r_xwin[tb]) + (r_xwin[la] - r_xwin[lb])
        out["gspd_ridge"][target] = (r_gspd[ta] - r_gspd[tb]) + (r_gspd[la] - r_gspd[lb])
        out["gd15_ridge"][target] = (r_gd15[ta] - r_gd15[tb]) + (r_gd15[la] - r_gd15[lb])
        out["towers_ridge"][target] = (r_tw[ta] - r_tw[tb]) + (r_tw[la] - r_tw[lb])

        j_diff = (tl_j[ta] - tl_j[tb]) + (tl_j[la] - tl_j[lb])
        if n_players > 0:
            pa_t = player_ids[target, :5]
            pb_t = player_ids[target, 5:]
            sa_t = np.where(pa_t >= 0, pl_j[np.maximum(pa_t, 0)], 0.0).mean(axis=1)
            sb_t = np.where(pb_t >= 0, pl_j[np.maximum(pb_t, 0)], 0.0).mean(axis=1)
            j_diff = j_diff + (sa_t - sb_t)
        out["joint_player_bt"][target] = j_diff

        # Roster-continuity-weighted dominance estimate per target team.
        for idx in target:
            ra_t, rb_t = rosters[idx]
            a_id, b_id = int(team[0, idx]), int(team[1, idx])
            score_ab = []
            for side_id, r_tgt in ((a_id, ra_t), (b_id, rb_t)):
                num = 0.0
                den = 2.0  # Shrinkage prior toward 0
                for k, p_idx in enumerate(past):
                    w_base = float(weights[k])
                    if team[0, p_idx] == side_id:
                        w_eff = w_base * roster_overlap_weight(rosters[p_idx][0], r_tgt)
                        opp_r = r_xwin[team[1, p_idx]] + r_xwin[pairs[3, p_idx]] - r_xwin[pairs[2, p_idx]]
                        num += w_eff * ((2.0 * xwin[p_idx] - 1.0) + 0.5 * opp_r)
                        den += w_eff
                    elif team[1, p_idx] == side_id:
                        w_eff = w_base * roster_overlap_weight(rosters[p_idx][1], r_tgt)
                        opp_r = r_xwin[team[0, p_idx]] + r_xwin[pairs[2, p_idx]] - r_xwin[pairs[3, p_idx]]
                        num += w_eff * ((1.0 - 2.0 * xwin[p_idx]) + 0.5 * opp_r)
                        den += w_eff
                score_ab.append(num / den)
            out["roster_bt"][idx] = (score_ab[0] - score_ab[1]) + (r_xwin[pairs[2, idx]] - r_xwin[pairs[3, idx]])

    return out
