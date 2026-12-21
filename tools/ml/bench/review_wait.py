"""Verify an open tab receives the first game during a real, local HTTP 429 wait.

Use the two last arrivals from the small transfer fixture. No outbound traffic.
An independent full rebuild checks each intermediate answer after timing.
"""
from __future__ import annotations

import contextlib
import time
from concurrent.futures import ThreadPoolExecutor

from review_refresh import (
    CLOCK,
    Gateway,
    Replay,
    data_tree,
    fingerprint,
    generation,
    prepare_replay,
    read,
    refresh,
    result_key,
    run_builder,
    sha,
    write,
)
from review_steady import verify_tables

RETRY_AFTER = 20
MAX_AGE = 2


def main():
    args, inputs = prepare_replay(__doc__)
    if not args.browser_dist or len(inputs.rows) != 2 or args.resume:
        raise SystemExit("use --browser-dist and --arrivals 2 with a fresh work directory")
    store = args.work / "store"
    data = data_tree(args.work, inputs, args.ddragon)
    parent = run_builder(args, data, store)["generation"]
    config = refresh.RefreshConfig(store, data, str(args.bin / "rift-ml-lake"), workers=args.workers,
                                   batch_size=100, batch_max_age_sec=MAX_AGE)
    first, last = (row["matchId"] for row in inputs.rows)
    attempts = []
    with contextlib.closing(Replay(args.work / "collector", inputs, config, True)) as replay, \
            contextlib.closing(Gateway(args, store, browser_dist=args.browser_dist)) as live:
        engine = replay.engine
        # Exercise the shared limit path too, including its file lock.
        host = engine.config.routing_host
        engine.client.shared[host] = args.work / "pace.json"
        probe = read(store / "generations" / parent / "manifest.json")["probes"]["new"]
        live.call(lookup=probe, generation=parent)
        for i, mid in enumerate((first, last)):
            assert live.call(tab="open", incoming=bool(i), lookup=mid, generation=parent, missing=True)["missing"]
        live.call(tab="arm", both=True)

        def transport(url, headers):
            if url == replay.base + last:
                attempts.append(CLOCK())
                if len(attempts) == 1:
                    return 429, {"retry-after": str(RETRY_AFTER)}, b"{}"
            return replay.transport(url, headers)

        def observe():
            # Do not let browser inspection delay the collector's next request.
            while CLOCK() - begin < RETRY_AFTER + 5:
                middle = generation(store, "active")
                if middle != parent:
                    response = live.call(tab="rendered", both=True, generation=middle, missing=True)
                    assert response["incoming"]["missing"]
                    live.call(tab="arm", both=True)
                    return middle, response["earlier"], CLOCK()
                time.sleep(0.02)
            raise TimeoutError("the completed game did not reach the client during the quota wait")

        engine.client.transport = transport
        with ThreadPoolExecutor(max_workers=1) as pool:
            begin = CLOCK()
            future = pool.submit(observe)
            replay.collect_rows(inputs.rows)
            middle, displayed, visible = future.result()
        assert len(attempts) == 2 and attempts[0] < visible < attempts[1]
        assert attempts[1] - attempts[0] >= RETRY_AFTER + 0.25
        assert generation(store) == middle
        checkpoint = read(engine.archive.state_path)
        assert [r["matchId"] for r in checkpoint["pending"]] == [last]
        assert checkpoint["requestsByHost"] == {host: 3}
        assert checkpoint["rateLimitedByHost"] == {host: 1}
        assert checkpoint["matchesArchived"] == len(replay.older) + 1
        summary = engine.flush_review()
        assert summary["entries"] == {"published": 2} and not summary["problems"]
        assert engine.requests_total() == 5 and len(replay.requested) == 4
        final = generation(store)
        assert len({parent, middle, final}) == 3
        latest = live.call(tab="rendered", both=True, generation=final)
        elapsed = CLOCK() - begin
        assert latest["incoming"]["spawns"] == 1
        collector = replay.audit()
        answers = [result_key(live.call(lookup=mid, generation=final)) for mid in (first, last)]
        misses = live.deadline_misses

    before = data_tree(args.work / "intermediate", inputs, args.ddragon)
    rel = "derived/soloq/mirror/" + inputs.rows[0]["platform"] + "/matches/" + first + ".json.gz"
    (before / rel).symlink_to(data / rel)
    comparisons = []
    batches = [[row] for row in inputs.rows]
    for i, (source, current, expected) in enumerate((
        (before, middle, [displayed]), (data, final, [latest["earlier"], latest["incoming"]]),
    ), 1):
        flat = args.work / f"flat-{i}"
        counts = run_builder(args, source, flat, flat=True)
        assert counts["matches"] == len(inputs.older) + i
        tables = verify_tables(flat, store, current, batches[:i])
        assert all(tables[name + ".parquet"] == counts[name] for name in ("frames", "events"))
        with contextlib.closing(Gateway(args, flat, flat=True)) as stock:
            for j, page in enumerate(expected):
                key = result_key(stock.call(lookup=(first, last)[j]))
                assert key[:2] == (page["wire"], page["typed"])
                if i == 2:
                    assert key == answers[j]
                comparisons.append(key)
            misses += stock.deadline_misses
    result = {
        "archivesSha256": inputs.digest, "collectorDigests": collector, "priorMatches": len(inputs.older),
        "batchSize": config.batch_size, "maxAgeSec": MAX_AGE, "retryAfterSec": RETRY_AFTER,
        "retryDelaySec": round(attempts[1] - attempts[0], 5), "requests": 5, "limited": 1,
        "firstVisibleSec": round(visible - begin, 5), "limitedAtSec": round(attempts[0] - begin, 5),
        "secondVisibleSec": round(elapsed, 5), "workerSpawns": 1, "deadlineMissesOutsideBrowser": misses,
        "pendingAtCheckpoint": 1, "browserAnswersMatched": len(comparisons),
        "responsesSha256": fingerprint(comparisons), "generations": [parent, middle, final],
        "binaries": {name: {program: sha(path / f"rift-ml-{program}") for program in ("lake", "serve")}
                     for name, path in (("current", args.bin), ("reference", args.reference))},
    }
    write(args.work / "wait.json", result)
    print(result)


if __name__ == "__main__":
    main()
