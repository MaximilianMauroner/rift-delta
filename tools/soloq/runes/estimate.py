#!/usr/bin/env python3
"""Cross-fitted pairwise rune contrasts on a local extracted decision table."""
from __future__ import annotations

import argparse
import json

import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import GroupKFold
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

CATEGORIES = ['patch', 'region', 'opponent', 'side'] + [f'{team}_{role}' for team in ('ally', 'enemy') for role in ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')]


def contrast(frame: pd.DataFrame, treatment: str, a: str, b: str, seed: int = 17) -> dict | None:
    d = frame[frame[treatment].isin([a, b])].copy().reset_index(drop=True)
    t = (d[treatment] == a).to_numpy(dtype=int)
    y = d['win'].to_numpy(dtype=int)
    if len(d) < 100 or min(t.sum(), len(t) - t.sum()) < 40 or d.player.nunique() < 5:
        return None
    numeric = [c for c in d if c.startswith('h_')]
    columns = CATEGORIES + numeric
    x = d[columns].copy()
    x[CATEGORIES] = x[CATEGORIES].astype(str)
    p, m1, m0 = (np.empty(len(d)) for _ in range(3))
    # Grouping by player prevents that player's other games leaking across folds.
    for train, test in GroupKFold(n_splits=5).split(x, t, groups=d.player):
        def model():
            transform = ColumnTransformer([
                ('categories', OneHotEncoder(handle_unknown='ignore'), CATEGORIES),
                ('history', make_pipeline(SimpleImputer(strategy='constant'), StandardScaler()), numeric),
            ])
            return make_pipeline(transform, LogisticRegression(max_iter=500, C=0.1, random_state=seed))
        for outcome, target, mask in ((p, t, np.ones(len(train), dtype=bool)),
                                      (m1, y, t[train] == 1), (m0, y, t[train] == 0)):
            if len(np.unique(target[train][mask])) < 2:
                return None
            fitted = model().fit(x.iloc[train[mask]], target[train][mask])
            outcome[test] = fitted.predict_proba(x.iloc[test])[:, 1]
    keep = (p >= 0.1) & (p <= 0.9)
    if keep.sum() < 80 or min(t[keep].sum(), keep.sum() - t[keep].sum()) < 30:
        return None
    score = (m1[keep] - m0[keep] + t[keep] * (y[keep] - m1[keep]) / p[keep]
             - (1 - t[keep]) * (y[keep] - m0[keep]) / (1 - p[keep]))
    effect = float(score.mean())
    # Player-clustered influence-function variance.
    grouped = pd.DataFrame({'player': d.player[keep], 'influence': score - effect}).groupby('player').influence.sum()
    se = float(np.sqrt((grouped ** 2).sum()) / keep.sum())
    return dict(a=a, b=b, effect=effect, se=se, low=effect - 1.96 * se, high=effect + 1.96 * se,
                n=int(keep.sum()), n_a=int(t[keep].sum()), n_b=int(keep.sum() - t[keep].sum()),
                removed=int((~keep).sum()), raw=float(y[t == 1].mean() - y[t == 0].mean()),
                thin=bool(min(t[keep].sum(), keep.sum() - t[keep].sum()) < 100 or se > 0.04))


def shrink(local: dict, parent: dict, prior_sd: float = 0.04) -> dict:
    # A normal prior centred on the overall contrast, with uncertainty in that centre.
    local_var = local['se'] ** 2
    prior_var = prior_sd ** 2 + parent['se'] ** 2
    weight = prior_var / (prior_var + local_var)
    effect = weight * local['effect'] + (1 - weight) * parent['effect']
    se = np.sqrt(weight * local_var)
    return {**local, 'effect': float(effect), 'se': float(se), 'low': float(effect - 1.96 * se),
            'high': float(effect + 1.96 * se), 'shrink_weight': float(weight)}


def recommend(d: pd.DataFrame, treatment: str, opponent: int | None = None, minimum: int = 50) -> list[dict]:
    counts = d[treatment].value_counts()
    supported = counts[counts >= minimum]
    if len(supported) < 2:
        return []
    baseline = str(supported.index[0])
    overall = d if opponent is None else d[d.opponent != opponent]
    matchup = None if opponent is None else d[d.opponent == opponent]
    results = []
    for name in supported.index[1:]:
        result = contrast(overall, treatment, str(name), baseline)
        if result is None:
            continue
        if matchup is not None:
            local = contrast(matchup, treatment, str(name), baseline)
            if local is None:
                continue
            result = shrink(local, result)
        results.append(result)
    if not results:
        return []
    # Baseline is zero by definition, not an independently estimated effect.
    reference_games = counts[baseline] if matchup is None else (matchup[treatment] == baseline).sum()
    results.append(dict(a=baseline, b=baseline, effect=0., low=None, high=None, n=int(reference_games), thin=True, reference=True))
    return sorted(results, key=lambda x: -x['effect'])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--champion', required=True, help='Champion name or numeric ID')
    ap.add_argument('--role', required=True, choices=['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'], type=str.upper)
    ap.add_argument('--vs', help='Enemy champion name or numeric ID')
    ap.add_argument('--tier', help='Filter by the player tier observed after the game')
    ap.add_argument('--treatment', choices=['keystone', 'page'], default='page')
    args = ap.parse_args()
    d = pd.read_pickle(args.data)
    champions = d[['champion', 'name']].drop_duplicates()
    def champion_id(value):
        ids = champions.loc[(champions.name.str.casefold() == value.casefold()) | (champions.champion.astype(str) == value), 'champion'].unique()
        if len(ids) != 1:
            ap.error(f'Unknown or ambiguous champion: {value}')
        return int(ids[0])
    d = d[(d.champion == champion_id(args.champion)) & (d.role == args.role)]
    if args.tier:
        d = d[d.tier == args.tier.upper()]
    results = recommend(d, args.treatment, champion_id(args.vs) if args.vs else None)
    for result in results:
        for field in ('effect', 'low', 'high', 'se', 'raw'):
            if field in result:
                value = result.pop(field)
                result[field + '_pp'] = None if value is None else 100 * value
    counts = d[args.treatment].value_counts()
    print(json.dumps({'treatment': args.treatment, 'reference': 'most common supported choice',
                      'other_games': int(counts[counts < 50].sum()), 'results': results}, indent=2))


if __name__ == '__main__':
    main()
