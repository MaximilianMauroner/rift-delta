"""Compare two incremental workers on identical data after actual idle shutdown.

Use the first two-partition update from a paired browser replay. The first and
last arrivals are checked against the exact reviews from that full rebuild.
Only the idle timer is shortened. Client requests retain the six-second limit.
"""
from __future__ import annotations

import argparse
import contextlib
import os
import re
import shutil
from pathlib import Path

import orjson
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


def snapshot(args):
    replay = read(args.from_replay / "timings.json")
    assert "releaseBinding" in replay, "run the paired replay through its parity audit first"
    assert replay["render"] == "chromium" and replay["arrivals"] > 1
    update = next(row for row in replay["runs"] if row["mode"] == "incremental")
    current = update["generation"]
    store = args.work / "store"
    # Do not publish, pin or activate anything in the source experiment.
    for generation in (replay["parent"], current):
        assert re.fullmatch("[a-f0-9]{64}", generation)
        path = Path("generations") / generation
        shutil.copytree(args.from_replay / "store" / path, store / path, symlinks=True)
        assert sha(store / path / "manifest.json") == generation
    write(store / "head.json", {"version": 1, "generation": current})
    folder = store / "generations" / current
    manifest = read(folder / "manifest.json")
    assert manifest["partitions"] == [replay["parent"], "self"]
    ids = set(pq.read_table(folder / "frames.parquet", columns=["match_id"], use_threads=False).column(0).to_pylist())
    assert len(ids) == replay["arrivals"]
    arrivals = []
    for path in args.samples.glob("*.jsonl"):
        with path.open("rb") as stream:
            for line in stream:
                row = orjson.loads(line)
                if row.get("kind") == "archive" and row["matchId"] in ids:
                    arrivals.append((row["archivedAt"], row["gameCreation"], row["matchId"]))
    assert len(arrivals) == len(ids) == len({row[2] for row in arrivals})
    queries = {"probe": max(arrivals)[2], "other": min(arrivals)[2]}
    assert queries["probe"] == manifest["probes"]["new"]
    assert queries["other"] not in manifest["probes"].values()
    return replay, store, current, queries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("work", "from-replay", "samples", "models", "catalog", "previous", "browser-dist"):
        parser.add_argument("--" + name, type=lambda s: Path(s).resolve(), required=True)
    parser.add_argument("--bin", type=lambda s: Path(s).resolve(), default=ROOT / "worker/target/release")
    parser.add_argument("--pairs", type=int, default=3)
    if not __debug__:
        parser.error("run with assertions enabled")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if args.pairs < 1:
        parser.error("need at least one pair")
    os.umask(0o077)
    args.work.mkdir(parents=True, exist_ok=False)
    replay, store, current, queries = snapshot(args)
    args.patch = replay["patch"]
    workers = {"previous": args.previous, "current": args.bin}
    out = args.work / "idle.json"
    report = {
        "generation": current, "releaseBinding": replay["releaseBinding"],
        "matches": replay["priorMatches"] + replay["arrivals"], "pairs": args.pairs,
        "cpus": sorted(os.sched_getaffinity(0)), "idleTimeoutMs": 5000,
        "binaries": {name: sha(folder / "rift-ml-serve") for name, folder in workers.items()},
        "timedResponsesSha256": replay["timedResponsesSha256"], "runs": [],
    }
    for i in range(args.pairs):
        order = ("previous", "current") if i % 2 == 0 else ("current", "previous")
        for mode in order:
            config = argparse.Namespace(**{**vars(args), "bin": workers[mode]})
            with contextlib.closing(Gateway(config, store, browser_dist=args.browser_dist)) as client:
                client.call(lookup=queries["probe"], generation=current)
                assert read(store / "active.json")["binding"] == report["releaseBinding"]
                result = {"mode": mode, "setupDeadlineMisses": client.deadline_misses}
                keys = {}
                for n, name in enumerate(queries if i % 2 == 0 else reversed(queries), 1):
                    stopped = client.call(tab="idle")
                    assert stopped == {"state": "STOPPED", "spawns": n, "rejections": 0}, stopped
                    row = {}
                    with meter(row):
                        start = CLOCK()
                        answer = client.call(tab="navigate", lookup=queries[name], generation=current,
                                             incoming=name == "probe")
                        row["totalSec"] = round(CLOCK() - start, 6)
                    row.update({field: answer[field] for field in ("fetchMs", "renderMs", "deadlineMisses")})
                    assert client.call(status=True) == {"generation": current, "spawns": n + 1}
                    keys[name] = result_key(answer)
                    result[name] = row
                    print(mode, name, row["totalSec"], "s, retries", row["deadlineMisses"], flush=True)
                assert fingerprint([keys["probe"], keys["other"]]) == report["timedResponsesSha256"]
                report["runs"].append(result)
                write(out, report)
    summary = {}
    for mode in workers:
        rows = [row for row in report["runs"] if row["mode"] == mode]
        summary[mode] = {}
        for name in queries:
            group = [r[name] for r in rows]
            summary[mode][name] = {
                "coldSec": describe(r["totalSec"] for r in group),
                "deadlineMisses": sum(r["deadlineMisses"] for r in group),
                "firstAttemptSuccesses": sum(r["deadlineMisses"] == 0 for r in group),
            }
    report["aggregate"] = summary
    write(out, report)
    print(summary)


if __name__ == "__main__":
    main()
