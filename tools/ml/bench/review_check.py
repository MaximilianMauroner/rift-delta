"""Recompute the published timing summaries and check the recorded parity evidence.

With no path, also verify the model ledger references. Pass a standalone
timings.json, startup.json, idle.json, steady.json, regions.json, ranks.json, wait.json
or lifecycle.json to check a new run. Repeating the parity tests needs the private retained fixtures
and binaries described in pipeline-refresh.md.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
from pathlib import Path
from statistics import median

DEFAULT = Path(__file__).resolve().parents[3] / "docs/soloq/pipeline-refresh-timings.json"


def describe(values):
    rows = sorted(values)
    assert rows and all(math.isfinite(v) and v >= 0 for v in rows)
    return {"n": len(rows), "p50": round(median(rows), 4), "p95": round(rows[(len(rows) * 95 - 1) // 100], 4)}


def digest(value):
    assert re.fullmatch("[0-9a-f]{64}", value)


def check_reviews(data):
    reviews = data["reviews"]
    if "responsesSha256" in reviews:
        digest(reviews["responsesSha256"])
    assert reviews["workerSpawns"] == 1 and reviews["rollbackAndResume"]
    assert 0 < reviews["incoming"] <= reviews["equalWireTypedAndReact"]
    assert 0 <= reviews["olderRevised"] <= reviews["olderChecked"] <= reviews["historiesChanged"]
    assert reviews["equalWireTypedAndReact"] == reviews["incoming"] + reviews["olderChecked"]
    assert reviews["renderMs"]["n"] == reviews["httpMs"]["n"] == reviews["equalWireTypedAndReact"]
    for field in ("stockDeadlineMisses", "incrementalDeadlineMisses"):
        assert reviews[field] >= 0
    for field in ("renderMs", "httpMs"):
        assert 0 < reviews[field]["p50"] <= reviews[field]["p95"]


def check_replay(data):
    for field in ("archivesSha256", "inputsSha256", "releaseBinding", "timedResponsesSha256", "parent"):
        digest(data[field])
    check_reviews(data)
    assert data["reviews"]["incoming"] == data["arrivals"] == sum(data["regimes"].values())
    for table in ("frames", "events"):
        assert sum(data["tables"][table].values()) == data["mergedTables"][table + ".parquet"]
    rows, summary = data["runs"], data["aggregate"]
    for point in data.get("resumedAfterTrials", []):
        assert 0 < point <= len(rows)
    assert data["bootstrapSec"] > 0
    requests = 2 * data["arrivals"]
    if discovery := data.get("discovery"):
        assert data["arrivals"] == discovery["reconstructedIds"] == 1 and discovery["ladderEntries"] > 0
        assert discovery["platformRequests"] == 1 and discovery["routingRequests"] == 3
        digest(discovery["rankPollSha256"])
        requests += 2
    if history := data.get("rankHistory"):
        digest(history["sha256"])
        assert history["bytes"] > 0 and history["files"] > 0
        assert 0 <= data["rankLogsTooLate"] <= history["files"]
    assert data["priorMatches"] >= data["reviews"]["historiesChanged"]
    assert data["historicalDiscoveryToArchiveSec"]["n"] == data["arrivals"]
    assert data["historicalFirstToLastArchiveSec"] >= 0
    flat = rows[0]
    assert flat["mode"] == "flat" and not flat["realPacing"]
    extension = next(r for r in rows if r["mode"] == "incremental")
    for programs in data["binaries"].values():
        for program in ("lake", "serve"):
            digest(programs[program])
    for value in flat["collectorDigests"].values():
        digest(value)
    if "pairs" in data:
        assert sum(data["priorRegions"].values()) == data["priorMatches"]
        assert data["pairs"] == summary["virtual"]["flatSec"]["n"]
        assert data["cold"] == ("cold" in summary) and data["paced"] == ("elapsed" in summary)
        planned = []
        for i in range(data["pairs"]):
            planned.extend((mode, False) for mode in (("flat", "incremental") if i % 2 == 0 else ("incremental", "flat")))
            if data["cold"]:
                planned.append(("cold", False))
        planned.extend([("merge", False), ("compact", False)])
        for i in range(data.get("elapsedPairs", int(data["paced"]))):
            planned.extend((mode, True) for mode in (("incremental", "flat") if i % 2 == 0 else ("flat", "incremental")))
        assert [(row["mode"], row["realPacing"]) for row in rows] == planned
    assert sum(r["mode"] == "merge" for r in rows) == sum(r["mode"] == "compact" for r in rows) == 1
    for row in rows:
        assert row["mode"] in ("flat", "incremental", "cold", "merge", "compact")
        for name in ("matches", "history", "frames", "events"):
            digest(row["parquet"][name])
        assert row["requests"] == requests and row["collectorDigests"] == flat["collectorDigests"]
        assert abs(row["totalSec"] - row["archiveSec"] - row["afterArchiveSec"]) < 0.00001
        assert abs(row["throughBuildSec"] - row["archiveSec"] - row["builderAfterCheckpointSec"]) < 0.00001
        assert 0 <= row["notificationAfterBuilderSec"] <= row["totalSec"] - row["throughBuildSec"]
        assert 0 < row["archiveSec"] <= row["throughBuildSec"] <= row["totalSec"]
        # A match and its timeline fit in the initial burst. A 100-game
        # batch needs two additional 124-second windows on this fixture.
        if row["requests"] <= 18:
            assert row["limiterSec"] == 0
        if row["realPacing"]:
            assert 0 <= row["limiterSec"] <= row["archiveSec"]
            if row["requests"] == 200:
                assert row["archiveSec"] >= 248
            if row["requests"] == 20:
                assert row["archiveSec"] >= 1
        elif row["requests"] == 200:
            assert row["limiterSec"] == 248
        elif row["requests"] == 20:
            assert row["limiterSec"] == 1
        for field in ("deadlineMisses", "otherDeadlineMisses", "parentDeadlineMisses"):
            assert row.get(field, 0) >= 0
        if row["mode"] != "flat":
            digest(row["generation"])
            assert row["generation"] != data["parent"]
        assert row["cpuSec"] > 0 and row["peakTreeRssBytes"] > 0 and row["addedBytes"] > 0
        for table in ("matches", "history"):
            assert row["parquet"][table] == flat["parquet"][table]
        if row["mode"] != "merge":
            ref = flat if row["mode"] in ("flat", "compact") else extension
            assert row["parquet"] == ref["parquet"]
        if "streamed" in row:
            assert row["archiveSyncSec"] == row["stagesSec"]["batch.sync"]
            assert 0 <= row["streamed"] <= data["arrivals"]
            if row["streamed"] == data["arrivals"]:
                assert row["firstWasProbe"] and row["pipeBytes"] > 0
        if data["arrivals"] > 1:
            assert row["twoReviewsSec"] >= row["totalSec"]
    for paced, name in [(False, "virtual"), (True, "elapsed")]:
        f, inc = ([r for r in rows if r["mode"] == mode and r["realPacing"] == paced]
                  for mode in ("flat", "incremental"))
        if not (f or inc):
            assert name not in summary
            continue
        assert len(f) == len(inc)
        a = describe(r["totalSec"] for r in f)
        b = describe(r["totalSec"] for r in inc)
        assert a == summary[name]["flatSec"] and b == summary[name]["incrementalSec"]
        assert round(a["p50"] / b["p50"], 3) == summary[name]["ratio"]
        lower = median(r["throughBuildSec"] for r in f) / b["p50"]
        assert round(lower, 3) == summary[name]["lowerBoundWithoutStockStartupOrRequest"]
        if data["arrivals"] > 1:
            both = [median(r["twoReviewsSec"] for r in group) for group in (f, inc)]
            assert round(both[0] / both[1], 3) == summary[name]["twoReviewsRatio"]
    if "cold" in summary:
        times = [r["totalSec"] for r in rows if r["mode"] == "cold"]
        assert len(times) == summary["virtual"]["incrementalSec"]["n"]
        assert summary["cold"]["incrementalSec"] == describe(times)
        assert summary["cold"]["ratio"] == round(summary["virtual"]["flatSec"]["p50"] / median(times), 3)


def check_startup(data):
    for key in ("receipt", "querySetSha256", "release", "responsesSha256"):
        digest(data[key])
    for binary in data["binaries"].values():
        digest(binary)
    cold = []
    assert 0 <= data["queriesWithOOF"] <= data["queries"] <= data["matches"]
    if data["queriesWithOOF"]:
        digest(data["oofSha256"])
    assert len(data["runs"]) > 0 and len(data["runs"]) % 2 == 0
    order = [("flat", "indexed") if i % 2 == 0 else ("indexed", "flat") for i in range(len(data["runs"]) // 2)]
    assert [row["mode"] for row in data["runs"]] == [name for pair in order for name in pair]
    for row in data["runs"]:
        assert len(row["warmMs"]) == data["queries"] - 1
        assert row["deadlineMisses"] >= 0 and row["warmDeadlineMisses"] >= 0
    for mode in ("flat", "indexed"):
        rows = [r for r in data["runs"] if r["mode"] == mode]
        stats = data["aggregate"][mode]
        cold.append(median(r["totalSec"] for r in rows))
        assert stats["coldSec"] == describe(r["totalSec"] for r in rows)
        assert stats["warmMs"] == describe(ms for r in rows for ms in r["warmMs"])
        assert stats["warmMs"]["n"] == len(rows) * (data["queries"] - 1)
        assert stats["firstAttemptSuccesses"] == sum(r["deadlineMisses"] == 0 for r in rows)
        assert stats["coldDeadlineMisses"] == sum(r["deadlineMisses"] for r in rows)
        assert stats["warmDeadlineMisses"] == sum(r["warmDeadlineMisses"] for r in rows)
    assert data["aggregate"]["coldRatio"] == round(cold[0] / cold[1], 3)
    if prep := data["prepare"]:
        assert prep["receipt"] == data["receipt"] and prep["players"] == data["matches"] * 10
        assert prep["bytes"] == data["indexBytes"]
        if cold[0] > cold[1]:
            assert data["aggregate"]["startsToRecoverPreparation"] == round(prep["wallSec"] / (cold[0] - cold[1]), 2)


def check_startup_control(data, earlier, latest):
    """Reconstruct both historical response hashes from the same 21 lookups.

    The private comparison aligns event credits by event ID. A swing that
    crosses zero can move between an individual and the team, so positional
    comparison of the two event lists would misalign the remaining events.
    """
    assert data["querySetSha256"] == earlier["querySetSha256"] == latest["querySetSha256"]
    for key in ("onnxRuntimeSha256", "clientSha256", "fixtureSha256"):
        digest(data[key])
    assert len(set(data["recordsSha256"])) == 2
    for value in data["recordsSha256"]:
        digest(value)
    answers = [data["responses"][host] for host in ("epyc", "xeon")]
    expected = [run["responsesSha256"] for run in (earlier, latest)]
    assert data["responsesSha256"] == expected
    for keys, sha in zip(answers, expected, strict=True):
        assert len(keys) == earlier["queries"] == 21
        for row in keys:
            assert len(row) == 3
            for value in row:
                digest(value)
        assert hashlib.sha256(json.dumps(keys, separators=(",", ":")).encode()).hexdigest() == sha
    counts = {name: sum(a[i] != b[i] for a, b in zip(*answers, strict=True))
              for i, name in enumerate(("wire", "typed", "render"))}
    assert data["differentReviews"] == counts
    mini = data["subset"]
    digest(mini["receipt"])
    assert mini["matches"] == earlier["queries"] and mini["release"] == latest["release"]
    assert mini["binaries"] == latest["binaries"]
    assert mini["responsesSha256"] == dict.fromkeys(("flat", "indexed"), earlier["responsesSha256"])
    diff = data["comparison"]
    assert diff["equalPlayerScorePairs"] == 10 * mini["matches"]
    assert diff["sameMomentSelections"] == 3 * mini["matches"]
    assert 0 < diff["changedCurvePoints"] <= diff["curvePoints"]
    assert 0 < diff["changedAllocations"] <= diff["events"]
    assert 0 < diff["changedAllocationReviews"] <= counts["wire"]
    assert 0 < diff["differentTextReviews"] <= counts["render"]
    for field in ("maxCurveDifference", "maxEventDifferencePp", "maxMomentDifferencePp",
                  "maxEconomyDifferencePp", "maxReassignedSwingPp", "maxOtherDifference"):
        assert 0 < diff[field] < 1e-4


def check_steady(data):
    rows, summary = data["runs"], data["aggregate"]
    assert data["workerSpawns"] == 1 and len(rows) == data["equalWireTypedAndReact"]
    assert data["priorMatches"] + len(rows) * data["arrivalsPerBatch"] == data["counts"]["matches"]
    for i, row in enumerate(rows, 1):
        assert row["batch"] == i and row["partitions"] == 1 + i % data["maxPartitions"]
    assert summary["batchSec"] == describe(r["totalSec"] for r in rows)
    assert summary["mergeSec"] == [r["totalSec"] for r in rows if r["partitions"] == 1]
    assert summary["totalSec"] == round(sum(r["totalSec"] for r in rows), 6)
    assert summary["addedBytes"] == sum(r["addedBytes"] for r in rows)
    assert summary["cpuSec"] == round(sum(r["cpuSec"] for r in rows), 3)
    assert summary["peakTreeRssBytes"] == max(r["peakTreeRssBytes"] for r in rows)
    assert summary["deadlineMisses"] == sum(r["deadlineMisses"] for r in rows)
    assert 0 <= data["revised"] <= len(rows)
    digest(data["responsesSha256"])
    for table in ("frames", "events"):
        assert data["counts"][table] == data["tables"][table + ".parquet"]


def check_idle(data):
    for key in ("generation", "releaseBinding", "timedResponsesSha256"):
        digest(data[key])
    assert data["matches"] > 1 and data["idleTimeoutMs"] == 5000 and data["pairs"] > 0
    order = [("previous", "current") if i % 2 == 0 else ("current", "previous") for i in range(data["pairs"])]
    assert [row["mode"] for row in data["runs"]] == [name for pair in order for name in pair]
    for mode in ("previous", "current"):
        digest(data["binaries"][mode])
        runs = [row for row in data["runs"] if row["mode"] == mode]
        assert all(row["setupDeadlineMisses"] >= 0 for row in runs)
        for name in ("probe", "other"):
            group = [r[name] for r in runs]
            assert all(row["deadlineMisses"] >= 0 and row["cpuSec"] > 0 and row["peakTreeRssBytes"] > 0
                       and row["totalSec"] >= (row["fetchMs"] + row["renderMs"]) / 1000 for row in group)
            assert data["aggregate"][mode][name] == {
                "coldSec": describe(r["totalSec"] for r in group),
                "deadlineMisses": sum(r["deadlineMisses"] for r in group),
                "firstAttemptSuccesses": sum(r["deadlineMisses"] == 0 for r in group),
            }


def check_lifecycle(life):
    digest(life["archivesSha256"])
    assert life["earlierGameDistinctCurves"] == 3
    if "coldFallbackSpawns" in life:
        assert life["coldFallbackSpawns"] == 2 and life["verifiedBrowserResponses"] == 15
        assert life["stockBrowserResponses"] == 1
        assert life["coldFallbackDeadlineMisses"] >= 0
        assert life["coldFallbackMatched"] and life["preservedPinAndReceipt"]
    else:
        assert life["verifiedBrowserResponses"] == 14
    assert life["warmWorkerSpawns"] == 1 and life["afterIdleWorkerSpawns"] == 2
    assert life["olderAndLastEqualToFlat"] and life["rollbackAndResume"] and life["withdrawnOnRollback"]
    assert life["corruptionRejected"] and all(n > 0 for n in life["concurrentReviewsByGeneration"])
    assert sum(life["waves"]) == life["arrivals"] and life["waves"][-1] == life["resumedFromOutbox"]
    for field in ("firstWaveToBrowserSec", "secondWaveWithRestartToBrowserSec", "incomingWaveWithRestartToBrowserSec"):
        assert life[field] > 0
    if "failedIdleRequestsObserved" in life:
        assert life["failedIdleRequestsObserved"] > 0 and life["recoveredAfterStartupCooldown"]


def check_wait(run):
    for value in (run["archivesSha256"], run["responsesSha256"], *run["generations"], *run["collectorDigests"].values()):
        digest(value)
    assert len(run["generations"]) == len(set(run["generations"])) == 3
    assert run["batchSize"] > 2 and run["priorMatches"] > 0
    assert run["pendingAtCheckpoint"] == run["limited"] == run["workerSpawns"] == 1
    assert run["requests"] == 5 and run["browserAnswersMatched"] == 3
    assert run["retryDelaySec"] >= run["retryAfterSec"] + 0.25
    retried = run["limitedAtSec"] + run["retryDelaySec"]
    assert run["firstVisibleSec"] >= run["maxAgeSec"] > 0
    assert 0 < run["limitedAtSec"] < run["firstVisibleSec"] < retried < run["secondVisibleSec"]


def check_regions(data):
    check_reviews(data)
    digest(data["selectionSha256"])
    assert sum(r["late"] for r in data["regions"].values()) == data["reviews"]["incoming"]
    assert sum(r["late"] + r["parent"] for r in data["regions"].values()) == data["counts"]["matches"]
    assert data["counts"]["history"] == 10 * data["counts"]["matches"]
    for table in ("frames", "events"):
        assert sum(data["tables"][table].values()) == data["counts"][table]


def check_ranks(data):
    check_reviews(data)
    only = data["rankOnly"]
    for value in (data["archivesSha256"], data["rankHistory"]["sha256"], only["receiptSha256"],
                  *data["collectorDigests"].values(), *data["generations"]):
        digest(value)
    assert len(data["generations"]) == len(set(data["generations"])) == 3
    assert data["rankHistory"]["files"] == 2 and data["rankHistory"]["bytes"] > 0
    assert only["unchangedRetry"] and only["deadlineMisses"] >= 0
    assert 0 < only["changedGames"] <= only["changedPlayers"] <= only["changedGames"] * 10
    assert only["changedGames"] <= only["counts"]["matches"]
    assert only["counts"]["matches"] + data["reviews"]["incoming"] == data["counts"]["matches"]
    assert only["counts"]["history"] == 10 * only["counts"]["matches"]
    assert data["counts"]["history"] == 10 * data["counts"]["matches"] == data["equalRetainedPlayerRows"]
    assert data["counts"]["matches"] <= data["observedRanks"] < data["counts"]["history"]
    for name in ("frames", "events"):
        assert only["tables"][name] == {"earlier": only["counts"][name], "added": 0}
        assert data["tables"][name + ".parquet"] == data["counts"][name] > only["counts"][name]


def check_mixed(replays):
    small, large, first = (replays[name] for name in ("mixed10", "mixed", "mixed10Initial"))
    repeat = replays["mixedColab"]
    for key in ("archivesSha256", "mergedTables", "rankHistory", "rankLogsTooLate",
                "releaseBinding", "cpus", "patch", "workers", "binaries", "tables",
                "timedResponsesSha256", "historicalDiscoveryToArchiveSec"):
        assert repeat[key] == large[key], key
    for key in ("parquet", "collectorDigests"):
        assert repeat["runs"][0][key] == large["runs"][0][key], key
    for key in ("responsesSha256", "historiesChanged", "olderRevised", "olderChecked"):
        assert repeat["reviews"][key] == large["reviews"][key], key
    assert small["binaries"] == large["binaries"]
    for key in ("archivesSha256", "mergedTables", "rankHistory", "rankLogsTooLate",
                "releaseBinding", "cpus", "patch", "workers"):
        assert small[key] == large[key] == first[key], key
    for key in ("tables", "historicalDiscoveryToArchiveSec", "historicalFirstToLastArchiveSec",
                "timedResponsesSha256"):
        assert small[key] == first[key], key
    for key in ("historiesChanged", "olderRevised", "olderChecked", "equalWireTypedAndReact"):
        assert small["reviews"][key] == first["reviews"][key], key
    assert small["runs"][0]["parquet"] == large["runs"][0]["parquet"] == first["runs"][0]["parquet"]
    assert small["runs"][0]["collectorDigests"] == first["runs"][0]["collectorDigests"]
    assert small["rankLogsTooLate"] == small["rankHistory"]["files"] == 36
    assert small["rankHistory"]["bytes"] == 584_070_997
    for run, arrivals, elapsed in ((small, 10, 3), (first, 10, 3), (large, 100, 1), (repeat, 100, 1)):
        assert run["arrivals"] == arrivals and run["elapsedPairs"] == elapsed
        assert run["priorRegions"] == {"NA1": 7573 - arrivals, "EUW1": 7573}
        assert run["pairs"] == 3 and run["cold"] and run["render"] == "chromium"
        assert run["regimes"] == {"retrospective_stratified": arrivals}
        assert run["runs"][0]["collectorDigests"]["seen"] == replays["disk"]["runs"][0]["collectorDigests"]["seen"]
    # The 100-arrival collector starts on the same NA1 queue. The larger
    # history also contains EUW1 and must be compared against its own flat arm.
    assert large["runs"][0]["collectorDigests"] == replays["display"]["runs"][0]["collectorDigests"]
    assert large["historicalDiscoveryToArchiveSec"] == replays["display"]["historicalDiscoveryToArchiveSec"]
    assert large["historicalFirstToLastArchiveSec"] == replays["display"]["historicalFirstToLastArchiveSec"]


def check_bundle(evidence):
    assert evidence["format"] == 1
    replays = evidence["replays"]
    ladders = {"discovery", "discoveryInitial", "discoveryFinal", "discoveryColab"}
    assert set(replays) == ladders | {"disk", "display", "displayInitial", "displayFinal", "forward", "memory",
                                     "mixed", "mixedColab", "mixed10", "mixed10Initial", "single", "transfer"}
    assert set(evidence["additional"]) == {"initialLifecycle", "repeatLifecycle", "outageLifecycle",
                                           "initialRanks", "initialQuotaWait"}
    assert set(evidence["startup"]) == {"prepared", "current", "small", "smallInitial", "previousColab", "final"}
    check_mixed(replays)
    baseline = replays["disk"]
    assert replays["display"]["render"] == "chromium" and "elapsed" in replays["display"]["aggregate"]
    for key in ("display", "displayInitial", "displayFinal", "memory", "single", *ladders):
        assert replays[key]["archivesSha256"] == baseline["archivesSha256"]
    for key in ("display", "displayInitial", "displayFinal"):
        assert replays[key]["timedResponsesSha256"] == replays["display"]["timedResponsesSha256"]
        assert replays[key]["render"] == "chromium" and replays[key]["arrivals"] == 100
        assert replays[key]["pairs"] == 3 and replays[key]["paced"] and replays[key]["cold"]
    assert replays["memory"]["timedResponsesSha256"] == baseline["timedResponsesSha256"]
    assert replays["forward"]["regimes"] == {"forward_stratified": 100}
    assert replays["transfer"]["arrivals"] == 12
    # Keep the original, rank-aware and accelerated SHA-256 runs distinct.
    # All three use the same unmodified flat binaries and model manifests.
    ranked = replays["discovery"]["binaries"]
    final = replays["discoveryFinal"]["binaries"]
    assert final["reference"] == ranked["reference"] == baseline["binaries"]["reference"]
    assert len({build["current"]["serve"] for build in (baseline["binaries"], ranked, final)}) == 3
    for key in ladders:
        assert replays[key]["discovery"]["ladderEntries"] == 700
        assert replays[key]["timedResponsesSha256"] == replays["single"]["timedResponsesSha256"]
        assert replays[key]["runs"][0]["collectorDigests"]["archives"] == replays["single"]["runs"][0]["collectorDigests"]["archives"]
        assert replays[key]["discovery"] == replays["discoveryInitial"]["discovery"]
        assert replays[key]["runs"][0]["collectorDigests"] == replays["discoveryInitial"]["runs"][0]["collectorDigests"]
    assert replays["discovery"]["elapsedPairs"] == replays["discoveryFinal"]["elapsedPairs"] == 3
    current = replays["discoveryColab"]
    assert current["pairs"] == current["elapsedPairs"] == 3
    assert current["reviews"]["responsesSha256"] == replays["discoveryFinal"]["reviews"]["responsesSha256"]
    for name in ("discoveryColab", "displayFinal", "mixed10", "mixedColab"):
        assert replays[name]["render"] == "chromium" and replays[name]["cold"]
        assert replays[name]["cpus"] == [0, 1] and replays[name]["workers"] == 2
    for name, run in evidence["replays"].items():
        check_replay(run)
        version = baseline["binaries"]
        if name in ("discovery", "mixed10Initial"):
            version = ranked
        if name in ("discoveryFinal", "discoveryColab", "displayFinal", "mixed", "mixedColab", "mixed10"):
            version = final
            digest(run["reviews"]["responsesSha256"])
        assert run["binaries"] == version and run["releaseBinding"] == baseline["releaseBinding"]
        if run["archivesSha256"] == baseline["archivesSha256"]:
            for key in ("history", "matches"):
                assert run["runs"][0]["parquet"][key] == baseline["runs"][0]["parquet"][key]
            assert run["mergedTables"] == baseline["mergedTables"]
            if run["arrivals"] == baseline["arrivals"]:
                assert run["tables"] == baseline["tables"]
                assert run["runs"][0]["parquet"] == baseline["runs"][0]["parquet"]
                assert run["runs"][0]["collectorDigests"] == baseline["runs"][0]["collectorDigests"]
                for key in ("historiesChanged", "olderRevised", "olderChecked"):
                    assert run["reviews"][key] == baseline["reviews"][key]
        print(name, {k: v["ratio"] for k, v in run["aggregate"].items()})
    for run in evidence["startup"].values():
        check_startup(run)
    prepared, indexed = (evidence["startup"][name] for name in ("prepared", "current"))
    assert prepared["prepare"] and indexed["prepare"] is None
    for key in ("receipt", "querySetSha256", "release", "responsesSha256", "oofSha256", "indexBytes"):
        assert prepared[key] == indexed[key]
    assert indexed["binaries"] == {k: v["serve"] for k, v in baseline["binaries"].items()}
    latest = evidence["startup"]["final"]
    assert latest["binaries"] == {k: v["serve"] for k, v in final.items()}
    assert latest["prepare"] and latest["receipt"] != indexed["receipt"]
    # Repeat the older indexed worker beside the new worker on the Xeon.
    # The unmodified reference on each host independently fixes the answer.
    control = evidence["startup"]["previousColab"]
    assert control["binaries"] == indexed["binaries"] and control["release"] == indexed["release"]
    assert control["prepare"] and control["cpus"] == latest["cpus"]
    assert control["binaries"]["reference"] == latest["binaries"]["reference"]
    assert control["responsesSha256"] == latest["responsesSha256"]
    for key in ("matches", "sourceBytes", "queries", "queriesWithOOF", "querySetSha256",
                "oofSha256", "patch"):
        assert latest[key] == control[key] == indexed[key], key
    check_startup_control(evidence["startupControl"], indexed, latest)
    check_idle(evidence["idle"])
    idle, original = evidence["idle"], replays["mixed10Initial"]
    assert idle["generation"] == next(r["generation"] for r in original["runs"] if r["mode"] == "incremental")
    assert idle["binaries"] == {"previous": ranked["current"]["serve"], "current": final["current"]["serve"]}
    assert idle["pairs"] == 3 and idle["matches"] == original["priorMatches"] + original["arrivals"]
    for key in ("timedResponsesSha256", "releaseBinding", "cpus"):
        assert idle[key] == original[key], key
    check_regions(evidence["regions"])
    check_steady(evidence["steady"])
    assert evidence["regions"]["binaries"] == evidence["steady"]["binaries"] == baseline["binaries"]
    for table in ("frames", "events"):
        assert evidence["steady"]["counts"][table] == sum(baseline["tables"][table].values())
    assert evidence["steady"]["archivesSha256"] == baseline["archivesSha256"]
    assert evidence["steady"]["aggregate"]["mergeSec"]
    additional = evidence["additional"]
    for key in ("initialLifecycle", "repeatLifecycle", "outageLifecycle"):
        life = additional[key]
        check_lifecycle(life)
        assert life["archivesSha256"] == baseline["archivesSha256"]
        assert life["binaries"] == baseline["binaries"]["current"]
    latest = evidence["browserLifecycle"]
    check_lifecycle(latest)
    assert latest["archivesSha256"] == baseline["archivesSha256"] and latest["binaries"] == final["current"]
    assert latest["coldFallbackMatched"] and latest["recoveredAfterStartupCooldown"]
    assert additional["outageLifecycle"]["recoveredAfterStartupCooldown"]
    for wait, ranks, build in ((additional["initialQuotaWait"], additional["initialRanks"], ranked),
                               (evidence["quotaWait"], evidence["earlierRanks"], final)):
        check_wait(wait)
        check_ranks(ranks)
        assert wait["binaries"] == ranks["binaries"] == build
        assert wait["archivesSha256"] == replays["transfer"]["archivesSha256"]
    assert evidence["quotaWait"]["responsesSha256"] == additional["initialQuotaWait"]["responsesSha256"]
    for key in ("archivesSha256", "rankHistory", "collectorDigests", "observedRanks", "equalRetainedPlayerRows",
                "counts", "tables"):
        assert evidence["earlierRanks"][key] == additional["initialRanks"][key], key
    for key in ("changedGames", "changedPlayers", "counts", "tables", "receiptSha256"):
        assert evidence["earlierRanks"]["rankOnly"][key] == additional["initialRanks"]["rankOnly"][key], key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", type=Path)
    args = parser.parse_args()
    if not __debug__:
        parser.error("run with assertions enabled")
    raw = (args.path or DEFAULT).read_bytes()
    evidence = json.loads(raw)
    checksum = hashlib.sha256(raw).hexdigest()
    if args.path is None:
        ledger = (DEFAULT.parents[1] / "model-program.md").read_text().splitlines()
        for key in ("pipeline-refresh", "pipeline-startup", "pipeline-credit", "pipeline-rank-reuse",
                    "pipeline-wait", "pipeline-idle", "pipeline-repeat", "pipeline-startup-control"):
            rows = [line for line in ledger if line.startswith(f"| {key} |")]
            assert len(rows) == 1 and DEFAULT.name in rows[0] and rows[0].endswith(f"| {checksum} |"), key
    if "replays" in evidence:
        check_bundle(evidence)
    elif "idleTimeoutMs" in evidence:
        check_idle(evidence)
    elif "timedResponsesSha256" in evidence:
        check_replay(evidence)
    elif "queries" in evidence:
        check_startup(evidence)
    elif "arrivalsPerBatch" in evidence:
        check_steady(evidence)
    elif "waves" in evidence:
        check_lifecycle(evidence)
    elif "retryAfterSec" in evidence:
        check_wait(evidence)
    elif "rankOnly" in evidence:
        check_ranks(evidence)
    elif "regions" in evidence:
        check_regions(evidence)
    else:
        parser.error("unrecognized or incomplete experiment")
    print("Checked retained summaries, SHA-256", checksum)


if __name__ == "__main__":
    main()
