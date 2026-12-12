"""Combine frozen Pro forecasts with a neural correction for schedule strength."""
import argparse
import hashlib
import json
from math import comb
from pathlib import Path

import numpy as np
import torch

if __package__:
    from . import pro_neural as nn
    from .pro_residuals import metrics, sigmoid
    from .pro_schedule import schedule
else:
    import pro_neural as nn
    from pro_residuals import metrics, sigmoid
    from pro_schedule import schedule


def design(rows):
    x = np.array([r["x"] for r in rows], dtype=float)
    if x.shape != (len(rows), len(nn.PREFIX)) or not np.isfinite(x).all():
        raise ValueError("Expected the original Pro residual features")
    features = schedule(rows)
    return np.column_stack([x, features["form"], features["margin"], features["upset"], features["connected"]])


def fit(x, y):
    config = nn.Config("schedule", "dual", 6, True, .35, "history", .004)
    return nn._fit(x, y, nn._anchor(x, y, config.anchor), config)


def forecast(model, x):
    return nn._probabilities(model, x).mean(0)


def combine(config, opening, cross, current, gaussian, neural, adjusted=None):
    """Offer two pre-series forecasts. Neither uses results from that series."""
    opener, later, power, schedule_weight, international = config
    gaussian_weight = np.where(opening, opener, later)
    base = gaussian_weight * gaussian + (1 - gaussian_weight) * neural
    if schedule_weight and adjusted is None:
        raise ValueError("This mixture requires a schedule forecast")
    p = (1 - schedule_weight) * base + schedule_weight * adjusted if schedule_weight else base
    if power:
        z = np.log(p) - np.log1p(-p)
        p = sigmoid(z * np.where(opening, 1 + power, 1 - power))
    # Limit how much domestic evidence can move the cross-region reference.
    away = np.where(opening, (1 - international) * current + international * gaussian, current)
    return np.where(cross, away, p)


def series_probability(opener, later, best_of):
    """Condition the majority probability on the opener, assuming independent later games."""
    if best_of not in (1, 3, 5, 7) or not (0 <= opener <= 1 and 0 <= later <= 1):
        raise ValueError("Expected a supported odd series length and two probabilities")
    n = best_of - 1

    def tail(wins):
        return sum(comb(n, j) * later**j * (1 - later)**(n - j) for j in range(wins, n + 1))

    return opener * tail(n // 2) + (1 - opener) * tail(n // 2 + 1)


def configs():
    for split in [(.5, .5, 0), (.75, .25, 0), (1., 0., 0), (1., 0., .1)]:
        for weight in (0., .25, .5):
            for international in (0., .5):
                yield (*split, weight, international)


def experiment(payload: bytes):
    data = json.loads(payload)
    rows = data["rows"]
    if any(not r["date"].startswith("2025-") for r in rows):
        raise ValueError("Development requires only 2025 games")
    x = design(rows)
    y = np.array([r["actual"] for r in rows], dtype=float)
    if not np.isin(y, [0., 1.]).all():
        raise ValueError("Expected binary outcomes")
    parts = []
    order = []
    for fold in data["folds"]:
        train, valid = fold["fit"], fold["validation"]
        for subset in (train, valid):
            if (not subset or any(type(i) is not int or not 0 <= i < len(rows) for i in subset)
                    or len(set(subset)) != len(subset)):
                raise ValueError("Invalid fold indices")
        if max(rows[i]["date"] for i in train) >= min(rows[i]["date"] for i in valid):
            raise ValueError("Expected strictly forward folds")
        if {rows[i]["event"] for i in train} & {rows[i]["event"] for i in valid}:
            raise ValueError("Crossing event in fold")
        order.extend(valid)
        parts.append(forecast(fit(x[train], y[train]), x[valid]))
    if not order or order != data["index"] or len(set(order)) != len(order):
        raise ValueError("Reference forecasts do not match validation order")
    adjusted = np.concatenate(parts)
    refs = {k: np.array(data[k]) for k in ("opening", "cross", "current", "gaussian", "neural")}
    if any(v.shape != adjusted.shape for v in refs.values()):
        raise ValueError("Invalid reference shape")
    if any(refs[k].dtype != bool for k in ("opening", "cross")) or not refs["cross"].any():
        raise ValueError("Expected boolean masks with cross-region games")
    for k in ("current", "gaussian", "neural"):
        if not ((refs[k] > 0) & (refs[k] < 1)).all():
            raise ValueError("Expected interior reference probabilities")
    if not np.allclose(refs["current"], sigmoid(x[order, 0]), atol=1e-10, rtol=0):
        raise ValueError("Misaligned current reference")
    cross = refs["cross"]
    target = y[order]
    limit = metrics(target[cross], refs["current"][cross])["logLoss"]
    candidates = []
    for config in configs():
        p = combine(config, **refs, adjusted=adjusted)
        candidates.append(dict(config=config, pooled=metrics(target, p), cross=metrics(target[cross], p[cross])))
    eligible = [r for r in candidates if r["cross"]["logLoss"] <= limit]
    best = min(eligible or candidates, key=lambda r: r["pooled"]["logLoss"])
    winner = combine(best["config"], **refs, adjusted=adjusted)
    return dict(sha256=hashlib.sha256(payload).hexdigest(), trials=candidates, eligible=len(eligible),
                validation=winner.tolist(), schedule=metrics(target, adjusted), index=order,
                lock=dict(config=best["config"], model=fit(x, y), count=len(rows)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dev", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    torch.set_num_threads(1)
    report = experiment(args.dev.read_bytes())
    with args.out.open("x") as stream:
        json.dump(report, stream, allow_nan=False)
    print(report["sha256"], report["lock"]["config"])
