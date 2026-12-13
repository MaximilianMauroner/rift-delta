"""Extract outcome-blind postgame metrics alongside the retained review corpus."""

import argparse
from pathlib import Path

import numpy as np
import orjson

from tools.soloq.rating.engine import METRIC_NAMES, _extract_player_performance_metrics

from .archive_index import read
from .review_features import roster


def player_metrics(record, players):
    """Match the ten role-sorted roster slots used by the shared review cache."""
    duration = record["match"]["info"]["gameDuration"] / 60
    metrics = _extract_player_performance_metrics(record)
    return np.asarray(
        [
            [
                duration,
                p["goldEarned"],
                *(metrics[p["participantId"] - 1][k] for k in METRIC_NAMES),
            ]
            for p in players
        ],
        dtype=np.float32,
    )


def extract(root: Path, output: Path):
    rows = orjson.loads((root / "index.json").read_bytes())
    with np.load(root / "games.npz") as games:
        if not np.array_equal(games["match_id"], [row["match_id"] for row in rows]):
            raise ValueError("Index and review corpus disagree")
        champions = games["loadouts"][:, :, 0]
    shape = len(rows), 10, len(METRIC_NAMES) + 2
    path = output.with_suffix(".partial.npy")
    x = np.lib.format.open_memmap(path, mode="w+", dtype="float32", shape=shape)
    from .review_corpus import batches

    for i, packed in batches(root, rows):
        row = rows[i]
        if not row["timeline"]:
            continue
        if "ratingMetrics" in packed:
            x[i] = np.frombuffer(packed["ratingMetrics"], dtype=np.float32).reshape(
                shape[1:]
            )
        else:
            record = read(Path(row["path"]))
            players = roster(record["match"]["info"])
            if [p["championId"] for p in players] != champions[i].tolist():
                raise ValueError(f"Different roster at index {i}")
            x[i] = player_metrics(record, players)
    del x
    path.replace(output)
    np.save(output.with_suffix(".ids.npy"), [row["match_id"] for row in rows])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    extract(args.root, args.out)
