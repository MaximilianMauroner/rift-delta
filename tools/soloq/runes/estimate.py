#!/usr/bin/env python3
"""Pure-NumPy hierarchical empirical-Bayes & logit-offset rune estimator."""
from __future__ import annotations

import argparse
import json
import math
import pickle
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import numpy as np

from extract import STAT_SHARD_NAMES, decode_page

CATEGORIES = ['patch', 'region', 'opponent', 'side'] + [
    f'{team}_{role}'
    for team in ('ally', 'enemy')
    for role in ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
]

Z90 = 1.6448536269514722
Z95 = 1.959963984540054


def _sigmoid(z: np.ndarray) -> np.ndarray:
    z = np.clip(z, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-z))


def _logit(p: float) -> float:
    p_c = min(1.0 - 1e-6, max(1e-6, float(p)))
    return math.log(p_c / (1.0 - p_c))


def _as_rows(data: Any) -> list[dict[str, Any]]:
    """Accept list[dict], dict of column arrays, or pandas DataFrame without importing pandas."""
    if isinstance(data, list):
        return data
    if hasattr(data, 'to_dict') and callable(data.to_dict):
        return list(data.to_dict(orient='records'))
    if isinstance(data, dict):
        keys = list(data.keys())
        if not keys:
            return []
        length = len(data[keys[0]])
        return [{k: data[k][i] for k in keys} for i in range(length)]
    raise TypeError(f'Unsupported table type: {type(data).__name__}')


def _load_table(path: str | Path) -> list[dict[str, Any]]:
    p = Path(path)
    if p.suffix == '.jsonl':
        with open(p, encoding='utf8') as f:
            return [json.loads(line) for line in f if line.strip()]
    if p.suffix == '.json':
        return json.loads(p.read_text(encoding='utf8'))
    try:
        import pandas as pd  # type: ignore[import-not-found]
        return _as_rows(pd.read_pickle(p))
    except ImportError:
        with open(p, 'rb') as f:
            return _as_rows(pickle.load(f))


def _group_kfold_indices(groups: list[str], n_splits: int = 5, seed: int = 17) -> list[tuple[np.ndarray, np.ndarray]]:
    unique_groups = sorted(set(groups))
    n_folds = min(n_splits, len(unique_groups))
    if n_folds < 2:
        return []
    rng = np.random.default_rng(seed)
    perm = rng.permutation(len(unique_groups))
    group_to_fold = {unique_groups[idx]: int(i % n_folds) for i, idx in enumerate(perm)}
    fold_ids = np.array([group_to_fold[g] for g in groups], dtype=np.int32)
    splits: list[tuple[np.ndarray, np.ndarray]] = []
    for k in range(n_folds):
        test = np.flatnonzero(fold_ids == k)
        train = np.flatnonzero(fold_ids != k)
        if len(test) > 0 and len(train) > 0:
            splits.append((train, test))
    return splits


def _build_design(
    rows: list[dict[str, Any]],
    train_idx: np.ndarray,
    test_idx: np.ndarray,
    max_levels_per_cat: int = 24,
) -> tuple[np.ndarray, np.ndarray]:
    numeric_cols = sorted({k for r in rows for k in r if k.startswith('h_')})
    num_train = np.zeros((len(train_idx), len(numeric_cols)), dtype=np.float64)
    num_test = np.zeros((len(test_idx), len(numeric_cols)), dtype=np.float64)
    for j, col in enumerate(numeric_cols):
        tr_vals = np.array([float(rows[i].get(col, 0.0) or 0.0) for i in train_idx], dtype=np.float64)
        te_vals = np.array([float(rows[i].get(col, 0.0) or 0.0) for i in test_idx], dtype=np.float64)
        mean = float(np.mean(tr_vals)) if len(tr_vals) else 0.0
        std = float(np.std(tr_vals)) if len(tr_vals) else 1.0
        scale = std if std > 1e-8 else 1.0
        num_train[:, j] = (tr_vals - mean) / scale
        num_test[:, j] = (te_vals - mean) / scale

    cat_blocks_tr: list[np.ndarray] = []
    cat_blocks_te: list[np.ndarray] = []
    for col in CATEGORIES:
        counts = Counter(str(rows[i].get(col, '')) for i in train_idx)
        levels = [lvl for lvl, cnt in counts.most_common(max_levels_per_cat) if cnt >= 2]
        if len(levels) <= 1:
            continue
        lvl_map = {lvl: idx for idx, lvl in enumerate(levels[:-1])}
        if not lvl_map:
            continue
        tr_mat = np.zeros((len(train_idx), len(lvl_map)), dtype=np.float64)
        te_mat = np.zeros((len(test_idx), len(lvl_map)), dtype=np.float64)
        for pos, i in enumerate(train_idx):
            idx = lvl_map.get(str(rows[i].get(col, '')))
            if idx is not None:
                tr_mat[pos, idx] = 1.0
        for pos, i in enumerate(test_idx):
            idx = lvl_map.get(str(rows[i].get(col, '')))
            if idx is not None:
                te_mat[pos, idx] = 1.0
        cat_blocks_tr.append(tr_mat)
        cat_blocks_te.append(te_mat)

    blocks_tr = [np.ones((len(train_idx), 1), dtype=np.float64)]
    blocks_te = [np.ones((len(test_idx), 1), dtype=np.float64)]
    if numeric_cols:
        blocks_tr.append(num_train)
        blocks_te.append(num_test)
    blocks_tr.extend(cat_blocks_tr)
    blocks_te.extend(cat_blocks_te)
    return np.hstack(blocks_tr), np.hstack(blocks_te)


def _fit_ridge_logistic(
    x: np.ndarray,
    y: np.ndarray,
    l2: float = 10.0,
    max_iter: int = 25,
) -> np.ndarray:
    n, d = x.shape
    w = np.zeros(d, dtype=np.float64)
    p_bar = float(np.clip(np.mean(y), 1e-4, 1.0 - 1e-4))
    w[0] = math.log(p_bar / (1.0 - p_bar))
    reg = np.full(d, l2, dtype=np.float64)
    reg[0] = 1e-6
    for _ in range(max_iter):
        z = x @ w
        p = _sigmoid(z)
        r = p - y
        s = np.maximum(p * (1.0 - p), 1e-6)
        grad = x.T @ r + reg * w
        hess = (x.T * s) @ x
        hess[np.diag_indices(d)] += reg
        try:
            step = np.linalg.solve(hess, grad)
        except np.linalg.LinAlgError:
            step = np.linalg.lstsq(hess, grad, rcond=None)[0]
        w -= step
        if float(np.max(np.abs(step))) < 1e-6:
            break
    return w


def contrast(
    frame: Any,
    treatment: str,
    a: str,
    b: str,
    seed: int = 17,
    min_total: int = 8,
    min_arm: int = 2,
) -> dict[str, Any] | None:
    """Cross-fitted overlap-weighted doubly-robust rune contrast (pure NumPy).

    Unlike the legacy estimator that dropped any slice below 100 rows / 40 per arm,
    this returns an honest noisy estimate + player-clustered SE down to sparse cells
    so hierarchical empirical-Bayes shrinkage can borrow strength cleanly.
    """
    rows = [r for r in _as_rows(frame) if str(r.get(treatment, '')) in (str(a), str(b))]
    n = len(rows)
    if n < min_total:
        return None
    t = np.array([1 if str(r.get(treatment, '')) == str(a) else 0 for r in rows], dtype=np.int32)
    y = np.array([int(r['win']) for r in rows], dtype=np.float64)
    n_a = int(t.sum())
    n_b = int(n - n_a)
    if min(n_a, n_b) < min_arm:
        return None
    players = [str(r.get('player', i)) for i, r in enumerate(rows)]
    raw = float(y[t == 1].mean() - y[t == 0].mean())

    splits = _group_kfold_indices(players, n_splits=5, seed=seed)
    can_crossfit = len(splits) >= 2 and min(n_a, n_b) >= 6
    if can_crossfit:
        p, m1, m0 = np.full((3, n), 0.5, dtype=np.float64)
        matches = np.array([str(row.get('match_id') or i) for i, row in enumerate(rows)])
        for train_idx, test_idx in splits:
            train_idx = train_idx[~np.isin(matches[train_idx], matches[test_idx])]
            if not len(train_idx):
                continue
            x_tr, x_te = _build_design(rows, train_idx, test_idx)
            t_tr = t[train_idx].astype(np.float64)
            y_tr = y[train_idx]
            if len(np.unique(t_tr)) >= 2:
                wp = _fit_ridge_logistic(x_tr, t_tr, l2=10.0)
                p[test_idx] = np.clip(_sigmoid(x_te @ wp), 0.05, 0.95)
            mask1 = t_tr == 1.0
            mask0 = t_tr == 0.0
            if mask1.sum() >= 3 and len(np.unique(y_tr[mask1])) >= 2:
                w1 = _fit_ridge_logistic(x_tr[mask1], y_tr[mask1], l2=10.0)
                m1[test_idx] = np.clip(_sigmoid(x_te @ w1), 0.01, 0.99)
            if mask0.sum() >= 3 and len(np.unique(y_tr[mask0])) >= 2:
                w0 = _fit_ridge_logistic(x_tr[mask0], y_tr[mask0], l2=10.0)
                m0[test_idx] = np.clip(_sigmoid(x_te @ w0), 0.01, 0.99)

        # Li-Morgan-Zaslavsky overlap weights h(x) = p(1 - p) stabilize sparse propensities.
        h = p * (1.0 - p)
        w1_obs = t * (1.0 - p)
        w0_obs = (1.0 - t) * p
        sum_h = float(np.sum(h))
        sum_w1 = float(np.sum(w1_obs))
        sum_w0 = float(np.sum(w0_obs))
        if sum_h <= 1e-9 or sum_w1 <= 1e-9 or sum_w0 <= 1e-9:
            can_crossfit = False
        else:
            mu1_aug = float(np.sum(h * m1) / sum_h + np.sum(w1_obs * (y - m1)) / sum_w1)
            mu0_aug = float(np.sum(h * m0) / sum_h + np.sum(w0_obs * (y - m0)) / sum_w0)
            effect = float(np.clip(mu1_aug - mu0_aug, -0.95, 0.95))
            # Player-clustered influence function for overlap-weighted ATO.
            psi = (
                h * (m1 - m0 - effect) / sum_h
                + w1_obs * (y - m1) / sum_w1
                - w0_obs * (y - m0) / sum_w0
            )
            by_player: dict[str, float] = defaultdict(float)
            for idx, player in enumerate(players):
                by_player[player] += float(psi[idx])
            g = len(by_player)
            scale = (g / (g - 1)) if g >= 2 else 1.0
            se = float(math.sqrt(max(1e-8, scale * sum(v * v for v in by_player.values()))))
            _, player_index = np.unique(players, return_inverse=True)
            eff_a = float(sum_w1 ** 2 / np.sum(np.bincount(player_index, w1_obs) ** 2))
            eff_b = float(sum_w0 ** 2 / np.sum(np.bincount(player_index, w0_obs) ** 2))
            effective_n = float(2.0 * eff_a * eff_b / max(1e-9, eff_a + eff_b))
            logit_effect = float(_logit(np.clip(mu1_aug, 0.02, 0.98)) - _logit(np.clip(mu0_aug, 0.02, 0.98)))
            mid_p = float(np.clip(0.5 * (mu1_aug + mu0_aug), 0.05, 0.95))
            logit_se = float(se / max(0.05, mid_p * (1.0 - mid_p)))
            return dict(
                a=str(a),
                b=str(b),
                effect=effect,
                se=se,
                low=effect - Z95 * se,
                high=effect + Z95 * se,
                ci90=[effect - Z90 * se, effect + Z90 * se],
                logit_effect=logit_effect,
                logit_se=logit_se,
                n=int(n),
                n_a=n_a,
                n_b=n_b,
                effective_n=effective_n,
                removed=0,
                raw=raw,
                thin=bool(effective_n < 40 or se > 0.04),
            )

    # Sparse fallback (2..5 games per arm): stabilized difference with honest high SE for EB shrinkage.
    p1 = float((y[t == 1].sum() + 0.5) / (n_a + 1.0))
    p0 = float((y[t == 0].sum() + 0.5) / (n_b + 1.0))
    effect = p1 - p0
    se = float(math.sqrt(p1 * (1.0 - p1) / (n_a + 1.0) + p0 * (1.0 - p0) / (n_b + 1.0)))
    counts_a = len({players[i] for i in np.flatnonzero(t == 1)})
    counts_b = len({players[i] for i in np.flatnonzero(t == 0)})
    effective_n = float(2.0 * counts_a * counts_b / max(1, counts_a + counts_b))
    logit_effect = float(_logit(p1) - _logit(p0))
    logit_se = float(math.sqrt(1.0 / (n_a * p1 * (1.0 - p1) + 0.5) + 1.0 / (n_b * p0 * (1.0 - p0) + 0.5)))
    return dict(
        a=str(a),
        b=str(b),
        effect=effect,
        se=se,
        low=effect - Z95 * se,
        high=effect + Z95 * se,
        ci90=[effect - Z90 * se, effect + Z90 * se],
        logit_effect=logit_effect,
        logit_se=logit_se,
        n=int(n),
        n_a=n_a,
        n_b=n_b,
        effective_n=effective_n,
        removed=0,
        raw=raw,
        thin=True,
    )


def shrink(local: dict[str, Any] | None, parent: dict[str, Any], prior_sd: float = 0.035) -> dict[str, Any]:
    """Exact Normal-Normal empirical-Bayes shrinkage toward parent (handles sparse or empty local)."""
    prior_var = prior_sd ** 2 + float(parent['se']) ** 2
    if local is None:
        se = float(math.sqrt(prior_var))
        eff = float(parent['effect'])
        return {
            **parent,
            'effect': eff,
            'se': se,
            'low': eff - Z95 * se,
            'high': eff + Z95 * se,
            'ci90': [eff - Z90 * se, eff + Z90 * se],
            'n': 0,
            'n_a': 0,
            'n_b': 0,
            'effective_n': 0.0,
            'shrink_weight': 0.0,
            'transferred': True,
        }
    local_var = max(1e-8, float(local['se']) ** 2)
    weight = prior_var / (prior_var + local_var)
    effect = weight * float(local['effect']) + (1.0 - weight) * float(parent['effect'])
    se = float(math.sqrt(weight * local_var))
    return {
        **local,
        'effect': float(effect),
        'se': se,
        'low': float(effect - Z95 * se),
        'high': float(effect + Z95 * se),
        'ci90': [float(effect - Z90 * se), float(effect + Z90 * se)],
        'shrink_weight': float(weight),
        'transferred': bool(weight < 0.25),
    }


def _confidence_tier(effective_n: float, se: float, shrink_weight: float, transferred: bool) -> str:
    se_pp = se * 100.0
    if not transferred and effective_n >= 120.0 and se_pp <= 2.5 and shrink_weight >= 0.5:
        return 'Strong'
    if not transferred and effective_n >= 25.0 and se_pp <= 4.5 and shrink_weight >= 0.2:
        return 'Lean'
    if transferred or shrink_weight < 0.2:
        return 'Transferred'
    return 'Descriptive'


def _fit_global_option_priors(
    rows: list[dict[str, Any]],
    treatment: str,
    role: str | None = None,
) -> dict[str, tuple[float, float]]:
    """Share strength across champions/roles via empirical-Bayes global logit-offset option priors."""
    scoped = [r for r in rows if role is None or str(r.get('role', '')).upper() == role.upper()]
    if len(scoped) < 10:
        scoped = rows
    if not scoped:
        return {}
    # Choice-blind baseline win rate per (champion, role) so champion strength doesn't confound rune priors.
    champ_wins: dict[tuple[Any, str], list[int]] = defaultdict(list)
    for r in scoped:
        champ_wins[(r.get('champion'), str(r.get('role', '')))].append(int(r['win']))
    champ_mean = {
        k: (sum(v) + 5.0 * 0.5) / (len(v) + 5.0)
        for k, v in champ_wins.items()
    }
    opt_residuals: dict[str, list[float]] = defaultdict(list)
    for r in scoped:
        opt = str(r.get(treatment, ''))
        if not opt:
            continue
        p0 = champ_mean[(r.get('champion'), str(r.get('role', '')))]
        opt_residuals[opt].append(float(r['win']) - p0)

    priors: dict[str, tuple[float, float]] = {}
    prior_strength = 40.0
    for opt, res in opt_residuals.items():
        n = len(res)
        mean_r = float(np.sum(res) / (n + prior_strength))
        var_r = float(np.var(res)) if n > 1 else 0.25
        se_r = float(math.sqrt(max(1e-6, var_r / max(1.0, n)) + (0.015 ** 2)))
        priors[opt] = (mean_r, se_r)
    return priors


def _opponent_rune_shift(
    all_rows: list[dict[str, Any]],
    treatment: str,
    option: str,
    baseline: str,
    opponent: int,
    role: str | None = None,
) -> tuple[float, float] | None:
    """Cross-champion shift for option vs baseline specifically against `opponent`."""
    vs_rows = [
        r for r in all_rows
        if int(r.get('opponent', -1)) == int(opponent)
        and (role is None or str(r.get('role', '')).upper() == role.upper())
        and str(r.get(treatment, '')) in (option, baseline)
    ]
    if len(vs_rows) < 10:
        return None
    res = contrast(vs_rows, treatment, option, baseline, min_total=10, min_arm=3)
    if res is None:
        return None
    return float(res['effect']), float(res['se'])


def explain_matchup_changes(
    overall_best: str,
    matchup_best: str,
    delta_pp: float,
    confidence_tier: str,
    opponent_label: str = 'matchup opponent',
) -> list[dict[str, Any]]:
    """Explain exact slot-level rune and stat-shard changes between overall and matchup Model Best."""
    if overall_best == matchup_best:
        return []
    base = decode_page(overall_best)
    alt = decode_page(matchup_best)
    if base is None or alt is None:
        return [{
            'slot': 'page',
            'overall_perk': overall_best,
            'matchup_perk': matchup_best,
            'delta_pp': round(delta_pp, 2),
            'confidence_tier': confidence_tier,
            'reason': f'Switch to {matchup_best} vs {opponent_label} ({delta_pp:+.2f} pp, {confidence_tier}).',
        }]
    changes: list[dict[str, Any]] = []
    scalar_slots = [
        ('primary_style', 'Primary tree'),
        ('keystone', 'Keystone'),
        ('primary_slot_1', 'Primary row 1'),
        ('primary_slot_2', 'Primary row 2'),
        ('primary_slot_3', 'Primary row 3'),
        ('sub_style', 'Secondary tree'),
        ('shard_offense', 'Offense shard'),
        ('shard_flex', 'Flex shard'),
        ('shard_defense', 'Defense shard'),
    ]
    for key, label in scalar_slots:
        if base[key] != alt[key]:
            ov = STAT_SHARD_NAMES.get(base[key], str(base[key])) if key.startswith('shard_') else str(base[key])
            mv = STAT_SHARD_NAMES.get(alt[key], str(alt[key])) if key.startswith('shard_') else str(alt[key])
            changes.append({
                'slot': key,
                'label': label,
                'overall_perk': base[key],
                'matchup_perk': alt[key],
                'overall_name': ov,
                'matchup_name': mv,
                'delta_pp': round(delta_pp, 2),
                'confidence_tier': confidence_tier,
                'reason': f'Swap {label} from {ov} to {mv} vs {opponent_label} ({delta_pp:+.2f} pp, {confidence_tier}).',
            })
    if base['secondary_perks'] != alt['secondary_perks']:
        changes.append({
            'slot': 'secondary_perks',
            'label': 'Secondary runes',
            'overall_perk': list(base['secondary_perks']),
            'matchup_perk': list(alt['secondary_perks']),
            'delta_pp': round(delta_pp, 2),
            'confidence_tier': confidence_tier,
            'reason': (
                f'Swap Secondary runes from {list(base["secondary_perks"])} to '
                f'{list(alt["secondary_perks"])} vs {opponent_label} ({delta_pp:+.2f} pp, {confidence_tier}).'
            ),
        })
    return changes


def hierarchical_recommend(
    all_records: Any,
    champion: int | None = None,
    role: str | None = None,
    treatment: str = 'page',
    opponent: int | None = None,
    minimum: int = 5,
    prior_sd_champion: float = 0.035,
    prior_sd_matchup: float = 0.03,
) -> dict[str, Any]:
    """Hierarchical empirical-Bayes rune recommendation with Most Played, Model Best & matchup diffs.

    Shares strength across champions/roles (Level 0) -> champion-role overall (Level 1) ->
    matchup-specific (Level 2), emitting calibrated credible intervals and confidence tiers
    even on sparse or unseen matchups.
    """
    rows = _as_rows(all_records)
    overall_global_rows = rows if opponent is None else [
        r for r in rows if int(r.get('opponent', -1)) != int(opponent)
    ]
    global_priors = _fit_global_option_priors(overall_global_rows or rows, treatment, role=role)

    champ_rows = rows
    if champion is not None:
        champ_rows = [r for r in champ_rows if int(r.get('champion', -1)) == int(champion)]
    if role is not None:
        champ_rows = [r for r in champ_rows if str(r.get('role', '')).upper() == role.upper()]

    counts = Counter(str(r.get(treatment, '')) for r in champ_rows if str(r.get(treatment, '')))
    if not counts:
        # Cold-start champion fallback: use top role-level pages from global data.
        role_rows = [r for r in rows if role is None or str(r.get('role', '')).upper() == role.upper()]
        counts = Counter(str(r.get(treatment, '')) for r in role_rows if str(r.get(treatment, '')))
    if not counts:
        return {
            'treatment': treatment,
            'most_played': None,
            'model_best': None,
            'candidates': [],
            'matchup_changes': [],
        }

    supported = [opt for opt, cnt in counts.most_common() if cnt >= minimum]
    if len(supported) < 2:
        supported = [opt for opt, _ in counts.most_common(5)]
    baseline = supported[0]

    overall_rows = champ_rows if opponent is None else [
        r for r in champ_rows if int(r.get('opponent', -1)) != int(opponent)
    ]
    if len(overall_rows) < 6:
        overall_rows = champ_rows
    matchup_rows = None if opponent is None else [
        r for r in champ_rows if int(r.get('opponent', -1)) == int(opponent)
    ]

    overall_candidates: dict[str, dict[str, Any]] = {}
    final_candidates: list[dict[str, Any]] = []

    base_prior_eff, base_prior_se = global_priors.get(baseline, (0.0, 0.02))
    for opt in supported[1:]:
        opt_prior_eff, opt_prior_se = global_priors.get(opt, (0.0, 0.025))
        level0_parent = {
            'a': opt,
            'b': baseline,
            'effect': opt_prior_eff - base_prior_eff,
            'se': float(math.hypot(opt_prior_se, base_prior_se)),
            'raw': opt_prior_eff - base_prior_eff,
        }
        champ_local = contrast(overall_rows, treatment, opt, baseline, min_total=6, min_arm=2)
        level1 = shrink(champ_local, level0_parent, prior_sd=prior_sd_champion)
        overall_candidates[opt] = level1

        if matchup_rows is not None:
            # Blend champion overall with cross-champion opponent-specific rune shift when available.
            opp_shift = _opponent_rune_shift(rows, treatment, opt, baseline, opponent, role=role)
            parent_for_matchup = level1
            if opp_shift is not None:
                shift_eff, shift_se = opp_shift
                # Combine overall champion estimate and opponent-specific shift using inverse-variance precision.
                v1 = max(1e-6, float(level1['se']) ** 2)
                v2 = max(1e-6, shift_se ** 2 + 0.025 ** 2)
                comb_eff = (level1['effect'] / v1 + shift_eff / v2) / (1.0 / v1 + 1.0 / v2)
                comb_se = math.sqrt(1.0 / (1.0 / v1 + 1.0 / v2))
                parent_for_matchup = {**level1, 'effect': comb_eff, 'se': comb_se}
            matchup_local = contrast(matchup_rows, treatment, opt, baseline, min_total=6, min_arm=2)
            est = shrink(matchup_local, parent_for_matchup, prior_sd=prior_sd_matchup)
        else:
            est = level1

        tier = _confidence_tier(
            float(est.get('effective_n', 0.0)),
            float(est['se']),
            float(est.get('shrink_weight', 0.0)),
            bool(est.get('transferred', False)),
        )
        final_candidates.append({
            'a': opt,
            'b': baseline,
            'option': opt,
            'baseline': baseline,
            'effect': float(est['effect']),
            'se': float(est['se']),
            'low': float(est['low']),
            'high': float(est['high']),
            'adjusted_pp': round(float(est['effect']) * 100.0, 3),
            'se_pp': round(float(est['se']) * 100.0, 3),
            'ci90': [round(float(est['ci90'][0]) * 100.0, 3), round(float(est['ci90'][1]) * 100.0, 3)],
            'ci95': [round(float(est['low']) * 100.0, 3), round(float(est['high']) * 100.0, 3)],
            'raw': float(est.get('raw', 0.0)),
            'raw_pp': round(float(est.get('raw', 0.0)) * 100.0, 3),
            'n': int(est.get('n', 0)),
            'n_a': int(est.get('n_a', 0)),
            'n_b': int(est.get('n_b', 0)),
            'effective_n': round(float(est.get('effective_n', 0.0)), 2),
            'shrink_weight': round(float(est.get('shrink_weight', 0.0)), 4),
            'confidence_tier': tier,
            'thin': tier in ('Transferred', 'Descriptive'),
            'reference': False,
            'decoded_page': decode_page(opt) if treatment == 'page' else None,
        })

    ref_games = counts[baseline] if matchup_rows is None else sum(
        1 for r in matchup_rows if str(r.get(treatment, '')) == baseline
    )
    ref_tier = 'Strong' if ref_games >= 120 else ('Lean' if ref_games >= 25 else 'Transferred')
    final_candidates.append({
        'a': baseline,
        'b': baseline,
        'option': baseline,
        'baseline': baseline,
        'effect': 0.0,
        'se': 0.0,
        'low': None,
        'high': None,
        'adjusted_pp': 0.0,
        'se_pp': 0.0,
        'ci90': [0.0, 0.0],
        'ci95': None,
        'raw': 0.0,
        'raw_pp': 0.0,
        'n': int(ref_games),
        'n_a': int(ref_games),
        'n_b': int(ref_games),
        'effective_n': float(ref_games),
        'shrink_weight': 1.0,
        'confidence_tier': ref_tier,
        'thin': ref_games < 25,
        'reference': True,
        'decoded_page': decode_page(baseline) if treatment == 'page' else None,
    })

    final_candidates.sort(key=lambda item: (-item['effect'], -item['n']))
    model_best = final_candidates[0]
    most_played = next(item for item in final_candidates if item['option'] == baseline)
    for item in final_candidates:
        item['is_most_played'] = item['option'] == baseline
        item['is_model_best'] = item['option'] == model_best['option']

    # Determine overall model best so we can explain matchup-specific rune/shard changes.
    overall_best_option = baseline
    overall_best_eff = 0.0
    for opt, est in overall_candidates.items():
        if float(est['effect']) > overall_best_eff:
            overall_best_eff = float(est['effect'])
            overall_best_option = opt

    matchup_changes: list[dict[str, Any]] = []
    if opponent is not None and model_best['option'] != overall_best_option:
        delta_vs_overall = (float(model_best['effect']) - overall_best_eff) * 100.0
        matchup_changes = explain_matchup_changes(
            overall_best=overall_best_option,
            matchup_best=model_best['option'],
            delta_pp=delta_vs_overall,
            confidence_tier=model_best['confidence_tier'],
            opponent_label=f'opponent {opponent}',
        )

    return {
        'treatment': treatment,
        'champion': champion,
        'role': role,
        'opponent': opponent,
        'reference': 'most common supported choice',
        'most_played': most_played,
        'model_best': model_best,
        'overall_model_best': overall_best_option,
        'candidates': final_candidates,
        'matchup_changes': matchup_changes,
    }


def recommend(
    d: Any,
    treatment: str,
    opponent: int | None = None,
    minimum: int = 10,
) -> list[dict[str, Any]]:
    """Backward-compatible wrapper returning ranked hierarchical rune recommendations."""
    rows = _as_rows(d)
    if not rows:
        return []
    rec = hierarchical_recommend(rows, treatment=treatment, opponent=opponent, minimum=minimum)
    return rec['candidates']


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--champion', required=True, help='Champion name or numeric ID')
    ap.add_argument('--role', required=True, choices=['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'], type=str.upper)
    ap.add_argument('--vs', help='Enemy champion name or numeric ID')
    ap.add_argument('--tier', help='Filter by the player tier observed after the game')
    ap.add_argument('--treatment', choices=['keystone', 'page'], default='page')
    args = ap.parse_args()
    rows = _load_table(args.data)
    if args.tier:
        rows = [r for r in rows if str(r.get('tier', '')).upper() == args.tier.upper()]

    champions: dict[int, str] = {}
    for r in rows:
        if 'champion' in r:
            champions[int(r['champion'])] = str(r.get('name', r['champion']))

    def champion_id(value: str) -> int:
        matches = [
            cid for cid, cname in champions.items()
            if cname.casefold() == value.casefold() or str(cid) == value
        ]
        if len(matches) != 1:
            ap.error(f'Unknown or ambiguous champion: {value}')
        return matches[0]

    cid = champion_id(args.champion)
    vs_id = champion_id(args.vs) if args.vs else None
    result = hierarchical_recommend(rows, champion=cid, role=args.role, treatment=args.treatment, opponent=vs_id)
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
