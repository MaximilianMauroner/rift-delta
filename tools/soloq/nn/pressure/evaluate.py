"""Local development comparisons. Never materialize final-exam predictions."""

import argparse
import json
import sys
import zipfile
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from compare import KEY_FIELDS, MARGIN, bm, paired, verdict
from pack_shards import sha256_file
from player_history import read_archive


def selected(path, split):
    if split not in ("earlyStop", "calibrate"):
        raise ValueError("Development only")
    with np.load(path) as a:
        ix = np.flatnonzero(a["split"] == split)
    if not len(ix):
        raise ValueError(f"Missing {split} predictions")
    groups = np.split(ix, np.flatnonzero(np.diff(ix) > 1) + 1)
    result = {}
    with zipfile.ZipFile(path) as z:
        for key in (*KEY_FIELDS, "raw"):
            with z.open(key + ".npy") as f:
                if np.lib.format.read_magic(f) != (1, 0):
                    raise ValueError("Expected v1 npy")
                shape, _, dtype = np.lib.format.read_array_header_1_0(f)
                if len(shape) != 1 or dtype.hasobject:
                    raise ValueError("Expected flat scalar columns")
                offset = f.tell()
                parts = []
                for g in groups:
                    f.seek(offset + int(g[0]) * dtype.itemsize)
                    parts.append(np.frombuffer(f.read(len(g) * dtype.itemsize), dtype=dtype))
                result[key] = np.concatenate(parts)
    return result


def references(root, split, keys):
    paths = [root / "tier1-run-20261210/v5-predictions.npz"] + [
        root / f"tier1-screen5-20261211/runs/dlr5-{i}/predictions.npz" for i in [1, 2, 3]
    ]
    preds = []
    for path in paths:
        rows = selected(path, split)
        if any(not np.array_equal(rows[k], keys[k]) for k in KEY_FIELDS):
            raise ValueError("Frame or outcome mismatch")
        preds.append(rows["raw"])
    return {"v5": np.stack(preds[:1]), "dlr5": np.stack(preds[1:])}


def shared_pairs(rosters):
    """One edge per match pair with at least one player in common."""
    seen = defaultdict(list)
    edges = []
    for i, roster in enumerate(rosters):
        neighbors = set()
        for player in roster:
            neighbors.update(seen[player])
            seen[player].append(i)
        edges.extend((j, i) for j in neighbors)
    return len(seen), np.asarray(edges, dtype=np.int64).reshape(-1, 2).T


def rosters(archives, ids):
    for mid in np.unique(ids):
        game, reason = read_archive(archives / f"{mid}.json.gz")
        if reason:
            raise ValueError(f"Ineligible roster: {reason}")
        yield [player[0] for player in game.players]


def overlap_interval(boot, diff, edges):
    # Sensitivity only: allow correlated errors between games sharing any player.
    left, right = edges
    delta = diff.mean()
    u = boot.per_cluster(diff - delta) / len(diff)
    variance = u @ u + 2 * (u[left] @ u[right])
    if variance < 0:
        return None
    return [float(delta + sign * 1.96 * np.sqrt(variance)) for sign in (-1, 1)]


def compare(keys, preds, archives):
    ids, minute, y = [keys[k] for k in KEY_FIELDS]
    boot = bm.ClusterBootstrap(ids)
    losses = {}
    for name, p in preds.items():
        if not np.all((0 <= p) & (p <= 1)) or p.shape[1] != len(y):
            raise ValueError("Invalid probabilities")
        losses[name] = bm.frame_losses(y, p)["logLoss"]
    means = {k: v.mean(0) for k, v in losses.items()}
    anchor = preds["dlr5"].mean(0)
    swing = np.r_[False, (ids[1:] == ids[:-1]) & (np.diff(minute) == 1) & (np.abs(np.diff(anchor)) >= 0.15)]
    buckets = bm.bucket_index(minute, bm.FOUR_MINUTE_EDGES)
    slices = {label: buckets == i for i, label in enumerate(bm.bucket_labels(bm.FOUR_MINUTE_EDGES))}
    slices["swing"] = swing
    report = {"matches": len(np.unique(ids)), "frames": len(ids), "scores": {}}
    players, edges = shared_pairs(rosters(archives, ids))
    report.update(distinctPlayers=players, sharedPairs=edges.shape[1])
    neural_ensemble = bm.frame_losses(y, anchor)["logLoss"]
    for name, loss in means.items():
        ensemble = bm.frame_losses(y, preds[name].mean(0))["logLoss"]
        scores = {
            "mean": float(loss.mean()),
            "seeds": losses[name].mean(1).tolist(),
            "ensemble": float(ensemble.mean()),
            "ensembleVsDlr5Ensemble": paired(boot, ensemble, neural_ensemble),
            "vs": {},
            "slicesVsDlr5": {},
        }
        for other in ["v5", "dlr5", "base", "pressure", "regular", "prior"]:
            if other == name or other not in means:
                continue
            pair = paired(boot, loss, means[other])
            pair["playerOverlap95"] = overlap_interval(boot, loss - means[other], edges)
            pair["verdict"] = verdict(pair["difference"], pair["low"], pair["high"], MARGIN)
            scores["vs"][other] = pair
        for label, mask in slices.items():
            if mask.any():
                scores["slicesVsDlr5"][label] = {
                    "frames": int(mask.sum()),
                    "matches": len(np.unique(ids[mask])),
                    **paired(boot.subset(mask), loss[mask], means["dlr5"][mask]),
                }
        report["scores"][name] = scores
        print(name, scores["mean"], scores["vs"].get("dlr5"))
    # Simultaneous bands for the whole standalone search, not just its selected minimum.
    candidates = [k for k in means if k not in ("v5", "dlr5", "blend")]
    for reference in ("base", "dlr5"):
        if reference not in means or len(candidates) < 2:
            continue
        centered = []
        for k in candidates:
            diff = means[k] - means[reference]
            centered.append(boot.replicate_means(diff) - diff.mean())
        radius = np.quantile(np.max(np.abs(centered), axis=0), 0.95)
        for k in candidates:
            if k != reference:
                pair = report["scores"][k]["vs"][reference]
                pair["simultaneous95"] = [float(pair["difference"] + sign * radius) for sign in (-1, 1)]
    return report


def evaluate(work, root, runs, mode, variants, blend, archives):
    with np.load(work / "keys.npz") as keys:
        length = keys["length"]
        mask = np.repeat(keys["code"] == {"tune": 1, "check": 2}[mode], length)
        ids = np.repeat(keys["ids"], length)[mask]
        minute = keys["minute"][mask]
        y = np.repeat(keys["y"], length)[mask]
    order = np.lexsort((minute, ids))
    keys = {"match_id": ids[order], "minute": minute[order], "y": y[order]}
    preds = references(root, "earlyStop" if mode == "tune" else "calibrate", keys)
    digest = sha256_file(work / "inputs.npz")
    for variant in variants:
        parts = []
        for seed in [1, 2, 3]:
            with np.load(runs / f"{variant}-{seed}.npz") as a:
                if a["digest"].item() != digest or a[mode].shape != order.shape:
                    raise ValueError("Mismatched inputs or prediction length")
                parts.append(a[mode][order])
        preds[variant] = np.stack(parts)
    if blend:
        preds["blend"] = (preds[blend] + preds["dlr5"]) / 2
    return compare(keys, preds, archives)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("root", type=Path)
    parser.add_argument("runs", type=Path)
    parser.add_argument("mode", choices=["tune", "check"])
    parser.add_argument("variants", nargs="*")
    parser.add_argument("--blend")
    parser.add_argument("--archives", type=Path, required=True)
    args = parser.parse_args()
    result = evaluate(**vars(args))
    (args.runs / f"{args.mode}.json").write_text(json.dumps(result, indent=2) + "\n")
