"""Screen postgame history features; confirm only the tuning winner on later games."""
import argparse
import json
import pickle
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from sklearn.feature_extraction import DictVectorizer
from sklearn.linear_model import LogisticRegression

from draft_model import AverageModel, features
from review_table import DAY, FEATURE_NAMES, PERFORMANCE_NAMES, NAMES
from train import SEEDS, TRAINING_FRACTION, interval, losses

STRENGTHS = (0.0001, 0.001, 0.01, 0.1)


WIDTHS = {'current': len(FEATURE_NAMES), 'performance': len(FEATURE_NAMES + PERFORMANCE_NAMES),
          'recent': len(NAMES) - len(PERFORMANCE_NAMES), 'champion': len(NAMES)}


@dataclass
class Trial:
    strength: float
    models: list
    per_match: np.ndarray
    metrics: dict


def masks(table):
    ids, split = table['match_id'], table['split']
    train, tune, check = np.isin(split, [0, 4]), split == 1, split == 2
    if not (train | tune | check).all() or len(set(ids)) != len(split):
        raise ValueError('Unexpected split or duplicate match')
    if not all(mask.any() for mask in (train, tune, check)):
        raise ValueError('Need fit, tuning and check games')
    created = table['created']
    cutoff = int(table['cutoff'])
    if (cutoff % DAY or cutoff > created[tune].min() or table['end'][train].max() >= cutoff
            or created[tune].max() >= created[check].min()):
        raise ValueError('Invalid chronological split')
    return train, tune, check


def score(y, predictions):
    per_seed = losses(y, predictions)
    bins = np.minimum((predictions * 10).astype(int), 9)
    ece = sum(np.abs(np.where(bins == k, predictions - y, 0).mean(axis=1)) for k in range(10))
    return per_seed.mean(axis=0), {
        'logLoss': float(per_seed.mean()), 'seeds': per_seed.mean(axis=1).tolist(),
        'brier': float(np.mean((predictions - y) ** 2)), 'accuracy': float(np.mean((predictions >= .5) == y)),
        'ece10': float(ece.mean())}


def evaluate(models, matrix, labels):
    return score(labels, np.array([m.predict_proba(matrix)[:, 1] for m in models]))


def paired(candidate, current):
    return interval(candidate - current, np.random.default_rng(42))


def fit_history(matrix, labels, strength):
    models = []
    for seed in SEEDS:
        indices = np.random.default_rng(seed).choice(len(labels), size=int(len(labels) * TRAINING_FRACTION), replace=False)
        model = LogisticRegression(C=strength, max_iter=500, random_state=seed)
        models.append(model.fit(matrix[indices], labels[indices]))
    return models


def compare(table, baseline_only=False, model_path=None):
    train, tune, check = masks(table)
    c, h, y = table['champion'], table['features'], table['y']
    if tuple(table['names']) != NAMES or h.shape != (len(y), 10, len(NAMES)):
        raise ValueError('Unexpected history layout')
    vec = DictVectorizer()

    def inputs(mask):
        return (features(row, hist) for row, hist in zip(c[mask], h[mask]))

    fit = vec.fit_transform(inputs(train))
    early = vec.transform(inputs(tune))
    draft = [i for i, key in enumerate(vec.feature_names_) if not key.startswith('h:')]
    history = [vec.vocabulary_[f'h:{k}'] for k in range(len(NAMES))]

    def columns(name):
        return draft + history[:WIDTHS[name]]

    report = {'seeds': SEEDS, 'tuning': {}, 'coverage': {}}
    for label, mask in [('fit', train), ('tuning', tune), ('check', check)]:
        observed = h[mask, :, 0] > 0
        report['coverage'][label] = {'matches': int(mask.sum()), 'slots': float(observed.mean()),
                                     'allTen': int(observed.all(axis=1).sum())}
    selected = {}
    for name in WIDTHS:
        keep = columns(name)
        x, tx = fit[:, keep], early[:, keep]
        trials = []
        for strength in STRENGTHS:
            models = fit_history(x, y[train], strength)
            per_match, metrics = evaluate(models, tx, y[tune])
            trials.append(Trial(strength, models, per_match, metrics))
            print(name, strength, metrics['logLoss'], flush=True)
        best = min(trials, key=lambda trial: trial.metrics['logLoss'])
        selected[name] = best
        report['tuning'][name] = {'selected': best.strength, 'trials': {t.strength: t.metrics for t in trials},
                                  'paired': paired(best.per_match, selected['current'].per_match)}
        if baseline_only:
            return report
    winner = min(selected, key=lambda key: selected[key].metrics['logLoss'])
    report['winner'] = winner
    if report['tuning'][winner]['paired'][2] >= 0:
        report['accepted'] = False
        return report
    later = vec.transform(inputs(check))
    base, current = evaluate(selected['current'].models, later[:, columns('current')], y[check])
    trial, candidate = evaluate(selected[winner].models, later[:, columns(winner)], y[check])
    report['check'] = {'current': current, winner: candidate, 'paired': paired(trial, base)}
    complete = (h[check, :, 0] > 0).all(axis=1)
    after_tuning = table['created'][check] > table['end'][tune].max()
    for label, mask in [('allTen', complete), ('partial', ~complete), ('afterTuningEnded', after_tuning)]:
        if mask.any():
            report['check'][label] = {'matches': int(mask.sum()), 'paired': paired(trial[mask], base[mask])}
    report['accepted'] = bool(trial.mean() <= base.mean())
    if report['accepted'] and model_path:
        bundle = {'history_vectorizer': vec.restrict(columns(winner), indices=True),
                  'history_value': AverageModel(selected[winner].models), 'names': NAMES[:WIDTHS[winner]]}
        with model_path.open('xb') as f:
            pickle.dump(bundle, f)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--table', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--baseline-only', action='store_true')
    mode.add_argument('--model', type=Path, help='New file for an accepted postgame model only')
    args = parser.parse_args()
    with np.load(args.table, allow_pickle=False) as table:
        result = compare(table, args.baseline_only, args.model)
    args.out.write_text(json.dumps(result, indent=2) + '\n')
