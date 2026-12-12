"""Show where the new win-probability model stands: its size, its games, its scores, and the games collected.

    python3 tools/soloq/status.py          # a few seconds
    python3 tools/soloq/status.py --full   # also sorts every archived game into trainable or not (about 2 minutes)

After a Riot API key change, restart the collectors and check that each one is running on the new key:

    systemctl --user restart rift-delta-collect.target
    python3 tools/soloq/status.py

Run it from the main checkout, which holds `data/` and `.agents/artifacts/`. Scores are log loss: lower is
better, and a coin flip scores 0.693. The status reads the runs of the best known settings (`BEST_RUNS`) and
the graded final exam (`EXAM`). Update both when a new configuration wins.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import zlib
from collections import Counter
from datetime import datetime, timedelta, timezone
from multiprocessing import Pool
from pathlib import Path

import numpy as np

ARCHIVE_STALL = timedelta(minutes=30)
ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / ".agents/artifacts/soloq-nn-tier1"
MIRROR = ROOT / "data/derived/soloq/mirror"
TOWER_COPY = ROOT / "data/derived/soloq/tower-copy"
V5_DIR = ROOT / "data/derived/soloq/frozen/game-state-v5"
BEST_NAME = "learning rate 5e-4, v5 inputs, detailed player history (dlr5)"
BEST_RUNS = [ARTIFACTS / f"tier1-screen5-20261211/runs/dlr5-{seed}" for seed in (1, 2, 3)]
HISTORY_MANIFEST = ARTIFACTS / "tier1-screen5-20261211/history-detail.json"
EXAM = ARTIFACTS / "tier1-exam-20261211/test-primary-p.json"
EXAM_NAME = "detailed player history (histdetailb)"
SETS = (("earlyStop", "tuning set"), ("calibrate", "check set"))
# Same scopes as GAME_STATE_EMBARGOES in the model tools: no game-state input may come from these.
EMBARGOES = {("EUW1", "16.24")}
TOWER = "tower:/mnt/disk3/rift-delta"
TOWER_ARCHIVES = ("riot-archive", "riot-archive-na1", "riot-archive-euw1", "riot-archive-kr", "riot-archive-sg2")
REASONS = ("trainable", "evaluation split", "after fit cutoff", "embargoed", "remake", "not ranked solo")


def heading(text: str) -> None:
    print(f"\n{text}\n{'-' * len(text)}")


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf8"))


def score_log(run: Path) -> dict:
    text = (run / "score.log").read_text(encoding="utf8")
    return json.loads(text[text.index("{"):])


def winner_accuracy(runs: list[Path], split: str) -> float:
    """Share of minutes where the side the seed-mean model favours goes on to win."""
    total = None
    for run in runs:
        with np.load(run / "predictions.npz") as stored:
            keep = stored["split"] == split
            p, y = stored["p"][keep], stored["y"][keep]
        total = p if total is None else total + p
    return float(np.mean((total / len(runs) > 0.5) == (y > 0.5)))


def model_section(card: dict) -> None:
    logs = [read_json(run / "train-log.json") for run in BEST_RUNS]
    log, config = logs[0], logs[0]["config"]
    heading("New model (neural network)")
    print(f"Settings:        {BEST_NAME}")
    print(f"Size:            {log['parameters']:,} parameters, width {config['width']}, "
          f"{config['temporal_layers']} time layers, {config['heads']} attention heads")
    print(f"Inputs:          minute-by-minute game state, {config['v5_features']} current-model inputs, "
          f"{config['history_features']} player-history inputs per player")
    passes = ", ".join(f"{entry['best']['epoch']:g}" for entry in logs)
    minutes = np.mean([entry["seconds"] for entry in logs]) / 60
    print(f"Training:        {len(logs)} copies (seeds), best after {passes} passes over the data, "
          f"about {minutes:.0f} GPU minutes each")

    heading("Games")
    print(f"Training games:  {log['matches']['fit']:,}")
    for scope, count in log["fitScopes"].items():
        print(f"    {scope:12} {count:>7,}")
    splits = card["splits"]
    for key, name in (("earlyStop", "Tuning set"), ("calibrate", "Check set"), ("test", "Final exam set")):
        print(f"{name + ':':16} {splits[key]['matches']:,} games, {splits[key]['frames']:,} minutes")
    if HISTORY_MANIFEST.exists():
        print(f"Player history:  built from {read_json(HISTORY_MANIFEST)['matches']:,} archived games")


def quality_section(card: dict) -> None:
    v5 = card["candidates"][card["selected"]]
    heading("How good (log loss, lower is better; coin flip 0.693)")
    print(f"{'':16}{'new model':>12}{'current (v5)':>14}{'difference':>12}{'new model right':>18}")
    for split, name in SETS:
        new = float(np.mean([score_log(run)[split]["calibrated"]["logLoss"] for run in BEST_RUNS]))
        old = v5[split]["logLoss"]
        print(f"{name:16}{new:>12.5f}{old:>14.5f}{new - old:>+12.5f}{winner_accuracy(BEST_RUNS, split):>17.1%}")
    if EXAM.exists():
        exam = read_json(EXAM)
        new = float(np.mean([seed["logLoss"] for seed in exam["seeds"]]))
        old = exam["baselineLogLoss"]
        print(f"{'Final exam set':16}{new:>12.5f}{old:>14.5f}{new - old:>+12.5f}{'':>17}   graded once: {EXAM_NAME}")
    print('"right" is the share of minutes where the favoured side goes on to win, for the seed-mean prediction.')


def unit_state(platform: str) -> str:
    """The systemd state of a platform's collector, or "" where systemd does not run it."""
    try:
        result = subprocess.run(["systemctl", "--user", "show", f"rift-delta-collect@{platform}.service",
                                 "-p", "ActiveState", "--value"], capture_output=True, text=True, check=False)
    except FileNotFoundError:
        return ""
    return result.stdout.strip() if result.returncode == 0 else ""


def collector_problems(summary: dict, unit: str) -> list[str]:
    problems = []
    if unit and unit != "active":
        problems.append(f"service {unit}")
    if summary["status"] != "running":
        problems.append(f"stopped: {summary['lastStopReason'] or summary['status']}")
    elif unit and unit != "active":
        problems.append("state.json still says running")
    elif summary["pendingMatches"]:
        since = datetime.fromisoformat(summary["lastArchivedAt"] or summary["startedAt"])
        elapsed = datetime.now(timezone.utc) - since
        if elapsed >= ARCHIVE_STALL:
            problems.append(f"no archive for {elapsed // timedelta(minutes=1)} min with {summary['pendingMatches']:,} pending")
    if summary.get("keyIsCurrent") is False:
        problems.append("started with an older key, restart it")
    elif "keyIsCurrent" not in summary:
        problems.append("key unknown, restart once to record it")
    return problems


def collector_section() -> None:
    heading("Games collected")
    total, key_problem = 0, False
    for out_root in sorted(ROOT.glob("data/raw/riot-archive-*")):
        platform = out_root.name.removeprefix("riot-archive-")
        env = {**os.environ, "COLLECT_PLATFORM": platform, "COLLECT_OUT_ROOT": str(out_root),
               "COLLECT_ENV_FILE": str(ROOT / ".env")}
        result = subprocess.run([sys.executable, "-B", str(ROOT / "tools/collect/collector.py"), "--summary"],
                                env=env, capture_output=True, text=True, check=False)
        if result.returncode:
            print(f"{out_root.name}: summary failed: {result.stderr.strip()[-200:]}")
            continue
        summary = json.loads(result.stdout)
        total += summary["matchesArchived"]
        problems = collector_problems(summary, unit_state(platform))
        key_problem |= not summary.get("keyIsCurrent") or summary["status"] == "paused_key_expired"
        verdict = "OK, running on the current key" if not problems else "CHECK: " + "; ".join(problems)
        if forbidden := summary["errors"].get("http_403", 0):
            verdict += f" ({forbidden:,} single HTTP 403s skipped so far)"
        print(f"{summary['platform']:6} {summary['matchesArchived']:>8,} games   last game {summary['lastArchivedAt'] or 'never'} "
              f"  last write {summary['updatedAt']}   {verdict}")
    print(f"{'New':6} {total:>8,} games since the per-region collectors started")
    if key_problem:
        print("After a key change: systemctl --user restart rift-delta-collect.target, wait a minute, run this again.")
    mirror = sum(1 for _ in MIRROR.glob("*/matches/*.json.gz"))
    print(f"Mirror on this machine (what training reads): {mirror:,} games")


def match_info(path: Path) -> dict:
    """Inflate only through the start of the timeline, then decode the match info."""
    inflate, data = zlib.decompressobj(zlib.MAX_WBITS | 16), b""
    with path.open("rb") as handle:
        while chunk := handle.read(1 << 15):
            data += inflate.decompress(chunk)
            timeline = re.search(rb'"timeline"\s*:', data)
            if timeline:
                data = data[:timeline.start()]
                break
    match = re.search(rb'"match"\s*:\s*', data)
    if match is None:
        raise ValueError(f"{path} has no match object")
    return json.JSONDecoder().raw_decode(data[match.end():].decode("utf8"))[0]["info"]


def classify(path: Path, v5: tuple[str, str, set[str], int]) -> tuple[str, str, str]:
    """A v5-platform game trains only if it is in the v5 fit split, or an extra created no later than its last game."""
    v5_platform, v5_patch, v5_ids, fit_end = v5
    info = match_info(path)
    match_id = path.name.removesuffix(".json.gz")
    platform = match_id.split("_")[0]
    patch = ".".join(info["gameVersion"].split(".")[:2])
    after_fit = int(info["gameCreation"]) > fit_end
    if info["queueId"] != 420:
        return platform, patch, "not ranked solo"
    if any(player.get("gameEndedInEarlySurrender") for player in info["participants"]):
        return platform, patch, "remake"
    if (platform, patch) in EMBARGOES:
        return platform, patch, "embargoed"
    if platform != v5_platform or not after_fit:
        return platform, patch, "trainable"
    if match_id in v5_ids and patch == v5_patch:
        return platform, patch, "evaluation split"
    return platform, patch, "after fit cutoff"


def inventory_section(card: dict) -> None:
    heading("Every archived game (trainable = allowed in training)")
    compare = [f"--compare-dest={directory}/" for directory in sorted(MIRROR.glob("*/matches"))]
    for name in TOWER_ARCHIVES:
        (TOWER_COPY / name).mkdir(parents=True, exist_ok=True)
        subprocess.run(["rsync", "-a", *compare, f"{TOWER}/{name}/matches/", f"{TOWER_COPY / name}/"], check=True)
    paths: dict[str, Path] = {}
    for directory in [*sorted(MIRROR.glob("*/matches")), *sorted(TOWER_COPY.glob("*"))]:
        for path in directory.glob("*.json.gz"):
            paths.setdefault(path.name, path)
    v5_ids = set((V5_DIR / "dataset-match-ids.txt").read_text(encoding="utf8").split())
    v5 = (card["platform"], card["patch"], v5_ids, int(card["splits"]["train"]["lastGameCreation"]))
    with Pool(4) as pool:
        counts = Counter(pool.starmap(classify, ((path, v5) for path in paths.values()), chunksize=256))
    print(f"{'platform':8} {'patch':6}" + "".join(f"{reason:>18}" for reason in REASONS))
    for platform, patch in sorted({(platform, patch) for platform, patch, _ in counts}):
        print(f"{platform:8} {patch:6}" + "".join(f"{counts[platform, patch, reason]:>18,}" for reason in REASONS))
    totals = Counter()
    for (_, _, reason), count in counts.items():
        totals[reason] += count
    print(f"{'all':15}" + "".join(f"{totals[reason]:>18,}" for reason in REASONS) + f"   ({sum(totals.values()):,} games)")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--full", action="store_true", help="Also copy new tower offloads and count trainable games")
    args = parser.parse_args(argv)
    card = read_json(V5_DIR / "model-card.json")
    model_section(card)
    quality_section(card)
    collector_section()
    if args.full:
        inventory_section(card)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
