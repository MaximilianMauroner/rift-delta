"""Pregame team A minus team B contrasts from completed Pro series."""

import numpy as np


def _ids(rows, field):
    index = {}
    ids = [[index.setdefault(row[field + side], len(index)) for row in rows] for side in 'AB']
    return np.array(ids, dtype=int), len(index)


def _margin(row):
    info = row['info']
    signals = [np.tanh(info[key] / scale) for key, scale in [('gold', .08), ('kills', 10)]
               if info.get(key) is not None]
    return .5 + .5 * sum(signals) / len(signals) if signals else row['actual']


def _strength(pairs, past, target, weights, outcomes, size):
    """Fit ridge Bradley-Terry team and league effects with diagonal gradient steps."""
    a, b, home, away = pairs[:, past]
    cross = home != away

    def total(ids, values):
        return np.bincount(ids, values, minlength=size)

    # A domestic game has two active coefficients, an international game has four.
    curvature = weights * np.where(cross, 1., .5)
    degree = (total(a, curvature) + total(b, curvature)
              + total(home, cross * weights) + total(away, cross * weights))
    rating = np.zeros(size)
    for _ in range(32):
        gap = (rating[a] - rating[b]) + (rating[home] - rating[away])
        error = weights * (outcomes - 1 / (1 + np.exp(-gap)))
        gradient = (total(a, error) - total(b, error)
                    + total(home, error) - total(away, error) - rating)
        rating += gradient / (1 + degree)
    left, right, league_a, league_b = rating[pairs[:, target]]
    return (left - right) + (league_a - league_b)


def _support(a, b, weights, count, left, right):
    """Correlation under a regularized graph Laplacian vanishes across disconnected schedules."""
    edges = np.zeros((count, count))
    np.add.at(edges, (a, b), weights)
    edges = edges + edges.T
    covariance = np.linalg.inv(np.diag(1 + edges.sum(axis=1)) - edges)
    return covariance[left, right] / np.sqrt(covariance[left, left] * covariance[right, right])


def schedule(rows) -> dict[str, np.ndarray]:
    """Return signed features in input order. Each game enters history after its series ends."""
    n = len(rows)
    output = {key: np.zeros(n) for key in ('form', 'margin', 'upset', 'connected')}
    days = np.array([r['date'] for r in rows], dtype='datetime64[D]')
    completed = np.array([r['info']['completed'] for r in rows], dtype='datetime64[D]')
    team, count = _ids(rows, 'team')
    league, leagues = _ids(rows, 'league')
    pairs = np.vstack((team, count + league))
    wins, margins = np.full((2, n), np.nan)

    for day in np.unique(days):
        target = np.flatnonzero(days == day)
        past = np.flatnonzero((completed < day) & (days < day))
        if not len(past):
            continue
        for i in past[np.isnan(wins[past])]:
            wins[i], margins[i] = rows[i]['actual'], _margin(rows[i])

        age = (day - completed[past]).astype(float)
        weights = np.exp2(-age / 90)
        for key, outcomes in [('form', wins), ('margin', margins)]:
            output[key][target] = _strength(pairs, past, target, weights, outcomes[past], count + leagues)

        a, b = team[:, past]
        left, right = team[:, target]
        recent = np.exp2(-age / 21)
        residual = recent * (wins[past] - 1 / (1 + np.exp(-output['form'][past])))
        surprise = np.bincount(a, residual, count) - np.bincount(b, residual, count)
        surprise /= 4 + np.bincount(a, recent, count) + np.bincount(b, recent, count)
        output['upset'][target] = surprise[left] - surprise[right]

        support = _support(a, b, weights, count, left, right)
        output['connected'][target] = support * output['form'][target]
    return output
