"""Count every archived game by platform and patch, and say which ones Tier 1 may train on.

    python3 tools/soloq/nn/inventory.py [--tower]

`--tower` first copies the collector offloads on tower that the mirror lacks into `--tower-copy`.
A match of the frozen v5 platform is `trainable` only in the v5 `fit` split or as an extra created
no later than the last `fit` match (the `views.py` rule).
"""

from __future__ import annotations

import argparse
import subprocess
from collections import Counter
from multiprocessing import Pool
from pathlib import Path

from player_history import DEFAULT_MIRROR, GAME_STATE_EMBARGOES, match_part
from views import load_frozen

FROZEN_DIR = DEFAULT_MIRROR.parent / "frozen" / "game-state-v5"
TOWER = "tower:/mnt/disk3/rift-delta"
TOWER_ARCHIVES = ("riot-archive", "riot-archive-na1", "riot-archive-euw1", "riot-archive-kr", "riot-archive-sg2")
REASONS = ("trainable", "evaluation split", "after fit cutoff", "embargoed", "remake", "not ranked solo")


def classify(path: Path, frozen) -> tuple[str, str, str]:
    info = match_part(path)["info"]
    match_id = path.name.removesuffix(".json.gz")
    platform = match_id.split("_")[0]
    patch = ".".join(info["gameVersion"].split(".")[:2])
    created = int(info["gameCreation"])
    if info["queueId"] != 420:
        reason = "not ranked solo"
    elif any(player.get("gameEndedInEarlySurrender") for player in info["participants"]):
        reason = "remake"
    elif (platform, patch) in GAME_STATE_EMBARGOES:
        reason = "embargoed"
    elif platform != frozen.platform:
        reason = "trainable"
    elif match_id in frozen.match_ids and patch == frozen.patch:
        reason = "trainable" if created <= frozen.last_game_creation[0] else "evaluation split"
    else:
        reason = "trainable" if created <= frozen.last_game_creation[0] else "after fit cutoff"
    return platform, patch, reason


def sync_tower(copy: Path, mirror: Path) -> None:
    compare = [f"--compare-dest={directory}/" for directory in sorted(mirror.glob("*/matches"))]
    for name in TOWER_ARCHIVES:
        (copy / name).mkdir(parents=True, exist_ok=True)
        subprocess.run(["rsync", "-a", *compare, f"{TOWER}/{name}/matches/", f"{copy / name}/"], check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--mirror", type=Path, default=DEFAULT_MIRROR)
    parser.add_argument("--tower-copy", type=Path, default=DEFAULT_MIRROR.parent / "tower-copy")
    parser.add_argument("--tower", action="store_true", help="Copy new tower offloads first")
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args(argv)
    if args.tower:
        sync_tower(args.tower_copy, args.mirror)
    paths: dict[str, Path] = {}
    for directory in [*sorted(args.mirror.glob("*/matches")), *sorted(args.tower_copy.glob("*"))]:
        for path in directory.glob("*.json.gz"):
            paths.setdefault(path.name, path)
    frozen = load_frozen(FROZEN_DIR)
    with Pool(args.workers) as pool:
        rows = pool.starmap(classify, ((path, frozen) for path in paths.values()), chunksize=256)
    counts = Counter(rows)
    print(f"{'platform':8} {'patch':6}" + "".join(f"{reason:>18}" for reason in REASONS))
    for platform, patch in sorted({(platform, patch) for platform, patch, _ in counts}):
        print(f"{platform:8} {patch:6}" + "".join(f"{counts[platform, patch, reason]:>18,}" for reason in REASONS))
    totals = Counter(reason for _, _, reason in rows)
    print(f"{'all':15}" + "".join(f"{totals[reason]:>18,}" for reason in REASONS) + f"   ({len(rows):,} games)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
