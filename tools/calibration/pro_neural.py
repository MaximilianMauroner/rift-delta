"""Fit Pro ensembles on the development export from pro-residuals.ts prepare.

Run python pro_neural.py dev.json neural.json with pro_residuals.py alongside.
Use predict(report['lock'], x, columns) for a matrix of new signed feature rows.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import NamedTuple

import numpy as np
import torch

if __package__:
    from . import pro_residuals as linear
else:
    import pro_residuals as linear


PREFIX = ['current', 'eloGap', 'glickoGap', 'teamGap', 'curvature', 'uncertainty',
          'surprise30', 'gold30', 'kills30', 'early30', 'surprise120', 'gold120', 'kills120', 'early120']
OBJECTIVES = ['towerVsForecast', 'dragonVsForecast', 'baronVsForecast']
LINEUP = ['lineupFreshness', 'pairGames', 'lineupWins', 'lineupXp15', 'lineupXp15Floor',
          'lineupCs15', 'lineupDamage', 'lineupVision']
DUAL = [0, *range(6, len(PREFIX))]
DUAL_PENALTY = 10
SEEDS = (334462, 334463, 334464)


class Config(NamedTuple):
    name: str
    anchor: str
    width: int
    gated: bool = False
    shrink: float = 1.
    focus: str = 'all'
    decay: float = .002


CONFIGS = (
    Config('scratch', 'zero', 12),
    Config('scratch-gated', 'zero', 16, True),
    Config('residual', 'current', 8),
    Config('residual-gated', 'current', 12, True),
    Config('dual-shrunk', 'dual', 8, shrink=.25),
    Config('dual-gated', 'dual', 12, True, .25),
    Config('ridge-gated', 'ridge', 12, True, .25),
)


FOCUSED = tuple(
    Config(f'{focus}-{decay:g}-{"gate" if gate else "plain"}', 'dual', 6, gate, .25, focus, decay)
    for focus, decay in [('objectives', .002), ('lineup', .002), ('history', .002), ('history', .012), ('all', .012)]
    for gate in (False, True)
)


def _matrix(rows, columns):
    x = np.asarray(rows)
    if (x.ndim != 2 or x.shape[1] != len(columns) or x.dtype.kind not in 'iuf'
            or not np.isfinite(x).all()):
        raise ValueError('Expected a finite numeric matrix matching the columns')
    return x.astype(float, copy=False)


def _development(payload):
    data = json.loads(payload)
    if not isinstance(data, dict) or set(data) != {'columns', 'x', 'y', 'folds'}:
        raise ValueError('Expected only the development export from pro-residuals.ts prepare')
    columns, folds = data['columns'], data['folds']
    if (not isinstance(columns, list) or columns[:len(PREFIX)] != PREFIX
            or not all(isinstance(c, str) and c for c in columns) or len(set(columns)) != len(columns)):
        raise ValueError('Expected the original 14 Pro columns followed by unique signed features')
    x, y = _matrix(data['x'], columns), np.asarray(data['y'])
    if y.shape != (len(x),) or y.dtype.kind not in 'iuf' or not np.isin(y, [0, 1]).all():
        raise ValueError('Expected one binary outcome per development row')
    if not isinstance(folds, list) or not folds:
        raise ValueError('Expected nonempty forward folds')
    seen = set()
    for fold in folds:
        if not isinstance(fold, dict) or set(fold) != {'fit', 'validation'}:
            raise ValueError('Expected fit and validation indices')
        fit, validation = fold['fit'], fold['validation']
        for indices in (fit, validation):
            if (not isinstance(indices, list) or not indices
                    or not all(type(i) is int and 0 <= i < len(y) for i in indices)
                    or len(set(indices)) != len(indices)):
                raise ValueError('Expected unique, nonempty, in-range fold indices')
        if max(fit) >= min(validation) or seen.intersection(validation):
            raise ValueError('Expected disjoint forward validation folds')
        seen.update(validation)
    return columns, x, y.astype(float), folds


def _anchor(x, y, name):
    current = np.zeros(x.shape[1])
    if name == 'zero':
        return current
    current[0] = 1
    if name == 'current':
        return current
    if name == 'dual':
        return current + linear.fit(x, y, DUAL, DUAL_PENALTY)
    if name == 'ridge':
        return current + linear.fit(x, y, list(range(x.shape[1])), 100)
    raise ValueError(f'Unknown anchor {name}')


def _features(x, scale):
    return torch.from_numpy(np.clip(x * scale, -5., 5.))


def _correction(features, hidden, output, gate=None):
    h = torch.tanh(features @ hidden)
    if gate is not None:
        # A team swap negates h but leaves the gate unchanged.
        h = h * torch.sigmoid(features.abs() @ gate)
    return h @ output


def _train(features, offset, target, config, seed):
    generator = torch.Generator().manual_seed(seed)
    size = features.shape[1]

    def projection():
        w = torch.randn(size, config.width, generator=generator, dtype=features.dtype)
        return (w / np.sqrt(size)).requires_grad_()

    params = dict(hidden=projection(), output=torch.zeros(config.width, dtype=features.dtype, requires_grad=True))
    if config.gated:
        params['gate'] = projection()
    optimizer = torch.optim.Adam(params.values(), lr=.025, weight_decay=config.decay)
    for _ in range(48):
        optimizer.zero_grad()
        logits = offset + _correction(features, **params)
        loss = torch.nn.functional.binary_cross_entropy_with_logits(logits, target)
        loss.backward()
        optimizer.step()
    return dict(seed=seed, params={k: v.detach().tolist() for k, v in params.items()})


def _fit(x, y, anchor, config):
    rms = np.sqrt(np.mean(x ** 2, axis=0))
    scale = np.divide(1., rms, out=np.zeros_like(rms), where=rms > 0)
    if config.focus != 'all':
        scale[:len(PREFIX)] = 0
        if config.focus == 'objectives':
            scale[len(PREFIX) + len(OBJECTIVES):] = 0
        elif config.focus == 'lineup':
            scale[len(PREFIX):len(PREFIX) + len(OBJECTIVES)] = 0
    features = _features(x, scale)
    offset, target = torch.from_numpy(x @ anchor), torch.from_numpy(y)
    members = [_train(features, offset, target, config, seed) for seed in SEEDS]
    return dict(config=config._asdict(), count=len(y), anchor=anchor.tolist(), scale=scale.tolist(), members=members)


def _probabilities(model, x):
    features = _features(x, model['scale'])
    offset = x @ model['anchor']
    predictions = []
    for member in model['members']:
        params = {k: torch.as_tensor(v, dtype=features.dtype) for k, v in member['params'].items()}
        delta = _correction(features, **params).numpy()
        # Shrink the fitted correction toward the frozen linear forecast at inference.
        predictions.append(linear.sigmoid(offset + model['config']['shrink'] * delta))
    p = np.stack(predictions)
    if not np.isfinite(p).all():
        raise ValueError('Non-finite ensemble prediction')
    return p


def predict(lock, x, columns):
    """Return one team A win probability per row in the locked feature order."""
    if list(columns) != lock['columns']:
        raise ValueError('Feature columns differ from the fitted ensemble')
    if lock['config'] not in [c._asdict() for c in CONFIGS + FOCUSED]:
        raise ValueError('Unknown ensemble configuration')
    if tuple(m['seed'] for m in lock['members']) != SEEDS:
        raise ValueError('Expected all three locked seeds')
    return _probabilities(lock, _matrix(x, columns)).mean(axis=0)


def experiment(payload, *, focused=False):
    """Compare fixed configurations on identical forward folds, then refit the winner."""
    threads = torch.get_num_threads()
    try:
        torch.set_num_threads(1)
        return _experiment(payload, focused)
    finally:
        torch.set_num_threads(threads)


def _experiment(payload, focused):
    columns, x, y, folds = _development(payload)
    if focused and columns != PREFIX + OBJECTIVES + LINEUP:
        raise ValueError('Focused experiments need the enriched development export')
    configs = FOCUSED if focused else CONFIGS
    validation = [fold['validation'] for fold in folds]
    index = np.concatenate(validation)

    def scores(parts):
        return dict(pooled=linear.metrics(y[index], np.concatenate(parts)),
                    folds=[linear.metrics(y[v], p) for v, p in zip(validation, parts)])

    current, dual = [], []
    outputs = {config: [] for config in configs}
    for fold in folds:
        train, v = fold['fit'], fold['validation']
        train_x, train_y = x[train], y[train]
        anchors = {name: _anchor(train_x, train_y, name) for name in {c.anchor for c in configs}}
        current.append(linear.sigmoid(x[v, 0]))
        dual.append(linear.sigmoid(x[v] @ anchors['dual']))
        for config, parts in outputs.items():
            model = _fit(train_x, train_y, anchors[config.anchor], config)
            parts.append(_probabilities(model, x[v]))

    trials = {}
    for config, parts in outputs.items():
        seeds = [dict(seed=seed, **scores(pred)) for seed, pred in zip(SEEDS, zip(*parts))]
        trials[config] = dict(**config._asdict(), seeds=seeds, **scores([p.mean(axis=0) for p in parts]))
    best = min(trials, key=lambda c: trials[c]['pooled']['logLoss'])
    paired = dict(index=index.tolist(), fold=[i for i, v in enumerate(validation) for _ in v],
                  y=y[index].astype(int).tolist(), current=np.concatenate(current).tolist(),
                  linear=np.concatenate(dual).tolist(), neural=np.concatenate(outputs[best], axis=1).mean(axis=0).tolist())
    lock = _fit(x, y, _anchor(x, y, best.anchor), best)
    lock['columns'] = columns
    baselines = dict(current=scores(current), linear=dict(family='dual', penalty=DUAL_PENALTY, **scores(dual)))
    return dict(inputSha256=hashlib.sha256(payload).hexdigest(), numpy=np.__version__, torch=torch.__version__,
                columns=columns, baselines=baselines, trials=list(trials.values()), validation=paired, lock=lock)


if __name__ == '__main__':
    if sys.argv[1:] == ['--predict']:
        inputs = json.load(sys.stdin)
        print(json.dumps(predict(**inputs).tolist(), allow_nan=False))
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dev', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--focused', action='store_true')
    args = parser.parse_args()
    result = experiment(args.dev.read_bytes(), focused=args.focused)
    with args.report.open('x') as out:
        out.write(json.dumps(result, allow_nan=False) + '\n')
    print(result['inputSha256'], result['lock']['config']['name'])
    rows = {**result['baselines'], **{t['name']: t for t in result['trials']}}
    for name, row in rows.items():
        print(name, round(row['pooled']['logLoss'], 6), [round(f['logLoss'], 5) for f in row['folds']])
