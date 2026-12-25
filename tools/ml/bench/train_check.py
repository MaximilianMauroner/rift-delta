"""Audit fresh fit-to-client timings offline, optionally rechecking private files."""

import argparse
import hashlib
import json
import math
import re
from pathlib import Path

DEFAULT = Path(__file__).resolve().parents[3] / "docs/soloq/pipeline-fit-timings.json"
CONTROL = DEFAULT.with_name("pipeline-roles.json")
EXAMPLES = DEFAULT.with_name("pipeline-examples.json")
EXPORTS = DEFAULT.with_name("pipeline-exports.json")
JOINT = DEFAULT.with_name("pipeline-joint.json")
DIRECT = DEFAULT.with_name("pipeline-direct.json")
SOLVER = DEFAULT.with_name("pipeline-solver.json")
WORKERS = DEFAULT.with_name("pipeline-workers.json")
PLACEBO = DEFAULT.with_name("pipeline-placebo.json")
PATHS = DEFAULT.with_name("pipeline-paths.json")
NATIVE = DEFAULT.with_name("pipeline-native.json")
SLOTS = {
    "pro": {"p1_state_space", "p2_rapm", "p3_pro_draft", "p4_style"},
    "coach": {"c1_entities", "c2_world", "c3_choices", "c4_draft", "c5_ratings"},
}
STAGES = {
    "pro": ["rebuildAndCheckTables", "fitEvaluateAndExport"],
    "coach": [
        "readAndStageTables",
        "examples",
        "encode",
        "entities",
        "world",
        "fold1",
        "fold2",
        "fold3",
        "fold4",
        "fold5",
        "coldStartEvaluation",
        "evaluateOOF",
        "decisions",
        "choices",
        "draft",
        "ratings",
    ],
}
RECOVERY = {"interruptionAndRecovery", "reencode"}


def digest(value):
    assert re.fullmatch("[0-9a-f]{64}", value)


def positive(value):
    assert type(value) in (float, int) and math.isfinite(value) and value > 0


def check_clock(run):
    expected = ["imports", *STAGES[run["product"]], "verifyAndPackage"]
    if run["product"] == "coach":
        expected.append("prepareIndex")
    expected.append("authenticatedChromium")
    seen, elapsed, boundaries = [], 0.0, {}
    interruptions = 0
    for record in run["stages"]:
        name, wall = record["name"], record["wallSec"]
        positive(wall)
        elapsed += wall
        assert math.isclose(record["elapsedSec"], elapsed, rel_tol=0, abs_tol=1e-6), (
            name
        )
        assert 0 <= record["load1"] < math.inf
        if name in RECOVERY:
            assert run["product"] == "coach" and seen and seen[-1] != expected[-1]
            if name == "interruptionAndRecovery":
                interruptions += 1
            else:
                assert interruptions and "encode" in seen and "world" not in seen
        else:
            seen.append(name)
            boundaries[name] = wall
    assert seen == expected, seen
    assert math.isclose(elapsed, run["totalSec"], rel_tol=0, abs_tol=1e-6)
    if "servingAttempt" in run:
        assert 0 <= run["servingAttempt"] <= run["index"]["attempt"] <= interruptions
    detail_names = []
    for item in run["details"]:
        positive(item["wallSec"])
        detail_names.append(item["name"])
    if run["product"] == "pro":
        assert detail_names == [
            "P1 replay and selection",
            "P2 ratings",
            "P3 draft",
            "P4 style",
        ]
        assert (
            sum(d["wallSec"] for d in run["details"])
            <= boundaries["fitEvaluateAndExport"]
        )
    else:
        if run.get("compute", {}).get("device") == "cuda":
            # CPU trees and GPU training finish in either order. Prove that
            # every interval belongs to its own fold before counting it.
            check_concurrent_fits(run)
        else:
            assert (
                detail_names
                == ["C1 pretraining", "C2 neural fit", "C2 tree fit"] * 6
                + ["C1 pretraining"] * 5
            )
            assert sum(d["wallSec"] for d in run["details"]) <= sum(
                boundaries[k]
                for k in (
                    "entities",
                    "world",
                    "coldStartEvaluation",
                    *(f"fold{i}" for i in range(1, 6)),
                )
            )
    browser = run["browser"]
    for field in ("wire", "render"):
        digest(browser[field])
    assert type(browser["deadlineMisses"]) is int and browser["deadlineMisses"] >= 0
    positive(browser["fetchMs"])
    positive(browser["renderMs"])
    assert (
        browser["fetchMs"] + browser["renderMs"]
        <= 1000 * boundaries["authenticatedChromium"]
    )


def check_concurrent_fits(run):
    compute = run["compute"]
    assert run["hardware"]["runtime"] == "Google Colab"
    assert compute["gpu"] and compute["cuda"] and compute["torch"]
    positive(compute["vramBytes"])
    assert compute["batchSize"] == 32 and type(compute["compile"]) is bool
    assert compute["neuralPrecision"] in {"bfloat16", "float16"}
    c1 = ["C1 pretraining"]
    c2 = ["C2 neural fit", "C2 tree fit"]
    expected = {
        "entities": c1,
        "world": c2,
        **{f"fold{i}": c1 + c2 for i in range(1, 6)},
        "coldStartEvaluation": c1 * 5,
    }
    remaining = list(run["details"])
    for stage in run["stages"]:
        names = expected.get(stage["name"])
        if not names:
            continue
        end = stage["elapsedSec"]
        start = end - stage["wallSec"]
        fits = [d for d in remaining if start - 1e-6 <= d["startSec"] < end]
        assert sorted(d["name"] for d in fits) == names, stage["name"]
        prior_end = start
        in_order = sorted(fits, key=lambda d: d["startSec"])
        if names[0] == c1[0]:
            assert in_order[0]["name"] == c1[0]
        for fit in in_order:
            finish = fit["startSec"] + fit["wallSec"]
            assert prior_end - 1e-6 <= fit["startSec"] and finish <= end + 1e-6
            if fit["name"] == "C1 pretraining":
                prior_end = finish
            remaining.remove(fit)
    assert not remaining


def check_coach(run):
    if "compute" in run:
        assert run["compute"]["device"] in {"cpu", "cuda"}
    inputs = run["inputs"]
    assert (
        set(inputs)
        == set(run["inputsSha256"])
        == {"matches", "history", "frames", "events"}
    )
    assert set(run["native"]) == {"ml-encode", "ml-choices"}
    for value in [*run["inputsSha256"].values(), *run["native"].values()]:
        digest(value)
    matches, frames = inputs["matches"], inputs["frames"]
    assert run.get("tableStorage", "copied") in {"copied", "linked"}
    assert run.get("roleStorage", "materialized") in {"materialized", "perGame"}
    if run.get("roleStorage") == "perGame":
        assert matches >= 2_000
        assert all(stage["name"] != "reencode" for stage in run["stages"])
    assert run["config"] == {"d": 32, "layers": 4, "epochs": 1, "trees": 60}
    assert run["examples"] == inputs["history"] == 10 * matches
    assert 0 < run["trainingExamples"] < run["examples"]
    assert frames <= run["encodedRows"] <= frames + matches
    assert run["browser"]["generation"] is None
    for field in ("typed", "curve"):
        digest(run["browser"][field])
    scores = run["scores"]
    assert set(scores) == {"c1", "c2", "oof", "c3", "c4", "c5"}
    assert set(scores["c1"]) == {"items", "runes", "spells", "shards"}
    for value in scores["c1"].values():
        positive(value)
    oof = scores["oof"]
    digest(oof["sha256"])
    assert len(run["folds"]) == oof["folds"] == 5
    held_out, predicted, last = 0, 0, 0
    for fold in run["folds"]:
        digest(fold["sha256"])
        assert last < fold["train"] <= matches - fold["heldOut"]
        assert 0 < fold["heldOut"] <= fold["frames"]
        last = fold["train"]
        held_out += fold["heldOut"]
        predicted += fold["frames"]
    assert held_out < matches and predicted <= frames
    for score, count in ((scores["c2"], matches - int(matches * 0.9)), (oof, held_out)):
        assert score["champion_only"]["n"] == score["with_history"]["n"] == count
    assert oof["probability"]["n"] == predicted
    assert run["decisions"] == scores["c3"]["decisions"] > held_out
    assert scores["c3"]["hidden"]["folds"] == 5
    positive(scores["c4"]["draft"])
    assert scores["c5"]["players"] > 0 and scores["c5"]["winFlips"] == 0
    index = run["index"]
    assert index["matches"] == matches and index["oof"] == held_out
    positive(index["bytes"])
    digest(index["receipt"])
    if "shards" in run:
        positive(run["shards"]["count"])
        digest(run["shards"]["sha256"])


def check_run(run):
    product = run["product"]
    digest(run["servingSha256"])
    positive(run["peakRssKiB"])
    hardware = run["hardware"]
    assert hardware["cpu"] and hardware["cpus"] and hardware["system"] == "Linux"
    for key in ("threads", "workers", "logicalCpus", "ramBytes"):
        positive(hardware[key])
    package = run["package"]
    assert package["slots"] == 9 and set(package["freshManifests"]) == SLOTS[product]
    positive(package["bytes"])
    for value in package["freshManifests"].values():
        digest(value)
    check_clock(run)
    if product == "coach":
        check_coach(run)
    else:
        evaluation = run["evaluation"]
        digest(evaluation["sha256"])
        assert (
            evaluation["games"]
            == run["inputs"]["pro_games"]
            >= evaluation["draftGames"]
            > 0
        )
        assert 0 < run["inputs"]["pro_series"] <= evaluation["games"]
        assert run["browser"]["turns"] == 10


def check_bundle(report):
    assert set(report) == {"pro", "coach"}
    assert len(report["pro"]) == 4 and len(report["coach"]) == 1
    (coach,) = report["coach"]
    for product, runs in report.items():
        for run in runs:
            assert run["product"] == product
            check_run(run)
            assert run["hardware"]["runtime"] == "Google Colab"
            assert run["servingSha256"] == coach["servingSha256"]
            assert "choiceShards" not in run
    for games, series, drafts in ((16154, 7711, 16056), (20004, 9347, 19897)):
        first, second = [r for r in report["pro"] if r["inputs"]["pro_games"] == games]
        assert first["inputs"]["pro_series"] == series
        assert first["evaluation"]["draftGames"] == drafts
        for key in ("inputs", "hardware", "evaluation", "package"):
            assert first[key] == second[key], key
        for key in ("wire", "render"):
            assert first["browser"][key] == second["browser"][key]
        assert first["stages"] != second["stages"], "duplicated repeat"
    assert coach["inputs"] == {
        "matches": 214247,
        "history": 2142470,
        "events": 243458466,
        "frames": 6401100,
    }
    assert coach["coverage"] == {
        "regions": 12,
        "patches": ["16.20", "16.21", "16.22", "16.23", "16.24"],
    }
    assert coach["roleStorage"] == "perGame"
    assert coach["compute"]["device"] == "cuda"
    assert coach["tableStorage"] == "linked"
    manifest = Path(__file__).resolve().parents[1] / "colab/coach-tables.json"
    frozen = json.loads(manifest.read_bytes())
    assert coach["inputsSha256"] == {k: v["sha256"] for k, v in frozen.items()}
    assert coach["shards"]["count"] > 0


def check_joint(report, coach, pro):
    """Bind the independent browser replay to the measured slots of both products."""
    assert coach["product"] == "coach" and pro["product"] == "pro"
    assert report["servingSha256"] == coach["servingSha256"] == pro["servingSha256"]
    expected = coach["package"]["freshManifests"] | pro["package"]["freshManifests"]
    assert set(expected) == SLOTS["coach"] | SLOTS["pro"]
    assert report["manifests"] == expected
    index = report["index"]
    assert index["matches"] == coach["inputs"]["matches"]
    assert index["oof"] == coach["scores"]["oof"]["with_history"]["n"]
    assert index["oofSha256"] == coach["scores"]["oof"]["sha256"]
    positive(index["prepareSec"])
    positive(index["bytes"])
    digest(index["receipt"])
    assert report["draftGames"] == pro["evaluation"]["draftGames"]
    for run, extra in ((coach, ("curve", "typed", "generation")), (pro, ("turns",))):
        observed = report["browser"][run["product"]]
        for key in ("wire", "render", *extra):
            assert observed[key] == run["browser"][key], (run["product"], key)
        assert type(observed["deadlineMisses"]) is int and observed["deadlineMisses"] >= 0


def check_examples(report):
    """Only compare complete reads of the same examples, in opposite orders."""
    assert set(report) == {"comparisons"}
    first, second = report["comparisons"]
    assert first["order"] == ["batched", "reference"]
    assert second["order"] == ["reference", "batched"]
    assert first["referenceSha256"] == second["referenceSha256"]
    digest(first["referenceSha256"])
    assert first["threads"] == second["threads"] == 6
    for run in (first, second):
        assert run["rows"] == 2142470
        assert run["fields"] == [
            "end_ms", "champion", "patch", "role", "profile",
            "items", "runes", "shards", "spells",
        ]
        assert set(run["wallSec"]) == {"batched", "reference"}
        for value in run["wallSec"].values():
            positive(value)
    assert first["wallSec"] != second["wallSec"]


def check_direct(report):
    """Keep the direct comparisons and solver audits on identical ordered decisions."""
    if "solverAudits" in report:
        before, after = audits = report["solverAudits"]
        runs = report["solverTimings"]
        digest(before["fitsSha256"])
        assert before["fitsSha256"] == after["fitsSha256"]
        assert all("directSec" not in run and "groupSec" not in run for run in audits)
        assert all("fitsSha256" not in run for run in runs)
        assert before["estimatorSha256"] == runs[1]["estimatorSha256"]
        assert after["estimatorSha256"] == runs[0]["estimatorSha256"]
        assert all(r["logisticFits"] == before["logisticFits"] for r in (*runs, after))
    else:
        audits = ()
        runs = report["direct"]
        a, b, c, d = (r["logisticFits"] for r in runs)
        assert a == d > b == c
    first, second, third, fourth = runs
    for run in (*audits, *runs):
        for key in ("decisionsSha256", "embeddingsSha256", "effectsSha256", "manifestSha256"):
            digest(run[key])
            assert run[key] == first[key], key
        for key in ("purchases", "groups", "arrays", "attempts", "supported"):
            positive(run[key])
            assert run[key] == first[key], key
        assert run["supported"] <= run["attempts"] <= run["purchases"]
        digest(run["estimatorSha256"])
        positive(run["logisticFits"])
    for run in runs:
        positive(run["directSec"])
        positive(run["groupSec"])
        assert run["directSec"] <= run["groupSec"]
    assert first["estimatorSha256"] == fourth["estimatorSha256"]
    assert second["estimatorSha256"] == third["estimatorSha256"] != first["estimatorSha256"]
    assert len({r["groupSec"] for r in runs}) == len(runs)


def check_workers(report):
    """Compare fresh item fits in both orders, including every group."""
    runs = report["workerRuns"]
    assert [run["workers"] for run in runs] == [8, 4, 4, 8]
    assert len({run["wallSec"] for run in runs}) == len(runs)
    original = runs[0]
    varying = {"workers", "wallSec", "cpuSec", "peakTreeRssBytes"}
    for run in runs:
        assert run["cpus"] == list(range(8))
        assert run["matches"] == 15146 and run["decisions"] == 2588942
        assert run["groups"] == 139 and run["cells"] >= run["groups"]
        positive(run["arrays"])
        for key in ("wallSec", "cpuSec", "peakTreeRssBytes"):
            positive(run[key])
        assert len(run["sourceSha256"]) == 3
        for key in ("decisionsSha256", "embeddingsSha256", "groupsSha256", "manifestSha256"):
            digest(run[key])
        for value in run["sourceSha256"]:
            digest(value)
        assert run.keys() == original.keys()
        for key in original.keys() - varying:
            assert run[key] == original[key], key


def check_placebos(report):
    """Every implementation must return the same ordered 64 float64 effects."""
    trials = report["placeboTrials"]
    assert set(trials) == {"threads", "processes"}
    original = trials["threads"][0]
    assert original["purchases"] == 152473 and original["sample"] == 17498
    assert original["draws"] == 64 and original["cpus"] == list(range(8))
    for key in ("decisionsSha256", "estimatorSha256", "effectsSha256"):
        digest(original[key])
    sources = {original["validationSha256"]}
    varying = {"validationSha256", "workers", "wallSec", "cpuSec", "peakTreeRssBytes"}
    for runs in trials.values():
        assert [run["workers"] for run in runs] == [1, 4, 1, 1, 4, 1]
        candidate = runs[1]["validationSha256"]
        sources.add(candidate)
        for i, run in enumerate(runs):
            assert run.keys() == original.keys()
            for key in original.keys() - varying:
                assert run[key] == original[key], key
            expected = original["validationSha256"] if i in (0, 5) else candidate
            assert run["validationSha256"] == expected
            digest(expected)
            for key in ("wallSec", "cpuSec", "peakTreeRssBytes"):
                positive(run[key])
    assert len(sources) == 3
    assert len({r["wallSec"] for runs in trials.values() for r in runs}) == 12


def check_paths(report, coach=None):
    """Separate exhaustive effect comparisons from screened ranking times."""
    ref, candidate = report["pathAudits"]
    timings = report["pathTimings"]
    assert len(timings) == 6
    assert ref["implementation"] == "independent" and candidate["implementation"] == "grouped"
    assert ref["sourceSha256"] != candidate["sourceSha256"]
    for run in (ref, candidate):
        assert run["workers"] == 1 and "wallSec" not in run
        effect = run["effects"]
        digest(effect["sha256"])
        assert 0 < effect["successful"] <= effect["attempts"]
        for key in ("successful", "attempts", "sha256"):
            assert effect[key] == ref["effects"][key], key
    assert 0 < candidate["effects"]["propensityCalls"] < ref["effects"]["propensityCalls"]
    for key in ("belowSample", "belowBalance"):
        assert 0 <= candidate["screened"][key] <= candidate["effects"]["successful"]
    for run in (ref, candidate, *timings):
        for key in ("purchases", "decisionsSha256", "cellsSha256", "confidence", "groupsByRole"):
            assert run[key] == ref[key], key
    implementations = (ref, candidate, candidate, candidate, candidate, ref)
    for run, source, workers in zip(timings, implementations, (1, 1, 4, 4, 1, 1), strict=True):
        assert run["workers"] == workers and "effects" not in run
        assert run["sourceSha256"] == source["sourceSha256"]
        assert run["estimatorSha256"] == source["estimatorSha256"]
        assert run["implementation"] == source["implementation"]
        positive(run["wallSec"])
    assert len({r["wallSec"] for r in timings}) == len(timings)
    full = report["fullPaths"]
    for run in (ref, candidate, full):
        assert len(run["sourceSha256"]) == 2
        digest(run["estimatorSha256"])
        for value in [*run["sourceSha256"], run["decisionsSha256"], run["cellsSha256"]]:
            digest(value)
        assert set(run["groupsByRole"]) == {"BOTTOM", "JUNGLE", "MIDDLE", "TOP", "UTILITY"}
        assert 0 < sum(run["confidence"].values()) <= sum(run["groupsByRole"].values()) <= run["purchases"]
    assert full["implementation"] == "grouped" and full["workers"] == 4
    assert full["sourceSha256"] == candidate["sourceSha256"]
    assert full["estimatorSha256"] == candidate["estimatorSha256"]
    assert full["purchases"] > ref["purchases"]
    positive(full["wallSec"])
    digest(full["verifiedAgainstManifest"])
    if coach:
        assert full["verifiedAgainstManifest"] == coach["package"]["freshManifests"]["c3_choices"]
        assert full["purchases"] <= coach["decisions"]


def check_native(report):
    """Require the retained comparisons, including error responses, on every route set."""
    assert report["runtime"] == "Google Colab"
    digest(report["codeSha256"])
    digest(report["parityHeldOutSha256"])
    for key in ("codeFiles", "collectorTests", "parityMatches", "parityHeldOutRows"):
        positive(report[key])
    for key in ("parityManifests", "rustManifests"):
        assert set(report[key]) == SLOTS["coach"] | SLOTS["pro"]
        for value in report[key].values():
            digest(value)
    for key in ("measuredBinaries", "releaseBinaries"):
        for value in report[key].values():
            digest(value)
    rust = report["rustTests"]
    assert rust["ignored"] == 0
    assert all(rust[k] is True for k in ("requireRetained", "rustfmt", "clippyDenyWarnings"))
    for key in ("retainedArtifacts", "hardening", "lake", "serve", "choices", "encode"):
        positive(rust[key])
    for key in ("lakeAndContracts", "nativeLakeEncodeChoices", "pro", "selectedNativeServe"):
        positive(report["pythonTests"][key])
    assert 0 < report["tolerance"] <= 1e-4
    assert set(report["parity"]) == {"c3-onnx", "degraded", "extra", "remount", "slim"}
    fresh = report["freshCoach"]
    for result in (*report["parity"].values(), fresh["parity"]):
        assert 0 < result["routes"] <= result["requests"] == result["statusMatches"]
        assert 0 < result["okResponses"] <= result["requests"]
        assert 0 <= result["maxAbsError"] <= report["tolerance"]
    assert fresh["matches"] == 214247
    assert set(fresh["manifests"]) == SLOTS["coach"] | SLOTS["pro"]
    assert fresh["servingSha256"] == report["measuredBinaries"]["serve"]
    for value in (fresh["rawParitySha256"], fresh["oofSha256"], *fresh["manifests"].values(),
                  *fresh["logsSha256"].values(), *fresh["testSources"].values()):
        digest(value)
    assert set(fresh["logsSha256"]) == {"servetests", "testsfinal", "clientcov2", "autocov"}
    assert set(fresh["testSources"]) == {"native_serve", "e2e_integration", "native_encode", "audit_fixes"}
    assert fresh["tests"] == dict(nativeServe=8, application=9, trainingAndEncoding=152,
                                  legacyPublishSkipped=1)
    coverage = fresh["coverage"]
    assert coverage["supported"] != coverage["missing"]
    assert coverage["postLock"] is True and coverage["missingPostLock"] is False
    assert coverage["missingBuildStatus"] == 422 and coverage["changed"] != coverage["unchanged"]


def check_exports(report):
    """Verify that rebuilding the same C3 model preserves the serving package."""
    digest(report["canonicalManifest"])
    positive(report["cells"])
    positive(report["arrays"])
    runs = report["controls"]
    assert len(runs) >= 2
    first = runs[0]
    assert first["inputs"]["matches"] == 640
    assert first["compute"]["device"] == "cuda"
    assert first["hardware"]["workers"] > 1
    for run in runs:
        check_run(run)
        assert run["product"] == "coach" and "choiceShards" not in run
        for key in ("inputs", "inputsSha256", "hardware", "compute", "native",
                    "servingSha256", "folds", "decisions"):
            assert run[key] == first[key], key
        for key in ("wire", "render", "curve", "typed"):
            assert run["browser"][key] == first["browser"][key], key
        for slot in SLOTS["coach"] - {"c3_choices"}:
            assert run["package"]["freshManifests"][slot] == first["package"]["freshManifests"][slot]
        for name, score in run["scores"].items():
            other = first["scores"][name]
            if name == "c2":
                # Latency varies even for byte-identical models.
                score, other = (dict(s, p95Ms=None) for s in (score, other))
            assert score == other, name
    for run in runs[-2:]:
        assert run["package"]["freshManifests"]["c3_choices"] == report["canonicalManifest"]
    assert runs[-1]["shards"] == runs[-2]["shards"]
    assert len({r["totalSec"] for r in runs}) == len(runs)


def compare_exports(paths):
    """On Colab, re-export the verified private controls without touching the originals."""
    import tempfile

    import numpy as np
    from rift_ml.choices.serve import ChoiceModel

    report = {"controls": []}
    for i, path in enumerate(paths):
        run = public_run(path)
        work = path.parent
        check_artifacts(json.loads(path.read_bytes()), work)
        model = ChoiceModel.load(work / "models/c3_choices")
        if i == 0:
            first = model
            report.update(cells=len(first.cells), arrays=len(first.arrays))
        assert model.cells == first.cells and model.arrays.keys() == first.arrays.keys()
        for key, array in model.arrays.items():
            original = first.arrays[key]
            np.testing.assert_array_equal(array, original, strict=True)
            assert array.tobytes() == original.tobytes(), key
        with tempfile.TemporaryDirectory() as scratch:
            model.export(scratch)
            digest_now = sha(Path(scratch) / "manifest.json")
            assert report.setdefault("canonicalManifest", digest_now) == digest_now
        report["controls"].append(run)
    check_exports(report)
    return report


def check_control(proof):
    """Compare independent refits and fold output bytes with the original small run."""
    assert set(proof) == {"reference", "lobbies", "control"}
    run, lobbies, control = (proof[k] for k in ("reference", "lobbies", "control"))
    check_run(run)
    assert run["product"] == "coach" and "choiceShards" not in run
    assert run.get("roleStorage", "materialized") == "materialized"
    assert (
        0 < run["inputs"]["matches"] == lobbies["matches"] == control["matches"] < 2000
    )
    assert 0 < control["train"] < lobbies["eligible"] <= control["matches"]
    assert lobbies["eligible"] == control["train"] + control["heldOut"]
    assert (
        lobbies["heldOut"]
        == control["heldOut"]
        == run["scores"]["c2"]["with_history"]["n"]
    )
    assert (
        lobbies["eligible"] <= lobbies["framesIncludingLobbies"] <= run["encodedRows"]
    )
    digest(lobbies["rolesSha256"])
    assert (
        lobbies["manifestSha256"]
        == control["manifestSha256"]
        == run["package"]["freshManifests"]["c2_world"]
    )
    assert control["treeMatrixPairs"] == 6
    assert 0 <= control["roleIndicatorsChangedByFolds"] <= lobbies["eligible"] * 10 * 2
    assert len(control["folds"]) == len(run["folds"])
    for paired, original in zip(control["folds"], run["folds"], strict=True):
        assert paired["matchesSmallPolicy"] is True
        for key in ("heldOut", "frames", "sha256"):
            assert paired[key] == original[key], key


def public_run(path):
    run = json.loads(path.read_bytes())
    check_run(run)
    # A running browser child has not yet contributed to os.times().
    run["stages"][-1].pop("cpuSec", None)
    if shards := run.pop("choiceShards", None):
        for key, value in shards.items():
            digest(key)
            digest(value)
        encoded = json.dumps(shards, sort_keys=True, separators=(",", ":")).encode()
        run["shards"] = {
            "count": len(shards),
            "sha256": hashlib.sha256(encoded).hexdigest(),
        }
    return run


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check_table_digests(lake, expected):
    """Re-read every input even when file identity and timestamps are unchanged."""
    for table, checksum in expected.items():
        assert sha(lake / f"{table}.parquet") == checksum, table


def check_predictions(run, work):
    """Reconstruct temporal membership and rescore the saved predictions from the lake."""
    import numpy as np
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    from rift_ml.choices.extract import decision_count
    from rift_ml.contracts.metrics import ece, log_loss

    fields = ["match_id", "creation_ms", "end_ms"]
    source = pq.read_table(
        work / "soloq/matches.parquet", columns=[*fields, "blue_win"]
    )
    index = pq.read_table(
        work / "encoded/games_index.parquet", columns=[*fields, "frame_idx"]
    )
    assert len(source) == len(index) == run["inputs"]["matches"]
    assert (
        len(source["match_id"].unique())
        == len(index["match_id"].unique())
        == len(index)
    )
    positions = pc.index_in(index["match_id"], value_set=source["match_id"])
    assert not positions.null_count
    source = source.take(positions)
    for field in fields:
        assert pc.all(pc.equal(source[field], index[field])).as_py(), field
    starts = source["creation_ms"].to_numpy()
    ends = source["end_ms"].to_numpy()
    assert np.all(starts[:-1] <= starts[1:]) and np.all(starts < ends)
    combined = pq.read_table(work / "oof_c2.parquet")
    offset = 0
    cohorts = np.array_split(np.unique(starts), 6)[1:]
    for i, (times, record) in enumerate(zip(cohorts, run["folds"], strict=True)):
        # A game still running at the cutoff must not be in the training set.
        assert int((ends < times[0]).sum()) == record["train"]
        start = int(np.searchsorted(starts, times[0]))
        stop = int(np.searchsorted(starts, times[-1], side="right"))
        held = index.slice(start, stop - start)
        assert len(held) == record["heldOut"]
        part = pq.read_table(work / f"fold{i + 1}.parquet")
        assert combined.slice(offset, len(part)).equals(part)
        assert (
            len(part) == record["frames"] and pc.all(pc.equal(part["fold"], i)).as_py()
        )
        lengths = pc.list_value_length(held["frame_idx"]).to_numpy()
        assert np.all(lengths > 0) and lengths.sum() == len(part)
        ids = held["match_id"].take(np.repeat(np.arange(len(held)), lengths))
        assert pc.all(pc.equal(part["match_id"], ids)).as_py()
        assert pc.all(
            pc.equal(part["frame_idx"], pc.list_flatten(held["frame_idx"]))
        ).as_py()
        offset += len(part)
    assert offset == len(combined)
    positions = pc.index_in(combined["match_id"], value_set=source["match_id"])
    assert not positions.null_count
    labels = source["blue_win"].take(positions).to_numpy()
    first = np.r_[True, np.diff(positions.to_numpy()) != 0]
    for key in ("champion_only", "with_history", "probability"):
        expected = run["scores"]["oof"][key]
        p = combined[key].to_numpy()
        if key != "probability":
            assert np.all(np.diff(p)[~first[1:]] == 0)
        rows = slice(None) if key == "probability" else first
        y, p = labels[rows], p[rows]
        assert len(p) == expected["n"]
        for name, score in (("logLoss", log_loss), ("ece", ece)):
            assert math.isclose(
                score(y, p), expected[name], abs_tol=1e-12, rel_tol=0
            ), (key, name)
    assert (
        decision_count(work / "c3_decisions.parquet")
        == run["decisions"]
    )


def check_artifacts(run, work):
    """Recheck the sealed package, source fits, and links between pipeline stages."""
    from rift_ml.contracts.manifest import MODEL_SLOTS, verify_manifest
    from rift_ml.serve.export import UNSERVED, check_entities

    models = work / "models"
    serving = work / (
        f"serving-{run['servingAttempt']}" if "servingAttempt" in run else "serving"
    )
    assert {p.name for p in serving.iterdir()} == set(MODEL_SLOTS)
    roots = {slot: serving / slot for slot in MODEL_SLOTS}
    check_entities(roots)
    for slot, path in roots.items():
        shipped = verify_manifest(path, slot)
        if slot in SLOTS[run["product"]]:
            assert sha(path / "manifest.json") == run["package"]["freshManifests"][slot]
            assert not (models / slot).is_symlink()
            trained = verify_manifest(models / slot, slot)
            for name in UNSERVED.get(slot, ()):
                trained["sha256"].pop(name, None)
            assert shipped == trained
    assert (
        sum(p.stat().st_size for p in serving.rglob("*") if p.is_file())
        == run["package"]["bytes"]
    )
    evaluation = models / "evaluation.json"
    if run["product"] == "pro":
        assert sha(evaluation) == run["evaluation"]["sha256"]
        return
    assert json.loads(evaluation.read_bytes()) == run["scores"]
    for number, fold in enumerate(run["folds"], 1):
        assert sha(work / f"fold{number}.parquet") == fold["sha256"]
    for key, value in run.get("choiceShards", {}).items():
        digest(key)
        shard = work / "shards" / key
        assert sha(shard / "manifest.json") == value
        verify_manifest(shard, "c3_choices")
    meta = json.loads((work / "encoded/games_x.json").read_bytes())
    assert (
        meta["n_games"] == run["inputs"]["matches"]
        and meta["n_rows"] == run["encodedRows"]
    )
    assert (work / "encoded/games_x.f32").stat().st_size == meta["n_rows"] * meta[
        "players"
    ] * meta["n_fields"] * 4
    index = run["index"]
    base = work / f"prepare-{index['attempt']}" if "attempt" in index else work
    folder = base / "index"
    pointer = folder / (index["receipt"] + ".json")
    assert sha(pointer) == index["receipt"]
    receipt = json.loads(pointer.read_bytes())
    assert receipt["matches"] == index["matches"]
    assert (
        receipt["oof"] == run["scores"]["oof"]["sha256"] == sha(work / "oof_c2.parquet")
    )
    assert receipt["index"] == sha(folder / "locations.parquet")
    assert sum(p.stat().st_size for p in folder.iterdir()) == index["bytes"]
    assert [s["sha256"] for s in receipt["sources"]] == [
        run["inputsSha256"][name] for name in ("matches", "frames", "events", "history")
    ]
    check_table_digests(work / "soloq", run["inputsSha256"])
    check_predictions(run, work)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument(
        "--compare-exports",
        nargs="+",
        type=Path,
        metavar="TIMINGS",
        help="on Colab compare 640-game controls, ending with two fresh canonical exports",
    )
    action.add_argument(
        "--compare-examples",
        nargs=2,
        type=Path,
        metavar=("BATCHED_FIRST", "REFERENCE_FIRST"),
        help="bundle both full C1 reader comparisons",
    )
    action.add_argument(
        "--compare-workers",
        nargs=4,
        type=Path,
        metavar=("EIGHT", "FOUR", "FOUR_AGAIN", "EIGHT_AGAIN"),
        help="bundle four complete C3 fits using the same decisions, in both orders",
    )
    action.add_argument(
        "--compare-placebos",
        nargs=12,
        type=Path,
        metavar="REPORT",
        help="bundle six randomized trials with threads and six with processes",
    )
    parser.add_argument(
        "path", nargs="?", type=Path, help="timings.json or a combined report"
    )
    action.add_argument(
        "--combine",
        nargs=5,
        type=Path,
        help="write four Pro runs and one Coach run to path",
    )
    action.add_argument(
        "--compare-control",
        nargs=2,
        type=Path,
        metavar=("TIMINGS", "VERIFICATION"),
        help="bundle the original small fit and the train_roles.py --refit result",
    )
    action.add_argument(
        "--artifacts",
        action="store_true",
        help="use the ML environment to verify the local files beside an individual timings.json",
    )
    args = parser.parse_args()
    if not __debug__:
        parser.error("run with assertions enabled")
    if args.compare_exports:
        if not args.path or args.path in args.compare_exports:
            parser.error("specify a separate output path for the export comparisons")
        from rift_ml.compute import require_colab

        require_colab()
        report = compare_exports(args.compare_exports)
        args.path.write_text(
            json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        )
    if inputs := args.compare_examples or args.compare_workers or args.compare_placebos:
        if not args.path or args.path.resolve() in {p.resolve() for p in inputs}:
            parser.error("specify a separate output path for the comparisons")
        runs = [json.loads(p.read_bytes()) for p in inputs]
        if args.compare_placebos:
            report = {"placeboTrials": {"threads": runs[:6], "processes": runs[6:]}}
            check_placebos(report)
        elif args.compare_workers:
            report = {"workerRuns": runs}
            check_workers(report)
        else:
            report = {"comparisons": runs}
            check_examples(report)
        args.path.write_text(
            json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        )
    if args.artifacts and not args.path:
        parser.error("--artifacts requires an individual run path")
    if args.artifacts:
        from rift_ml.compute import require_colab

        require_colab()
    if args.compare_control:
        if not args.path or args.path in args.compare_control:
            parser.error("specify a separate output path for the control")
        timing, verification = args.compare_control
        report = json.loads(verification.read_bytes())
        report["reference"] = public_run(timing)
        check_control(report)
        args.path.write_text(
            json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        )
    if args.combine:
        if not args.path or args.path in args.combine:
            parser.error("specify a separate output path")
        report = {"pro": [], "coach": []}
        for path in args.combine:
            run = public_run(path)
            report[run["product"]].append(run)
        check_bundle(report)
        args.path.write_text(
            json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        )
    raw = (args.path or DEFAULT).read_bytes()
    report = json.loads(raw)
    checksum = hashlib.sha256(raw).hexdigest()
    if "product" in report and args.path:
        check_run(report)
        if args.artifacts:
            check_artifacts(report, args.path.parent)
    elif args.artifacts:
        parser.error("--artifacts cannot inspect a combined report")
    elif "lobbies" in report:
        check_control(report)
    elif "comparisons" in report:
        check_examples(report)
    elif "controls" in report:
        check_exports(report)
    elif "direct" in report or "solverAudits" in report:
        check_direct(report)
    elif "workerRuns" in report:
        check_workers(report)
    elif "placeboTrials" in report:
        check_placebos(report)
    elif "pathAudits" in report:
        check_paths(report)
    elif "parity" in report:
        check_native(report)
    else:
        check_bundle(report)
    if not args.path:
        control = CONTROL.read_bytes()
        check_control(json.loads(control))
        examples = EXAMPLES.read_bytes()
        check_examples(json.loads(examples))
        exports = EXPORTS.read_bytes()
        check_exports(json.loads(exports))
        joint = JOINT.read_bytes()
        pro = next(r for r in report["pro"] if r["inputs"]["pro_games"] == 20004)
        check_joint(json.loads(joint), report["coach"][0], pro)
        direct, paths, native = (json.loads(p.read_bytes()) for p in (DIRECT, PATHS, NATIVE))
        check_direct(direct)
        solver = json.loads(SOLVER.read_bytes())
        check_direct(solver)
        before, after = solver["solverAudits"]
        for key in ("decisionsSha256", "embeddingsSha256", "estimatorSha256", "logisticFits",
                    "effectsSha256", "manifestSha256", "attempts", "supported"):
            assert before[key] == direct["direct"][1][key], key
        assert after["estimatorSha256"] == paths["fullPaths"]["estimatorSha256"]
        worker_report = json.loads(WORKERS.read_bytes())
        check_workers(worker_report)
        worker = worker_report["workerRuns"][0]
        for key in ("decisionsSha256", "embeddingsSha256"):
            assert worker[key] == after[key], key
        build, serve = paths["fullPaths"]["sourceSha256"]
        assert worker["sourceSha256"] == [build, after["estimatorSha256"], serve]
        placebo = json.loads(PLACEBO.read_bytes())
        check_placebos(placebo)
        for key in ("decisionsSha256", "estimatorSha256", "purchases"):
            assert placebo["placeboTrials"]["processes"][0][key] == after[key], key
        check_paths(paths, report["coach"][0])
        assert direct["direct"][0]["decisionsSha256"] == paths["pathAudits"][0]["decisionsSha256"]
        check_native(native)
        assert native["measuredBinaries"]["serve"] == pro["servingSha256"]
        bundle = json.loads(joint)
        fresh = native["freshCoach"]
        assert fresh["manifests"] == bundle["manifests"]
        for key in ("matches", "oofSha256"):
            assert fresh[key] == bundle["index"][key]
        ledger = (DEFAULT.parents[1] / "model-program.md").read_text().splitlines()
        for key, path, value in (
            ("pipeline-fit-pro", DEFAULT, checksum),
            ("pipeline-fit-coach", DEFAULT, checksum),
            ("pipeline-colab", DEFAULT, checksum),
            ("pipeline-fit-gpu", DEFAULT, checksum),
            ("pipeline-fit-roles", CONTROL, hashlib.sha256(control).hexdigest()),
            ("pipeline-examples", EXAMPLES, hashlib.sha256(examples).hexdigest()),
            ("pipeline-packaging", EXPORTS, hashlib.sha256(exports).hexdigest()),
            ("pipeline-fit-joint", JOINT, hashlib.sha256(joint).hexdigest()),
            ("pipeline-direct", DIRECT, sha(DIRECT)),
            ("pipeline-item-solver", SOLVER, sha(SOLVER)),
            ("pipeline-parallel", WORKERS, sha(WORKERS)),
            ("pipeline-placebo", PLACEBO, sha(PLACEBO)),
            ("pipeline-paths", PATHS, sha(PATHS)),
            ("pipeline-native", NATIVE, sha(NATIVE)),
            ("pipeline-client-coverage", NATIVE, sha(NATIVE)),
        ):
            (row,) = [line for line in ledger if line.startswith(f"| {key} |")]
            assert path.name in row and row.endswith(f"| {value} |"), key
    print("Checked fit-to-client timings, SHA-256", checksum)


if __name__ == "__main__":
    main()
