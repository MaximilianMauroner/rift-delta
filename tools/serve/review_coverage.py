"""Audit raw field availability before the review feature builder fills missing values."""

import argparse
from collections import Counter
from multiprocessing import get_context
from pathlib import Path

import orjson

from .archive_index import read
from .review_features import DAMAGE, ECON, STATS

REQUIRED = {
    "championStats": frozenset(STATS),
    "damageStats": frozenset(DAMAGE),
    "position": frozenset(("x", "y")),
    "economy": frozenset(ECON),
}


def inspect_frames(frames):
    counts = Counter(games=1)
    missing = Counter()
    for i, frame in enumerate(frames):
        part = "terminal" if i == len(frames) - 1 else "training"
        counts[part] += 1
        players = frame.get("participantFrames", {})
        counts[part + "MissingPlayers"] += 10 - len(players)
        for player in players.values():
            for section, required in REQUIRED.items():
                group = player if section == "economy" else player.get(section) or {}
                if required.issubset(group) and None not in group.values():
                    continue
                for field in required:
                    if group.get(field) is None:
                        missing[f"{part}.{section}.{field}"] += 1
    return counts, missing


def inspect(row):
    record = read(Path(row["path"]))
    if record["match"]["metadata"]["matchId"] != row["match_id"]:
        raise ValueError("Timeline archive changed during audit")
    return inspect_frames(record["timeline"]["info"]["frames"])


def audit(root, workers):
    rows = orjson.loads((root / "index.json").read_bytes())
    totals = Counter()
    missing = Counter()
    with get_context("spawn").Pool(workers) as pool:
        for i, (counts, gaps) in enumerate(
            pool.imap_unordered(inspect, (row for row in rows if row["timeline"]), 32),
            1,
        ):
            totals.update(counts)
            missing.update(gaps)
            if i % 10000 == 0:
                print(i, flush=True)
    report = {
        "fields": {k: sorted(v) for k, v in REQUIRED.items()},
        "counts": totals,
        "missing": missing,
    }
    (root / "field-coverage.json").write_bytes(
        orjson.dumps(report, option=orjson.OPT_INDENT_2)
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=2)
    audit(**vars(parser.parse_args()))
