"""Build verified offline checkpoints and a versioned web projection."""

import argparse
import hashlib
import json
import math
from collections import Counter
from pathlib import Path

import numpy as np
from rift_ml.contracts.manifest import verify_manifest, write_manifest
from threadpoolctl import threadpool_limits

from . import draft_and_style, rapm, state_space


def write(path, data):
    path.write_text(
        json.dumps(data, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n"
    )


def export(root, slot, data, **arrays):
    folder = root / slot
    folder.mkdir(parents=True, exist_ok=True)
    write(folder / "model.json", data)
    if arrays:
        np.savez(folder / "parameters.npz", **arrays)
    write_manifest(folder, slot)
    return verify_manifest(folder, slot)["sha256"]


def restore_state(directory):
    verify_manifest(directory, "p1_state_space")
    saved = json.loads((directory / "model.json").read_text())
    model = state_space.StateSpace()
    model.states = {
        key: (np.float64(m), np.float64(v), t)
        for key, (m, v, t) in saved["states"].items()
    }
    model.rosters = saved["rosters"]
    model.leagues = saved["leagues"]
    for team, record in saved["records"].items():
        model.records[team] = Counter(record)
    for patch, counts in saved["pickCounts"].items():
        model.pick_counts[patch] = Counter({int(k): n for k, n in counts.items()})
    model.meta = np.array(saved["meta"])
    model.mapping = np.array(saved["mapping"])
    model.slope = saved["slope"]
    model.precision = saved["precision"]
    return model


def leaderboard(model, as_of_ms):
    output = {}
    scale = 130 / math.log(10)
    for team in model.rosters:
        keys, mu, var, raw = model.snapshot(team, as_of_ms / state_space.DAY)
        output[team] = {
            "predictiveRating": 1500 + scale * mu,
            "predictiveUncertainty": scale * math.sqrt(var),
            "league": model.leagues[team],
            "leagueVariance": model.state(keys[0], as_of_ms / state_space.DAY)[1],
            "rawLogit": raw,
        }
    return output


def publish(lake, root, style_source=None, as_of_ms=None, embeddings=None):
    with threadpool_limits(limits=1):
        games = state_space.read_games(lake)
        model, rows, report = state_space.replay(games)
        cutoff = max(g["end_ms"] for g in games)
        when = cutoff if as_of_ms is None else as_of_ms
        if when < cutoff:
            raise ValueError("Snapshot predates training outcomes")
        board = leaderboard(model, when)
        p1 = export(
            root,
            "p1_state_space",
            {
                "states": model.states,
                "rosters": model.rosters,
                "leagues": model.leagues,
                "records": model.records,
                "pickCounts": model.pick_counts,
                "meta": model.meta.tolist(),
                "mapping": model.mapping.tolist(),
                "slope": model.slope,
                "precision": model.precision,
                "validation": report,
                "throughMs": cutoff,
            },
            probabilities=np.array([r["p"] for r in rows]),
            gameIds=np.array([g["gameid"] for g in games]),
        )
        ratings, cov = rapm.train(games, rows)
        columns = {k: j for j, k in enumerate(ratings["names"])}
        beta = np.array(ratings["beta"])
        dependencies = {}
        for team, roster in model.rosters.items():
            ids = [columns["player/" + p] for p in roster]
            dependencies[team] = {
                p: rapm.contrast(
                    beta, cov, {j: 1 if j == idx else -1 / (len(ids) - 1) for j in ids}
                )
                for p, idx in zip(roster, ids)
            }
        ratings["dependencyVsTeammates"] = dependencies
        export(root, "p2_rapm", ratings, covariance=cov)
        draft, count = draft_and_style.train_draft(games, rows, embeddings)
        export(root, "p3_pro_draft", dict(**vars(draft), games=count))
        style = draft_and_style.train_style(games, rows)
        export(root, "p4_style", style)
        patch = games[-1]["patch"]
        edge = sum(
            w * model.state(k, when / state_space.DAY)[0]
            for k, w in model.edge(patch, when / state_space.DAY).items()
        )
        web = {
            "edge": edge,
            "quadrature": list(zip(0.42 * state_space.NODES, state_space.WEIGHTS)),
            "asOfMs": when,
            "throughMs": cutoff,
            "modelVersion": "p1-state-space-v1",
            "modelConfigHash": p1["model.json"],
            "teams": board,
            "meta": model.meta.tolist(),
        }
        if style["rows"] and style_source:
            web["styleMatchups"] = {
                "modelVersion": "p4-style-v1",
                "sourceSha256": style_source,
                "rows": style["rows"],
                "heldOut": style["validation"],
            }
        write(root / "pro.json", web)
        write(
            root / "players.json",
            {"players": ratings["players"], "dependencies": dependencies},
        )
        write(
            root / "draft.json",
            {
                "weights": draft.weights,
                "counts": draft.counts,
                "experience": draft.experience,
                "embeddings": draft.embeddings,
            },
        )
        return {
            "p1": report,
            "p2": ratings["validation"],
            "draftGames": count,
            "p2LogLoss": ratings["walkForward"],
            "p3": draft.validation,
            "p4": style["validation"],
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lake", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--style-source",
        type=Path,
        help="Exact source used to build the web style profiles",
    )
    parser.add_argument("--as-of-ms", type=int)
    args = parser.parse_args()
    digest = (
        hashlib.sha256(args.style_source.read_bytes()).hexdigest()
        if args.style_source
        else None
    )
    print(json.dumps(publish(args.lake, args.output, digest, args.as_of_ms), indent=2))
