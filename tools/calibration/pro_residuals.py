"""Fit antisymmetric corrections to frozen Pro logits, using development data only."""
import hashlib
import json
import os
from pathlib import Path

import numpy as np


def sigmoid(z):
    return np.exp(-np.logaddexp(0, -z))


def fit(x, y, selected, penalty):
    # Scale on fitting rows only. Centering or an intercept would privilege team A.
    raw = x[:, selected]
    scale = np.sqrt(np.mean(raw**2, axis=0))
    scale[scale == 0] = 1
    design = raw / scale
    beta = np.zeros(len(selected))
    for _ in range(40):
        p = sigmoid(x[:, 0] + design @ beta)
        gradient = design.T @ (p - y) + penalty * beta
        hessian = design.T @ ((p * (1 - p))[:, None] * design) + penalty * np.eye(len(beta))
        beta -= np.linalg.solve(hessian, gradient)
        if np.max(np.abs(gradient)) < 1e-8:
            weights = np.zeros(x.shape[1])
            weights[selected] = beta / scale
            return weights
    raise ValueError('Newton fit did not converge')


def metrics(y, p):
    observed = np.where(y == 1, p, 1 - p)
    bins = np.minimum((10 * p).astype(int), 9)
    return dict(count=len(y), logLoss=float(-np.log(observed.clip(.001, .999)).mean()),
                brier=float(np.mean((p - y)**2)), accuracy=float(np.mean((p >= .5) == y)),
                ece=float(np.abs(np.bincount(bins, weights=p - y)).sum() / len(y)))


def experiment(payload, final):
    data = json.loads(payload)
    columns, folds = data['columns'], data['folds']
    x, y = np.array(data['x'], dtype=float), np.array(data['y'])
    if columns[0] != 'current' or not np.isfinite(x).all() or not np.isin(y, [0, 1]).all():
        raise ValueError('Invalid development data')
    validation = [fold['validation'] for fold in folds]
    pooled = np.concatenate(validation)
    if len(set(pooled)) != len(pooled) or not all(
        0 <= min(f['fit']) <= max(f['fit']) < min(f['validation']) <= max(f['validation']) < len(y)
        for f in folds
    ):
        raise ValueError('Expected disjoint forward validation folds')

    def evaluate(probabilities):
        return dict(pooled=metrics(y[pooled], np.concatenate(probabilities)),
                    folds=[metrics(y[v], p) for v, p in zip(validation, probabilities)])

    controls = {'current': x[:, 0], 'coinFlip': np.zeros(len(y))}
    for key in ['elo', 'glicko', 'team']:
        controls[key] = x[:, 0] + x[:, columns.index(key + 'Gap')]
    baselines = {key: evaluate([sigmoid(z[v]) for v in validation]) for key, z in controls.items()}
    families = {
        'temperature': ['current'],
        'shape': ['current', 'curvature', 'uncertainty'],
        'stack': ['current', 'eloGap', 'glickoGap', 'teamGap'],
        'form': ['current'] + [name for name in columns if name.endswith('30')],
        'full': columns,
    }
    if final:
        history = [name for name in columns if name.endswith(('30', '120'))]
        families.update({
            'long': ['current'] + [name for name in history if name.endswith('120')],
            'dual': ['current'] + history,
            'margins': ['current'] + [name for name in history if not name.startswith('surprise')],
        })
    trials = []
    for family, names in families.items():
        selected = [columns.index(name) for name in names]
        for penalty in [10, 100, 1000]:
            probabilities = []
            for fold in folds:
                train, v = fold['fit'], fold['validation']
                weights = fit(x[train], y[train], selected, penalty)
                probabilities.append(sigmoid(x[v, 0] + x[v] @ weights))
            trials.append(dict(family=family, penalty=penalty, **evaluate(probabilities)))
    result = dict(inputSha256=hashlib.sha256(payload).hexdigest(), numpy=np.__version__,
                  columns=columns, baselines=baselines, trials=trials)
    if final:
        best = min(trials, key=lambda t: t['pooled']['logLoss'])
        selected = [columns.index(name) for name in families[best['family']]]
        weights = fit(x, y, selected, best['penalty'])
        result['lock'] = dict(family=best['family'], penalty=best['penalty'], weights=weights.tolist(), count=len(y))
    return result


if __name__ == '__main__':
    root = Path(os.environ.get('FIT_DIR', '/content'))
    stage = os.environ.get('FIT_STAGE', 'screen')
    result = experiment((root / 'dev.json').read_bytes(), stage == 'lock')
    (root / f'{stage}.json').write_text(json.dumps(result, indent=2, allow_nan=False) + '\n')
    print(result['inputSha256'], result.get('lock'))
    for t in result['trials']:
        print(t['family'], t['penalty'], round(t['pooled']['logLoss'], 6), [round(f['logLoss'], 5) for f in t['folds']])
