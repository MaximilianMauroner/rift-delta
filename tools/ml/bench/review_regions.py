"""Reconcile late EUW1 and NA1 archives against a full build and the stock client.

Use an eligible retained lake for selection. This is a correctness test only.
There is no simulated regional discovery, network, or provider quota here.
"""
from __future__ import annotations

import argparse
import os
import subprocess
from pathlib import Path

import orjson
import pyarrow.parquet as pq
from review_refresh import (
    ROOT,
    fingerprint,
    read,
    refresh,
    reviews,
    run_builder,
    sha,
    tables,
    write,
)

REGIONS = ("NA1", "EUW1")


def select(lake, data):
    """Pick 80 archived 16.23 timelines per region, all before the evaluation window."""
    inventory = {region: [] for region in REGIONS}
    fields = ["match_id", "patch", "creation_ms", "has_timeline"]
    for batch in pq.ParquetFile(lake / "matches.parquet").iter_batches(columns=fields, use_threads=False):
        for mid, patch, start, available in zip(*(col.to_pylist() for col in batch.columns), strict=True):
            region = mid.split("_", 1)[0]
            if (not available or patch != "16.23" or start >= 1797033600000
                    or region not in inventory or len(inventory[region]) == 80):
                continue
            path = data / "derived/soloq/mirror" / region / "matches" / (mid + ".json.gz")
            if path.is_file():
                inventory[region].append((start, mid, path))
        if all(len(group) == 80 for group in inventory.values()):
            break
    for group in inventory.values():
        assert len(group) == 80, "need 80 eligible archives from each region"
        group.sort()
    return inventory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("work", "lake", "data-dir", "models", "catalog", "reference"):
        parser.add_argument("--" + name, type=lambda s: Path(s).resolve(), required=True)
    parser.add_argument("--bin", type=lambda s: Path(s).resolve(), default=ROOT / "worker/target/release")
    parser.add_argument("--patch", default="16.24")
    parser.add_argument("--workers", type=int, default=2)
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if not __debug__ or args.workers < 1:
        parser.error("use assertions and a positive worker count")
    os.umask(0o077)
    args.work.mkdir(parents=True, exist_ok=False)
    os.environ.pop("RIFT_ML_MAX_CREATION_MS", None)
    inventory = select(args.lake, args.data_dir)
    data, store, full = (args.work / name for name in ("data", "store", "flat"))
    (data / "raw").mkdir(parents=True)
    (data / "raw/ddragon").symlink_to(args.data_dir / "raw/ddragon")
    added, stream = [], bytearray()
    for region, group in inventory.items():
        dest = data / "derived/soloq/mirror" / region / "matches"
        dest.mkdir(parents=True)
        for _, _, path in group[16:]:
            (dest / path.name).symlink_to(path)
    parent = run_builder(args, data, store)["generation"]
    assert read(store / "generations" / parent / "manifest.json")["counts"]["matches"] == 128
    # One regional collector streams. The other region finished its durable
    # archive checkpoint independently. Both sets must reach the same snapshot.
    for region, group in inventory.items():
        dest = data / "derived/soloq/mirror" / region / "matches"
        for _, mid, path in reversed(group[:16]):
            (dest / path.name).symlink_to(path)
            added.append(mid)
            if region == "EUW1":
                raw = path.read_bytes()
                stream.extend(len(raw).to_bytes(4, "little"))
                stream.extend(raw)
    command = [args.bin / "rift-ml-lake", "--review-root", store, "--data-dir", data,
               "--workers", str(args.workers), "--stream"]
    result = orjson.loads(subprocess.check_output(command, input=bytes(stream) + bytes(4), env=refresh.builder_env()))
    assert result == read(store / "head.json")
    current = result["generation"]
    manifest = read(store / "generations" / current / "manifest.json")
    assert manifest["parent"] == parent and manifest["probes"]["new"] == added[-1]
    counts = run_builder(args, data, full, flat=True)
    assert counts == manifest["counts"] and counts["matches"] == 160
    output = {
        "selectionSha256": fingerprint([sha(path) for group in inventory.values() for _, _, path in group]),
        "regions": {region: {"parent": 64, "late": 16, "streamed": 16 if region == "EUW1" else 0}
                    for region in REGIONS},
        "patch": "16.23", "counts": counts, "tables": tables(full, store, current, added),
        "reviews": reviews(args, full, store, current, added),
        "binaries": {name: {program: sha(path / f"rift-ml-{program}") for program in ("lake", "serve")}
                     for name, path in (("current", args.bin), ("reference", args.reference))},
    }
    write(args.work / "regions.json", output)
    print(orjson.dumps(output, option=orjson.OPT_INDENT_2).decode())


if __name__ == "__main__":
    main()
