"""Regression tests for the offline measurement boundary and restart checks."""

import hashlib
import json
import math
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

BENCH = Path(__file__).resolve().parents[1] / "bench"


def test_repeat_rejects_mixed_clocks_and_overlapping_fits(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    from train_repeat import check_private_clocks
    from train_to_client import write

    paths = []
    for name, start, duration in (("first", 10, 5), ("second", 16, 3)):
        work = tmp_path / name
        work.mkdir()
        path = work / "timings.json"
        paths.append(path)
        report = {"stages": [{"name": "authenticatedChromium", "elapsedSec": duration}]}
        write(path, report)
        marker = {"start": start, "timings": hashlib.sha256(path.read_bytes()).hexdigest()}
        write(work / ".continuity.json", marker)
        final = dict(report, totalSec=duration, peakRssKiB=100)
        write(path, final)
    first, second = check_private_clocks(paths)
    assert [first["start"], second["start"]] == [10, 16]
    for change in (dict(start=14), dict(start=float("-inf")), dict(timings=first["timings"])):
        (work / ".continuity.json").write_text(json.dumps(dict(second, **change)))
        with pytest.raises(AssertionError):
            check_private_clocks(paths)
    write(work / ".continuity.json", second)
    for change in (dict(totalSec=2), dict(peakRssKiB=0), dict(browser={"wire": "changed"})):
        write(path, dict(final, **change))
        with pytest.raises(AssertionError):
            check_private_clocks(paths)


def test_retained_folds_cannot_be_substituted_or_promoted_to_a_complete_fit(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    import train_repeat as audit

    original, = json.loads(audit.DEFAULT.read_bytes())["coach"]
    report = json.loads(audit.PROGRESS.read_bytes())
    audit.check_progress(report, original)
    with pytest.raises(AssertionError):
        audit.check_repeat(report, original)
    with pytest.raises(AssertionError):
        audit.check_progress(dict(report, status="complete"), original)
    with pytest.raises(AssertionError):
        audit.check_progress(dict(report, checkpointSha256="a" * 64), original)
    for edit in (
        lambda r: r.update(totalSec=r["stages"][-1]["elapsedSec"]),
        lambda r: r.update(browser=original["browser"]),
        lambda r: r["inputsSha256"].update(history="a" * 64),
        lambda r: r["folds"][1].update(sha256="b" * 64),
        lambda r: r["folds"][2].update(frames=1),
        lambda r: r["hardware"].update(workers=4),
        lambda r: r["scores"]["c2"]["with_history"].update(logLoss=0.1),
        lambda r: r["stages"][-1].update(wallSec=0.01),
        lambda r: r["stages"].pop(),
        lambda r: r["details"].pop(),
    ):
        changed = deepcopy(report)
        edit(changed["checkpoint"])
        # Re-sealing an inconsistent record must not bypass the content checks.
        changed["checkpointSha256"] = audit.clock_digest(changed["checkpoint"])
        with pytest.raises(AssertionError):
            audit.check_progress(changed, original)


def test_full_repeat_binds_runtime_and_only_allows_the_measured_item_changes(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    from train_repeat import MODULES, check_inputs

    before = {"inputs": {
        "boot": "first", "files": {"lake": [1, 2, 3, 4, 5]}, "device": "cuda",
        "sources": {f"/root/rift_ml/choices/{k}.py": "a" * 64 for k in (*MODULES, "extract")},
    }}
    after = deepcopy(before)
    for key in MODULES:
        after["inputs"]["sources"][f"/root/rift_ml/choices/{key}.py"] = "b" * 64
    assert check_inputs(before, after) == {k: ["a" * 64, "b" * 64] for k in MODULES}
    for change in (dict(boot="next"), dict(files={"lake": [1, 2, 3, 4, 6]}), dict(device="cpu")):
        altered = deepcopy(after)
        altered["inputs"].update(change)
        with pytest.raises(AssertionError):
            check_inputs(before, altered)
    after["inputs"]["sources"]["/root/rift_ml/choices/extract.py"] = "c" * 64
    with pytest.raises(AssertionError):
        check_inputs(before, after)


def test_randomized_checks_bind_outputs_and_separate_rejected_implementation(monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    from train_check import check_placebos

    common = dict(
        purchases=152473, sample=17498, draws=64, cpus=list(range(8)),
        decisionsSha256="a" * 64, estimatorSha256="b" * 64, effectsSha256="c" * 64,
        cpuSec=12.4, peakTreeRssBytes=1240,
    )
    trials = {}
    for label, source in [("threads", "e"), ("processes", "f")]:
        trials[label] = [
            dict(common, workers=n, wallSec=1 + i + 6 * len(trials),
                 validationSha256=("d" if i in (0, 5) else source) * 64)
            for i, n in enumerate((1, 4, 1, 1, 4, 1))
        ]
    report = {"placeboTrials": trials}
    check_placebos(report)
    original = trials["processes"][1]
    for change in (dict(draws=60), dict(effectsSha256="a" * 64), dict(validationSha256="e" * 64),
                   dict(workers=1), dict(sample=17497), dict(wallSec=1)):
        trials["processes"][1] = dict(original, **change)
        with pytest.raises(AssertionError):
            check_placebos(report)


def test_parallel_comparison_changes_only_worker_limit(monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    from train_check import check_workers
    from train_repeat import check_parallelism

    hardware = dict(cpus=list(range(12)), workers=4, threads=6, ramBytes=1000)
    assert check_parallelism(hardware, dict(hardware, workers=8)) == [4, 8]
    for change in (dict(threads=4), dict(workers=13), dict(workers=3), dict(cpus=list(range(8)))):
        with pytest.raises(AssertionError):
            check_parallelism(hardware, dict(hardware, **change))
    row = dict(
        cpus=list(range(8)), workers=8, wallSec=10, cpuSec=66, peakTreeRssBytes=2000,
        matches=15146, decisions=2588942, groups=139, cells=230, arrays=190,
        decisionsSha256="a" * 64, embeddingsSha256="b" * 64, groupsSha256="c" * 64,
        manifestSha256="d" * 64, sourceSha256=[x * 64 for x in "abc"],
    )
    smaller = dict(row, workers=4, wallSec=14, cpuSec=53, peakTreeRssBytes=1100)
    runs = [row, smaller, dict(smaller, wallSec=15), dict(row, wallSec=11)]
    check_workers({"workerRuns": runs})
    for incorrect in (runs[:2], runs + runs, [*runs[:3], row], [*runs[:2], *reversed(runs[2:])]):
        with pytest.raises(AssertionError):
            check_workers({"workerRuns": incorrect})
    for change in (dict(groups=138), dict(groupsSha256="e" * 64), dict(manifestSha256="f" * 64),
                   dict(decisions=2588943), dict(peakTreeRssBytes=0), dict(workers=8)):
        with pytest.raises(AssertionError):
            check_workers({"workerRuns": [*runs[:2], dict(runs[2], **change), runs[3]]})


def test_native_proof_rejects_missed_contracts_and_wrong_answers(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    import train_check

    report = json.loads(train_check.NATIVE.read_bytes())
    train_check.check_native(report)
    for key, value in (("statusMatches", 0), ("maxAbsError", 0.00011), ("okResponses", 0)):
        for path in (("parity", "extra"), ("freshCoach", "parity")):
            changed = deepcopy(report)
            changed[path[0]][path[1]][key] = value
            with pytest.raises(AssertionError):
                train_check.check_native(changed)
    for key, value in (("missingPostLock", True), ("missingBuildStatus", 200), ("postLock", False)):
        changed = deepcopy(report)
        changed["freshCoach"]["coverage"][key] = value
        with pytest.raises(AssertionError):
            train_check.check_native(changed)
    report["rustTests"]["ignored"] = 1
    with pytest.raises(AssertionError):
        train_check.check_native(report)


def test_startup_comparison_preserves_both_reference_answers(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    import review_check

    data = json.loads(review_check.DEFAULT.read_bytes())
    earlier = data["startup"]["current"]
    latest = data["startup"]["final"]
    assert earlier["responsesSha256"] != latest["responsesSha256"]
    control = data["startupControl"]
    review_check.check_startup_control(control, earlier, latest)
    for key, value in (("changedAllocations", 0), ("maxEventDifferencePp", 0.01),
                       ("sameMomentSelections", 62), ("equalPlayerScorePairs", 209)):
        changed = deepcopy(control)
        changed["comparison"][key] = value
        with pytest.raises(AssertionError):
            review_check.check_startup_control(changed, earlier, latest)
    merged = deepcopy(control)
    merged["responses"]["epyc"] = merged["responses"]["xeon"]
    with pytest.raises(AssertionError):
        review_check.check_startup_control(merged, earlier, latest)
    wrong_reader = deepcopy(control)
    wrong_reader["subset"]["responsesSha256"]["indexed"] = latest["responsesSha256"]
    with pytest.raises(AssertionError):
        review_check.check_startup_control(wrong_reader, earlier, latest)


def test_direct_comparison_includes_rejected_pairs_and_screening_time(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    from train_check import check_direct

    common = dict(
        purchases=300, groups=2, arrays=3, attempts=8, supported=4, directSec=1,
        decisionsSha256="a" * 64, embeddingsSha256="b" * 64,
        effectsSha256="c" * 64, manifestSha256="d" * 64,
    )
    report = {"direct": [
        dict(common, groupSec=i + 2, estimatorSha256=source * 64, logisticFits=60 if source == "e" else 80)
        for i, source in enumerate("feef")
    ]}
    check_direct(report)
    for key, value in (
        ("decisionsSha256", "0" * 64), ("effectsSha256", "1" * 64), ("manifestSha256", "2" * 64),
        ("attempts", 4), ("supported", 3), ("directSec", 4), ("logisticFits", 70), ("groupSec", 2),
    ):
        changed = deepcopy(report)
        changed["direct"][1][key] = value
        with pytest.raises(AssertionError):
            check_direct(changed)
    audits = [
        dict(common, logisticFits=60, estimatorSha256=source * 64, fitsSha256="a" * 64)
        for source in "fe"
    ]
    for r in audits:
        del r["directSec"]
    timings = [
        dict(common, groupSec=i + 2, estimatorSha256=source * 64, logisticFits=60)
        for i, source in enumerate("effe")
    ]
    solver = {"solverAudits": audits, "solverTimings": timings}
    check_direct(solver)
    for key, value in (("fitsSha256", "9" * 64), ("logisticFits", 70), ("directSec", 1)):
        changed = deepcopy(solver)
        changed["solverAudits"][1][key] = value
        with pytest.raises(AssertionError):
            check_direct(changed)


def test_joint_clients_bind_fresh_slots_and_both_answers(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    from train_check import SLOTS, check_joint

    runs = {}
    for product, slots in SLOTS.items():
        runs[product] = {
            "product": product,
            "servingSha256": "a" * 64,
            "package": {"freshManifests": {s: hashlib.sha256(s.encode()).hexdigest() for s in slots}},
            "browser": {"wire": "b" * 64, "render": "c" * 64, "deadlineMisses": 0},
        }
    coach, pro = runs["coach"], runs["pro"]
    coach["inputs"] = {"matches": 100}
    coach["scores"] = {"oof": {"with_history": {"n": 80}, "sha256": "d" * 64}}
    coach["browser"].update(curve="e" * 64, typed="f" * 64, generation=None)
    pro["evaluation"] = {"draftGames": 90}
    pro["browser"]["turns"] = 10
    result = {
        "manifests": coach["package"]["freshManifests"] | pro["package"]["freshManifests"],
        "servingSha256": coach["servingSha256"],
        "index": {"matches": 100, "oof": 80, "oofSha256": "d" * 64, "receipt": "0" * 64,
                  "prepareSec": 5, "bytes": 1000},
        "draftGames": 90,
        "browser": {key: run["browser"].copy() for key, run in runs.items()},
    }
    check_joint(result, coach, pro)
    for path in [
        ("manifests", "c3_choices"), ("manifests", "p2_rapm"), ("index", "oofSha256"),
        ("browser", "coach", "curve"), ("browser", "coach", "typed"),
        ("browser", "pro", "render"), ("browser", "pro", "wire"),
    ]:
        bad = deepcopy(result)
        obj = bad
        for key in path[:-1]:
            obj = obj[key]
        obj[path[-1]] = "1" * 64
        with pytest.raises(AssertionError):
            check_joint(bad, coach, pro)


@pytest.mark.parametrize("markers", [(), ("hostname",), ("default-container-tag",)])
def test_training_rejects_non_colab_even_with_environment_hint(monkeypatch, markers):
    from rift_ml.compute import require_colab

    monkeypatch.setenv("COLAB_RELEASE_TAG", "not-a-runtime")
    monkeypatch.setattr("rift_ml.compute.Path.is_file", lambda p: p.name in markers)
    with pytest.raises(SystemExit, match="Google Colab"):
        require_colab()


def test_visit_keeps_both_orders_one_worker_and_the_whole_clock(monkeypatch):
    from copy import deepcopy

    monkeypatch.syspath_prepend(str(BENCH))
    from train_visit import check_visits

    fields = dict(throughRequestMs=100, responseMs=300, verifyAndRenderMs=40, deadlineMisses=0, retryMs=0)
    review = dict(product="coach", wire="a" * 64, curve="b" * 64, typed="c" * 64, points=21, **fields)
    grade = dict(product="pro", wire="d" * 64, render="e" * 64, draftSha256="5" * 64, turns=10, **fields)
    joint = dict(manifests={}, index=dict(prepareSec=5, bytes=1000), servingSha256="1" * 64)
    report = dict(
        joint, rankingSummarySha256="2" * 64, p1ModelSha256="3" * 64, clientSha256="4" * 64, draftSha256="5" * 64,
        publicGames=100, snapshot=dict(files=6, displayedScopeGames=60, sha256="4" * 64),
        cpus=[0, 1], runs=[
            dict(mode="flat", workers=1, totalMs=880, stages=[grade, review]),
            dict(mode="indexed", workers=1, totalMs=880, stages=[grade.copy(), review.copy()]),
            dict(mode="indexed", workers=1, totalMs=880, stages=[review.copy(), grade.copy()]),
            dict(mode="flat", workers=1, totalMs=6880,
                 stages=[dict(review, deadlineMisses=1, retryMs=6000), grade.copy()]),
        ],
    )
    joint["browser"] = {"coach": review}
    check_visits(report, joint, 1)
    for change in (dict(workers=2), dict(totalMs=440), dict(stages=[grade, review]), dict(mode="flat")):
        altered = deepcopy(report)
        altered["runs"][2].update(change)
        with pytest.raises(AssertionError):
            check_visits(altered, joint, 1)
    for index, key in ((0, "curve"), (1, "render"), (1, "draftSha256")):
        altered = deepcopy(report)
        altered["runs"][2]["stages"][index][key] = "f" * 64
        with pytest.raises(AssertionError):
            check_visits(altered, joint, 1)
    for delay, misses in ((0, 1), (250, 1), (6000, 0), (6000, 2)):
        altered = deepcopy(report)
        altered["runs"][-1]["stages"][0].update(retryMs=delay, deadlineMisses=misses)
        altered["runs"][-1]["totalMs"] = 880 + delay
        with pytest.raises(AssertionError):
            check_visits(altered, joint, 1)


def test_visit_counterbalances_readers_and_binds_the_built_assets(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    from train_visit import client_digest, schedule

    visits = list(schedule(3))
    for product in ("pro", "coach"):
        modes = [m for m, order in visits if order[0] == product]
        assert modes.count("flat") == modes.count("indexed") == 3
        assert modes[:2] == modes[4:] == list(reversed(modes[2:4]))
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("unchanged")
    asset = tmp_path / "assets" / "app.js"
    asset.write_text("first")
    before = client_digest(tmp_path)
    asset.write_text("second")
    assert client_digest(tmp_path) != before


def test_visit_requires_the_actual_season_catalog_and_picks(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    from train_visit import check_snapshot, draft_digest

    meta = {"modelConfigHash": "1" * 64}
    game = {
        "seriesId": "s1", "gameNumber": 1, "id": "g1", "patch": "16.20",
        "teamA": {"id": "a"}, "teamB": {"id": "b"},
        "picks": {"teamA": list("abcde"), "teamB": list("fghij")},
    }
    docs = {
        "ranking-summary.json": {"artifactKind": "summary"},
        "matches/index.json": {"artifactKind": "index"},
        "matches/season-2026.json": {
            "artifactKind": "match-history-catalog", "gameCount": 1,
            "series": [{"id": "s1", "page": 7, "gameCount": 1}],
        },
        "matches/pages/season-2026-7.json": {"artifactKind": "page", "matches": [game]},
    }
    for name, doc in docs.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(dict(doc, artifactMeta=meta)))
    files = sorted(docs)
    assert check_snapshot(tmp_path, files, meta, game)["displayedScopeGames"] == 1
    for changed in (
        dict(game, picks=dict(game["picks"], teamA=list("abdce"))),
        dict(game, teamA=game["teamB"], teamB=game["teamA"]),
        dict(game, patch="16.21"),
    ):
        assert draft_digest(changed) != draft_digest(game)
        with pytest.raises(AssertionError):
            check_snapshot(tmp_path, files, meta, changed)
    with pytest.raises(AssertionError):
        check_snapshot(tmp_path, files, {}, game)
    with pytest.raises(AssertionError):
        check_snapshot(tmp_path, [p for p in files if "pages" not in p], meta, game)


@pytest.mark.parametrize(
    "command",
    ["lake", "c3_extract", "read_games", "serve", "rift_ml.pipeline", "rift_ml.lake.pro",
     "rift_ml.lake.soloq"],
)
def test_preparation_and_benchmarks_check_runtime_before_writing(command, tmp_path, monkeypatch):
    import runpy

    def blocked():
        raise SystemExit("Colab required")

    monkeypatch.setattr("rift_ml.compute.require_colab", blocked)
    if command.startswith("rift_ml."):
        args = [command, "--data-dir", str(tmp_path)]
        if command == "rift_ml.pipeline":
            for path in ("work-dir", "models-dir", "colab-bundle"):
                args.extend(["--" + path, str(tmp_path / path)])
        else:
            args.extend(["--out-dir", str(tmp_path / "out")])
        monkeypatch.setattr("sys.argv", args)
        with pytest.raises(SystemExit, match="Colab required"):
            runpy.run_module(command, run_name="__main__")
    else:
        monkeypatch.setattr("sys.argv", [command])
        with pytest.raises(SystemExit, match="Colab required"):
            runpy.run_path(str(BENCH / f"{command}.py"), run_name="__main__")
    assert not list(tmp_path.iterdir())


def test_colab_transfer_resumes_at_recorded_offset(monkeypatch):
    from io import BytesIO

    monkeypatch.syspath_prepend(str(BENCH.parent / "colab"))
    import stage_tables

    data = b"x" * 300_000 + b"finished"
    delays = []
    monkeypatch.setattr(stage_tables, "time", SimpleNamespace(
        monotonic=lambda: 0.0, sleep=delays.append,
    ))
    sink = BytesIO()
    stage_tables.stream(BytesIO(data), sink, 8000, len(data), 1024**2)
    assert sink.getvalue() == data[8000:]
    assert sum(delays) == (len(data) - 8000) / 1024**2
    with pytest.raises(OSError, match="truncated"):
        stage_tables.stream(BytesIO(b""), sink, 0, 100, 1024**2)


@pytest.mark.parametrize("change", ["crossFold", "missing", "extra", "tooEarly", "hardware"])
def test_concurrent_timing_requires_one_complete_fit_per_fold(monkeypatch, change):
    monkeypatch.syspath_prepend(str(BENCH))
    import train_check

    proof = json.loads(train_check.CONTROL.read_bytes())["reference"]
    proof["hardware"]["runtime"] = "Google Colab"
    proof["compute"] = dict(
        device="cuda", gpu="fixture", cuda="fixture", torch="fixture", vramBytes=100,
        batchSize=32, compile=False, neuralPrecision="bfloat16",
    )
    proof["details"] = []
    groups = {}
    for stage in proof["stages"]:
        name, wall = stage["name"], stage["wallSec"]
        start = stage["elapsedSec"] - wall
        group = groups[name] = []
        if name == "entities" or name.startswith("fold") or name == "coldStartEvaluation":
            for i in range(5 if name == "coldStartEvaluation" else 1):
                group.append(dict(name="C1 pretraining", startSec=start+i*wall/6, wallSec=wall/7))
        if name == "world" or name.startswith("fold"):
            # Trees finish before neural training. Both overlap in this fixture.
            for kind, width in (("tree", 0.6), ("neural", 0.7)):
                group.append(dict(name=f"C2 {kind} fit", startSec=start+wall/4, wallSec=wall*width))
        proof["details"].extend(group)
    train_check.check_clock(proof)
    fold = groups["fold2"]
    if change == "crossFold":
        fold[-1]["startSec"] = groups["fold3"][-1]["startSec"]
    elif change == "missing":
        proof["details"].remove(fold[1])
    elif change == "extra":
        proof["details"].append(dict(fold[1]))
    elif change == "tooEarly":
        fold[1]["startSec"] = fold[0]["startSec"]
    else:
        del proof["hardware"]["runtime"]
    with pytest.raises((AssertionError, KeyError)):
        train_check.check_clock(proof)


@pytest.fixture
def driver(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    import train_to_client

    args = SimpleNamespace(product="coach", work=tmp_path, bin=tmp_path, resume=False)
    (args.bin / "rift-ml-serve").write_bytes(b"fixture")
    # Keep the identity check independent of the installed native binaries.
    inputs = {"boot": "one", "tables": ["matches", "frames", "events", "history"]}
    monkeypatch.setattr(train_to_client.Clock, "identity", lambda self: inputs)
    monkeypatch.setattr(train_to_client, "machine", lambda: {"threads": 2})
    return train_to_client.Clock, args, inputs


@pytest.mark.parametrize(
    "change",
    ["rows", "fields", "order", "checksum", "threads", "elapsed", "duplicate"],
)
def test_full_reader_evidence_requires_same_values_in_both_orders(monkeypatch, change):
    monkeypatch.syspath_prepend(str(BENCH))
    import train_check

    fields = [
        "end_ms", "champion", "patch", "role", "profile",
        "items", "runes", "shards", "spells",
    ]
    first = dict(
        rows=2142470,
        fields=fields,
        referenceSha256="a" * 64,
        threads=6,
        order=["batched", "reference"],
        wallSec={"batched": 12, "reference": 42},
    )
    second = dict(
        first,
        order=["reference", "batched"],
        wallSec={"batched": 15, "reference": 41},
    )
    proof = {"comparisons": [first, second]}
    train_check.check_examples(proof)
    if change == "rows":
        second["rows"] -= 1
    elif change == "fields":
        second["fields"] = fields[:-1]
    elif change == "order":
        second["order"] = first["order"]
    elif change == "checksum":
        second["referenceSha256"] = "b" * 64
    elif change == "threads":
        second["threads"] = 1
    elif change == "elapsed":
        second["wallSec"]["reference"] = math.inf
    else:
        second["wallSec"] = first["wallSec"]
    with pytest.raises(AssertionError):
        train_check.check_examples(proof)


def test_recovery_keeps_elapsed_time_and_rejects_complete_run(driver, monkeypatch):
    clock_type, args, _ = driver
    with monkeypatch.context() as context:
        stamps = iter([100, 103, 166, 167, 171])
        context.setattr(
            "train_to_client.time", SimpleNamespace(monotonic=lambda: next(stamps))
        )
        first = clock_type(args)
        first.end("imports")
        args.resume = True
        recovered = clock_type(args)
        recovered.end("readAndStageTables")
    assert [(s["name"], s["wallSec"]) for s in recovered.report["stages"]] == [
        ("imports", 3),
        ("interruptionAndRecovery", 64),
        ("readAndStageTables", 4),
    ]
    assert recovered.last - recovered.start == 71
    recovered.report["totalSec"] = 71
    recovered.save()
    with pytest.raises(AssertionError):
        clock_type(args)


@pytest.mark.parametrize("change", ["input", "binary", "timing", "output", "tensor"])
def test_recovery_rejects_substituted_evidence(change, driver):
    clock_type, args, inputs = driver
    output = args.work / "examples.arrow"
    output.write_bytes(b"complete")
    tensor = args.work / "encoded/games_x.f32"
    tensor.parent.mkdir()
    tensor.write_bytes(b"original")
    initial = clock_type(args)
    initial.end("world")
    args.resume = True
    if change == "input":
        inputs["boot"] = "two"
    elif change == "binary":
        (args.bin / "rift-ml-serve").write_bytes(b"replacement")
    elif change == "timing":
        path = args.work / "timings.json"
        path.write_text(json.dumps(json.loads(path.read_text())) + "\n")
    elif change == "tensor":
        tensor.write_bytes(b"changed")
    else:
        output.write_bytes(b"changed")
    with pytest.raises(AssertionError):
        clock_type(args)


def test_recovery_after_partial_world_requires_new_tensor(driver):
    clock_type, args, _ = driver
    tensor = args.work / "encoded/games_x.f32"
    tensor.parent.mkdir()
    tensor.write_bytes(b"original")
    initial = clock_type(args)
    initial.end("encode")
    tensor.write_bytes(b"interrupted during assignment")
    args.resume = True
    resumed = clock_type(args)
    assert resumed.done("encode") and not resumed.done("world")
    assert resumed.done("interruptionAndRecovery")


def test_unfinished_shared_fit_rejects_changed_encoded_input(driver):
    clock_type, args, _ = driver
    tensor = args.work / "encoded/games_x.f32"
    tensor.parent.mkdir()
    tensor.write_bytes(b"untouched")
    initial = clock_type(args)
    initial.report["roleStorage"] = "perGame"
    initial.end("encode")
    tensor.write_bytes(b"interrupted during assignment")
    args.resume = True
    with pytest.raises(AssertionError):
        clock_type(args)


@pytest.mark.parametrize(
    "change", ["sidecar", "link", "directory", "replacement", "inplace", "target"]
)
def test_linked_inputs_are_only_the_original_regular_tables(change, driver):
    from coach_fit import TABLES, check_linked_tables

    clock_type, args, inputs = driver
    args.retained = args.work / "retained"
    args.retained.mkdir()
    tables = [args.retained / f"{table}.parquet" for table in TABLES]
    for path in tables:
        path.write_bytes(b"fixture")
    args.lake = args.work / "soloq"
    args.lake.symlink_to(args.retained, target_is_directory=True)
    clock = clock_type(args)
    inputs["files"] = {str(p): clock.signature(p) for p in [args.retained, *tables]}
    check_linked_tables(args, clock)
    if change == "replacement":
        replacement = args.work / "new"
        replacement.write_bytes(b"changed")
        replacement.replace(tables[0])
    elif change == "inplace":
        # A filesystem may timestamp multiple writes with the same clock tick.
        original_time = tables[0].stat().st_mtime_ns
        tables[0].write_bytes(b"changed")
        os.utime(tables[0], ns=(original_time, original_time + 1_000_000_000))
    elif change == "target":
        args.lake = args.retained
    else:
        if change == "sidecar":
            (args.retained / "structure.parquet").touch()
        else:
            original = tables[0].rename(args.work / "outside")
            if change == "link":
                tables[0].symlink_to(original)
            else:
                tables[0].mkdir()
        # Reject invalid layouts even when present at the start of the run.
        inputs["files"] = {str(p): clock.signature(p) for p in [args.retained, *tables]}
    with pytest.raises(ValueError):
        check_linked_tables(args, clock)


def test_artifact_audit_rereads_same_size_tables_with_unchanged_mtime(driver):
    from train_check import check_table_digests

    _, args, _ = driver
    table = args.work / "matches.parquet"
    table.write_bytes(b"fixture")
    expected = {"matches": hashlib.sha256(table.read_bytes()).hexdigest()}
    check_table_digests(args.work, expected)
    mtime = table.stat().st_mtime_ns
    table.write_bytes(b"changed")
    os.utime(table, ns=(mtime, mtime))
    with pytest.raises(AssertionError, match="matches"):
        check_table_digests(args.work, expected)


@pytest.mark.parametrize(
    "change",
    ["inode", "none", "time", "file", "source", "output", "contents", "extra", "boot", "timing"],
)
def test_directory_recovery_preserves_original_clock_and_rejects_other_changes(change, driver):
    from train_directory import encoded, migrate

    clock_type, args, inputs = driver
    lake = args.work / "soloq"
    retained = args.work / "retained"
    retained.mkdir()
    lake.symlink_to(retained, target_is_directory=True)
    source = args.work / "driver.py"
    output = args.work / "result"
    source.write_bytes(b"source")
    output.write_bytes(b"output")
    reference = {}
    for name in ("matches", "frames", "events", "history"):
        data = name.encode()
        (retained / f"{name}.parquet").write_bytes(data)
        reference[name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    if change == "contents":
        reference["events"]["sha256"] = "0" * 64
    inputs.update(
        boot=Path("/proc/sys/kernel/random/boot_id").read_text(),
        files={str(p): clock_type.signature(p) for p in (retained, *retained.iterdir())},
        sources={str(source): hashlib.sha256(source.read_bytes()).hexdigest()},
        linkTables=True,
    )
    clock = clock_type(args)
    clock.report.update(
        tableStorage="linked", inputsSha256={n: r["sha256"] for n, r in reference.items()},
        index={"receipt": "d" * 64},
    )
    clock.end("prepareIndex")
    checkpoint = args.work / ".continuity.json"
    timing = args.work / "timings.json"
    marker = json.loads(checkpoint.read_bytes())
    directory = marker["inputs"]["files"][str(retained)]
    if change != "none":
        directory[1] += 1
    if change == "time":
        directory[3] += 1
    elif change == "file":
        marker["inputs"]["files"][str(retained / "events.parquet")][1] += 1
    elif change == "boot":
        marker["inputs"]["boot"] = "other"
    elif change == "source":
        source.write_bytes(b"replaced")
    elif change == "output":
        output.write_bytes(b"replaced")
    elif change == "extra":
        (retained / "sidecar").touch()
    elif change == "timing":
        timing.write_bytes(timing.read_bytes() + b" ")
    original = encoded(marker)
    checkpoint.write_bytes(original)
    partial = timing.read_bytes()
    backup = args.work.with_name(args.work.name + "-directory")
    if change != "inode":
        with pytest.raises(AssertionError):
            migrate(args.work, retained, reference)
        assert checkpoint.read_bytes() == original and timing.read_bytes() == partial
        assert not backup.exists()
        return
    args.resume = True
    with pytest.raises(AssertionError):
        clock_type(args)
    receipt = migrate(args.work, retained, reference)
    assert timing.read_bytes() == partial and (backup / "partial.json").read_bytes() == partial
    assert (backup / "original.json").read_bytes() == original
    corrected = checkpoint.read_bytes()
    assert (backup / "updated.json").read_bytes() == corrected
    directory[1] -= 1
    assert corrected == encoded(marker)
    resumed = clock_type(args)
    assert resumed.start == clock.start
    recovery = resumed.report["stages"][-1]
    assert recovery["name"] == "interruptionAndRecovery"
    assert recovery["wallSec"] >= receipt["rehashSec"]
    assert (backup / "updated.json").read_bytes() == corrected


@pytest.mark.parametrize(
    "change",
    [
        "timing",
        "rolePolicy",
        "checkpoint",
        "frameCount",
        "foldDigest",
        "tieMismatch",
        "order",
    ],
)
def test_published_control_rejects_changes_to_evidence(change, monkeypatch):
    monkeypatch.syspath_prepend(str(BENCH))
    import train_check

    proof = json.loads(train_check.CONTROL.read_bytes())
    train_check.check_control(proof)
    control, reference = proof["control"], proof["reference"]
    if change == "timing":
        reference["stages"][2]["wallSec"] += 1
    elif change == "rolePolicy":
        reference["roleStorage"] = "perGame"
    elif change == "checkpoint":
        control["manifestSha256"] = "0" * 64
    elif change == "frameCount":
        control["folds"][1]["frames"] += 1
    elif change == "foldDigest":
        control["folds"][3]["sha256"] = control["folds"][0]["sha256"]
    elif change == "tieMismatch":
        control["folds"][-1]["matchesSmallPolicy"] = False
    else:
        control["folds"].reverse()
    with pytest.raises(AssertionError):
        train_check.check_control(proof)


def test_saved_fold_audit_checks_cutoffs_frames_and_outcomes(tmp_path, monkeypatch):
    import pyarrow as pa
    import pyarrow.parquet as pq

    monkeypatch.syspath_prepend(str(BENCH))
    from train_check import check_predictions

    (tmp_path / "soloq").mkdir()
    (tmp_path / "encoded").mkdir()
    matches = {
        "match_id": list("abcdefg"),
        "creation_ms": [0, 0, 10, 20, 30, 40, 50],
        "end_ms": [1, 10, 11, 21, 31, 41, 51],
    }
    results = [False] * 7
    source = tmp_path / "soloq/matches.parquet"
    pq.write_table(pa.table({**matches, "blue_win": results}), source)
    pq.write_table(
        pa.table({**matches, "frame_idx": [[1, 3]] * 7}),
        tmp_path / "encoded/games_index.parquet",
    )
    pq.write_table(pa.table({"slot": [1] * 12}), tmp_path / "c3_decisions.parquet")
    parts = []
    records = []
    for i, mid in enumerate("cdefg"):
        part = pa.table(
            {
                "match_id": [mid, mid],
                "frame_idx": [1, 3],
                "fold": [i, i],
                "champion_only": [0.25] * 2,
                "with_history": [0.25] * 2,
                "probability": [0.25] * 2,
            }
        )
        pq.write_table(part, tmp_path / f"fold{i + 1}.parquet")
        parts.append(part)
        records.append({"train": 1 if not i else i + 2, "heldOut": 1, "frames": 2})
    pq.write_table(pa.concat_tables(parts), tmp_path / "oof_c2.parquet")
    scores = {
        key: {"n": n, "logLoss": -math.log(0.75), "ece": 0.25}
        for key, n in (("champion_only", 5), ("with_history", 5), ("probability", 10))
    }
    report = {
        "inputs": {"matches": 7},
        "folds": records,
        "scores": {"oof": scores},
        "decisions": 12,
    }
    check_predictions(report, tmp_path)
    records[0]["train"] = 2  # A game ending exactly at the cutoff is ineligible.
    with pytest.raises(AssertionError):
        check_predictions(report, tmp_path)
    records[0]["train"] = 1
    results[-1] = True
    pq.write_table(pa.table({**matches, "blue_win": results}), source)
    with pytest.raises(AssertionError, match="logLoss"):
        check_predictions(report, tmp_path)
    results[-1] = False
    pq.write_table(pa.table({**matches, "blue_win": results}), source)
    parts[-1] = parts[-1].take([1, 0])
    pq.write_table(parts[-1], tmp_path / "fold5.parquet")
    pq.write_table(pa.concat_tables(parts), tmp_path / "oof_c2.parquet")
    with pytest.raises(AssertionError):
        check_predictions(report, tmp_path)
