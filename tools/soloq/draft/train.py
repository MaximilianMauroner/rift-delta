#!/usr/bin/env python3
"""Train draft models and score the tuning and check sets."""
import argparse
import json
import pickle
from pathlib import Path

import numpy as np
from sklearn.feature_extraction import DictVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import log_loss
from draft_model import Policy, features


def losses(y, probability):
    p = np.clip(probability, 1e-8, 1 - 1e-8)
    return -(y * np.log(p) + (1 - y) * np.log(1 - p))


def interval(values, rng, samples=2000):
    means = [np.mean(rng.choice(values, size=len(values), replace=True)) for _ in range(samples)]
    return [float(np.mean(values)), *map(float, np.quantile(means, [0.025, 0.975]))]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--table', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--supplement', type=Path)
    args = parser.parse_args()
    with np.load(args.table, allow_pickle=False) as table:
        c, h, y, split = (table[k] for k in ('champion', 'history', 'y', 'split'))
    if args.supplement:
        with np.load(args.supplement, allow_pickle=False) as extra:
            c, h, y, split = (np.concatenate((column, extra[key])) for column, key in zip((c, h, y, split), ('champion', 'history', 'y', 'split')))
    train = (split == 0) | (split == 4)
    history_train = train & ~np.isnan(h).any(axis=(1, 2))
    if np.any(split == 3):
        raise ValueError('Final exam rows are forbidden')
    # The draft-only model is usable in champion select without other players' histories.
    vec = DictVectorizer()
    x = vec.fit_transform(features(row) for row in c[train])
    model = LogisticRegression(C=0.1, max_iter=500, solver='lbfgs', random_state=1)
    model.fit(x, y[train])
    history_vec = DictVectorizer()
    hx = history_vec.fit_transform(features(row, hist) for row, hist in zip(c[history_train], h[history_train]))
    history_model = LogisticRegression(C=0.1, max_iter=500, solver='lbfgs', random_state=1).fit(hx, y[history_train])
    # Main-effect baseline uses only champion and role, with the same training rows.
    basevec = DictVectorizer()
    def main_effects(row):
        return {k: v for k, v in features(row).items() if k.startswith('c:')}
    bx = basevec.fit_transform(main_effects(row) for row in c[train])
    baseline = LogisticRegression(C=0.1, max_iter=500, solver='lbfgs', random_state=1).fit(bx, y[train])
    policy = Policy(c[train])
    rng = np.random.default_rng(42)
    report = {}
    for code, name in ((1, 'earlyStop'), (2, 'calibrate')):
        mask = split == code
        yy = y[mask]
        pred = model.predict_proba(vec.transform(features(row) for row in c[mask]))[:, 1]
        hp = history_model.predict_proba(history_vec.transform(features(row, hist) for row, hist in zip(c[mask], h[mask])))[:, 1]
        base = baseline.predict_proba(basevec.transform(main_effects(row) for row in c[mask]))[:, 1]
        rate = np.full(len(yy), np.mean(y[train]))
        report[name] = {'matches': len(yy), 'draft': interval(losses(yy, pred), rng),
                        'draft_and_history': interval(losses(yy, hp), rng),
                        'champion_baseline': interval(losses(yy, base), rng),
                        'base_rate': interval(losses(yy, rate), rng),
                        'difference_vs_champion': interval(losses(yy, pred) - losses(yy, base), rng),
                        'difference_vs_base_rate': interval(losses(yy, pred) - losses(yy, rate), rng)}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open('wb') as f:
        pickle.dump({'vectorizer': vec, 'value': model, 'history_vectorizer': history_vec, 'history_value': history_model, 'history_mean': h[history_train].mean(axis=0), 'policy': policy}, f)
    args.out.with_suffix('.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))

if __name__ == '__main__':
    main()
