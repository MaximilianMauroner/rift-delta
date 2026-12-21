"""Time a visitor using both fresh models on Colab, with and without a prepared index."""

import argparse
import hashlib
import json
import math
import os
import re
import statistics
import subprocess
from pathlib import Path

from train_check import JOINT, digest, positive, sha

ROOT = Path(__file__).resolve().parents[3]
DEFAULT = JOINT.with_name("pipeline-visit.json")
TIMES = ("throughRequestMs", "responseMs", "verifyAndRenderMs")


def schedule(pairs):
    """Keep pairs adjacent and alternate the first page and first reader."""
    for pair in range(pairs):
        for offset in range(2):
            coach_first = (pair + offset) % 2
            order = ["coach", "pro"] if coach_first else ["pro", "coach"]
            modes = ("flat", "indexed")
            for mode in (reversed(modes) if (pair + coach_first) % 2 else modes):
                yield mode, order


def client_digest(dist):
    files = [dist / "index.html", *sorted(p for p in (dist / "assets").rglob("*") if p.is_file())]
    assert len(files) > 1
    hashes = [(p.relative_to(dist).as_posix(), sha(p)) for p in files]
    return hashlib.sha256(json.dumps(hashes).encode()).hexdigest()


def draft_digest(game):
    """Bind the submitted teams, patch and ten role-order picks to the snapshot."""
    roles = ("Top", "Jungle", "Mid", "Bot", "Support")
    turns, used = [], {"teamA": 0, "teamB": 0}
    for number, side in enumerate("brrbbrrbbr", 1):
        team = "teamA" if side == "b" else "teamB"
        i = used[team]
        champion = game["picks"][team][i]
        assert champion
        turns.append([number, "blue" if side == "b" else "red", roles[i], champion])
        used[team] += 1
    fields = [game["id"], game["seriesId"], game["patch"], game["teamA"]["id"], game["teamB"]["id"], turns]
    return hashlib.sha256(json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def check_snapshot(data, files, meta, game):
    """Bind the catalog and pages actually fetched by Chromium to the graded game."""
    assert files == sorted(set(files))
    assert {"ranking-summary.json", "matches/index.json"} <= set(files)
    hashes, catalogs = [], []
    for name in files:
        assert re.fullmatch(r"[a-zA-Z0-9_/-]+\.json", name) and not name.startswith("/")
        path = data / name
        raw = path.read_bytes()
        hashes.append((name, hashlib.sha256(raw).hexdigest()))
        doc = json.loads(raw)
        assert doc["artifactMeta"] == meta
        if doc["artifactKind"] == "match-history-catalog":
            catalogs.append((path.stem, doc))
    (scope, catalog), = catalogs
    series = catalog["series"][0]
    page = f"matches/pages/{scope}-{int(series['page'])}.json"
    assert page in files and series["id"] == game["seriesId"]
    rows = json.loads((data / page).read_bytes())["matches"]
    selected, = [g for g in rows if g["seriesId"] == series["id"] and g["gameNumber"] == 1]
    for field in ("id", "patch", "picks", "teamA", "teamB"):
        assert selected[field] == game[field]
    count = sum(s["gameCount"] for s in catalog["series"])
    assert count == catalog["gameCount"]
    return {
        "displayedScopeGames": count,
        "files": len(files),
        "sha256": hashlib.sha256(json.dumps(hashes).encode()).hexdigest(),
    }


def check_visits(report, joint, pairs):
    assert pairs >= 1 and len(report["runs"]) == 4 * pairs
    for key in ("manifests", "servingSha256", "index"):
        assert report[key] == joint[key]
    positive(report["index"]["prepareSec"])
    positive(report["index"]["bytes"])
    assert report["cpus"] == sorted(set(report["cpus"])) and report["cpus"]
    for key in ("rankingSummarySha256", "p1ModelSha256", "clientSha256", "draftSha256"):
        digest(report[key])
    snapshot = report["snapshot"]
    digest(snapshot["sha256"])
    assert snapshot["files"] >= 4
    assert 0 < snapshot["displayedScopeGames"] <= report["publicGames"]
    outputs = {}
    for run, (mode, order) in zip(report["runs"], schedule(pairs), strict=True):
        assert run["mode"] == mode
        assert run["workers"] == 1
        assert [s["product"] for s in run["stages"]] == order
        total = 0.0
        for stage in run["stages"]:
            product = stage["product"]
            for key in TIMES:
                positive(stage[key])
                total += stage[key]
            misses = stage["deadlineMisses"]
            assert type(misses) is int and 0 <= misses <= 6
            if misses:
                positive(stage["retryMs"])
                assert stage["retryMs"] >= misses * (5500 if product == "coach" else 9500)
                total += stage["retryMs"]
            else:
                assert stage["retryMs"] == 0
            digest(stage["wire"])
            if product == "coach":
                assert stage["points"] > 1
                for key in ("curve", "typed", "wire"):
                    assert stage[key] == joint["browser"]["coach"][key]
            else:
                assert stage["turns"] == 10
                assert stage["draftSha256"] == report["draftSha256"]
                digest(stage["render"])
            stable = {k: v for k, v in stage.items() if k not in (*TIMES, "retryMs", "deadlineMisses")}
            assert outputs.setdefault(product, stable) == stable
        assert math.isclose(total, run["totalMs"], abs_tol=1e-6, rel_tol=0)


def measure(args):
    from rift_ml.compute import require_colab

    require_colab()
    from review_startup import select_games

    os.umask(0o077)
    if args.out.exists():
        raise FileExistsError("Use a fresh output path")
    models = args.joint / "serving"
    joint = json.loads((args.joint / "joint.json").read_bytes())
    binary = args.bin / "rift-ml-serve"
    assert sha(binary) == joint["servingSha256"]
    for slot, manifest in joint["manifests"].items():
        assert sha(models / slot / "manifest.json") == manifest
    index = args.joint / "index" / (joint["index"]["receipt"] + ".json")
    assert index.stem == sha(index)
    queries, count = select_games(args.lake, 1)
    assert count == 1
    summary = args.data / "ranking-summary.json"
    meta = json.loads(summary.read_bytes())["artifactMeta"]
    assert meta["modelConfigHash"] == sha(models / "p1_state_space/model.json")
    catalog = json.loads((args.data / "matches/all.json").read_bytes())
    assert catalog["artifactMeta"] == meta
    first = catalog["series"][0]
    page = args.data / f"matches/pages/all-{int(first['page'])}.json"
    rows = json.loads(page.read_bytes())
    assert rows["artifactMeta"] == meta
    game, = [g for g in rows["matches"] if g["seriesId"] == first["id"] and g["gameNumber"] == 1]
    assert game["patch"] and all(game["picks"]["teamA"] + game["picks"]["teamB"])
    draft = draft_digest(game)
    runs = []
    report = {
        "manifests": joint["manifests"], "servingSha256": joint["servingSha256"],
        "index": joint["index"], "p1ModelSha256": meta["modelConfigHash"],
        "rankingSummarySha256": sha(summary), "clientSha256": client_digest(args.dist), "draftSha256": draft,
        "cpus": sorted(os.sched_getaffinity(0)),
        "publicGames": sum(s["gameCount"] for s in catalog["series"]), "runs": runs,
    }
    config = dict(binary=binary, models=models, catalog=args.catalog,
                  dist=args.dist, data=args.data, lake=args.lake, lookup=queries[0], draftSha256=draft)
    env = {k: os.environ[k] for k in ("PATH", "ORT_DYLIB_PATH") if k in os.environ}
    env.update(NODE_ENV="production", TSX_TSCONFIG_PATH=str(ROOT / "tsconfig.app.json"))
    for mode, order in schedule(args.pairs):
        payload = dict(config, order=order, index=index if mode == "indexed" else None)
        output = subprocess.check_output(
            ["node", "--import", "tsx", "tests/fixtures/coach/visit-client.mjs"],
            cwd=ROOT, env=env, input=json.dumps(payload, default=str).encode(),
        )
        run = json.loads(output)
        snapshot = check_snapshot(args.data, run.pop("dataFiles"), meta, game)
        assert report.setdefault("snapshot", snapshot) == snapshot
        runs.append(run)
        print(mode, *order, round(run["totalMs"]), "ms", flush=True)
    assert client_digest(args.dist) == report["clientSha256"]
    check_visits(report, joint, args.pairs)
    with args.out.open("x") as stream:
        json.dump(report, stream, sort_keys=True, indent=2, allow_nan=False)
        stream.write("\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("joint", "bin", "catalog", "dist", "data", "lake", "out"):
        parser.add_argument("--" + key, type=lambda s: Path(s).absolute())
    parser.add_argument("--pairs", type=int, default=3)
    args = parser.parse_args()
    if not __debug__ or args.pairs < 1:
        parser.error("Use positive pairs and enable assertions")
    if any(v is not None for k, v in vars(args).items() if k != "pairs"):
        if not all(vars(args).values()):
            parser.error("Specify all paths for a Colab visit or none to check the published results")
        measure(args)
        path = args.out
    else:
        path = DEFAULT
        ledger = (ROOT / "docs/model-program.md").read_text().splitlines()
        for key in ("pipeline-visit", "pipeline-visit-index"):
            row, = [line for line in ledger if line.startswith(f"| {key} |")]
            assert path.name in row and row.endswith(f"| {sha(path)} |")
        check_visits(json.loads(path.read_bytes()), json.loads(JOINT.read_bytes()), 3)
    runs = json.loads(path.read_bytes())["runs"]
    for first in ("pro", "coach"):
        group = [r for r in runs if r["stages"][0]["product"] == first]
        medians = {mode: statistics.median(r["totalMs"] for r in group if r["mode"] == mode)
                   for mode in ("flat", "indexed")}
        print(first, "first, median ms", medians, "speedup", medians["flat"] / medians["indexed"])
    print("Checked visitor measurements, SHA-256", sha(path))


if __name__ == "__main__":
    main()
