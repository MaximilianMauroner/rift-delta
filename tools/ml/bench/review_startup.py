"""Measure fixed-lake preparation, cold start and distinct reviews through the local gateway.

Both arms start new gateways, use the unmodified six-second client deadline and
include explicit retries. The clock starts on the first review request, after
authentication and capabilities have confirmed that no worker is running.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import subprocess
from pathlib import Path
from statistics import median

import orjson
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from review_refresh import (
    CLOCK,
    ROOT,
    Gateway,
    describe,
    fingerprint,
    meter,
    read,
    result_key,
    sha,
    write,
)


def prepare(args):
    folder = args.work / "index"
    env = {key: os.environ[key] for key in ("PATH", "ORT_DYLIB_PATH") if key in os.environ}
    env.update(RIFT_LAKE=str(args.lake), RIFT_MODELS=str(args.models), RIFT_KIT_CATALOG=str(args.catalog))
    resource = {}
    with meter(resource):
        start = CLOCK()
        output = subprocess.check_output(
            [args.bin / "rift-ml-serve", "--prepare-review-index", folder], env=env, cwd=ROOT
        )
        resource["wallSec"] = round(CLOCK() - start, 6)
    record = orjson.loads(output)
    receipt = folder / (record["receipt"] + ".json")
    assert sha(receipt) == record["receipt"]
    assert record["bytes"] == sum(path.stat().st_size for path in folder.iterdir())
    return receipt, dict(record, **resource)


def select_games(lake, count):
    # Choose from the original tables, independently of the index. Include
    # games with and without saved probabilities, spread across the release.
    matches = pq.read_table(lake / "matches.parquet", columns=["match_id", "has_timeline"])
    ids = matches["match_id"].filter(matches["has_timeline"]).to_pylist()
    oof = lake.parent / "oof_c2.parquet"
    scored = set()
    if oof.is_file():
        for batch in pq.ParquetFile(oof).iter_batches(columns=["match_id"]):
            scored.update(pc.unique(batch.column(0)).to_pylist())
    candidates = [[mid for mid in ids if (mid in scored) == seen] for seen in [True, False]]
    assert len(set(ids)) == len(ids) >= count
    n = min(len(candidates[0]), max((count + 1) // 2, count - len(candidates[1])))
    pieces = []
    for group, k in zip(candidates, (n, count - n), strict=True):
        pieces.append([group[len(group) - 1 - i * len(group) // k] for i in range(k)])
    queries = [group[i] for i in range(count) for group in pieces if i < len(group)]
    assert len(set(queries)) == count
    return queries, n


def measure(args, index, queries):
    row = {"mode": "indexed" if index else "flat"}
    with contextlib.closing(Gateway(args, args.lake, flat=True, index=index)) as client:
        with meter(row):
            begin = CLOCK()
            cold = client.call(lookup=queries[0], maxRetries=6)
            row["totalSec"] = round(CLOCK() - begin, 6)
        row.update(fetchMs=cold["fetchMs"], renderMs=cold["renderMs"], deadlineMisses=cold["deadlineMisses"])
        keys = [result_key(cold)]
        warm_ms = []
        for mid in queries[1:]:
            current = client.call(lookup=mid)
            warm_ms.append(round(current["fetchMs"] + current["renderMs"], 5))
            keys.append(result_key(current))
        row["warmMs"] = warm_ms
        row["warmDeadlineMisses"] = client.deadline_misses - cold["deadlineMisses"]
        assert client.call(status=True)["spawns"] == 1
        return row, keys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    # Preserve the configured lake path. Out-of-fold predictions are next to
    # this directory, which may itself be a link into a retained-data store.
    for name in ("work", "lake", "models", "catalog", "reference"):
        parser.add_argument("--" + name, type=lambda s: Path(s).absolute(), required=True)
    parser.add_argument("--bin", type=lambda s: Path(s).absolute(), default=ROOT / "worker/target/release")
    parser.add_argument("--index", type=lambda s: Path(s).absolute(), help="Reuse an already prepared receipt")
    parser.add_argument("--patch", default="16.24")
    parser.add_argument("--pairs", type=int, default=3)
    parser.add_argument("--queries", type=int, default=21)
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if not __debug__ or args.pairs < 1 or args.queries < 2:
        parser.error("use assertions, positive pairs and at least two queries")
    os.umask(0o077)
    args.work.mkdir(parents=True, exist_ok=False)
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    index, prep = (args.index, None) if args.index else prepare(args)
    receipt = read(index)
    assert sha(index) == index.stem
    runs = []
    report = {
        "runs": runs, "prepare": prep, "receipt": index.stem, "matches": receipt["matches"],
        "sourceBytes": sum(source["stamp"]["len"] for source in receipt["sources"]),
        "indexBytes": index.stat().st_size + (index.parent / "locations.parquet").stat().st_size,
        "release": receipt["release"], "oofSha256": receipt["oof"],
        "cpus": sorted(os.sched_getaffinity(0)), "patch": args.patch,
        "binaries": {name: sha(folder / "rift-ml-serve")
                     for name, folder in (("current", args.bin), ("reference", args.reference))},
    }
    out = args.work / "startup.json"
    write(out, report)
    queries, n = select_games(args.lake, args.queries)
    report.update(queries=len(queries), queriesWithOOF=n, querySetSha256=fingerprint(queries))
    reference = None
    for i in range(args.pairs):
        for selected in ([None, index] if i % 2 == 0 else [index, None]):
            row, keys = measure(args, selected, queries)
            if reference is None:
                reference = keys
                report["responsesSha256"] = fingerprint(keys)
            assert keys == reference, "response bytes, typed reviews or React markup differ"
            runs.append(row)
            write(out, report)
            print(row["mode"], row["totalSec"], "s, missed deadlines", row["deadlineMisses"], flush=True)
    summary = {}
    for mode in ("flat", "indexed"):
        group = [r for r in runs if r["mode"] == mode]
        summary[mode] = {
            "coldSec": describe([r["totalSec"] for r in group]),
            "warmMs": describe([v for r in group for v in r["warmMs"]]),
            "firstAttemptSuccesses": sum(r["deadlineMisses"] == 0 for r in group),
            "coldDeadlineMisses": sum(r["deadlineMisses"] for r in group),
            "warmDeadlineMisses": sum(r["warmDeadlineMisses"] for r in group),
        }
    first, second = (median(r["totalSec"] for r in runs if r["mode"] == m) for m in ("flat", "indexed"))
    summary["coldRatio"] = round(first / second, 3)
    if prep and first > second:
        summary["startsToRecoverPreparation"] = round(prep["wallSec"] / (first - second), 2)
    report["aggregate"] = summary
    write(out, report)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
