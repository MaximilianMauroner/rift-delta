"""Check a rank-only refresh and subsequent arrivals against actual pregame ranks.

The large two-region replay predates the rank logs. This smaller offline check
selects games that had at least one earlier rank in the frozen v0.3 lake.
Compare all players, including the ones with no pregame rank.
"""
from __future__ import annotations

import argparse
import contextlib
import os
import shutil
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from review_refresh import (
    ROOT,
    Gateway,
    Replay,
    changed_games,
    data_tree,
    fingerprint,
    fixture,
    generation,
    rank_evidence,
    read,
    refresh,
    result_key,
    reviews,
    run_builder,
    sha,
    tables,
    write,
)
from review_steady import verify_tables


def ranks(lake, games):
    """Keep the original slot, identity, timestamp, presence flag and rating."""
    names = ["match_id", "player_slot", "puuid", "rank_as_of_ms", "pregame_rank_observed", "pregame_rank_mmr"]
    selected = pa.array(list(games))
    result = {}
    for batch in pq.ParquetFile(lake / "history.parquet").iter_batches(columns=names, use_threads=False):
        chosen = batch.filter(pc.is_in(batch.column(0), value_set=selected))
        for mid, index, player, at, observed, mmr in zip(*(col.to_pylist() for col in chosen.columns), strict=True):
            assert (mid, index) not in result and 0 <= index < 10
            assert observed == (at is not None) == (mmr is not None)
            assert at is None or at < games[mid]
            result[mid, index] = player, at, mmr
    assert len(result) == len(games) * 10
    return result


def select(args):
    source = args.data_dir / "derived/soloq/tower-copy/riot-archive-na1"
    paths = {p.name.split(".")[0]: p for p in source.glob("NA1_*.json.gz")}
    games = {}
    names = ["match_id", "creation_ms", "has_timeline"]
    for batch in pq.ParquetFile(args.lake / "matches.parquet").iter_batches(columns=names, use_threads=False):
        for mid, at, timeline in zip(*(col.to_pylist() for col in batch.columns), strict=True):
            if timeline and mid in paths and at < 1797033600000:
                games[mid] = at
    reference = ranks(args.lake, games)
    chosen = {mid for (mid, _), (_, at, _) in reference.items() if at is not None}
    assert len(chosen) == 1890, "expected the eligible Dec 10–11 NA1 games with observed pregame ranks"
    root = args.data_dir / "raw/riot-archive-na1"
    archives, samples = args.work / "archives", args.work / "samples"
    archives.mkdir()
    samples.mkdir()
    for mid in sorted(chosen):
        (archives / paths[mid].name).symlink_to(paths[mid])
    logs = []
    for day in (10, 11):
        name = f"samples-NA1-202612{day}.jsonl"
        (samples / name).symlink_to(root / "samples" / name)
        logs.append(root / "lobby-ranks" / f"lobby-ranks-NA1-202612{day}.jsonl")
    expected = {key: value for key, value in reference.items() if key[0] in chosen}
    return fixture(archives, samples, 10), {mid: games[mid] for mid in chosen}, expected, logs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("work", "lake", "data-dir", "models", "catalog", "reference"):
        parser.add_argument("--" + key, type=lambda s: Path(s).resolve(), required=True)
    parser.add_argument("--bin", type=lambda s: Path(s).resolve(), default=ROOT / "worker/target/release")
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--patch", default="16.24")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if not __debug__ or args.workers < 1:
        parser.error("use assertions and a positive worker count")
    os.umask(0o077)
    args.work.mkdir(parents=True, exist_ok=False)
    for key in list(os.environ):
        if key.startswith("COLLECT_") or key in ("RIOT_API_KEY", "DISCORD_ALERT_CONFIG", "RIFT_ML_MAX_CREATION_MS"):
            del os.environ[key]
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    inputs, games, expected, logs = select(args)
    data = data_tree(args.work, inputs, args.data_dir / "raw/ddragon")
    store, staging = args.work / "store", args.work / "collector"
    lobby = staging / "lobby-ranks"
    lobby.mkdir(parents=True)
    shutil.copyfile(logs[0], lobby / logs[0].name)
    refresh.snapshot_ranks(staging, data, "NA1")
    before = run_builder(args, data, store)["generation"]
    folders = store / "generations"
    previous = {mid: games[mid] for mid in inputs.older}
    old = ranks(folders / before, previous)
    cfg = refresh.RefreshConfig(store, data, str(args.bin / "rift-ml-lake"), workers=args.workers,
                                batch_size=len(inputs.rows))
    with contextlib.closing(Replay(staging, inputs, cfg, False)) as replay:
        # No new archive, just the next closed daily log. Exercise the
        # collector's offline checkpoint and then retry it without any edit.
        shutil.copyfile(logs[1], lobby / logs[1].name)
        def reconcile():
            summary = replay.engine.flush_review(timeout=300, reconcile=True)
            assert not summary["problems"] and summary["last"]["status"] == "published"
            return generation(store)

        middle = reconcile()
        assert before != middle == reconcile()
        revised = ranks(folders / middle, previous)
        assert revised == {k: v for k, v in expected.items() if k[0] in previous}
        changes = [k for k in old if old[k] != revised[k]]
        changed = changed_games(store, middle)
        assert changed and {k[0] for k in changes} == set(changed)
        full = args.work / "rank-only"
        initial = run_builder(args, data, full, flat=True)
        checked = tables(full, store, middle, [])
        assert all(group["added"] == 0 for group in checked.values())
        probe = changed[0]
        with contextlib.closing(Gateway(args, full, flat=True)) as stock:
            answer = result_key(stock.call(lookup=probe))
        with contextlib.closing(Gateway(args, store)) as live:
            assert result_key(live.call(lookup=probe, generation=middle)) == answer
        replay.collect()
        published = replay.engine.flush_review(timeout=300)
        assert published["entries"] == {"published": len(inputs.rows)} and not published["problems"]
        collector = replay.audit()
    final = generation(store)
    assert final != middle and ranks(folders / final, games) == expected
    inputs.ranks = {Path("raw/review-NA1/lobby-ranks") / p.name: p for p in logs}
    history = rank_evidence(inputs)
    for current in (middle, final):
        deps = read(folders / current / "manifest.json")["dependencies"]
        assert deps["ranks"] == history["sha256"]
        assert all(f["earliest_ms"] < max(previous.values()) for f in deps["rank_files"].values())
    full = args.work / "final"
    counts = run_builder(args, data, full, flat=True)
    verified = verify_tables(full, store, final, [[], inputs.rows])
    comparison = reviews(args, full, store, final, [row["matchId"] for row in inputs.rows])
    result = {
        "archivesSha256": inputs.digest, "collectorDigests": collector, "rankHistory": history,
        "rankOnly": {"counts": initial, "tables": checked, "changedPlayers": len(changes),
                     "changedGames": len(changed), "unchangedRetry": True,
                     "receiptSha256": fingerprint(answer), "deadlineMisses": stock.deadline_misses + live.deadline_misses},
        "observedRanks": sum(at is not None for _, at, _ in expected.values()),
        "equalRetainedPlayerRows": len(expected), "generations": [before, middle, final],
        "counts": counts, "tables": verified, "reviews": comparison,
        "binaries": {name: {program: sha(path / f"rift-ml-{program}") for program in ("lake", "serve")}
                     for name, path in (("current", args.bin), ("reference", args.reference))},
    }
    write(args.work / "ranks.json", result)
    print(result)


if __name__ == "__main__":
    main()
