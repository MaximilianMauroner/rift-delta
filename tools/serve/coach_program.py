"""Rebuild private Coach artifacts from one retained corpus without activating models."""

import argparse
import hashlib
import json
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import orjson

from . import archive_index, prepare_review, review_corpus


def freeze(root):
    """Seal the prospective reserve by ID. Never read labels or score the reserve here."""
    with sqlite3.connect(root / "index.db") as db:
        ids = [
            row[0]
            for row in db.execute(
                "SELECT DISTINCT mid FROM archive WHERE reason='holdout' AND region!='EUW1' AND start > 1797120000000 ORDER BY mid"
            )
        ]
    target = root / "reserve.json"
    if target.exists():
        ids = json.loads(target.read_text())
    elif ids:
        with target.open("x") as stream:
            json.dump(ids, stream)
    selected = {
        row["match_id"] for row in json.loads((root / "index.json").read_text())
    }
    if selected.intersection(ids):
        raise ValueError("Reserved evaluation game entered training")
    return {
        "games": len(ids),
        "sha256": hashlib.sha256(json.dumps(ids).encode()).hexdigest(),
    }


def reserve_arrivals(root, reference_index=None):
    """Exclude the first batch of late arrivals from all subsequent development joins."""
    target = root / "late-arrivals.json"
    if not target.exists() and reference_index is None:
        return 0
    index = root / "index.json"
    rows = orjson.loads(index.read_bytes())
    if target.exists():
        reserved = set(orjson.loads(target.read_bytes()))
    else:
        previous = {r["match_id"] for r in orjson.loads(reference_index.read_bytes())}
        if not previous:
            raise ValueError("Reference index must include development games")
        reserved = {r["match_id"] for r in rows} - previous
        if not reserved:
            return 0
        with target.open("xb") as stream:
            stream.write(orjson.dumps(sorted(reserved)))
    selected = [r for r in rows if r["match_id"] not in reserved]
    if len(selected) != len(rows):
        tmp = index.with_suffix(".tmp")
        tmp.write_bytes(orjson.dumps(selected))
        tmp.replace(index)
    return len(reserved)


def assemble_models(out, sources):
    """Bring fitted specialists together without overwriting another specialist's manifest."""
    path = out / "inference.json"
    manifest = json.loads(path.read_text())
    for label, source in sources.items():
        meta = json.loads((source / "inference.json").read_text())[label]
        if meta["format"] != "adapter-v1":
            raise ValueError(f"Unsupported checkpoint for {label}")
        files = {f"{label}-{meta['sha256']}.pkl": meta["sha256"]}
        if meta.get("onnx"):
            files[f"{label}-{meta['onnx']}.onnx"] = meta["onnx"]
        if meta.get("ratings"):
            files[f"pro-ratings-{meta['ratings']}.json"] = meta["ratings"]
        for name, digest in files.items():
            src = source / name
            if len(digest) != 64 or any(c not in "abcdef0123456789" for c in digest):
                raise ValueError("Invalid checkpoint digest")
            if hashlib.sha256(src.read_bytes()).hexdigest() != digest:
                raise ValueError(f"Checksum mismatch for {name}")
            if src.resolve() != (out / name).resolve():
                shutil.copyfile(src, out / name)
        manifest[label] = meta
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(manifest, indent=2))
    tmp.replace(path)


def evidence(forward, draft, actions, choices, ratings):
    folds = forward["folds"]
    held = ratings["held"]
    return {
        "chronology": len(folds) == 5
        and all(
            {
                "trainEnd",
                "tuneStart",
                "tuneEnd",
                "calibrationStart",
                "calibrationEnd",
                "testStart",
            }.issubset(f)
            and f["trainEnd"]
            < f["tuneStart"]
            <= f["tuneEnd"]
            < f["calibrationStart"]
            <= f["calibrationEnd"]
            < f["testStart"]
            for f in folds
        ),
        "timeline": forward["timeline"]["loss"] < 0.476,
        "calibration": forward["timeline"]["ece"] < 0.006,
        "history": forward["history"]["loss"] <= 0.675,
        "fullHistory": forward.get("fullHistory", {}).get("loss", 1) <= 0.668,
        "partialDraft": draft["partialWins"] == 5,
        "completeDraft": draft["completeWins"] == 5,
        "blindRisk": (actions["risk"]["splitCorrelation"] or 0) >= 0.7,
        "swap": (actions["swap"]["splitCorrelation"] or 0) >= 0.7,
        "transfer": choices["hiddenTransfer"]["validated"],
        "choices": all(
            choices["eligible"].get(k, False)
            for k in (
                "startingItems",
                "summonerSpells",
                "runePage",
                "offense",
                "flex",
                "defense",
                *(f"slot{i}" for i in range(1, 7)),
            )
        ),
        "shopOverlap": choices.get("shop", {}).get("waitAtLeast40", 0) > 0,
        "ratingCoverageAndLabelIndependence": held["counts"]["games"] > 0
        and held["outcomeFlipChanges"] == 0
        and held["groups"]["all"]["fallback"] == 0
        and ratings["coverage"]["roleFallback"] == 0
        and ratings["coverage"]["domainPrior"] == 0,
        "impactConservation": held["counts"].get("windows", 0) > 0
        and held["maxConservationError"] <= 1e-8,
    }


def assess(work, forward_dir=None):
    files = [
        str((forward_dir / "adjusted.json").relative_to(work))
        if forward_dir
        else "adjusted.json",
        "draft/draft-evaluation.json",
        "draft/draft-actions.json",
        "models/choice/validation.json",
        "rating/ratings-report.json",
    ]
    reports = {name: (work / name).read_bytes() for name in files}
    tests = evidence(*(json.loads(body) for body in reports.values()))
    for name in (
        "entities.json",
        "models/inference.json",
        "models/review-evaluation.json",
        "models/choice/manifest.json",
        "corpus/coverage.json",
        "gold.json",
        "values.json",
    ):
        reports[name] = (work / name).read_bytes()
    forward = json.loads(reports[files[0]])
    review = json.loads(reports["models/review-evaluation.json"])
    if (
        forward["corpus"] != review["corpus"]
        or forward["predictions"] != review["forward"]
        or forward.get("pressureHash") != review.get("pressureHash")
    ):
        raise ValueError("Review and forward evaluations disagree")
    for name in ("models/choice/validation.json", "rating/ratings-report.json"):
        specialist = json.loads(reports[name])
        if (
            specialist["corpus"] != forward["corpus"]
            or specialist["forecasts"] != forward["predictions"]["adjusted.npy"]
        ):
            raise ValueError(f"{name} uses different forward forecasts")
    entities = json.loads(reports["entities.json"])
    for kind in ("keystone", "summoners", "finalInventory"):
        hidden = entities[kind].get("hidden") or {}
        tests[kind + "Transfer"] = (
            hidden.get("playerGames", 0) > 0 and hidden["delta"] < 0
        )
    digest = json.loads(reports["models/inference.json"])["world_model"]["sha256"]
    if (
        json.loads(reports["rating/ratings-report.json"])["worldModel"] != digest
        or json.loads(reports["values.json"])["checkpoint"] != digest
    ):
        raise ValueError("Specialist evidence belongs to a different world model")
    report = {
        "checks": tests,
        "failed": [key for key, ok in tests.items() if not ok],
        "reports": {
            name: hashlib.sha256(body).hexdigest() for name, body in reports.items()
        },
        "scope": "Development checks only. No activation.",
        "reservedIds": {
            name: len(json.loads((work / "corpus" / name).read_bytes()))
            for name in ("reserve.json", "late-arrivals.json")
            if (work / "corpus" / name).exists()
        },
    }
    (work / "evidence.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report


def run(data, work, workers, extract_only, reference_index=None):
    root = work / "corpus"
    models = work / "models"
    ddragon = data / "raw/ddragon"
    archive_index.index(data, root, workers)
    print("retrospective reserve", reserve_arrivals(root, reference_index), flush=True)
    print("reserve", freeze(root), flush=True)
    prepare_review.prepare(root, workers, ddragon)
    review_corpus.assemble(root, data)
    if extract_only:
        return

    def execute(entry, **kwargs):
        command = [sys.executable]
        if entry.endswith(".py"):
            command.append(entry)
        else:
            command.extend(["-m", "tools.serve." + entry])
        for key, value in kwargs.items():
            command.extend(["--" + key, str(value)])
        subprocess.run(command, check=True)

    base = {"root": root, "ddragon": ddragon}
    execute(
        "tools/soloq/nn/forward_review.py",
        **base,
        out=work,
        threads=workers,
        pressure=root,
    )
    execute(
        "tools/soloq/nn/train_review.py",
        **base,
        out=models,
        threads=workers,
        oof=work / "oof.npy",
        pressure=root,
    )
    execute("validate_entities", **base, out=work / "entities.json")
    execute("draft_train", **base, out=work / "draft")
    execute("draft_actions", **base, out=work / "draft")
    execute("choice_extract", **base, out=work / "shop")
    execute(
        "choice_model",
        **base,
        extracted=work / "shop",
        out=models / "choice",
        oof=work / "adjusted.npy",
    )
    execute("ratings_corpus", root=root, out=root / "ratings.npy")
    execute(
        "ratings_train",
        root=root,
        models=models,
        out=work / "rating",
        oof=work / "adjusted.npy",
    )
    execute("role_gold", root=root, models=models, out=work / "gold.json")
    execute("review_values", root=root, models=models, out=work / "values.json")
    assemble_models(models, {"draft": work / "draft", "rating": work / "rating"})
    print(assess(work))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--extract-only", action="store_true")
    parser.add_argument("--reference-index", type=Path)
    run(**vars(parser.parse_args()))
