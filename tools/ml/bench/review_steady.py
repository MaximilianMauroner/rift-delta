"""Replay consecutive retained batches on one worker, through an automatic merge.

The timer covers collection through client rendering for each batch, including
the merge when it occurs. Provider waits advance a virtual clock. A separate
full rebuild verifies every final row and the final versions of past answers.
"""
from __future__ import annotations

import argparse
import contextlib
import os
from pathlib import Path

import orjson
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from review_refresh import (
    CLOCK,
    ROOT,
    Gateway,
    Partition,
    Replay,
    data_tree,
    describe,
    fingerprint,
    fixture,
    generation,
    meter,
    read,
    refresh,
    result_key,
    run_builder,
    sha,
    write,
)


def verify_tables(full, store, current, batches):
    """Compare even a merged file in its actual order, retaining only the new rows in memory."""
    root = store / "generations"
    manifest = read(root / current / "manifest.json")
    parts = [root / name for name in manifest["partitions"][:-1]] + [root / current]
    for path in ("matches.parquet", "history.parquet"):
        assert sha(full / path) == sha(parts[-1] / path)
    added = pa.array([r["matchId"] for batch in batches for r in batch])
    wave = pa.array([i for i, batch in enumerate(batches, 1) for _ in batch])
    counts = {}
    for path in ("frames.parquet", "events.parquet"):
        reference = pq.ParquetFile(full / path)
        targets = [Partition(part / path, reference.schema_arrow) for part in parts]
        chunks = [[] for _ in batches]
        for i in range(reference.num_row_groups):
            rows = reference.read_row_group(i, use_threads=False)
            ids = pc.take(wave, pc.index_in(rows["match_id"], value_set=added))
            targets[0].consume(rows.filter(pc.is_null(ids)))
            for number in pc.unique(ids).drop_null().to_pylist():
                chunks[number - 1].append(rows.filter(pc.equal(ids, number)))
        # A merge preserves complete row groups in arrival-batch order. The
        # oldest partition therefore contains all batches through the last merge.
        through = len(batches) + 1 - len(parts)
        for number, pieces in enumerate(chunks, 1):
            for rows in pieces:
                targets[max(0, number - through)].consume(rows)
        counts[path] = sum(target.finish() for target in targets)
        assert counts[path] == reference.metadata.num_rows
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("work", "archives", "samples", "ddragon", "models", "catalog", "reference"):
        parser.add_argument("--" + name, type=lambda s: Path(s).resolve(), required=True)
    parser.add_argument("--bin", type=lambda s: Path(s).resolve(), default=ROOT / "worker/target/release")
    parser.add_argument("--patch", default="16.24")
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--arrivals", type=int, default=10, choices=range(1, 129), metavar="1..128")
    parser.add_argument("--batches", type=int, default=65)
    parser.add_argument("--max-partitions", type=int, default=64, choices=range(1, 65), metavar="1..64")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if not __debug__ or args.workers < 1 or args.batches < 1:
        parser.error("use assertions and positive worker and batch counts")
    os.umask(0o077)
    args.work.mkdir(parents=True, exist_ok=False)
    for key in list(os.environ):
        if key.startswith("COLLECT_") or key in ("RIOT_API_KEY", "DISCORD_ALERT_CONFIG"):
            del os.environ[key]
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    inputs = fixture(args.archives, args.samples, args.arrivals * args.batches)
    rows = inputs.rows
    batches = [rows[i:i + args.arrivals] for i in range(0, len(rows), args.arrivals)]
    store, full = args.work / "store", args.work / "flat"
    data = data_tree(args.work, inputs, args.ddragon)
    start = CLOCK()
    current = run_builder(args, data, store)["generation"]
    report = {
        "bootstrapSec": round(CLOCK() - start, 6), "archivesSha256": inputs.digest, "priorMatches": len(inputs.older),
        "arrivalsPerBatch": args.arrivals, "maxPartitions": args.max_partitions, "patch": args.patch,
        "cpus": sorted(os.sched_getaffinity(0)), "workers": args.workers, "runs": [],
        "binaries": {name: {program: sha(path / f"rift-ml-{program}") for program in ("lake", "serve")}
                     for name, path in (("current", args.bin), ("reference", args.reference))},
    }
    config = refresh.RefreshConfig(store, data, str(args.bin / "rift-ml-lake"), workers=args.workers,
                                   batch_size=args.arrivals, max_partitions=args.max_partitions)
    initial = read(store / "generations" / current / "manifest.json")
    assert initial["counts"]["matches"] == len(inputs.older)
    answers = {}
    out = args.work / "steady.json"
    with contextlib.closing(Replay(args.work / "collector", inputs, config, False)) as replay, \
            contextlib.closing(Gateway(args, store)) as live:
        live.call(lookup=initial["probes"]["new"], generation=current)
        report["warmupDeadlineMisses"] = live.deadline_misses
        for i, batch in enumerate(batches, 1):
            row = {"batch": i}
            assert live.call(subscribe=current, timeoutMs=300_000)["subscribed"]
            lookup = batch[-1]["matchId"]
            with meter(row):
                begin = CLOCK()
                replay.collect_rows(batch)
                state = replay.engine.flush_review(timeout=300)
                new = state["last"]["generation"]
                assert live.call(notification=True)["next"] == new
                result = live.call(lookup=lookup, generation=new)
                row["totalSec"] = round(CLOCK() - begin, 6)
            assert state["entries"] == {"published": i * args.arrivals}
            assert state["last"]["result"]["eligibleArchives"] == args.arrivals
            assert generation(store, "active") == new != current
            folder = store / "generations" / new
            manifest = read(folder / "manifest.json")
            assert manifest["counts"]["matches"] == len(inputs.older) + i * args.arrivals
            assert manifest["parent"] == current and len(manifest["partitions"]) == 1 + i % args.max_partitions
            assert live.call(status=True)["spawns"] == 1
            answers[lookup] = result_key(result)
            row.update(partitions=len(manifest["partitions"]), streamed=state["last"]["streamed"],
                       addedBytes=sum(p.stat().st_size for p in folder.iterdir()), deadlineMisses=result["deadlineMisses"],
                       validationMs=read(store / "active.json")["validationMs"])
            report["runs"].append(row)
            write(out, report)
            print(i, "partitions", row["partitions"], "seconds", row["totalSec"], flush=True)
            current = new
        assert replay.engine.archived_this_run == len(rows) and len(replay.requested) == 2 * len(rows)
        assert replay.engine.requests_total() == len(replay.requested)
        report["collectorDigests"] = replay.audit()
        report["virtualLimiterSec"] = replay.waited
        # This is outside the timings. Re-read all earlier answers on the final
        # worker. Later arrivals are allowed to revise an earlier prediction.
        final = {mid: result_key(live.call(lookup=mid, generation=current)) for mid in answers}
        assert live.call(status=True)["spawns"] == 1
        report["workerSpawns"] = 1
        report["revised"] = sum(key != final[mid] for mid, key in answers.items())
        report["recheckDeadlineMisses"] = live.deadline_misses - report["warmupDeadlineMisses"] - sum(
            r["deadlineMisses"] for r in report["runs"])
    report["counts"] = run_builder(args, data, full, flat=True)
    assert report["counts"] == manifest["counts"]
    report["tables"] = verify_tables(full, store, current, batches)
    with contextlib.closing(Gateway(args, full, flat=True)) as stock:
        for mid, key in final.items():
            assert key == result_key(stock.call(lookup=mid))
        report["stockDeadlineMisses"] = stock.deadline_misses
    report["equalWireTypedAndReact"] = len(final)
    report["responsesSha256"] = fingerprint(list(final.values()))
    runs = report["runs"]
    report["aggregate"] = {
        "batchSec": describe([r["totalSec"] for r in runs]),
        "totalSec": round(sum(r["totalSec"] for r in runs), 6),
        "cpuSec": round(sum(r["cpuSec"] for r in runs), 3),
        "peakTreeRssBytes": max(r["peakTreeRssBytes"] for r in runs),
        "addedBytes": sum(r["addedBytes"] for r in runs),
        "mergeSec": [r["totalSec"] for r in runs if r["partitions"] == 1],
        "deadlineMisses": sum(r["deadlineMisses"] for r in runs),
    }
    write(out, report)
    print(orjson.dumps(report["aggregate"], option=orjson.OPT_INDENT_2).decode())


if __name__ == "__main__":
    main()
