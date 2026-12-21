"""Audit the retained Coach checkpoint or compare two full fits on one Colab runtime.

With no arguments, check only the saved five-fold checkpoint. A measurement
through Chromium requires two complete private timing files on Colab.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path

from train_check import (
    DEFAULT, PLACEBO, SLOTS, WORKERS, check_artifacts, check_concurrent_fits,
    check_placebos, check_run, check_workers, digest, positive, public_run, sha,
)
from train_directory import fingerprint as clock_digest

PROGRESS = DEFAULT.with_name("pipeline-progress.json")
FIT_MODULES = ("build_paths", "estimator", "serve")
MODULES = (*FIT_MODULES, "validation")


def fingerprint(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def check_private_clocks(paths):
    """Bind each start time to the last durable stage of its own run."""
    records = []
    previous_end = 0
    for path in paths:
        marker = json.loads((path.parent / ".continuity.json").read_bytes())
        report = json.loads(path.read_bytes())
        # Clock.save seals the browser stage, then adds these two fields on
        # successful exit without overwriting the final continuity record.
        elapsed = report.pop("totalSec")
        positive(elapsed)
        positive(report.pop("peakRssKiB"))
        positive(marker["start"])
        assert report["stages"][-1]["name"] == "authenticatedChromium"
        assert report["stages"][-1]["elapsedSec"] == elapsed
        assert marker["timings"] == clock_digest(report), "Timing and continuity records disagree"
        assert previous_end <= marker["start"], "Overlapping runs"
        previous_end = marker["start"] + elapsed
        records.append(marker)
    return records


def check_inputs(before, after):
    """Compare private continuity records. Do not publish paths or machine IDs."""
    first, second = (dict(run["inputs"]) for run in (before, after))
    sources = first.pop("sources"), second.pop("sources")
    assert first["boot"] and first["files"] and first == second, "Runtime, inputs or assets changed"
    assert sources[0].keys() == sources[1].keys()
    changes = {name for name, old in sources[0].items() if sources[1][name] != old}
    modules = {}
    for module in MODULES:
        (name,) = [p for p in changes if p.endswith(f"/rift_ml/choices/{module}.py")]
        changes.remove(name)
        modules[module] = [s[name] for s in sources]
    assert not changes, "Unexpected source changes"
    return modules


def check_parallelism(before, after):
    """Allow the explicit C3 worker comparison on the same CPUs and memory."""
    first, second = dict(before), dict(after)
    limits = [first.pop("workers"), second.pop("workers")]
    assert first == second, "Host, CPU affinity or thread settings changed"
    assert all(type(count) is int for count in limits)
    assert 1 <= limits[0] <= limits[1] <= len(first["cpus"])
    return limits


def check_sources(report, original):
    assert report["referenceSha256"] == fingerprint(original)
    assert set(report["modules"]) == set(MODULES)
    for old, new in report["modules"].values():
        digest(old)
        digest(new)
        assert old != new


def check_progress(report, original):
    """Only accept the saved prefix. Never fill missing stages from the first fit."""
    assert set(report) == {"status", "referenceSha256", "modules", "checkpointSha256", "checkpoint"}
    assert report["status"] == "partial"
    check_run(original)
    check_sources(report, original)
    run = report["checkpoint"]
    assert report["checkpointSha256"] == clock_digest(run)
    unchanged = {
        "product", "inputs", "inputsSha256", "coverage", "config", "compute", "examples",
        "trainingExamples", "encodedRows", "native", "servingSha256", "folds", "roleStorage",
        "tableStorage",
    }
    assert set(run) == unchanged | {"hardware", "scores", "stages", "details"}
    assert run["product"] == "coach" and run["inputs"]["matches"] == 214247
    for key in unchanged:
        assert run[key] == original[key], key
    assert check_parallelism(original["hardware"], run["hardware"]) == [4, 8]
    assert set(run["scores"]) == {"c2"}
    score = dict(run["scores"]["c2"])
    positive(score.pop("p95Ms"))
    assert score == {k: v for k, v in original["scores"]["c2"].items() if k != "p95Ms"}
    names = [s["name"] for s in original["stages"]]
    assert [s["name"] for s in run["stages"]] == names[:names.index("fold5") + 1]
    elapsed = 0.0
    for stage in run["stages"]:
        positive(stage["wallSec"])
        assert 0 <= stage["load1"] < math.inf and 0 <= stage["cpuSec"] < math.inf
        elapsed += stage["wallSec"]
        assert math.isclose(elapsed, stage["elapsedSec"], rel_tol=0, abs_tol=1e-6)
    for detail in run["details"]:
        positive(detail["wallSec"])
    check_concurrent_fits(run)


def check_repeat(report, original):
    assert set(report) == {
        "referenceSha256", "repeat", "workerLimits", "sameRuntimeAndFiles", "modules",
    }
    check_sources(report, original)
    assert report["sameRuntimeAndFiles"] is True
    final = report["repeat"]
    for run in (original, final):
        check_run(run)
        assert run["product"] == "coach" and run["inputs"]["matches"] == 214247
        assert run["hardware"]["runtime"] == "Google Colab" and run["compute"]["device"] == "cuda"
        assert run["roleStorage"] == "perGame" and run["tableStorage"] == "linked"
        assert "choiceShards" not in run
    assert original["totalSec"] != final["totalSec"]
    assert report["workerLimits"] == check_parallelism(original["hardware"], final["hardware"])
    for key in ("inputs", "inputsSha256", "coverage", "config", "compute",
                "trainingExamples", "encodedRows", "native", "servingSha256", "folds",
                "decisions", "package", "shards"):
        assert original[key] == final[key], key
    for key in ("wire", "curve", "typed", "render"):
        assert original["browser"][key] == final["browser"][key], key
    for slot in SLOTS["coach"]:
        a, b = [r["scores"][slot[:2]] for r in (original, final)]
        if slot == "c2_world":
            # A latency percentile is a separate measurement, not a model score.
            a, b = (dict(x, p95Ms=None) for x in (a, b))
        assert a == b, slot
    assert original["scores"]["oof"] == final["scores"]["oof"]


def compare(paths):
    from rift_ml.compute import require_colab

    require_colab()
    assert paths[0].parent.resolve() != paths[1].parent.resolve()
    before, after = check_private_clocks(paths)
    original, final = map(public_run, paths)
    modules = check_inputs(before, after)
    report = dict(referenceSha256=fingerprint(original), repeat=final,
                  workerLimits=check_parallelism(original["hardware"], final["hardware"]),
                  sameRuntimeAndFiles=True, modules=modules)
    check_repeat(report, original)
    for path in paths:
        check_artifacts(json.loads(path.read_bytes()), path.parent)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compare", nargs=2, type=Path, metavar=("BEFORE", "AFTER"))
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    if not __debug__ or bool(args.compare) != bool(args.out):
        parser.error("Enable assertions and supply both --compare and --out, or neither")
    if args.compare:
        if args.out.exists():
            parser.error("Choose a fresh output file")
        report = compare(args.compare)
        with args.out.open("x") as stream:
            json.dump(report, stream, sort_keys=True, indent=2, allow_nan=False)
            stream.write("\n")
        print("Checked fresh Coach pair through Chromium, SHA-256", sha(args.out))
    else:
        original, = json.loads(DEFAULT.read_bytes())["coach"]
        report = json.loads(PROGRESS.read_bytes())
        check_progress(report, original)
        workers = json.loads(WORKERS.read_bytes())
        check_workers(workers)
        sources = [report["modules"][name][1] for name in FIT_MODULES]
        assert sources == workers["workerRuns"][0]["sourceSha256"]
        placebo = json.loads(PLACEBO.read_bytes())
        check_placebos(placebo)
        runs = placebo["placeboTrials"]["processes"]
        assert report["modules"]["validation"] == [r["validationSha256"] for r in runs[:2]]
        ledger = (DEFAULT.parents[1] / "model-program.md").read_text().splitlines()
        row, = [line for line in ledger if line.startswith("| pipeline-fit-progress |")]
        assert PROGRESS.name in row and row.endswith(f"| {sha(PROGRESS)} |")
        print("Checked partial Coach fit through fold 5 only, SHA-256", sha(PROGRESS))


if __name__ == "__main__":
    main()
