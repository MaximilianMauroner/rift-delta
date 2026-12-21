"""Reproduce the retained replay cohorts without copying or modifying archives.

The private links point at an existing local mirror. The frozen lake supplies
eligibility, not features or predictions. Nothing here contacts a provider.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path

import orjson
import pyarrow.parquet as pq


def select(lake, mirror, extra):
    primary = {}
    transferred = {}
    other = {}
    source = mirror / "NA1" / "matches"
    fields = ["match_id", "has_timeline", "patch", "creation_ms"]
    for batch in pq.ParquetFile(lake / "matches.parquet").iter_batches(columns=fields, use_threads=False):
        for mid, timeline, patch, start in zip(*(col.to_pylist() for col in batch.columns), strict=True):
            if not timeline:
                continue
            if mid.startswith(("NA1_", "LA1_")):
                path = source / (mid + ".json.gz")
                if path.is_file():
                    target = primary if mid.startswith("NA1_") else transferred
                    assert mid not in target
                    target[mid] = path
            if (extra and mid.startswith("EUW1_") and len(other) < 7573
                    and patch == "16.23" and start < 1797033600000):
                path = mirror / "EUW1" / "matches" / (mid + ".json.gz")
                if path.is_file():
                    other[mid] = path

    # Fail on a different population rather than silently selecting new games.
    assert len(primary) == 7573 and len(transferred) == 12, "expected the frozen v0.3 NA1 mirror"
    assert not extra or len(other) == len(primary), "need an equal-sized second region"
    found = {}
    for path in (mirror / "NA1" / "samples").glob("*.jsonl"):
        with path.open("rb") as stream:
            for line in stream:
                row = orjson.loads(line)
                mid = row.get("matchId")
                if row.get("kind") == "archive" and (mid in primary or mid in transferred):
                    assert mid not in found and row["platform"] == "NA1"
                    found[mid] = (row["archivedAt"], row["gameCreation"], mid, row["regime"])
    assert len(found) == len(primary) + len(transferred)
    ordered = sorted(found[mid] for mid in primary)
    end = next(i for i in range(len(ordered), 100, -100)
               if all(row[3] == "forward_stratified" for row in ordered[i - 100:i]))
    assert end == 6373, "unexpected forward-sampling window"
    assert ordered[79] < min(found[mid] for mid in transferred)
    groups = {
        "primary": primary,
        "forward": {mid: primary[mid] for _, _, mid, _ in ordered[:end]},
        # A separate correctness fixture. Preserve the collecting platform
        # when prior games have a different platform in the match ID.
        "transfer": {**{mid: primary[mid] for _, _, mid, _ in ordered[:80]}, **transferred},
    }
    if extra:
        groups["extra"] = other
    return groups


def link_rank_history(data, work):
    """Include the four collectors' closed daily logs. Never link an active file."""
    for platform in ("EUW1", "KR", "NA1", "SG2"):
        relative = Path("raw") / ("riot-archive-" + platform.lower()) / "lobby-ranks"
        target = work / relative
        target.mkdir(parents=True)
        for day in range(11, 20):
            name = f"lobby-ranks-{platform}-202612{day}.jsonl"
            original = data / relative / name
            assert original.is_file(), f"missing {name}"
            (target / name).symlink_to(original)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("work", "data-dir", "lake"):
        parser.add_argument("--" + key, type=lambda s: Path(s).resolve(), required=True)
    parser.add_argument("--with-extra", action="store_true", help="Also link 7,573 eligible EUW1 timelines")
    parser.add_argument("--with-ranks", action="store_true", help="Also link the 36 closed Dec 11–19 rank logs")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if not __debug__:
        parser.error("run with assertions enabled")
    os.umask(0o077)
    groups = select(args.lake, args.data_dir / "derived/soloq/mirror", args.with_extra)
    args.work.mkdir(parents=True, exist_ok=False)
    for name, files in groups.items():
        target = args.work / name
        target.mkdir()
        for path in files.values():
            (target / path.name).symlink_to(path)
        print(name, len(files))
    if args.with_ranks:
        link_rank_history(args.data_dir, args.work / "ranks")
        print("rank logs", 36)


if __name__ == "__main__":
    main()
