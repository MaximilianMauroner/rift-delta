"""Chronological Coach training and retained-data diagnostics."""

import os
from time import perf_counter

import numpy as np
import pyarrow.parquet as pq
import torch

from . import entities
from .contracts.manifest import holdout_receipt, verify_manifest
from .contracts.metrics import ece, log_loss
from .draft.model import splits as draft_splits
from .world_model import games_io
from .world_model.features import assign_roles, read_games, role_prior_champions
from .world_model.products import oof_predict
from .world_model.train import _PackedGames, fit, split, split_indices


def evaluate_world(runtime, games, *, packed=None, indices=None, batch_runtime=None, device=None):
    if not games:
        return {"p95Ms": 0.0, "rolePriorChampions": role_prior_champions(runtime.role_prior)}
    from .world_model.features import mask_history

    sample_step = max(1, len(games) // 200)
    times = []
    sample_indices = []
    sample_onnx_probs = []
    for pos in range(0, len(games), sample_step):
        x = games[pos].x if packed is None else packed.reconstruct_game_x(indices[pos])
        start = perf_counter()
        res = runtime.predict({"players": x})
        times.append(1000 * (perf_counter() - start))
        sample_indices.append(pos)
        sample_onnx_probs.append(res)
    scorer = batch_runtime if batch_runtime is not None else runtime
    if packed is None:
        full_probs = scorer.probability_many([g.x for g in games])
        drafts = (g.x[:1] for g in games)
        champ_only_xs = [mask_history(x, np.zeros(10)) for x in drafts]
        champ_only_probs = scorer.probability_many(champ_only_xs)
        p_co = np.array([float(p[0]) for p in champ_only_probs], dtype=np.float64)
    elif isinstance(scorer.neural, torch.nn.Module):
        # Verify exact ONNX parity against the 200 sampled games before GPU-packed bulk scoring.
        full_probs = packed.probability_packed(
            indices, scorer, device=device, neural=scorer.held_out_neural
        )
        p_co = packed.probability_packed_champ_only(indices, scorer, device=device)
        for pos, onnx_res in zip(sample_indices, sample_onnx_probs, strict=True):
            np.testing.assert_allclose(full_probs[pos][0], float(onnx_res["with_history"][0]), atol=5e-4, rtol=0)
            np.testing.assert_allclose(full_probs[pos][1:], onnx_res["timeline"], atol=5e-4, rtol=0)
            np.testing.assert_allclose(p_co[pos], float(onnx_res["champion_only"][0]), atol=5e-4, rtol=0)
    else:
        full_probs = packed.predict_many(indices, scorer.probability_many, derived=True)
        drafts = (packed.reconstruct_game_x(i, [0]) for i in indices)
        champ_only_xs = [mask_history(x, np.zeros(10)) for x in drafts]
        champ_only_probs = scorer.probability_many(champ_only_xs, derived=True)
        p_co = np.array([float(p[0]) for p in champ_only_probs], dtype=np.float64)
    y_games = np.array([g.y for g in games], dtype=np.float64)
    p_wh = np.array([float(p[0]) for p in full_probs], dtype=np.float64)
    p_tl = np.concatenate([p[1:] for p in full_probs])
    y_tl = np.repeat(y_games, [len(p) - 1 for p in full_probs])
    return {
        "p95Ms": float(np.percentile(times, 95)),
        "rolePriorChampions": role_prior_champions(runtime.role_prior),
        "champion_only": dict(n=len(p_co), logLoss=log_loss(y_games, p_co), ece=ece(y_games, p_co)),
        "with_history": dict(n=len(p_wh), logLoss=log_loss(y_games, p_wh), ece=ece(y_games, p_wh)),
        "timeline": dict(n=len(p_tl), logLoss=log_loss(y_tl, p_tl), ece=ece(y_tl, p_tl)),
    }


LOCAL_CONFIG = {"d": 32, "layers": 4, "epochs": 1, "trees": 60}


def _batch_size():
    raw = os.getenv("RIFT_ML_BATCH_SIZE", "").strip()
    return max(1, int(raw)) if raw else 32


def fit_primary(games, c1, root, *, packed=None, device="cpu"):
    """Train and evaluate the same compact C2 split with either frame representation."""
    try:
        return _fit_primary(games, c1, root, packed, device)
    finally:
        if packed is not None:
            packed.stop_warming()


def _fit_primary(games, c1, root, packed, device):
    data = entities.load(c1)
    train_idx, test_idx = split_indices(games, 0.9)
    test = [games[i] for i in test_idx]
    bs = _batch_size()
    if packed is None:
        runtime = fit([games[i] for i in train_idx], data, batch_size=bs, device=device, **LOCAL_CONFIG)
        for game in test:
            assign_roles(game, runtime.role_prior)
        sample = test[0].x
    else:
        runtime = fit(
            games, data, packed_all=packed, game_indices=train_idx, held_out=test_idx,
            batch_size=bs, device=device, **LOCAL_CONFIG,
        )
        sample = packed.reconstruct_game_x(test_idx[0])
    metadata = {
        "entities": verify_manifest(c1),
        "config": LOCAL_CONFIG,
        "holdout": holdout_receipt([game.match["match_id"] for game in test]),
    }
    restored = runtime.export(root / "c2_world", sample, metadata)
    if packed is not None and device == "cuda" and torch.cuda.is_available():
        return evaluate_world(restored, test, packed=packed, indices=test_idx, batch_runtime=runtime, device=device)
    from .world_model.runtime import Runtime, _ml_threads

    threads = _ml_threads()
    batch_rt = Runtime.load(root / "c2_world", threads=threads) if threads > 1 and len(test) >= 1_000 else restored
    return evaluate_world(restored, test, packed=packed, indices=test_idx, batch_runtime=batch_rt)


def train_world(lake, ddragon, root, work, *, device=None):
    torch.set_num_threads(int(os.getenv("RIFT_ML_THREADS") or 2))
    rows = entities.collect_examples(lake)
    catalog = entities.catalog(ddragon, rows.patches())
    n_matches = pq.ParquetFile(lake / "matches.parquet").metadata.num_rows
    packed = None
    if n_matches >= 2_000 and os.getenv("RIFT_ML_MMAP_DIR") and games_io.supports_packed():
        encoded = work / "encoded"
        games_io.materialize_games(lake, catalog, encoded, packed=True)
        games, lengths, offsets, _ = games_io.load_packed_index(encoded)
        packed = _PackedGames.from_packed_dir(encoded, games, lengths, offsets, device="cpu")
    else:
        games = read_games(lake, catalog)
    base, _ = split(games, 0.6)
    cutoff = max(g.match["end_ms"] for g in base)
    # C4 splits all matches, even those without a timeline. C1 uses final
    # stats, so every example must finish before the first calibration lobby.
    matches = pq.read_table(lake / "matches.parquet", columns=["creation_ms", "end_ms"])
    _, calibration, _ = draft_splits(matches)
    first_lobby = matches["creation_ms"][int(calibration[0])].as_py()
    early = rows.through(min(cutoff, first_lobby - 1))
    if not len(early):
        raise ValueError("No timeline games completed before draft calibration")
    c1 = root / "c1_entities"
    entities.pretrain(early, catalog, epochs=2, device=device).export(c1)
    print("C1 exported", flush=True)
    # The five folds already need this store for large corpora. Pack once,
    # before the first fit, when the caller supplied a scratch directory.
    if packed is None and len(games) >= 2_000 and os.getenv("RIFT_ML_MMAP_DIR"):
        packed = _PackedGames(games, "cpu", include_targets=True)
    world = fit_primary(games, c1, root, packed=packed, device=device or "cpu")
    print("C2", world, flush=True)
    config = LOCAL_CONFIG if device is None else dict(LOCAL_CONFIG, device=device)
    oof_predict(
        lake, ddragon, work, c1_epochs=1, prepared=(rows, catalog, games),
        packed_all=packed, **config,
    )
    if packed is not None:
        packed.release_gpu()
    del packed
    folds = entities.evaluate_cold_start(early, catalog, epochs=2, device=device)
    affinity = {k: float(np.mean([f["loss"][k] for f in folds])) for k in entities.CHOICES}
    return dict(c1=affinity, c2=world)
