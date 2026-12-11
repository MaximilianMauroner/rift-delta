"""Show where the new win-probability model stands: its size, its games, its scores, and the games collected.

    python3 tools/soloq/nn/status.py          # a few seconds
    python3 tools/soloq/nn/status.py --full   # also sorts every archived game into trainable or not (about 2 minutes)

Scores are log loss: lower is better, and a coin flip scores 0.693. The status reads the runs of the best known
settings (`BEST_RUNS`) and the graded final exam (`EXAM`). Update both when a new configuration wins.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np

from player_history import DEFAULT_MIRROR

ROOT = Path("/home/codex/work/rift-delta")
ARTIFACTS = ROOT / ".agents/artifacts/soloq-nn-tier1"
BEST_NAME = "learning rate 5e-4, v5 inputs, detailed player history (dlr5)"
BEST_RUNS = [ARTIFACTS / f"tier1-screen5-20261211/runs/dlr5-{seed}" for seed in (1, 2, 3)]
EXAM = ARTIFACTS / "tier1-exam-20261211/test-primary-p.json"
EXAM_NAME = "detailed player history (histdetailb)"
V5_CARD = DEFAULT_MIRROR.parent / "frozen/game-state-v5/model-card.json"
COIN_FLIP = float(np.log(2))
SETS = (("earlyStop", "tuning set"), ("calibrate", "check set"))


def heading(text: str) -> None:
    print(f"\n{text}\n{'-' * len(text)}")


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
    log = json.loads((BEST_RUNS[0] / "train-log.json").read_text(encoding="utf8"))
    config, training = log["config"], log["training"]
    heading("New model (neural network)")
    print(f"Settings:        {BEST_NAME}")
    print(f"Size:            {log['parameters']:,} parameters, width {config['width']}, "
          f"{config['temporal_layers']} time layers, {config['heads']} attention heads")
    print(f"Inputs:          minute-by-minute game state, {config['v5_features']} current-model inputs, "
          f"{config['history_features']} player-history inputs per player")
    minutes = [json.loads((run / "train-log.json").read_text(encoding="utf8"))["seconds"] / 60 for run in BEST_RUNS]
    print(f"Training:        {len(BEST_RUNS)} copies (seeds); seed 1 was best after {log['best']['epoch']:g} passes over the data, "
          f"about {np.mean(minutes):.0f} GPU minutes each")

    heading("Games")
    splits = card["splits"]
    print(f"Training games:  {log['matches']['fit']:,}")
    for scope, count in log["fitScopes"].items():
        print(f"    {scope:12} {count:>7,}")
    for key, name in (("earlyStop", "Tuning set"), ("calibrate", "Check set"), ("test", "Final exam set")):
        print(f"{name + ':':16} {splits[key]['matches']:,} games, {splits[key]['frames']:,} minutes")
    manifest = ARTIFACTS / "tier1-screen5-20261211/history-detail.json"
    if manifest.exists():
        history = json.loads(manifest.read_text(encoding="utf8"))
        print(f"Player history:  built from {history['matches']:,} archived games")


def quality_section(card: dict) -> None:
    v5 = card["candidates"][card["selected"]]
    heading("How good (log loss, lower is better; coin flip 0.693)")
    print(f"{'':16}{'new model':>12}{'current (v5)':>14}{'difference':>12}{'new model right':>18}")
    for split, name in SETS:
        new = float(np.mean([score_log(run)[split]["calibrated"]["logLoss"] for run in BEST_RUNS]))
        old = v5[split]["logLoss"]
        accuracy = winner_accuracy(BEST_RUNS, split)
        print(f"{name:16}{new:>12.5f}{old:>14.5f}{new - old:>+12.5f}{accuracy:>17.1%}")
    if EXAM.exists():
        exam = json.loads(EXAM.read_text(encoding="utf8"))
        new = float(np.mean([seed["logLoss"] for seed in exam["seeds"]]))
        old = exam["baselineLogLoss"]
        print(f"{'Final exam set':16}{new:>12.5f}{old:>14.5f}{new - old:>+12.5f}{'':>17}   graded once: {EXAM_NAME}")
    print("\"right\" is the share of minutes where the favoured side goes on to win, for the seed-mean prediction.")


def collector_section() -> None:
    heading("Games collected")
    total = 0
    for out_root in sorted(ROOT.glob("data/raw/riot-archive-*")):
        platform = out_root.name.removeprefix("riot-archive-")
        env = {**os.environ, "COLLECT_PLATFORM": platform, "COLLECT_OUT_ROOT": str(out_root)}
        result = subprocess.run([sys.executable, "-B", str(ROOT / "tools/collect/collector.py"), "--summary"],
                                env=env, capture_output=True, text=True, check=False)
        if result.returncode:
            print(f"{platform.upper():6} summary failed: {result.stderr.strip()[-200:]}")
            continue
        summary = json.loads(result.stdout)
        total += summary["matchesArchived"]
        print(f"{summary['platform']:6} {summary['matchesArchived']:>8,} games   collector {summary['status']}")
    print(f"{'New':6} {total:>8,} games since the per-region collectors started")
    mirror = sum(1 for _ in DEFAULT_MIRROR.glob("*/matches/*.json.gz"))
    print(f"Mirror on this machine (what training reads): {mirror:,} games")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--full", action="store_true", help="Also count trainable games in every archive, tower included")
    args = parser.parse_args(argv)
    card = json.loads(V5_CARD.read_text(encoding="utf8"))
    model_section(card)
    quality_section(card)
    collector_section()
    if args.full:
        import inventory
        heading("Every archived game (trainable = allowed in training)")
        inventory.main(["--tower"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
