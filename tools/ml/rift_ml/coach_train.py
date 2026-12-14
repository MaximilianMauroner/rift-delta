"""Chronological Coach training and retained-data diagnostics."""

from time import perf_counter

import numpy as np
import torch

from . import entities
from .contracts.manifest import verify_manifest
from .contracts.metrics import ece, log_loss
from .world_model.features import assign_roles, read_games, role_prior_champions
from .world_model.products import oof_predict
from .world_model.train import fit, split


def evaluate_world(runtime, games):
    times, predictions = [], []
    for game in games:
        start = perf_counter()
        predictions.append(runtime.predict({"players": game.x}))
        times.append(1000 * (perf_counter() - start))
    report = {
        "p95Ms": float(np.percentile(times, 95)),
        "rolePriorChampions": role_prior_champions(runtime.role_prior),
    }
    for key in predictions[0]:
        p = np.concatenate([r[key] for r in predictions])
        y = np.repeat([g.y for g in games], [len(r[key]) for r in predictions])
        report[key] = dict(n=len(p), logLoss=log_loss(y, p), ece=ece(y, p))
    return report


def train_world(lake, ddragon, root, work):
    torch.set_num_threads(2)
    rows = list(entities.examples(lake))
    catalog = entities.catalog(ddragon, {r["patch"] for r in rows})
    games = read_games(lake, catalog)
    train, test = split(games, 0.9)
    base, _ = split(games, 0.6)
    cutoff = max(g.match["end_ms"] for g in base)
    early = [r for r in rows if r["end_ms"] <= cutoff]
    c1 = root / "c1_entities"
    entities.pretrain(early, catalog, epochs=2).export(c1)
    data = entities.load(c1)
    print("C1 exported", flush=True)
    config = dict(d=32, layers=4, epochs=1, trees=60)
    runtime = fit(train, data, **config)
    for game in test:
        assign_roles(game, runtime.role_prior)
    metadata = dict(entities=verify_manifest(c1), config=config)
    restored = runtime.export(root / "c2_world", test[0].x, metadata)
    world = evaluate_world(restored, test)
    print("C2", world, flush=True)
    oof_predict(lake, ddragon, work, c1_epochs=1, prepared=(rows, catalog, games), **config)
    folds = entities.evaluate_cold_start(early, catalog, epochs=2)
    affinity = {k: float(np.mean([f["loss"][k] for f in folds])) for k in entities.CHOICES}
    return dict(c1=affinity, c2=world)
