"""Ranked Solo/Duo rank of every player in an archived match, looked up close to game time.

Shared by the NA1 collector (`collector.py`) and the EUW1 backfill runner. A match's ten
players are answered from, in order: a ladder page the collector already polled, a lookup
younger than the cache lifetime, or a new `league/v4/entries/by-puuid` request on the
platform host. Lookups run on a background thread with its own rate pacer for the
platform host (`start_worker`), so match collection on the regional host keeps its pace. A lookup that waits longer than `max_lag_ms` after the
game ended is dropped and counted: a rank read much later is not the rank at game time.

Output: `lobby-ranks/lobby-ranks-<PLATFORM>-<yyyymmdd>.jsonl`, one `riot-lobby-rank-v1` row
per player and match. `entry` is null for a player with no Ranked Solo/Duo entry.
Ranks cannot be backfilled, so matches archived before this ran have no rows.
"""
from __future__ import annotations

import collections
import datetime as dt
import hashlib
import json
import pathlib
import sqlite3
import threading
import time
import urllib.parse
from typing import Any, Callable

SCHEMA = "riot-lobby-rank-v1"
QUEUE_TYPE = "RANKED_SOLO_5x5"
APEX_TIERS = ("MASTER", "GRANDMASTER", "CHALLENGER")


class RequestLimitReached(Exception):
    """Stop lookups without dropping the pending player."""


def now_ms() -> int:
    return int(time.time() * 1000)


def iso(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_iso_ms(value: str) -> int:
    return int(dt.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


def compact_entry(entry: dict[str, Any], tier: str | None = None) -> dict[str, Any]:
    return {
        "tier": tier or entry.get("tier"),
        "rank": entry.get("rank"),
        "leaguePoints": entry.get("leaguePoints"),
        "wins": entry.get("wins"),
        "losses": entry.get("losses"),
    }


class LobbyRanks:
    def __init__(
        self,
        out_root: pathlib.Path,
        platform: str,
        cache_ttl_ms: int = 24 * 3600 * 1000,
        max_lag_ms: int = 26 * 3600 * 1000,
        max_queue: int = 50_000,
        match_fraction: float = 1.0,
        clock_ms: Callable[[], int] = now_ms,
    ) -> None:
        self.dir = out_root / "lobby-ranks"
        self._dir_ready = False
        self.platform = platform
        self.cache_ttl_ms = cache_ttl_ms
        self.max_lag_ms = max_lag_ms
        self.max_queue = max_queue
        # Share of matches whose ten players are ranked, chosen by a hash of the match ID. Below 1
        # when lookup budget cannot cover every match: whole lobbies for a fixed random share are
        # more useful than partial lobbies for all.
        self.match_fraction = match_fraction
        self.clock_ms = clock_ms
        # Empty filename gives each process a private, automatically removed
        # temporary database. All access (including the worker) holds self.lock.
        self.cache = sqlite3.connect("", check_same_thread=False)
        self.cache.execute("PRAGMA page_size=2048")
        self.cache.execute("PRAGMA cache_size=-24576")
        self.cache.execute("CREATE TABLE ranks (puuid TEXT PRIMARY KEY, as_of INTEGER, source TEXT, "
                           "tier, rank, points, wins, losses, ranked INTEGER) WITHOUT ROWID")
        # No persistence or rollback is needed. Leave one transaction open so
        # individual lookups don't flush dirty pages on every request.
        self.cache.execute("PRAGMA journal_mode=OFF")
        # puuid -> list of {matchId, gameEndMs}
        self.waiting: collections.OrderedDict[str, list[dict[str, Any]]] = collections.OrderedDict()
        self.stats: collections.Counter[str] = collections.Counter()
        # The worker thread and the collector loop share the queue, cache and output files.
        self.lock = threading.RLock()
        self.worker_error: BaseException | None = None

    # -- state

    def to_state(self) -> dict[str, Any]:
        with self.lock:
            return {"waiting": [[puuid, items] for puuid, items in self.waiting.items()], "stats": dict(self.stats)}

    def load_state(self, state: dict[str, Any] | None) -> None:
        with self.lock:
            if not state:
                return
            self.waiting = collections.OrderedDict((puuid, items) for puuid, items in state.get("waiting", []))
            self.stats.update(state.get("stats", {}))

    # -- inputs

    def seed_ladder(self, tier: str, entries: list[dict[str, Any]], received_at: str) -> None:
        """Cache ranks from a league page the collector already fetched (apex league or division page)."""
        with self.lock:
            as_of = parse_iso_ms(received_at)
            self.cache.executemany(
                "INSERT INTO ranks VALUES (?,?,'ladder',?,?,?,?,?,1) "
                "ON CONFLICT(puuid) DO UPDATE SET as_of=excluded.as_of, source='ladder', "
                "tier=excluded.tier, rank=excluded.rank, points=excluded.points, ranked=1, "
                "wins=excluded.wins, losses=excluded.losses WHERE ranks.as_of<=excluded.as_of",
                ((entry["puuid"], as_of, tier or entry.get("tier"), entry.get("rank"),
                  entry.get("leaguePoints"), entry.get("wins"), entry.get("losses"))
                 for entry in entries if isinstance(entry.get("puuid"), str) and entry["puuid"]),
            )

    def on_match(self, match: dict[str, Any]) -> None:
        """Answer each player of a newly archived match from the cache, or queue a lookup."""
        with self.lock:
            info = match.get("info") or {}
            match_id = (match.get("metadata") or {}).get("matchId")
            game_end = info.get("gameEndTimestamp") or (info.get("gameCreation", 0) + 1000 * int(info.get("gameDuration", 0)))
            if not isinstance(match_id, str):
                return
            if not self.sampled(match_id):
                self.stats["matchesNotSampled"] += 1
                return
            self.stats["matches"] += 1
            puuids: list[str] = []
            for participant in info.get("participants") or []:
                puuid = participant.get("puuid")
                if not isinstance(puuid, str) or not puuid or puuid == "BOT":
                    self.stats["noPuuid"] += 1
                    continue
                puuids.append(puuid)
            cached_by_puuid: dict[str, tuple[Any, ...]] = {}
            if puuids:
                unique_puuids = list(dict.fromkeys(puuids))
                placeholders = ",".join("?" for _ in unique_puuids)
                for row in self.cache.execute(
                    f"SELECT puuid, as_of, source, tier, rank, points, wins, losses, ranked "
                    f"FROM ranks WHERE puuid IN ({placeholders})",
                    unique_puuids,
                ):
                    cached_by_puuid[row[0]] = row[1:]
            game_end_int = int(game_end)
            to_write: list[tuple[dict[str, Any], str, int, dict[str, Any] | None, str]] = []
            for puuid in puuids:
                item = {"matchId": match_id, "gameEndMs": game_end_int}
                cached = cached_by_puuid.get(puuid)
                if cached and abs(game_end_int - cached[0]) <= self.cache_ttl_ms:
                    as_of, source, tier, rank, points, wins, losses, ranked = cached
                    entry = ({"tier": tier, "rank": rank, "leaguePoints": points,
                              "wins": wins, "losses": losses} if ranked else None)
                    to_write.append((item, puuid, as_of, entry, "cache" if source == "lookup" else source))
                    continue
                self.waiting.setdefault(puuid, []).append(item)
                self.stats["queued"] += 1
            if to_write:
                self._write_batch(to_write)
            while len(self.waiting) > self.max_queue:
                _puuid, items = self.waiting.popitem(last=False)
                self.stats["droppedQueueFull"] += len(items)

    def sampled(self, match_id: str) -> bool:
        if self.match_fraction >= 1:
            return True
        bucket = int.from_bytes(hashlib.sha256(match_id.encode("utf-8")).digest()[:8], "big") / 2**64
        return bucket < self.match_fraction

    # -- lookups

    def has_work(self) -> bool:
        with self.lock:
            self._drop_stale()
            return bool(self.waiting)

    def lookup_url(self, platform_host: str, puuid: str) -> str:
        return f"https://{platform_host}/lol/league/v4/entries/by-puuid/{urllib.parse.quote(puuid, safe='')}"

    def next_puuid(self) -> str | None:
        with self.lock:
            self._drop_stale()
            return next(iter(self.waiting), None)

    def record(self, puuid: str, body: Any, received_at: str) -> None:
        """Store the answer for `puuid`. `body` is the LeagueEntryDTO list, or None for 404."""
        with self.lock:
            as_of = parse_iso_ms(received_at)
            solo = next((e for e in body or [] if isinstance(e, dict) and e.get("queueType") == QUEUE_TYPE), None)
            entry = compact_entry(solo) if solo else None
            fields = entry or {}
            self.cache.execute(
                "INSERT OR REPLACE INTO ranks VALUES (?,?,'lookup',?,?,?,?,?,?)",
                (puuid, as_of, fields.get("tier"), fields.get("rank"), fields.get("leaguePoints"),
                 fields.get("wins"), fields.get("losses"), int(entry is not None)),
            )
            self.stats["lookups"] += 1
            items = self.waiting.pop(puuid, [])
            if items:
                self._write_batch([(item, puuid, as_of, entry, "lookup") for item in items])

    def fail(self, puuid: str) -> None:
        with self.lock:
            self.stats["lookupErrors"] += 1
            items = self.waiting.pop(puuid, [])
            self.stats["droppedError"] += len(items)

    def start_worker(self, get: Callable[[str], tuple[Any, str] | None], platform_host: str,
                     stop: Callable[[], bool], idle_sleep: float = 1.0) -> threading.Thread:
        """Run lookups on a daemon thread until `stop()`. `get` must pace the platform host itself."""
        def loop() -> None:
            try:
                while not stop():
                    if not self.run_one(get, platform_host):
                        time.sleep(idle_sleep)
            except BaseException as err:  # noqa: BLE001 - surfaced through worker_error
                self.worker_error = err
        thread = threading.Thread(target=loop, name="lobby-ranks", daemon=True)
        thread.start()
        return thread

    def run_one(self, get: Callable[[str], tuple[Any, str] | None], platform_host: str) -> bool:
        """Do one lookup with `get` (the collector's client). Returns False when there was nothing to do."""
        puuid = self.next_puuid()
        if puuid is None:
            return False
        try:
            result = get(self.lookup_url(platform_host, puuid))
        except RequestLimitReached:
            return False
        except Exception as err:  # noqa: BLE001 - key expiry must still stop the collector
            if type(err).__name__ == "KeyExpiredError":
                raise
            self.fail(puuid)
            return True
        body, received_at = result if result is not None else (None, iso(self.clock_ms()))
        self.record(puuid, body, received_at)
        return True

    # -- internals

    def _drop_stale(self) -> None:
        now = self.clock_ms()
        while self.waiting:
            puuid, items = next(iter(self.waiting.items()))
            fresh = [i for i in items if now - i["gameEndMs"] <= self.max_lag_ms]
            self.stats["droppedLate"] += len(items) - len(fresh)
            if fresh:
                self.waiting[puuid] = fresh
                return
            del self.waiting[puuid]

    def _write_batch(
        self,
        records: list[tuple[dict[str, Any], str, int, dict[str, Any] | None, str]],
    ) -> None:
        if not self._dir_ready:
            self.dir.mkdir(parents=True, exist_ok=True)
            self._dir_ready = True
        day = dt.datetime.fromtimestamp(self.clock_ms() / 1000, dt.timezone.utc).strftime("%Y%m%d")
        lines: list[str] = []
        for item, puuid, as_of, entry, source in records:
            row = {
                "schemaVersion": SCHEMA, "platform": self.platform, "matchId": item["matchId"], "puuid": puuid,
                "gameEndTimestamp": item["gameEndMs"], "asOf": iso(as_of), "lagMs": as_of - item["gameEndMs"],
                "source": source, "entry": entry,
            }
            lines.append(json.dumps(row, separators=(",", ":")) + "\n")
            self.stats[f"rows_{source}"] += 1
        with (self.dir / f"lobby-ranks-{self.platform}-{day}.jsonl").open("a", encoding="utf-8") as handle:
            handle.write("".join(lines))

    def _write(self, item: dict[str, Any], puuid: str, as_of: int, entry: dict[str, Any] | None, source: str) -> None:
        self._write_batch([(item, puuid, as_of, entry, source)])
