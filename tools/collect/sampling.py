"""Pure sampling rules for the stratified ranked solo-queue collector.

Nothing here performs I/O. The runner in collector.py owns state and the network.
"""
from __future__ import annotations

import math
import random
from dataclasses import dataclass
from typing import Any, Iterable, Mapping

QUEUE_ID = 420
QUEUE_TYPE = "RANKED_SOLO_5x5"
MAP_ID = 11

DIVISION_TIERS = ("IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND")
DIVISIONS = ("IV", "III", "II", "I")
APEX_LEAGUE_PATHS = {
    "MASTER": "masterleagues",
    "GRANDMASTER": "grandmasterleagues",
    "CHALLENGER": "challengerleagues",
}
TIERS = DIVISION_TIERS + tuple(APEX_LEAGUE_PATHS)

FORWARD = "forward_stratified"
RETROSPECTIVE = "retrospective_stratified"
HISTORY_BACKFILL = "history_backfill"
ALLOCATION = "equal_tier_v1"
SEED_FILTER = "exclude_inactive"

# Prior and floor for matches per forward seed, used before a stratum has polled seeds.
PRIOR_YIELD = 2.0
PRIOR_WEIGHT = 5.0
YIELD_FLOOR = 0.25
# Chance to re-probe the first empty page after the page count is known, so growth is noticed.
REPROBE_CHANCE = 0.05

ROUTING_BY_PLATFORM = {
    "NA1": "AMERICAS", "BR1": "AMERICAS", "LA1": "AMERICAS", "LA2": "AMERICAS",
    "EUW1": "EUROPE", "EUN1": "EUROPE", "TR1": "EUROPE", "RU": "EUROPE", "ME1": "EUROPE",
    "KR": "ASIA", "JP1": "ASIA",
    "OC1": "SEA", "SG2": "SEA", "TW2": "SEA", "VN2": "SEA",
}


def routing_for(platform: str) -> str:
    try:
        return ROUTING_BY_PLATFORM[platform.upper()]
    except KeyError:
        raise ValueError(f"Unknown platform {platform!r}; set RIOT_ROUTING explicitly") from None


@dataclass(frozen=True)
class Stratum:
    tier: str
    division: str | None

    @property
    def key(self) -> str:
        return f"{self.tier}_{self.division}" if self.division else self.tier

    @property
    def weight(self) -> float:
        """Target share of forward matches: equal per tier, split evenly across divisions."""
        return 1.0 / len(TIERS) / (len(DIVISIONS) if self.division else 1)

    @property
    def is_apex(self) -> bool:
        return self.division is None


STRATA: tuple[Stratum, ...] = tuple(
    [Stratum(tier, division) for tier in DIVISION_TIERS for division in DIVISIONS]
    + [Stratum(tier, None) for tier in APEX_LEAGUE_PATHS]
)
STRATA_BY_KEY = {stratum.key: stratum for stratum in STRATA}


def expected_forward_matches(stats: Mapping[str, Any]) -> float:
    """Forward discoveries so far plus the expected yield of seeds still waiting for their window."""
    discoveries = float(stats.get("forwardDiscoveries", 0))
    polled = float(stats.get("seedsPolled", 0))
    outstanding = max(0.0, float(stats.get("seedsEnrolled", 0)) - polled)
    seed_yield = (discoveries + PRIOR_YIELD * PRIOR_WEIGHT) / (polled + PRIOR_WEIGHT)
    return discoveries + outstanding * max(seed_yield, YIELD_FLOOR)


def next_stratum(stats_by_key: Mapping[str, Mapping[str, Any]], exclude: Iterable[str] = ()) -> Stratum:
    """Pick the stratum furthest below its target share of expected forward matches.

    Shares are computed over all strata; excluded strata are only skipped.
    Ties go to the earlier stratum in STRATA, so the order is deterministic.
    """
    expected = {s.key: expected_forward_matches(stats_by_key.get(s.key, {})) for s in STRATA}
    total = sum(expected.values()) + 1.0
    skipped = set(exclude)
    candidates = [s for s in STRATA if s.key not in skipped]
    if not candidates:
        raise ValueError("Every stratum is excluded")
    return max(candidates, key=lambda s: (s.weight * total - expected[s.key], -STRATA.index(s)))


def choose_page(bound: Mapping[str, Any], rng: random.Random) -> tuple[int, str]:
    """Choose the next league-v4 entries page for a division stratum.

    `bound` holds `lo` (largest page seen with entries, 0 if none) and `hi` (smallest
    page seen empty, or None). Until the page count is known, pages double and then
    bisect; every probed page with entries still yields seeds. After that, pages are
    uniform over 1..lo. Returns the page and how it was selected.
    """
    lo = int(bound.get("lo", 0))
    hi = bound.get("hi")
    if hi is None:
        return (max(1, lo * 2), "probe")
    hi = int(hi)
    if hi - lo > 1:
        return ((lo + hi) // 2, "probe")
    if lo == 0:
        return (1, "probe")
    if rng.random() < REPROBE_CHANCE:
        return (hi, "probe")
    return (rng.randint(1, lo), "uniform")


def update_page_bound(bound: Mapping[str, Any], page: int, entry_count: int) -> dict[str, Any]:
    lo = int(bound.get("lo", 0))
    hi = bound.get("hi")
    if entry_count > 0:
        lo = max(lo, page)
        if hi is not None and int(hi) <= page:
            hi = None
    else:
        hi = page if hi is None else min(int(hi), page)
        lo = min(lo, page - 1)
    return {"lo": lo, "hi": hi}


def eligible_entries(entries: Iterable[Any]) -> list[dict[str, Any]]:
    return [
        entry for entry in entries
        if isinstance(entry, dict)
        and isinstance(entry.get("puuid"), str)
        and entry["puuid"]
        and not entry.get("inactive", False)
    ]


def sample_seeds(entries: Iterable[Any], count: int, rng: random.Random) -> list[dict[str, Any]]:
    eligible = eligible_entries(entries)
    return rng.sample(eligible, min(count, len(eligible)))


@dataclass(frozen=True)
class Window:
    """Half-open window [start_ms, end_ms) on match gameCreation."""
    regime: str
    start_ms: int
    end_ms: int

    def contains(self, game_creation_ms: int) -> bool:
        return self.start_ms <= game_creation_ms < self.end_ms

    def ids_query(self, count: int) -> dict[str, int]:
        """match-v5 ids filter that covers the window; startTime and endTime are epoch seconds."""
        return {
            "startTime": math.ceil(self.start_ms / 1000),
            "endTime": math.ceil(self.end_ms / 1000),
            "queue": QUEUE_ID,
            "start": 0,
            "count": count,
        }

    def to_json(self) -> dict[str, Any]:
        return {"regime": self.regime, "startMs": self.start_ms, "endMs": self.end_ms}

    @staticmethod
    def from_json(raw: Mapping[str, Any]) -> "Window":
        return Window(str(raw["regime"]), int(raw["startMs"]), int(raw["endMs"]))


def forward_window(snapshot_ms: int, window_ms: int) -> Window:
    """Matches created strictly after the rank snapshot, so the seed's rank precedes every match."""
    return Window(FORWARD, snapshot_ms + 1, snapshot_ms + window_ms)


def retrospective_window(snapshot_ms: int, window_ms: int) -> Window:
    """Matches created before the snapshot. The snapshot rank can include their result."""
    return Window(RETROSPECTIVE, snapshot_ms - window_ms, snapshot_ms)


def history_backfill_window(anchor_ms: int, window_ms: int) -> Window:
    """Prior matches strictly before an archived forward match, to densify 10-player pregame history."""
    return Window(HISTORY_BACKFILL, max(0, anchor_ms - window_ms), anchor_ms)


def match_rejection(match: Any, timeline: Any) -> str | None:
    """Return why a match/timeline pair is not an archivable Summoner's Rift solo-queue game."""
    info = match.get("info") if isinstance(match, dict) else None
    if not isinstance(info, dict):
        return "missing_info"
    if info.get("queueId") != QUEUE_ID:
        return "wrong_queue"
    if info.get("mapId") != MAP_ID:
        return "wrong_map"
    participants = info.get("participants")
    if not isinstance(participants, list) or len(participants) != 10:
        return "participant_count"
    creation = info.get("gameCreation")
    if not isinstance(creation, int) or isinstance(creation, bool):
        return "missing_game_creation"
    frames = (timeline.get("info") or {}).get("frames") if isinstance(timeline, dict) else None
    if not isinstance(frames, list) or not frames:
        return "missing_timeline_frames"
    return None
