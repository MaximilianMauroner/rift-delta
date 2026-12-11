#!/usr/bin/env python3
"""Check rating repeatability and prediction of later games on the check set."""
import argparse
import json
from collections import defaultdict
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import log_loss
from sklearn.model_selection import GroupShuffleSplit

from coach_rating import make_references, percentile, player_reference


def interval(values):
    return [float(x) for x in np.quantile(values, [0.025, 0.975])]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('reference', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    rows = json.loads(args.reference.read_text())
    references = make_references(rows)
    games = defaultdict(list)
    for r in rows:
        if r['split'] == 'calibrate' and (r['role'], None) in references:
            r['score'] = percentile(player_reference(references, r['role'], r['champion']), r['total'])
            games[r['player']].append(r)
    pairs, sample = [], []
    for player, history in games.items():
        history.sort(key=lambda r: r['time'])
        if len(history) < 4:
            continue
        midpoint = len(history) // 2
        first, later = history[:midpoint], history[midpoint:]
        if max(r['end'] for r in first) > min(r['time'] for r in later):
            continue
        avg_score = np.mean([r['score'] for r in first])
        avg_win = np.mean([r['win'] for r in first])
        pairs.append((avg_score, np.mean([r['score'] for r in later])))
        for r in later:
            sample.append((player, avg_score, avg_win, int(r['win']), r['match']))
    pairs = np.array(pairs)
    rng = np.random.default_rng(42)
    if len(pairs) < 3 or len(sample) < 10:
        raise SystemExit(f'Insufficient repeated players: {len(pairs)}')
    correlation = float(np.corrcoef(pairs.T)[0, 1])
    corrs = []
    for _ in range(1000):
        draw = pairs[rng.integers(len(pairs), size=len(pairs))]
        corrs.append(np.corrcoef(draw.T)[0, 1])
    groups = np.array([s[0] for s in sample])
    x = np.array([[s[1] / 100, s[2]] for s in sample])
    y = np.array([s[3] for s in sample])
    train, test = next(GroupShuffleSplit(n_splits=1, test_size=0.3, random_state=42).split(x, y, groups))
    test_matches = {sample[i][4] for i in test}
    train = np.array([i for i in train if sample[i][4] not in test_matches], dtype=int)
    base = LogisticRegression(C=1).fit(x[train, 1:], y[train])
    rating = LogisticRegression(C=1).fit(x[train], y[train])
    p0 = base.predict_proba(x[test, 1:])[:, 1]
    p1 = rating.predict_proba(x[test])[:, 1]
    losses = -(y[test] * np.log(p1 / p0) + (1 - y[test]) * np.log((1 - p1) / (1 - p0)))
    test_groups = groups[test]
    unique = np.unique(test_groups)
    clustered = [losses[test_groups == g] for g in unique]
    boot = []
    for _ in range(1000):
        picked = rng.integers(len(unique), size=len(unique))
        boot.append(float(np.concatenate([clustered[i] for i in picked]).mean()))
    out = {'players': len(pairs), 'split_half_correlation': correlation, 'split_half_95_ci': interval(corrs),
           'train_players': int(len(np.unique(groups[train]))), 'test_players': len(unique), 'test_games': len(test),
           'baseline_log_loss': float(log_loss(y[test], p0)), 'with_rating_log_loss': float(log_loss(y[test], p1)),
           'log_loss_difference': float(losses.mean()), 'difference_95_ci': interval(boot),
           'rating_coefficient': float(rating.coef_[0, 0])}
    args.out.write_text(json.dumps(out, indent=2) + '\n')
    print(json.dumps(out, indent=2))


if __name__ == '__main__':
    main()
