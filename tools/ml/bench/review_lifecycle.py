"""Follow two real review updates, a rejected candidate, rollback and idle restart in two browser tabs.

Use the same inputs as review_refresh.py, its private work dir as --from-replay,
a *new* --work directory, and a production client build as --browser-dist.
"""
from __future__ import annotations

import contextlib
import shutil
import subprocess
import sys
import time

import orjson
import pyarrow.parquet as pq
from review_refresh import (
    ROOT,
    Gateway,
    Replay,
    changed_games,
    data_tree,
    generation,
    operator,
    prepare_replay,
    read,
    refresh,
    result_key,
    sha,
    write,
)


def choose_game(parent, waves, responses):
    """Use a retained game with participants who have earlier arrivals in both waves."""
    windows = []
    for wave in waves:
        players = {}
        for row in wave:
            match = orjson.loads(responses[row["matchId"]])
            for player in match["info"]["participants"]:
                players.setdefault(player["puuid"], []).append(match["info"]["gameEndTimestamp"])
        windows.append(players)
    rows = pq.read_table(parent / "matches.parquet", columns=["match_id", "has_timeline", "puuids", "creation_ms"])
    candidates = []
    for row in rows.to_pylist():
        if not row["has_timeline"]:
            continue
        overlap = [sum(t < row["creation_ms"] for pid in row["puuids"] for t in wave.get(pid, ()))
                   for wave in windows]
        if min(overlap):
            candidates.append((min(overlap), sum(overlap), row["creation_ms"], row["match_id"]))
    assert candidates, "need a cohort with an older game affected in both waves"
    return max(candidates)[-1]


def restart(config, root, platform):
    env = {**refresh.builder_env(), "COLLECT_LOBBY_RANKS": "0",
           "COLLECT_REVIEW_ROOT": str(config.review_root), "COLLECT_REVIEW_DATA_DIR": str(config.data_dir),
           "COLLECT_REVIEW_BUILDER": config.builder, "COLLECT_REVIEW_WORKERS": str(config.workers)}
    command = [sys.executable, "-B", ROOT / "tools/collect/collector.py", "--out-root", root, "--platform", platform,
               "--no-offload", "--no-static"]
    report = orjson.loads(subprocess.check_output([*command, "--review-flush"], env=env))
    status = orjson.loads(subprocess.check_output([*command, "--summary"], env=env))["review"]
    assert report["entries"] == status["entries"] and not status["pending"] and not status["problems"]
    return report


def corrupt_copy(store, current):
    # This store is private to the test. Give a new, otherwise intact manifest
    # a distinct digest so the operator can select it and the worker must reject it.
    base = store / "generations"
    folder = shutil.copytree(base / current, base / "invalid")
    manifest = read(folder / "manifest.json")
    manifest["files"]["history.parquet"] = "0" * 64
    write(folder / "manifest.json", manifest)
    bad = sha(folder / "manifest.json")
    folder.rename(base / bad)
    return bad


def main():
    args, inputs = prepare_replay(__doc__, browser=True)
    evidence = read(args.from_replay / "timings.json")
    assert evidence["archivesSha256"] == inputs.digest and evidence["arrivals"] == len(inputs.rows) >= 2
    assert evidence["binaries"]["current"]["lake"] == sha(args.bin / "rift-ml-lake")
    assert evidence["binaries"]["reference"]["serve"] == sha(args.reference / "rift-ml-serve")
    source = args.from_replay / "store/generations"
    new = next(row["generation"] for row in evidence["runs"] if row["mode"] == "incremental")
    parent = read(source / new / "manifest.json")["parent"]
    assert sha(source / parent / "manifest.json") == parent
    assert read(source / parent / "manifest.json")["partitions"] == ["self"]
    store = args.work / "store"
    previous = shutil.copytree(source / parent, store / "generations" / parent)
    write(store / "head.json", {"version": 1, "generation": parent})
    data = data_tree(args.work, inputs, args.ddragon)
    config = refresh.RefreshConfig(store, data, str(args.bin / "rift-ml-lake"), workers=args.workers, batch_size=128)
    collector = args.work / "collector"
    split = len(inputs.rows) // 2
    first, second = inputs.rows[:split], inputs.rows[split:]
    mid = choose_game(previous, (first, second), inputs.responses)
    last = second[-1]["matchId"]
    full = args.from_replay / "run-0/flat"
    with contextlib.closing(Gateway(args, full, flat=True, browser_dist=args.browser_dist)) as stock:
        expected = [result_key(stock.call(lookup=game)) for game in (mid, last)]
        # A browser hashes the complete visible text and SVG points. The
        # static client hashes component markup. Compare like renderers.
        browser_reference = result_key(stock.call(tab="navigate", lookup=last, generation=None))
        assert browser_reference[:2] == expected[1][:2]
    # Only the private alias will move. The retained catalog is read-only.
    alias = args.work / "catalog"
    alias.symlink_to(args.catalog, target_is_directory=True)
    args.catalog = alias
    with contextlib.closing(Gateway(args, store, browser_dist=args.browser_dist)) as live:
        initial = live.call(lookup=mid, generation=parent)
        start = live.call(tab="open", lookup=mid, generation=parent)
        assert start["wire"] == initial["wire"] and start["spawns"] == 1
        assert live.call(tab="open", incoming=True, lookup=last, generation=parent, missing=True)["missing"]
        print("Browser opened on earlier game and pending arrival", flush=True)
        live.call(tab="traffic")
        with contextlib.closing(Replay(collector, inputs, config, False)) as replay:
            live.call(tab="arm", both=True)
            begin = time.time()
            replay.collect_rows(first)
            report = replay.engine.flush_review(timeout=300)
            assert report["entries"] == {"published": len(first)}
            middle = generation(store)
            assert middle != parent and report["last"]["generation"] == middle
            rendered = live.call(tab="rendered", both=True, generation=middle, missing=True)
            assert rendered["incoming"]["missing"]
            a = rendered["earlier"]
            first_sec = a["frameMs"] / 1000 - begin
            assert mid in changed_games(store, middle) and a["wire"] != start["wire"]
            print("First update displayed", flush=True)
            live.call(tab="arm", both=True)
            begin = time.time()
            replay.collect_rows(second)
            replay.engine.save(force=True)
            assert replay.audit() == evidence["runs"][0]["collectorDigests"]
            # Close without the stream terminator. The checkpoint must survive,
            # and no partial generation may become selectable.
            assert replay.engine.review.build.open
        assert generation(store) == generation(store, "active") == middle
        recovered = restart(config, collector, first[0]["platform"])
        assert recovered["entries"] == {"published": len(inputs.rows)}
        assert recovered["last"]["entries"] == len(second) and recovered["last"]["mode"] == "data"
        final = generation(store)
        rendered = live.call(tab="rendered", both=True, generation=final)
        b, arrived = rendered["earlier"], rendered["incoming"]
        assert result_key(arrived) == browser_reference
        second_sec = b["frameMs"] / 1000 - begin
        assert mid in changed_games(store, final) and b["wire"] == expected[0][0]
        assert len({start["curve"], a["curve"], b["curve"]}) == 3
        folder = store / "generations" / final
        assert read(folder / "manifest.json")["partitions"] == [parent, middle, "self"]
        for name in ("matches.parquet", "history.parquet"):
            assert sha(folder / name) == sha(full / name)
        assert [result_key(live.call(lookup=game, generation=final)) for game in (mid, last)] == expected
        print("Recovered stream and matched full rebuild", flush=True)
        bad = corrupt_copy(store, final)
        assert operator(store, "pin", bad) == bad
        assert live.call(tab="rejected", count=1)["spawns"] == 1
        assert generation(store, "active") == final
        assert result_key(live.call(lookup=mid, generation=final)) == expected[0]
        assert operator(store, "follow") == final

        failures = 0

        def switch(command, target, known, spawns, unavailable=False):
            nonlocal failures
            live.call(tab="arm", both=True, retry=unavailable)
            if unavailable:
                # The worker is asleep. On the first refresh the gateway must
                # fail closed. Both open tabs must keep the previous curve and
                # recover without navigation when the same catalog returns.
                moved = alias.rename(args.work / "paused-catalog")
                try:
                    assert operator(store, "pin", target) == target
                    outage = live.call(tab="outage")
                    failures = outage["unavailable"]
                    assert failures >= 1 and outage["spawns"] == 1
                    assert generation(store, "active") == final
                finally:
                    moved.rename(alias)
            else:
                assert operator(store, command, *([target] if command == "pin" else [])) == target
            rendered = live.call(tab="rendered", both=True, generation=target, missing=target == middle)
            page, incoming = rendered["earlier"], rendered["incoming"]
            assert incoming["missing"] if target == middle else incoming["wire"] == expected[1][0]
            assert page["spawns"] == spawns and page["curve"] == known["curve"] and page["wire"] == known["wire"]
            assert generation(store, "active") == target

        switch("rollback", middle, a, 1)
        switch("follow", final, b, 1)
        traffic = live.call(tab="stopTraffic")["counts"]
        assert set(traffic) == {parent, middle, final}
        print("Rejected corrupt data and followed rollback with concurrent traffic", flush=True)
        assert live.call(tab="idle")["spawns"] == 1
        switch("pin", middle, a, 2, unavailable=True)
        switch("follow", final, b, 2)

    # Repeat the corrupt pin with no live worker or in-memory fallback.
    # The gateway must validate the on-disk receipt's generation again and
    # serve it without overwriting the operator's pin or the rollback target.
    receipt = read(store / "active.json")
    assert receipt["generation"] == final and receipt["previous"] == middle
    assert operator(store, "pin", bad) == bad
    try:
        with contextlib.closing(Gateway(args, store, browser_dist=args.browser_dist)) as cold:
            answer = cold.call(tab="navigate", lookup=last, generation=final)
            assert result_key(answer) == browser_reference
            assert cold.call(status=True) == {"generation": final, "spawns": 2}
            assert read(store / "active.json") == receipt
            assert operator(store, "status") == bad
    finally:
        assert operator(store, "follow") == final
    result = {
        "archivesSha256": inputs.digest, "arrivals": len(inputs.rows), "waves": [len(first), len(second)],
        "firstWaveToBrowserSec": round(first_sec, 4), "secondWaveWithRestartToBrowserSec": round(second_sec, 4),
        "incomingWaveWithRestartToBrowserSec": round(arrived["frameMs"] / 1000 - begin, 4),
        "earlierGameDistinctCurves": 3, "verifiedBrowserResponses": 15, "stockBrowserResponses": 1,
        "withdrawnOnRollback": True,
        "concurrentReviewsByGeneration": [traffic[g] for g in (parent, middle, final)],
        "deadlineMissesOutsideBrowser": stock.deadline_misses + live.deadline_misses,
        "warmWorkerSpawns": 1, "afterIdleWorkerSpawns": 2, "corruptionRejected": True,
        "coldFallbackSpawns": 2, "coldFallbackDeadlineMisses": cold.deadline_misses,
        "coldFallbackMatched": True, "preservedPinAndReceipt": True,
        "failedIdleRequestsObserved": failures, "recoveredAfterStartupCooldown": True,
        "olderAndLastEqualToFlat": True, "rollbackAndResume": True, "resumedFromOutbox": len(second),
        "binaries": {name: sha(args.bin / f"rift-ml-{name}") for name in ("lake", "serve")},
    }
    write(args.work / "lifecycle.json", result)
    print(orjson.dumps(result, option=orjson.OPT_INDENT_2).decode())


if __name__ == "__main__":
    main()
