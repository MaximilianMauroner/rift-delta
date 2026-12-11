#!/usr/bin/env python3
"""Build pre-game player histories from local match archives, without reading timelines."""

from __future__ import annotations

import argparse
import heapq
import json
import math
import re
import subprocess
import zlib
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from functools import partial
from multiprocessing import Pool
from pathlib import Path

import numpy as np

from pack_shards import sha256_file

PLATFORMS = ("EUW1", "NA1")
GAME_STATE_EMBARGOES = (("EUW1", "16.24"),)
FEATURE_NAMES = ("historyGames", "championGames", "championWinRate", "firstTime", "roleShare", "offRole")
PERFORMANCE_NAMES = ("kda", "csPerMin", "goldPerMin", "damagePerMin", "visionPerMin", "laneAdvantage", "killParticipation", "csAdvantage")
PERFORMANCE_DETAIL_NAMES = tuple(f"{prefix}:{name}" for prefix in ("recent", "champion") for name in PERFORMANCE_NAMES)
PERFORMANCE_SHRINKAGE = 5.0
PERFORMANCE_CLIP = 4.0
RECENT_DECAY = 0.8
RECENT_SHRINKAGE = 2.0
CHAMPION_SHRINKAGE = 3.0
DEFAULT_MIRROR = Path("/home/codex/work/rift-delta/data/derived/soloq/mirror")


@dataclass(slots=True)
class Match:
    match_id: str
    platform: str
    patch: str
    start: int
    end: int
    # puuid, champion, role, win, in the archive's participant order.
    players: list[tuple[str, int, str, bool]]
    performance: np.ndarray | None = None


@dataclass(slots=True)
class Performance:
    total: np.ndarray = field(default_factory=lambda: np.zeros(len(PERFORMANCE_NAMES)))
    count: np.ndarray = field(default_factory=lambda: np.zeros(len(PERFORMANCE_NAMES)))

    def add(self, z: np.ndarray) -> None:
        present = ~np.isnan(z)
        self.total[present] += np.clip(z[present], -PERFORMANCE_CLIP, PERFORMANCE_CLIP)
        self.count[present] += 1

    def features(self, shrinkage: float = PERFORMANCE_SHRINKAGE) -> list[float]:
        return (self.total / (self.count + shrinkage)).tolist()


@dataclass(slots=True)
class PerformanceDetail:
    ew_sum: np.ndarray = field(default_factory=lambda: np.zeros(len(PERFORMANCE_NAMES)))
    ew_weight: np.ndarray = field(default_factory=lambda: np.zeros(len(PERFORMANCE_NAMES)))
    champions: dict[int, Performance] = field(default_factory=lambda: defaultdict(Performance))

    def add(self, champion: int, z: np.ndarray) -> None:
        present = ~np.isnan(z)
        self.ew_sum *= RECENT_DECAY
        self.ew_weight *= RECENT_DECAY
        self.ew_sum[present] += np.clip(z[present], -PERFORMANCE_CLIP, PERFORMANCE_CLIP)
        self.ew_weight[present] += 1
        self.champions[champion].add(z)

    def features(self, champion: int) -> list[float]:
        recent = (self.ew_sum / (self.ew_weight + RECENT_SHRINKAGE)).tolist()
        on_champion = self.champions.get(champion)
        return recent + (on_champion.features(CHAMPION_SHRINKAGE) if on_champion is not None else [0.0] * len(PERFORMANCE_NAMES))


@dataclass(slots=True)
class History:
    games: int = 0
    champions: Counter = field(default_factory=Counter)
    wins: Counter = field(default_factory=Counter)
    roles: Counter = field(default_factory=Counter)
    last_end: int = 0
    performance: Performance | None = None
    performance_detail: PerformanceDetail | None = None

    def add(self, champion: int, role: str, win: bool, end: int, performance: np.ndarray | None = None) -> None:
        self.games += 1
        self.champions[champion] += 1
        self.wins[champion] += int(win)
        self.roles[role] += 1
        self.last_end = end
        if self.performance is not None:
            assert performance is not None
            self.performance.add(performance)
        if self.performance_detail is not None:
            assert performance is not None
            self.performance_detail.add(champion, performance)

    def features(self, champion: int, role: str, start: int) -> list[float]:
        assert self.last_end <= start, "Player history must end at or before the match starts"
        n, on_champion, in_role = self.games, self.champions[champion], self.roles[role]
        values = [math.log1p(n), math.log1p(on_champion), (self.wins[champion] + 2) / (on_champion + 4),
                  float(n >= 10 and on_champion == 0), (in_role + 1) / (n + 2),
                  float(n >= 10 and in_role / n < 0.15)]
        if self.performance is not None:
            values += self.performance.features()
        if self.performance_detail is not None:
            values += self.performance_detail.features(champion)
        return values


def raw_performance(player: dict, minutes: float) -> list[float]:
    challenges = player.get("challenges") or {}
    return [((player.get("kills") or 0) + (player.get("assists") or 0)) / ((player.get("deaths") or 0) + 1),
            (player["totalMinionsKilled"] + player["neutralMinionsKilled"]) / minutes,
            (player.get("goldEarned") or 0) / minutes, (player.get("totalDamageDealtToChampions") or 0) / minutes,
            (player.get("visionScore") or 0) / minutes,
            *[float(challenges[key]) if challenges.get(key) is not None else math.nan
              for key in ("laningPhaseGoldExpAdvantage", "killParticipation", "maxCsAdvantageOnLaneOpponent")]]


def performance_scales(matches: list[Match]) -> dict[str, tuple[np.ndarray, np.ndarray]]:
    """Global per-role scaling constants over all kept games, including future games."""
    by_role = defaultdict(list)
    for match in matches:
        assert match.performance is not None
        for slot, (_, _, role, _) in enumerate(match.players):
            by_role[role].append(match.performance[slot])
    scales = {}
    for role, rows in sorted(by_role.items()):
        values = np.asarray(rows, dtype=np.float64)
        count = np.maximum(np.sum(~np.isnan(values), axis=0), 1)
        mean = np.nansum(values, axis=0) / count
        std = np.sqrt(np.nansum((values - mean) ** 2, axis=0) / count) + 1e-9
        scales[role] = mean, std
    return scales


def match_part(path: Path) -> dict:
    """Inflate only through the start of the timeline, then decode the match value."""
    inflate, data = zlib.decompressobj(zlib.MAX_WBITS | 16), b""
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1 << 15)
            if not chunk:
                break
            data += inflate.decompress(chunk)
            timeline = re.search(rb'"timeline"\s*:', data)
            if timeline:
                data = data[:timeline.start()]
                break
    match = re.search(rb'"match"\s*:\s*', data)
    if match is None:
        raise ValueError(f"{path} has no match object")
    return json.JSONDecoder().raw_decode(data[match.end():].decode("utf8"))[0]


def read_archive(path: Path, performance: bool = False, platforms: tuple[str, ...] = PLATFORMS) -> tuple[Match | None, str | None]:
    match_id = path.name.removesuffix(".json.gz")
    platform = match_id.split("_")[0]
    if platform not in platforms:
        return None, "platform"
    info = match_part(path)["info"]
    patch = ".".join(info["gameVersion"].split(".")[:2])
    if (platform, patch) in GAME_STATE_EMBARGOES:
        return None, "embargoed"
    if info["queueId"] != 420:
        return None, "queue"
    if any(player.get("gameEndedInEarlySurrender") for player in info["participants"]):
        return None, "remake"
    players = [(p["puuid"], int(p["championId"]), p["teamPosition"], bool(p["win"])) for p in info["participants"]]
    if len(players) != 10 or len({p[0] for p in players}) != 10 or len({p[1] for p in players}) != 10:
        raise ValueError(f"{path} needs ten distinct players and champions")
    start, end = int(info["gameStartTimestamp"]), int(info["gameEndTimestamp"])
    if end <= start:
        raise ValueError(f"{path} ends at or before it starts")
    stats = None
    if performance:
        minutes = max(info["gameDuration"], 60) / 60
        stats = np.asarray([raw_performance(p, minutes) for p in info["participants"]], dtype=np.float64)
    return Match(match_id, platform, patch, start, end, players, stats), None


def history_arrays(matches: list[Match], scales: dict[str, tuple[np.ndarray, np.ndarray]] | None = None,
                   performance_detail: bool = False) -> dict[str, np.ndarray]:
    """Advance histories in end-time order, before computing each match's inputs."""
    if performance_detail and scales is None:
        raise ValueError("Performance detail requires performance scales")
    matches = sorted(matches, key=lambda match: (match.start, match.match_id))
    if len({match.match_id for match in matches}) != len(matches):
        raise ValueError("Archive roots contain duplicate match IDs")
    histories: dict[str, History] = defaultdict(lambda: History(
        performance=Performance() if scales is not None else None,
        performance_detail=PerformanceDetail() if performance_detail else None))
    ends: list[tuple[int, int]] = []
    names = FEATURE_NAMES + PERFORMANCE_NAMES if scales is not None else FEATURE_NAMES
    if performance_detail:
        names += PERFORMANCE_DETAIL_NAMES
    features = np.empty((len(matches), 10, len(names)), dtype=np.float32)
    for index, match in enumerate(matches):
        while ends and ends[0][0] <= match.start:
            end, done = heapq.heappop(ends)
            for slot, (puuid, champion, role, win) in enumerate(matches[done].players):
                z = None
                if scales is not None:
                    assert matches[done].performance is not None
                    mean, std = scales[role]
                    z = (matches[done].performance[slot] - mean) / std
                histories[puuid].add(champion, role, win, end, z)
        for slot, (puuid, champion, role, _) in enumerate(match.players):
            features[index, slot] = histories[puuid].features(champion, role, match.start)
        heapq.heappush(ends, (match.end, index))
    return {"match_id": np.asarray([match.match_id for match in matches], dtype=str),
            "champion": np.asarray([[p[1] for p in match.players] for match in matches], dtype=np.int32).reshape(-1, 10),
            "features": features, "names": np.asarray(names)}


def build(roots: list[Path], out: Path, workers: int = 3, performance: bool = False, performance_detail: bool = False,
          platforms: tuple[str, ...] = PLATFORMS) -> dict:
    if performance_detail and not performance:
        raise ValueError("--performance-detail requires --performance")
    if not 1 <= workers <= 3:
        raise ValueError("Use between one and three worker processes")
    paths = sorted(path for root in roots for path in root.glob("*.json.gz"))
    if not paths:
        raise SystemExit("No match archives found in the archive roots")
    matches, skipped = [], Counter()
    with Pool(workers) as pool:
        for count, (match, reason) in enumerate(pool.imap(partial(read_archive, performance=performance, platforms=platforms), paths, chunksize=64), 1):
            if match is not None:
                matches.append(match)
            else:
                skipped[reason] += 1
            if count % 10000 == 0:
                print(f"Read {count}/{len(paths)} archives; kept {len(matches)}", flush=True)
    scales = performance_scales(matches) if performance else None
    arrays = history_arrays(matches, scales, performance_detail)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out, **arrays)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=Path(__file__).parent, text=True).strip()
    counts = Counter(f"{match.platform} {match.patch}" for match in matches)
    manifest = {"archives": len(paths), "matches": len(matches), "participants": len(matches) * 10,
                "counts": dict(sorted(counts.items())), "skipped": dict(sorted(skipped.items())),
                "platforms": list(platforms),
                "embargoes": [{"platform": platform, "patch": patch} for platform, patch in GAME_STATE_EMBARGOES],
                "performance": performance, "performanceDetail": performance_detail,
                "names": arrays["names"].tolist(), "archiveRoots": [str(root.resolve()) for root in roots],
                "gitCommit": commit, "sha256": sha256_file(out)}
    if scales is not None:
        manifest["performanceScaling"] = {
            "scope": "Global per-role scaling constants over all kept games, including future games",
            "names": list(PERFORMANCE_NAMES), "stdEpsilon": 1e-9,
            "clip": [-PERFORMANCE_CLIP, PERFORMANCE_CLIP], "shrinkage": PERFORMANCE_SHRINKAGE,
            "roles": {role: {"mean": mean.tolist(), "std": std.tolist()} for role, (mean, std) in scales.items()},
        }
    if performance_detail:
        manifest["performanceDetailScaling"] = {
            "decay": RECENT_DECAY, "recentShrinkage": RECENT_SHRINKAGE, "championShrinkage": CHAMPION_SHRINKAGE,
        }
    out.with_suffix(".json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8")
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives", nargs="+", type=Path, default=[DEFAULT_MIRROR / p / "matches" for p in PLATFORMS],
                        help="Directories containing matchId.json.gz archives")
    parser.add_argument("--out", required=True, type=Path, help="Output .npz; the manifest uses the same stem and .json")
    parser.add_argument("--workers", type=int, choices=range(1, 4), default=3)
    parser.add_argument("--platforms", nargs="+", default=list(PLATFORMS), help="Platforms whose games the history keeps")
    parser.add_argument("--performance", action="store_true", help="Append past in-game performance relative to the role average")
    parser.add_argument("--performance-detail", action="store_true", help="Append recent form and per-champion performance; requires --performance")
    args = parser.parse_args(argv)
    if args.performance_detail and not args.performance:
        parser.error("--performance-detail requires --performance")
    if args.out.suffix != ".npz":
        parser.error("--out must end in .npz")
    print(json.dumps(build(args.archives, args.out, args.workers, args.performance, args.performance_detail, tuple(args.platforms)), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
