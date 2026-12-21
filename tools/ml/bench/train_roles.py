"""Verify per-game role storage against the materialized CPU fit on retained inputs."""

import argparse
import gc
import hashlib
import json
import os
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import torch
from rift_ml import entities
from rift_ml.coach_train import LOCAL_CONFIG, fit_primary
from rift_ml.compute import require_colab
from rift_ml.contracts.manifest import verify_manifest
from rift_ml.contracts.metrics import purged_splits
from rift_ml.world_model import games_io, train
from rift_ml.world_model.features import INDEX, ROLE_COLUMNS, Game
from rift_ml.world_model.products import predict_fold


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_lobbies(source, games=None):
    """Recompute every eligible lobby from the saved prior and original history."""
    root = source / "models/c2_world"
    verify_manifest(root, "c2_world")
    meta = json.loads((root / "metadata.json").read_bytes())
    report = json.loads((source / "timings.json").read_bytes())
    assert meta["config"] == report["config"] == LOCAL_CONFIG
    assert report.get("roleStorage", "materialized") == "materialized"
    if games is None:
        if report["inputs"]["matches"] < 2_000 and report.get("folds"):
            raise ValueError(
                "Small runs update the frame file during folds. Use --refit."
            )
        games = games_io.load_games(source / "encoded", read_only=True)
    assert len(games) == report["inputs"]["matches"]
    past, future = train.split_indices(games, 0.9)
    eligible = np.concatenate((past, future))
    digest = hashlib.sha256()
    rows = 0
    for start in range(0, len(eligible), 2048):
        indexes = eligible[start : start + 2048]
        batch = [Game(games[i].match, [], games[i].x[:1]) for i in indexes]
        rows += sum(len(games[i].x) for i in indexes)
        store = train._PackedGames(batch)
        roles = store.static_cont_np[:, :, :5]
        off_role = store.static_cont_np[:, :, train._SC_OFF_ROLE]
        expected, expected_off = roles.copy(), off_role.copy()
        roles.fill(0)
        off_role.fill(0)
        store.apply_roles(batch, meta["role_prior"])
        np.testing.assert_array_equal(roles, expected)
        np.testing.assert_array_equal(off_role, expected_off)
        digest.update(roles.tobytes())
        digest.update(off_role.tobytes())
        del store
    return {
        "matches": len(games),
        "eligible": len(eligible),
        "heldOut": len(future),
        "framesIncludingLobbies": rows,
        "rolesSha256": digest.hexdigest(),
        "manifestSha256": sha(root / "manifest.json"),
    }


def refit_control(source, work, data):
    """Force the large-cohort storage policy on a small, tractable control."""
    reference = json.loads((source / "timings.json").read_bytes())
    assert 0 < reference["inputs"]["matches"] < 2000, "use the small retained control"
    os.environ["RIFT_ML_MMAP_DIR"] = str(work)
    torch.set_num_threads(1)
    c1 = source / "models/c1_entities"
    games = games_io.load_games(source / "encoded", mmap=False)
    assert len(games) == reference["inputs"]["matches"]
    for game in games:
        game.x[:, :, ROLE_COLUMNS] = 0
        game.x[:, :, INDEX["off_role"]] = 0
        game.x.flags.writeable = False
    eager = [Game(g.match, g.frame_idx, g.x.copy()) for g in games]
    original = fit_primary(eager, c1, work / "materialized")
    shared = train._PackedGames(games, include_targets=True)
    current = fit_primary(games, c1, work / "perGame", packed=shared)
    for scores in (original, current, reference["scores"]["c2"]):
        scores.pop("p95Ms")
    assert original == current == reference["scores"]["c2"]
    manifests = []
    for root in (source / "models", work / "materialized", work / "perGame"):
        verify_manifest(root / "c2_world", "c2_world")
        manifests.append(sha(root / "c2_world/manifest.json"))
    assert len(set(manifests)) == 1
    lobbies = verify_lobbies(source, eager)
    past, future = train.split_indices(games, 0.9)
    saved = games_io.load_games(source / "encoded", read_only=True)
    changed = 0
    for i in np.concatenate((past, future)):
        np.testing.assert_array_equal(shared.reconstruct_game_x(i), eager[i].x)
        changed += int(
            np.count_nonzero(
                saved[i].x[0, :, ROLE_COLUMNS] != eager[i].x[0, :, ROLE_COLUMNS]
            )
        )
    for stride in (1, 3, 6):
        for single in (True, False):
            options = {"stride": stride, "single_flip": single}
            a = train.tree_dataset(
                [eager[i] for i in past], np.random.default_rng(42), True, **options
            )
            b = train.tree_dataset_from_packed(
                shared, past, np.random.default_rng(42), True, **options
            )
            np.testing.assert_array_equal(a.data, b.data)
            np.testing.assert_array_equal(a.label, b.label)
            del a, b
    print(
        "Both C2 exports, scores, frames and all six tree matrices matched.", flush=True
    )

    rebuilt = train._PackedGames(eager, include_targets=True)
    rows = entities.Examples(
        pa.ipc.open_file(str(source / "examples.arrow")).read_all()
    )
    catalog = entities.catalog(data / "raw/ddragon", rows.patches())
    starts = np.array([g.match["creation_ms"] for g in games])
    ends = np.array([g.match["end_ms"] for g in games])
    folds = []
    for fold, (train_idx, test_idx) in enumerate(purged_splits(starts, ends, 5)):
        assert ends[train_idx].max() < starts[test_idx].min()
        args = (fold, train_idx, test_idx, 1)
        expected = predict_fold(rows, catalog, eager, rebuilt, *args, **LOCAL_CONFIG)
        observed = predict_fold(rows, catalog, games, shared, *args, **LOCAL_CONFIG)
        assert observed.equals(expected)
        # Below 2,000 games the original control wrote fold-specific roles
        # directly into the mapped frames. Reproduce that separate path too.
        original_fold = predict_fold(rows, catalog, eager, None, *args, **LOCAL_CONFIG)
        reference_path = source / f"fold{fold + 1}.parquet"
        assert sha(reference_path) == reference["folds"][fold]["sha256"]
        assert original_fold.equals(pq.read_table(reference_path))
        assert observed.equals(original_fold)
        assert len(observed) == reference["folds"][fold]["frames"]
        path = work / f"fold{fold + 1}.parquet"
        pq.write_table(observed, path)
        folds.append(
            {
                "heldOut": len(test_idx),
                "frames": len(observed),
                "sha256": sha(path),
                "matchesSmallPolicy": observed.equals(original_fold),
            }
        )
        print(f"Fold {fold + 1} matched on {len(observed)} rows.", flush=True)
        gc.collect()
    for game, reference_game in zip(eager, saved, strict=True):
        np.testing.assert_array_equal(game.x, reference_game.x)
    return lobbies, {
        "matches": len(games),
        "heldOut": len(future),
        "train": len(past),
        "manifestSha256": manifests[0],
        "treeMatrixPairs": 6,
        "roleIndicatorsChangedByFolds": changed,
        "folds": folds,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source", type=Path, required=True, help="materialized Coach work directory"
    )
    parser.add_argument(
        "--work", type=Path, required=True, help="new private directory"
    )
    parser.add_argument(
        "--refit",
        type=Path,
        metavar="DATA",
        help="also fit the small control with this Data Dragon root",
    )
    args = parser.parse_args()
    require_colab()
    if not __debug__:
        parser.error("run with assertions enabled")
    os.umask(0o077)
    args.work.mkdir()
    if args.refit:
        lobbies, control = refit_control(args.source, args.work, args.refit)
        output = {"lobbies": lobbies, "control": control}
    else:
        output = {"lobbies": verify_lobbies(args.source)}
    (args.work / "verification.json").write_text(
        json.dumps(output, indent=2, allow_nan=False) + "\n"
    )
    print(json.dumps(output["lobbies"]), flush=True)


if __name__ == "__main__":
    main()
