#!/usr/bin/env python3
"""Continuous, stratified ranked solo-queue collector for one Riot platform.

See tools/collect/README.md for the sampling design and commands.
"""
from __future__ import annotations

import argparse
import bisect
import collections
import contextlib
import dataclasses
import datetime as dt
import fcntl
import gzip
import hashlib
import heapq
import json
import os
import pathlib
import random
import shlex
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable, Iterable, Iterator

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import sampling  # noqa: E402
from lobby_ranks import LobbyRanks  # noqa: E402
from sampling import STRATA, STRATA_BY_KEY, Stratum, Window  # noqa: E402

MATCH_SCHEMA = "riot-match-timeline-v1"
RANK_POLL_SCHEMA = "riot-rank-poll-v1"
SAMPLE_SCHEMA = "riot-match-sample-v1"
STATE_SCHEMA = "riot-stratified-collector-state-v1"
USER_AGENT = "rift-delta-collector/2.0"
HOUR_MS = 3_600_000

# Dev key limits are 20 req/1 s and 100 req/120 s for each routing value. Stay under both.
DEV_KEY_LIMITS = ((18, 1.0), (92, 124.0))
# Lobby-rank lookups pace the platform host on their own client. They leave room under the
# 100 per 120 s key limit for the league pages the main loop fetches on the same host.
LOBBY_RANK_LIMITS = ((12, 1.0), (80, 124.0))
MAX_RETRIES = 6
FORBIDDEN_STREAK_LIMIT = 3
STATE_SAVE_INTERVAL_SEC = 15.0

STOP_REQUESTED = False


class KeyExpiredError(Exception):
    pass


class DiskCapReachedError(Exception):
    pass


class RiotHTTPError(Exception):
    def __init__(self, status: int, url: str, body: bytes = b"") -> None:
        detail = body.decode("utf-8", "replace").strip()[:200]
        super().__init__(f"HTTP {status} for {redact_url(url)}" + (f": {detail}" if detail else ""))
        self.status = status


def redact_url(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    return f"{parsed.netloc}{parsed.path}"


def utc_iso(ms: int | None = None) -> str:
    moment = dt.datetime.now(dt.timezone.utc) if ms is None else dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def iso_ms(value: str) -> int:
    return int(dt.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


def fmt_bytes(num_bytes: int) -> str:
    value = float(max(0, num_bytes))
    for unit in ("B", "KiB", "MiB", "GiB"):
        if value < 1024.0:
            return f"{int(value)} B" if unit == "B" else f"{value:.2f} {unit}"
        value /= 1024.0
    return f"{value:.2f} TiB"


# ---------------------------------------------------------------- configuration


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    return int(raw) if raw else default


def env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    return float(raw) if raw else default


@dataclasses.dataclass(frozen=True)
class Config:
    platform: str
    routing: str
    out_root: pathlib.Path
    env_file: pathlib.Path | None
    max_matches: int
    max_requests: int
    max_disk_bytes: int
    offload_host: str
    offload_path: str
    offload_every_matches: int
    forward_window_ms: int
    forward_checks_ms: tuple[int, ...]
    retro_window_ms: int
    retro_per_seed: int
    retro_queue_target: int
    seeds_per_page: int
    max_active_seeds: int
    apex_refresh_ms: int
    sync_static: bool
    discord_config: pathlib.Path
    lobby_ranks: bool = True
    lobby_rank_max_lag_ms: int = 26 * 3600 * 1000
    # Set when several platforms run at once: routing-host pacing and the key-expiry alert go through it.
    shared_dir: pathlib.Path | None = None
    # Low-priority causal pre-match backfill for players observed in archived forward matches.
    history_backfill_per_player: int = 0
    history_backfill_players_per_match: int = 0
    history_backfill_window_ms: int = 14 * 24 * HOUR_MS
    history_backfill_queue_target: int = 40
    history_backfill_max_pending_players: int = 400
    history_backfill_recheck_ms: int = 7 * 24 * HOUR_MS

    @property
    def platform_host(self) -> str:
        return f"{self.platform.lower()}.api.riotgames.com"

    @property
    def routing_host(self) -> str:
        return f"{self.routing.lower()}.api.riotgames.com"

    @property
    def offload_target(self) -> str | None:
        return f"{self.offload_host}:{self.offload_path}" if self.offload_host and self.offload_path else None


def load_config(args: argparse.Namespace) -> Config:
    platform = (args.platform or os.environ.get("COLLECT_PLATFORM") or "NA1").upper()
    routing = (args.routing or os.environ.get("COLLECT_ROUTING") or sampling.routing_for(platform)).upper()
    out_root = args.out_root or os.environ.get("COLLECT_OUT_ROOT")
    if not out_root:
        raise SystemExit("Set COLLECT_OUT_ROOT or --out-root")
    env_file = os.environ.get("COLLECT_ENV_FILE", "").strip()
    forward_window_ms = int(env_float("COLLECT_FORWARD_WINDOW_HOURS", 24) * HOUR_MS)
    checks = os.environ.get("COLLECT_FORWARD_CHECK_HOURS", "4,25")
    checks_ms = sorted({int(float(h) * HOUR_MS) for h in checks.split(",") if h.strip()})
    if not checks_ms or checks_ms[-1] < forward_window_ms:
        # Games still in progress at the window end are listed only after they finish.
        checks_ms.append(forward_window_ms + HOUR_MS)
    offload_host = os.environ.get("COLLECT_OFFLOAD_HOST", "").strip()
    shared_dir = os.environ.get("COLLECT_SHARED_DIR", "").strip()
    return Config(
        platform=platform,
        routing=routing,
        out_root=pathlib.Path(out_root),
        env_file=pathlib.Path(env_file) if env_file else None,
        max_matches=args.max_matches if args.max_matches is not None else env_int("COLLECT_MAX_MATCHES", 0),
        max_requests=args.max_requests if args.max_requests is not None else env_int("COLLECT_MAX_REQUESTS", 0),
        max_disk_bytes=env_int("COLLECT_MAX_DISK_BYTES", 8 * 1024**3),
        offload_host="" if args.no_offload else offload_host,
        offload_path=os.environ.get("COLLECT_OFFLOAD_PATH", "").strip(),
        offload_every_matches=env_int("COLLECT_OFFLOAD_EVERY_MATCHES", 100),
        forward_window_ms=forward_window_ms,
        forward_checks_ms=tuple(checks_ms),
        retro_window_ms=int(env_float("COLLECT_RETRO_WINDOW_HOURS", 24) * HOUR_MS),
        retro_per_seed=env_int("COLLECT_RETRO_PER_SEED", 2),
        retro_queue_target=env_int("COLLECT_RETRO_QUEUE_TARGET", 40),
        seeds_per_page=max(1, env_int("COLLECT_SEEDS_PER_PAGE", 4)),
        max_active_seeds=env_int("COLLECT_MAX_ACTIVE_SEEDS", 8000),
        apex_refresh_ms=int(env_float("COLLECT_APEX_REFRESH_HOURS", 3) * HOUR_MS),
        sync_static=not args.no_static,
        discord_config=pathlib.Path(os.environ.get(
            "DISCORD_ALERT_CONFIG", str(pathlib.Path.home() / ".config" / "claude-usage-alert" / "config.json"))),
        lobby_ranks=os.environ.get("COLLECT_LOBBY_RANKS", "1") != "0",
        lobby_rank_max_lag_ms=int(env_float("COLLECT_LOBBY_RANK_MAX_LAG_HOURS", 26) * HOUR_MS),
        shared_dir=pathlib.Path(shared_dir) if shared_dir else None,
        history_backfill_per_player=max(0, env_int("COLLECT_HISTORY_BACKFILL_PER_PLAYER", 0)),
        history_backfill_players_per_match=max(0, env_int("COLLECT_HISTORY_BACKFILL_PLAYERS_PER_MATCH", 0)),
        history_backfill_window_ms=int(env_float("COLLECT_HISTORY_BACKFILL_WINDOW_DAYS", 14) * 24 * HOUR_MS),
        history_backfill_queue_target=max(0, env_int("COLLECT_HISTORY_BACKFILL_QUEUE_TARGET", 40)),
        history_backfill_max_pending_players=max(1, env_int("COLLECT_HISTORY_BACKFILL_MAX_PLAYERS", 400)),
        history_backfill_recheck_ms=int(env_float("COLLECT_HISTORY_BACKFILL_RECHECK_DAYS", 7) * 24 * HOUR_MS),
    )


def load_api_key(config: Config) -> str:
    if os.environ.get("RIOT_API_KEY", "").strip():
        return os.environ["RIOT_API_KEY"].strip()
    if config.env_file and config.env_file.exists():
        for line in config.env_file.read_text(encoding="utf-8").splitlines():
            if line.startswith("RIOT_API_KEY="):
                value = line.split("=", 1)[1].strip().strip('"').strip("'")
                if value:
                    return value
    raise SystemExit("RIOT_API_KEY is not set and COLLECT_ENV_FILE has no RIOT_API_KEY")


def key_fingerprint(api_key: str) -> str:
    """Identify a key in state and alerts without storing it."""
    return hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:12]


# ---------------------------------------------------------------- rate limits and HTTP


def limiter_wait(times: Iterable[float], now: float, limits: Iterable[tuple[int, float]]) -> float:
    """Seconds to wait before one more request fits every (count, window) limit."""
    history = sorted(times)
    wait = 0.0
    for count, window in limits:
        recent = [t for t in history if now - t < window]
        if len(recent) >= count:
            wait = max(wait, recent[-count] + window - now)
    return wait


def retry_delay(status: int, retry_after: str | None, attempt: int) -> float | None:
    """Seconds to wait before retrying, or None when the status is final. Status 0 is a network error."""
    if status == 429:
        try:
            seconds = float(retry_after) if retry_after is not None else None
        except ValueError:
            seconds = None
        if seconds is not None and seconds >= 0:
            return seconds + 0.25
        return min(60.0, 2.0 * 2**attempt)
    if status == 0 or status >= 500:
        return min(60.0, 1.5 * 2**attempt)
    return None


Transport = Callable[[str, dict[str, str]], tuple[int, dict[str, str], bytes]]


def urllib_transport(url: str, headers: dict[str, str]) -> tuple[int, dict[str, str], bytes]:
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read()
    except urllib.error.HTTPError as err:
        headers_out = {k.lower(): v for k, v in (err.headers or {}).items()}
        return err.code, headers_out, err.read() or b""
    except (urllib.error.URLError, TimeoutError, ConnectionError):
        return 0, {}, b""


def shared_pace_files(config: Config) -> dict[str, pathlib.Path]:
    """The routing host is the one host that collectors for different platforms share.

    Request times come from time.monotonic, which every process on one boot shares, so the file name carries the boot ID.
    """
    if config.shared_dir is None:
        return {}
    boot = pathlib.Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    return {config.routing_host: config.shared_dir / f"pace-{config.routing_host}-{boot}.json"}


@contextlib.contextmanager
def shared_pace(path: pathlib.Path) -> Iterator[dict[str, Any]]:
    """Yield one host's shared pace record under an exclusive lock, then write it back."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path.with_name(f"{path.name}.lock"), "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stored = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        pace = {"times": stored.get("times", []), "blockedUntil": stored.get("blockedUntil", 0.0)}
        yield pace
        atomic_write_bytes(path, json.dumps(pace).encode("utf-8"))


class RiotClient:
    def __init__(
        self,
        api_key: str,
        transport: Transport = urllib_transport,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        limits: tuple[tuple[int, float], ...] = DEV_KEY_LIMITS,
        shared: dict[str, pathlib.Path] | None = None,
    ) -> None:
        """`shared` maps a host to the pace file that every collector process calling that host uses."""
        self.api_key = api_key
        self.shared = shared or {}
        self.transport = transport
        self.clock = clock
        self.sleep = sleep
        self.limits = limits
        self.history: dict[str, collections.deque[float]] = collections.defaultdict(collections.deque)
        self.blocked_until: dict[str, float] = {}
        self.requests: collections.Counter[str] = collections.Counter()
        self.rate_limited: collections.Counter[str] = collections.Counter()
        self.forbidden: set[str] = set()

    def _acquire(self, host: str) -> None:
        if host in self.shared:
            self._acquire_shared(host, self.shared[host])
            return
        longest = max(window for _count, window in self.limits)
        history = self.history[host]
        while True:
            if STOP_REQUESTED:
                raise KeyboardInterrupt()
            now = self.clock()
            while history and now - history[0] >= longest:
                history.popleft()
            wait = max(limiter_wait(history, now, self.limits), self.blocked_until.get(host, 0.0) - now)
            if wait <= 0:
                history.append(now)
                self.requests[host] += 1
                return
            self.sleep(min(wait, 1.0))

    def _acquire_shared(self, host: str, path: pathlib.Path) -> None:
        """Pace a host that the collectors of other platforms on the same routing value also call."""
        longest = max(window for _count, window in self.limits)
        while True:
            if STOP_REQUESTED:
                raise KeyboardInterrupt()
            with shared_pace(path) as pace:
                now = self.clock()
                pace["times"] = [t for t in pace["times"] if now - t < longest]
                wait = max(limiter_wait(pace["times"], now, self.limits), pace["blockedUntil"] - now)
                if wait <= 0:
                    pace["times"].append(now)
                    self.requests[host] += 1
                    return
            self.sleep(min(wait, 1.0))

    def _block(self, host: str, delay: float) -> None:
        until = self.clock() + delay
        if host in self.shared:
            with shared_pace(self.shared[host]) as pace:
                pace["blockedUntil"] = max(pace["blockedUntil"], until)
        else:
            self.blocked_until[host] = max(self.blocked_until.get(host, 0.0), until)

    def get(self, url: str, auth: bool = True) -> tuple[Any, str] | None:
        """GET JSON. Returns (body, receivedAt) or None for 404."""
        host = urllib.parse.urlsplit(url).netloc
        headers = {"User-Agent": USER_AGENT}
        if auth:
            headers["X-Riot-Token"] = self.api_key
        for attempt in range(MAX_RETRIES):
            if auth:
                self._acquire(host)
            status, response_headers, body = self.transport(url, headers)
            received_at = utc_iso()
            if 200 <= status < 300:
                self.forbidden.clear()
                return json.loads(body.decode("utf-8")), received_at
            if status == 401:
                raise KeyExpiredError(f"Riot API returned HTTP 401 (API key expired or invalid) for {redact_url(url)}")
            if status == 403:
                # A revoked key fails every resource; repeated 403s on one resource are that resource's problem.
                self.forbidden.add(redact_url(url))
                if len(self.forbidden) >= FORBIDDEN_STREAK_LIMIT:
                    raise KeyExpiredError(f"Riot API returned HTTP 403 for {len(self.forbidden)} resources in a row "
                                          f"(API key expired or invalid), last for {redact_url(url)}")
                raise RiotHTTPError(status, url, body)
            if status == 404:
                return None
            delay = retry_delay(status, response_headers.get("retry-after"), attempt)
            if delay is None:
                raise RiotHTTPError(status, url, body)
            if status == 429:
                self.rate_limited[host] += 1
                self._block(host, delay)
            else:
                self.sleep(delay)
        raise RiotHTTPError(status, url)


# ---------------------------------------------------------------- archive storage


def write_snapshot(path: pathlib.Path, state: dict[str, Any]) -> None:
    """Bound JSON scratch space while retaining the fast C encoder for batches."""
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    try:
        with tmp.open("w", encoding="utf-8") as out:
            def write(value: Any) -> None:
                if isinstance(value, list):
                    out.write("[")
                    for start in range(0, len(value), 512):
                        if start:
                            out.write(",")
                        out.write(json.dumps(value[start:start + 512], separators=(",", ":"))[1:-1])
                    out.write("]")
                elif isinstance(value, dict) and (value is state or "waiting" in value):
                    out.write("{")
                    for i, (key, item) in enumerate(value.items()):
                        if i:
                            out.write(",")
                        out.write(json.dumps(key) + ":")
                        write(item)
                    out.write("}")
                else:
                    out.write(json.dumps(value, separators=(",", ":")))

            write(state)
            out.write("\n")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)



def atomic_write_bytes(path: pathlib.Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    tmp.write_bytes(data)
    tmp.replace(path)


def match_archive_bytes(match: Any, timeline: Any) -> bytes:
    """Immutable match envelope. mtime=0 keeps a retried write byte-identical."""
    raw = json.dumps({"schemaVersion": MATCH_SCHEMA, "match": match, "timeline": timeline}, separators=(",", ":"))
    return gzip.compress(raw.encode("utf-8"), compresslevel=9, mtime=0)


def rank_poll_archive_bytes(platform: str, regime: str, page: dict[str, Any]) -> bytes:
    envelope = {
        "schemaVersion": RANK_POLL_SCHEMA,
        "pollRunId": str(uuid.uuid4()),
        "platformRegion": platform,
        "queueType": sampling.QUEUE_TYPE,
        "regime": regime,
        "pages": [page],
    }
    return gzip.compress(json.dumps(envelope, separators=(",", ":")).encode("utf-8"), compresslevel=9, mtime=0)


def measure_dir_bytes(root: pathlib.Path) -> int:
    total = 0
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(dirpath, name))
            except OSError:
                pass
    return total


class Archive:
    def __init__(self, config: Config) -> None:
        self.config = config
        self.root = config.out_root
        self.matches = self.root / "matches"
        self.polls = self.root / "rank-polls"
        self.static = self.root / "static"
        self.samples = self.root / "samples"
        self.state_path = self.root / "state.json"
        self.seen_path = self.root / "seen_matches.txt"
        for path in (self.matches, self.polls, self.static, self.samples):
            path.mkdir(parents=True, exist_ok=True)
        self.local_bytes = measure_dir_bytes(self.root)

    def load_seen(self) -> set[str]:
        known: set[str] = set()
        if self.seen_path.exists():
            known = {line.strip() for line in self.seen_path.read_text(encoding="utf-8").splitlines() if line.strip()}
        local = {p.name[: -len(".json.gz")] for p in self.matches.glob("*.json.gz")}
        missing = sorted(local - known)
        if missing:
            with self.seen_path.open("a", encoding="utf-8") as handle:
                handle.writelines(f"{match_id}\n" for match_id in missing)
            known |= local
        return known

    def ensure_budget(self, incoming: int, offload: Callable[[], bool]) -> None:
        cap = self.config.max_disk_bytes
        if self.local_bytes + incoming < cap:
            return
        self.local_bytes = measure_dir_bytes(self.root)
        if self.local_bytes + incoming >= cap and self.config.offload_target:
            offload()
            self.local_bytes = measure_dir_bytes(self.root)
        if self.local_bytes + incoming >= cap:
            raise DiskCapReachedError(
                f"Local staging ({fmt_bytes(self.local_bytes)}) + incoming ({fmt_bytes(incoming)}) "
                f"would exceed the cap ({fmt_bytes(cap)})."
            )

    def write_rank_poll(self, data: bytes, offload: Callable[[], bool]) -> str:
        self.ensure_budget(len(data), offload)
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        name = f"rank-poll-{self.config.platform}-{stamp}-{hashlib.sha256(data).hexdigest()[:12]}.json.gz"
        atomic_write_bytes(self.polls / name, data)
        self.local_bytes += len(data)
        return name

    def write_match(self, match_id: str, data: bytes, offload: Callable[[], bool]) -> None:
        self.ensure_budget(len(data), offload)
        atomic_write_bytes(self.matches / f"{match_id}.json.gz", data)
        with self.seen_path.open("a", encoding="utf-8") as handle:
            handle.write(match_id + "\n")
        self.local_bytes += len(data)

    def append_sample(self, row: dict[str, Any]) -> None:
        day = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d")
        line = (json.dumps(row, separators=(",", ":"), sort_keys=True) + "\n").encode("utf-8")
        with (self.samples / f"samples-{self.config.platform}-{day}.jsonl").open("ab") as handle:
            handle.write(line)
        self.local_bytes += len(line)


# ---------------------------------------------------------------- state


def empty_stratum_stats() -> dict[str, Any]:
    return {
        "seedsEnrolled": 0, "seedsPolled": 0, "forwardDiscoveries": 0, "retroDiscoveries": 0,
        "historyBackfillDiscoveries": 0,
        "pagesFetched": 0, "pageBound": {"lo": 0, "hi": None},
        "archived": {sampling.FORWARD: 0, sampling.RETROSPECTIVE: 0, sampling.HISTORY_BACKFILL: 0},
    }


def new_state(config: Config) -> dict[str, Any]:
    return {
        "schemaVersion": STATE_SCHEMA,
        "platform": config.platform,
        "routing": config.routing,
        "allocation": sampling.ALLOCATION,
        "status": "initializing",
        "startedAt": utc_iso(),
        "updatedAt": None,
        "requestsByHost": {},
        "rateLimitedByHost": {},
        "matchesArchived": 0,
        "rankPollsArchived": 0,
        "rediscoveries": 0,
        "rejected": {},
        "errors": {},
        "offloadTarget": config.offload_target,
        "offloadedFilesTotal": 0,
        "offloadedBytesTotal": 0,
        "lastOffloadAt": None,
        "lastOffloadError": None,
        "lastStopReason": None,
        "lastKeyExpiredAlertKeyHash": None,
        "lastKeyExpiredAlertAt": None,
        "lastDiskCapAlertEpoch": 0,
        "ddragonVersion": None,
        "strata": {s.key: empty_stratum_stats() for s in STRATA},
        "seeds": [],
        "pending": [],
        "historyBackfillPlayers": [],
        "historyBackfilledPuuids": {},
    }


def load_state(archive: Archive, config: Config) -> dict[str, Any]:
    state = new_state(config)
    if archive.state_path.exists():
        stored = json.loads(archive.state_path.read_text(encoding="utf-8"))
        if stored.get("platform") != config.platform:
            raise SystemExit(f"{archive.state_path} belongs to platform {stored.get('platform')}, not {config.platform}")
        state.update(stored)
        for key in STRATA_BY_KEY:
            stats = state["strata"].setdefault(key, empty_stratum_stats())
            stats.setdefault("historyBackfillDiscoveries", 0)
            stats.setdefault("archived", {}).setdefault(sampling.HISTORY_BACKFILL, 0)
    state.setdefault("historyBackfillPlayers", [])
    state.setdefault("historyBackfilledPuuids", {})
    state["offloadTarget"] = config.offload_target
    return state


def bump(counter: dict[str, int], key: str, amount: int = 1) -> None:
    counter[key] = int(counter.get(key, 0)) + amount


# ---------------------------------------------------------------- pure queue rules


def attribution_for(seed: dict[str, Any], window: Window) -> dict[str, Any]:
    return {
        "regime": window.regime,
        "stratum": seed["stratum"],
        "tier": seed["tier"],
        "division": seed["division"],
        "seedPuuid": seed["puuid"],
        "rankPoll": seed["rankPoll"],
        "snapshotReceivedAt": seed["snapshotReceivedAt"],
        "pageSelection": seed["pageSelection"],
        "window": window.to_json(),
    }


def merge_discoveries(
    match_ids: Iterable[Any],
    attribution: dict[str, Any],
    known: set[str],
    pending: list[dict[str, Any]],
    discovered_at: str,
) -> tuple[list[str], list[str]]:
    """Queue new match IDs and attach the attribution to IDs already queued.

    Returns (new IDs, IDs already archived). An ID seen several times in one list counts once.
    """
    by_id = {item["matchId"]: item for item in pending}
    new_ids: list[str] = []
    archived: list[str] = []
    for match_id in dict.fromkeys(m for m in match_ids if isinstance(m, str) and m):
        if match_id in known:
            archived.append(match_id)
            continue
        item = by_id.get(match_id)
        if item is None:
            item = {"matchId": match_id, "discoveredAt": discovered_at, "attributions": []}
            pending.append(item)
            by_id[match_id] = item
            new_ids.append(match_id)
        if all(a["seedPuuid"] != attribution["seedPuuid"] or a["window"] != attribution["window"] for a in item["attributions"]):
            item["attributions"].append(attribution)
    return new_ids, archived


def item_regime(item: dict[str, Any]) -> str:
    regimes = {a["regime"] for a in item["attributions"]}
    if sampling.FORWARD in regimes:
        return sampling.FORWARD
    if sampling.HISTORY_BACKFILL in regimes:
        return sampling.HISTORY_BACKFILL
    return sampling.RETROSPECTIVE


def next_pending_index(pending: list[dict[str, Any]], strata: dict[str, Any], regime: str) -> int | None:
    """Oldest queued match of the regime whose stratum has the fewest archived matches of that regime."""
    best: tuple[int, int] | None = None
    best_index = None
    for index, item in enumerate(pending):
        if item_regime(item) != regime:
            continue
        stratum = next(a["stratum"] for a in item["attributions"] if a["regime"] == regime)
        key = (int(strata[stratum]["archived"].get(regime, 0)), index)
        if best is None or key < best:
            best, best_index = key, index
    return best_index


def resolve_attributions(item: dict[str, Any], game_creation: int) -> list[dict[str, Any]]:
    """Attributions whose window contains the game, forward first, then history backfill."""
    valid = [a for a in item["attributions"] if Window.from_json(a["window"]).contains(game_creation)]
    return sorted(valid, key=lambda a: (a["regime"] != sampling.FORWARD, a["regime"] != sampling.HISTORY_BACKFILL))


# ---------------------------------------------------------------- collector


class Collector:
    def __init__(self, config: Config, client: RiotClient, archive: Archive, state: dict[str, Any], rng: random.Random) -> None:
        self.config = config
        self.client = client
        self.archive = archive
        self.state = state
        # The checkpoint list stays in enrollment order. Stable sequence numbers
        # break ties exactly like list indices, even after earlier seeds retire.
        self.seed_order = list(range(len(state["seeds"])))
        self.seed_due = [(seed["checksAtMs"][0], i) for i, seed in enumerate(state["seeds"])]
        heapq.heapify(self.seed_due)
        self.active = collections.Counter(seed["puuid"] for seed in state["seeds"])
        self.rng = rng
        self.known = archive.load_seen()
        self.state["matchesArchived"] = len(self.known)
        self.apex: dict[str, dict[str, Any]] = {}
        self.exhausted: dict[str, float] = {}
        self.forward_turn = False
        self.archived_this_run = 0
        self.since_offload = 0
        self.last_save = 0.0
        self.lobby: LobbyRanks | None = None
        if config.lobby_ranks:
            self.lobby = LobbyRanks(archive.root, config.platform, max_lag_ms=config.lobby_rank_max_lag_ms)
            self.lobby.load_state(state.get("lobbyRanks"))
        self.rank_client: RiotClient | None = None

    def start_lobby_ranks(self, api_key: str) -> None:
        """Look up lobby ranks on a thread with its own pacer, below the platform-host limit."""
        if self.lobby is None:
            return
        self.rank_client = RiotClient(api_key, limits=LOBBY_RANK_LIMITS)
        self.lobby.start_worker(self.rank_client.get, self.config.platform_host, lambda: STOP_REQUESTED)

    # -- bookkeeping

    def save(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self.last_save < STATE_SAVE_INTERVAL_SEC:
            return
        self.state["updatedAt"] = utc_iso()
        self.state["localDiskBytes"] = self.archive.local_bytes
        for client in (self.client, self.rank_client):
            if client is None:
                continue
            for host, count in list(client.requests.items()):
                bump(self.state["requestsByHost"], host, count)
                client.requests[host] -= count
            for host, count in list(client.rate_limited.items()):
                bump(self.state["rateLimitedByHost"], host, count)
                client.rate_limited[host] -= count
        if self.lobby is not None:
            self.state["lobbyRanks"] = self.lobby.to_state()
        write_snapshot(self.archive.state_path, self.state)
        self.last_save = now

    def requests_total(self) -> int:
        return sum(int(v) for v in self.state.get("requestsByHost", {}).values()) + sum(self.client.requests.values())

    def budget_left(self) -> bool:
        if STOP_REQUESTED:
            return False
        if self.config.max_matches and self.archived_this_run >= self.config.max_matches:
            return False
        return not (self.config.max_requests and self.requests_total() >= self.config.max_requests)

    def offload(self) -> bool:
        ok = offload_to_host(self.config, self.archive, self.state)
        if ok:
            self.since_offload = 0
        return ok


    # -- seeds

    def strata_stats(self) -> dict[str, Any]:
        return self.state["strata"]

    def archive_page(self, regime: str, page: dict[str, Any]) -> str:
        name = self.archive.write_rank_poll(rank_poll_archive_bytes(self.config.platform, regime, page), self.offload)
        self.state["rankPollsArchived"] += 1
        return name

    def league_entries(self, stratum: Stratum) -> tuple[list[dict[str, Any]], str, str, str] | None:
        """Fetch or reuse a league snapshot. Returns (entries, receivedAt, rankPoll, pageSelection)."""
        stats = self.strata_stats()[stratum.key]
        now_ms = int(time.time() * 1000)
        if stratum.is_apex:
            cached = self.apex.get(stratum.tier)
            if cached and now_ms - iso_ms(cached["receivedAt"]) < self.config.apex_refresh_ms:
                return cached["entries"], cached["receivedAt"], cached["rankPoll"], "apex_full_ladder"
            path = sampling.APEX_LEAGUE_PATHS[stratum.tier]
            result = self.client.get(f"https://{self.config.platform_host}/lol/league/v4/{path}/by-queue/{sampling.QUEUE_TYPE}")
            if result is None:
                return None
            body, received_at = result
            name = self.archive_page("apex_full_ladder", {"tier": stratum.tier, "receivedAt": received_at, "response": body})
            entries = sampling.eligible_entries(body.get("entries") or [])
            if self.lobby is not None:
                self.lobby.seed_ladder(stratum.tier, body.get("entries") or [], received_at)
            self.apex[stratum.tier] = {"entries": entries, "receivedAt": received_at, "rankPoll": name}
            bump(stats, "pagesFetched")
            return entries, received_at, name, "apex_full_ladder"

        page, selection = sampling.choose_page(stats["pageBound"], self.rng)
        query = urllib.parse.urlencode({"page": page})
        url = (f"https://{self.config.platform_host}/lol/league/v4/entries/{sampling.QUEUE_TYPE}/"
               f"{stratum.tier}/{stratum.division}?{query}")
        result = self.client.get(url)
        body, received_at = result if result is not None else ([], utc_iso())
        if not isinstance(body, list):
            raise RiotHTTPError(200, url)
        bump(stats, "pagesFetched")
        stats["pageBound"] = sampling.update_page_bound(stats["pageBound"], page, len(body))
        if not body:
            return [], received_at, "", selection
        if self.lobby is not None:
            self.lobby.seed_ladder(stratum.tier, body, received_at)
        name = self.archive_page("league_entries_page", {
            "tier": stratum.tier, "division": stratum.division, "page": page,
            "receivedAt": received_at, "response": body,
        })
        return sampling.eligible_entries(body), received_at, name, f"{selection}_page_{page}"

    def enroll(self) -> bool:
        """Enroll seeds in the stratum furthest below target. Returns False if no stratum can take seeds."""
        now = time.monotonic()
        blocked = {key for key, until in self.exhausted.items() if until > now}
        if len(blocked) == len(STRATA):
            return False
        stratum = sampling.next_stratum(self.strata_stats(), exclude=blocked)
        snapshot = self.league_entries(stratum)
        if snapshot is None:
            self.exhausted[stratum.key] = now + 600
            return True
        entries, received_at, rank_poll, selection = snapshot
        candidates = [e for e in entries if e["puuid"] not in self.active]
        chosen = sampling.sample_seeds(candidates, self.config.seeds_per_page, self.rng)
        if not chosen:
            if stratum.is_apex:
                # Every eligible player in this tier is already a seed; wait for the next ladder refresh.
                self.exhausted[stratum.key] = now + self.config.apex_refresh_ms / 1000
            return True
        snapshot_ms = iso_ms(received_at)
        for entry in chosen:
            seed = {
                "puuid": entry["puuid"],
                "stratum": stratum.key,
                "tier": stratum.tier,
                "division": stratum.division or entry.get("rank"),
                "snapshotReceivedAt": received_at,
                "rankPoll": rank_poll,
                "pageSelection": selection,
                "leaguePoints": entry.get("leaguePoints"),
                "forward": sampling.forward_window(snapshot_ms, self.config.forward_window_ms).to_json(),
                "checksAtMs": [snapshot_ms + offset for offset in self.config.forward_checks_ms],
                "forwardFound": 0,
            }
            bump(self.strata_stats()[stratum.key], "seedsEnrolled")
            self.state["seeds"].append(seed)
            order = self.seed_order[-1] + 1 if self.seed_order else 0
            self.seed_order.append(order)
            heapq.heappush(self.seed_due, (seed["checksAtMs"][0], order))
            self.active[seed["puuid"]] += 1
            if self.config.retro_window_ms > 0 and self.config.retro_per_seed > 0:
                self.poll_seed(seed, sampling.retrospective_window(snapshot_ms, self.config.retro_window_ms),
                               self.config.retro_per_seed)
        return True

    def poll_seed(self, seed: dict[str, Any], window: Window, count: int) -> int:
        query = urllib.parse.urlencode(window.ids_query(count))
        url = (f"https://{self.config.routing_host}/lol/match/v5/matches/by-puuid/"
               f"{urllib.parse.quote(seed['puuid'], safe='')}/ids?{query}")
        result = self.client.get(url)
        ids = result[0] if result is not None else []
        if not isinstance(ids, list):
            bump(self.state["errors"], "ids_not_list")
            return 0
        new_ids, archived = merge_discoveries(ids, attribution_for(seed, window), self.known, self.state["pending"], utc_iso())
        for match_id in archived:
            self.state["rediscoveries"] += 1
            self.archive.append_sample({
                "schemaVersion": SAMPLE_SCHEMA, "kind": "rediscovery", "matchId": match_id,
                "platform": self.config.platform, "allocation": sampling.ALLOCATION,
                "discoveredAt": utc_iso(), **attribution_for(seed, window),
            })
        field = (
            "forwardDiscoveries"
            if window.regime == sampling.FORWARD
            else "historyBackfillDiscoveries"
            if window.regime == sampling.HISTORY_BACKFILL
            else "retroDiscoveries"
        )
        bump(self.strata_stats()[seed["stratum"]], field, len(new_ids))
        return len(new_ids)

    def enqueue_history_backfill(self, match: dict[str, Any], primary: dict[str, Any], game_creation: int) -> int:
        """Schedule low-priority prior-match lookups for lobby participants of a forward match."""
        if (
            self.config.history_backfill_per_player <= 0
            or self.config.history_backfill_players_per_match <= 0
            or self.config.history_backfill_window_ms <= 0
            or primary["regime"] != sampling.FORWARD
        ):
            return 0
        queue: list[dict[str, Any]] = self.state.setdefault("historyBackfillPlayers", [])
        seen: dict[str, int] = self.state.setdefault("historyBackfilledPuuids", {})
        now_ms = int(time.time() * 1000)
        cutoff_ms = now_ms - self.config.history_backfill_recheck_ms
        if len(seen) > 25_000:
            stale = [pid for pid, ts in seen.items() if ts < cutoff_ms]
            for pid in stale:
                seen.pop(pid, None)
            if len(seen) > 50_000:
                for pid, _ in sorted(seen.items(), key=lambda kv: kv[1])[: len(seen) - 40_000]:
                    seen.pop(pid, None)
        queued_puuids = {entry["puuid"] for entry in queue}
        participants = (match.get("info") or {}).get("participants") or []
        added = 0
        for part in participants:
            if added >= self.config.history_backfill_players_per_match:
                break
            if len(queue) >= self.config.history_backfill_max_pending_players:
                break
            puuid = part.get("puuid") if isinstance(part, dict) else None
            if not isinstance(puuid, str) or not puuid:
                continue
            if puuid in queued_puuids or seen.get(puuid, 0) >= cutoff_ms:
                continue
            queue.append({
                "puuid": puuid,
                "anchorMs": game_creation,
                "stratum": primary["stratum"],
                "tier": primary["tier"],
                "division": primary["division"],
                "rankPoll": primary["rankPoll"],
                "snapshotReceivedAt": primary["snapshotReceivedAt"],
                "pageSelection": primary["pageSelection"],
            })
            queued_puuids.add(puuid)
            added += 1
        return added

    def poll_history_backfill(self) -> bool:
        queue: list[dict[str, Any]] = self.state.setdefault("historyBackfillPlayers", [])
        if not queue:
            return False
        entry = queue.pop(0)
        seen: dict[str, int] = self.state.setdefault("historyBackfilledPuuids", {})
        seen[entry["puuid"]] = int(time.time() * 1000)
        window = sampling.history_backfill_window(int(entry["anchorMs"]), self.config.history_backfill_window_ms)
        try:
            self.poll_seed(entry, window, self.config.history_backfill_per_player)
        except RiotHTTPError as err:
            if err.status != 403:
                raise
            raise
        return True

    def due_seed_index(self, now_ms: int) -> int | None:
        if not self.seed_due or self.seed_due[0][0] > now_ms:
            return None
        return bisect.bisect_left(self.seed_order, self.seed_due[0][1])

    def check_seed(self, index: int) -> None:
        if self.seed_order[index] != self.seed_due[0][1]:
            raise ValueError("Expected the earliest scheduled seed")
        seed = self.state["seeds"][index]
        forbidden = None
        try:
            seed["forwardFound"] += self.poll_seed(seed, Window.from_json(seed["forward"]), 100)
        except RiotHTTPError as err:
            if err.status != 403:
                raise
            forbidden = err  # Riot refuses this player's match list. Drop the check, or it stays due and repeats.
        order = self.seed_order[index]
        heapq.heappop(self.seed_due)
        seed["checksAtMs"].pop(0)
        if seed["checksAtMs"]:
            heapq.heappush(self.seed_due, (seed["checksAtMs"][0], order))
        else:
            self.seed_order.pop(index)
            self.state["seeds"].pop(index)
            self.active[seed["puuid"]] -= 1
            if not self.active[seed["puuid"]]:
                del self.active[seed["puuid"]]
            bump(self.strata_stats()[seed["stratum"]], "seedsPolled")
        if forbidden is not None:
            raise forbidden

    # -- matches

    def fetch_pending(self, index: int) -> None:
        item = self.state["pending"].pop(index)
        match_id = item["matchId"]
        if match_id in self.known:
            return
        base = f"https://{self.config.routing_host}/lol/match/v5/matches/{urllib.parse.quote(match_id, safe='')}"
        match = self.client.get(base)
        timeline = self.client.get(f"{base}/timeline") if match is not None else None
        if match is None or timeline is None:
            bump(self.state["rejected"], "not_found")
            return
        reason = sampling.match_rejection(match[0], timeline[0])
        game_creation = match[0]["info"]["gameCreation"] if reason is None else None
        attributions = resolve_attributions(item, game_creation) if game_creation is not None else []
        if reason is None and not attributions:
            reason = "outside_window"
        if reason is not None:
            bump(self.state["rejected"], reason)
            return
        self.archive.write_match(match_id, match_archive_bytes(match[0], timeline[0]), self.offload)
        if self.lobby is not None:
            self.lobby.on_match(match[0])
        primary, others = attributions[0], attributions[1:]
        self.archive.append_sample({
            "schemaVersion": SAMPLE_SCHEMA, "kind": "archive", "matchId": match_id,
            "platform": self.config.platform, "allocation": sampling.ALLOCATION,
            "gameCreation": game_creation, "discoveredAt": item["discoveredAt"], "archivedAt": utc_iso(),
            **primary, "alsoDiscoveredBy": others,
        })
        self.known.add(match_id)
        self.archived_this_run += 1
        self.since_offload += 1
        self.state["matchesArchived"] = len(self.known)
        bump(self.strata_stats()[primary["stratum"]]["archived"], primary["regime"])
        self.enqueue_history_backfill(match[0], primary, game_creation)
        if self.config.offload_target and self.since_offload >= self.config.offload_every_matches:
            self.offload()

    # -- loop

    def step(self) -> bool:
        """Do one unit of work in priority order. Returns False when there is nothing to do now."""
        now_ms = int(time.time() * 1000)
        due = self.due_seed_index(now_ms)
        forward = next_pending_index(self.state["pending"], self.strata_stats(), sampling.FORWARD)
        # Alternate when both queues have work, even if a request fails.
        if due is not None and (forward is None or not self.forward_turn):
            self.forward_turn = True
            self.check_seed(due)
            return True
        if forward is not None:
            self.forward_turn = False
            self.fetch_pending(forward)
            return True
        retro_queued = sum(1 for item in self.state["pending"] if item_regime(item) == sampling.RETROSPECTIVE)
        if len(self.state["seeds"]) < self.config.max_active_seeds and retro_queued < max(1, self.config.retro_queue_target):
            if self.enroll():
                return True
        backfill_queued = sum(1 for item in self.state["pending"] if item_regime(item) == sampling.HISTORY_BACKFILL)
        if (
            self.state.get("historyBackfillPlayers")
            and backfill_queued < self.config.history_backfill_queue_target
            and self.config.history_backfill_per_player > 0
        ):
            if self.poll_history_backfill():
                return True
        backfill = next_pending_index(self.state["pending"], self.strata_stats(), sampling.HISTORY_BACKFILL)
        if backfill is not None:
            self.fetch_pending(backfill)
            return True
        retro = next_pending_index(self.state["pending"], self.strata_stats(), sampling.RETROSPECTIVE)
        if retro is not None:
            self.fetch_pending(retro)
            return True
        return False

    def idle_seconds(self) -> float:
        if not self.state["seeds"]:
            return 30.0
        next_ms = self.seed_due[0][0]
        return max(1.0, min(60.0, (next_ms - time.time() * 1000) / 1000))

    def run(self) -> None:
        while self.budget_left():
            try:
                worked = self.step()
            except RiotHTTPError as err:
                bump(self.state["errors"], f"http_{err.status}")
                print(f"[WARN] {err}", file=sys.stderr, flush=True)
                worked = True
            self.save()
            if not worked:
                pause = self.idle_seconds()
                deadline = time.monotonic() + pause
                while not STOP_REQUESTED and time.monotonic() < deadline:
                    time.sleep(min(1.0, deadline - time.monotonic()))


# ---------------------------------------------------------------- static data


def sync_ddragon_items(client: RiotClient, archive: Archive, state: dict[str, Any]) -> None:
    versions, _ = client.get("https://ddragon.leagueoflegends.com/api/versions.json", auth=False) or ([], "")
    if not versions:
        return
    latest = versions[0]
    out_path = archive.static / f"items-{latest}.json"
    if not out_path.exists():
        result = client.get(f"https://ddragon.leagueoflegends.com/cdn/{latest}/data/en_US/item.json", auth=False)
        if result is None:
            return
        shapes = []
        for id_str, item in result[0]["data"].items():
            gold = item.get("gold") or {}
            shapes.append({
                "id": int(id_str),
                "name": item.get("name", ""),
                "tags": item.get("tags") or [],
                "goldTotal": int(gold.get("total", 0)),
                "goldSell": int(gold.get("sell", 0)),
                "purchasable": bool(gold.get("purchasable", False)),
                "fromIds": [int(x) for x in (item.get("from") or [])],
                "intoIds": [int(x) for x in (item.get("into") or [])],
                "maps": item.get("maps") or {},
            })
        data = (json.dumps(shapes, indent=2) + "\n").encode("utf-8")
        atomic_write_bytes(out_path, data)
        atomic_write_bytes(archive.static / "items-latest.json", data)
    state["ddragonVersion"] = latest


# ---------------------------------------------------------------- offload


SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]


def offload_to_host(config: Config, archive: Archive, state: dict[str, Any]) -> bool:
    """Move immutable archives to the offload host; copy append-only and mutable files."""
    if not config.offload_target:
        return False
    transport = shlex.join(["ssh", *SSH_OPTIONS])
    remote = config.offload_path.rstrip("/")

    def rsync(sources: list[str], dest: str, remove: bool, timeout: int) -> None:
        args = ["rsync", "-a", "--partial", "--delay-updates", "--exclude=*.tmp.*", "-e", transport]
        if remove:
            args.append("--remove-source-files")
        subprocess.run([*args, *sources, f"{config.offload_host}:{dest}"],
                       check=True, capture_output=True, timeout=timeout)

    try:
        subdirs = ("matches", "rank-polls", "static", "samples", "lobby-ranks")
        subprocess.run(["ssh", *SSH_OPTIONS, config.offload_host,
                        "mkdir -p " + " ".join(shlex.quote(f"{remote}/{d}") for d in subdirs)],
                       check=True, capture_output=True, timeout=30)
        moving = [p for d in (archive.matches, archive.polls) for p in d.glob("*.json.gz")]
        moving_bytes = sum(p.stat().st_size for p in moving)
        if any(p.parent == archive.matches for p in moving):
            rsync([f"{archive.matches}/"], f"{remote}/matches/", True, 600)
        if any(p.parent == archive.polls for p in moving):
            rsync([f"{archive.polls}/"], f"{remote}/rank-polls/", True, 300)
        rsync([f"{archive.static}/"], f"{remote}/static/", False, 120)
        rsync([f"{archive.samples}/"], f"{remote}/samples/", False, 120)
        if (archive.root / "lobby-ranks").is_dir():
            rsync([f"{archive.root / 'lobby-ranks'}/"], f"{remote}/lobby-ranks/", False, 120)
        left = [p for p in moving if p.exists()]
        state["offloadedFilesTotal"] += len(moving) - len(left)
        state["offloadedBytesTotal"] += moving_bytes - sum(p.stat().st_size for p in left)
        state["lastOffloadAt"] = utc_iso()
        state["lastOffloadError"] = None
        archive.local_bytes = measure_dir_bytes(archive.root)
        meta = [str(p) for p in (archive.state_path, archive.seen_path) if p.exists()]
        if meta:
            rsync(meta, f"{remote}/", False, 60)
        return True
    except (subprocess.SubprocessError, OSError) as err:
        stderr = getattr(err, "stderr", b"") or b""
        detail = stderr.decode("utf-8", "replace").strip()[-200:] if isinstance(stderr, bytes) else ""
        state["lastOffloadError"] = f"{type(err).__name__}: {detail}"[:300]
        archive.local_bytes = measure_dir_bytes(archive.root)
        print(f"[OFFLOAD] Could not offload to {config.offload_target}: {state['lastOffloadError']}", file=sys.stderr, flush=True)
        return False


# ---------------------------------------------------------------- Discord alerts


def load_discord_config(path: pathlib.Path) -> tuple[str, str]:
    config = json.loads(path.read_text(encoding="utf-8"))
    user_id, webhook_url = config.get("discord_user_id"), config.get("webhook_url")
    if not (isinstance(user_id, str) and user_id.isascii() and user_id.isdigit()
            and isinstance(webhook_url, str) and webhook_url.startswith("https://")):
        raise ValueError("Invalid Discord configuration")
    return webhook_url, user_id


def build_discord_alert(kind: str, config: Config, state: dict[str, Any], detail: str, user_id: str) -> dict[str, Any]:
    host = socket.gethostname()
    service = f"rift-delta-collect@{config.platform.lower()}.service"
    if kind == "key_expired":
        # With a shared directory, every collector on this key has paused, and this alert is the only one.
        paused, service = (("every collector on this key", "rift-delta-collect.target") if config.shared_dir
                           else (f"{config.platform} collector", service))
        content = f"<@{user_id}> 🔑 **Rift Delta Riot API key expired on `{host}` — {paused} paused cleanly.**"
        title, color = f"Rift Delta {config.platform} Collector Paused: Riot API Key Expired", 0xED4245
        next_step = (
            "1. Regenerate your 24h key at https://developer.riotgames.com/\n"
            "2. Update `RIOT_API_KEY=` in the collector env file\n"
            f"3. `systemctl --user restart {service}` (resumes from `state.json`)"
        )
    elif kind == "disk_cap":
        content = f"<@{user_id}> 💾 **Rift Delta {config.platform} collector hit the local disk cap on `{host}`.**"
        title, color = f"Rift Delta {config.platform} Collector Paused: Local Disk Cap Reached", 0xF1C40F
        next_step = f"Check the offload host, run `collector.py --offload-now`, then restart `{service}`."
    else:
        content = f"<@{user_id}> ✅ **Rift Delta {config.platform} collector alert test from `{host}`.**"
        title, color = f"Rift Delta {config.platform} Collector Alert Check", 0x5865F2
        next_step = "Alerts fire on Riot API key expiry (HTTP 401/403) or the local disk cap."
    embed = {
        "title": title,
        "description": detail,
        "color": color,
        "fields": [
            {"name": "Platform", "value": f"`{config.platform}` / `{config.routing}`", "inline": True},
            {"name": "Matches Archived", "value": f"`{int(state.get('matchesArchived', 0)):,}`", "inline": True},
            {"name": "Rank Polls", "value": f"`{int(state.get('rankPollsArchived', 0)):,}`", "inline": True},
            {"name": "Local Staging",
             "value": f"`{fmt_bytes(int(state.get('localDiskBytes', 0)))}` / `{fmt_bytes(config.max_disk_bytes)}`",
             "inline": True},
            {"name": "Offloaded to HDD",
             "value": f"`{fmt_bytes(int(state.get('offloadedBytesTotal', 0)))}` → `{config.offload_target or 'disabled'}`",
             "inline": True},
            {"name": "Next Step", "value": next_step, "inline": False},
        ],
        "timestamp": utc_iso(),
    }
    return {"content": content, "embeds": [embed], "allowed_mentions": {"parse": [], "users": [user_id]}}


def send_discord_alert(kind: str, config: Config, state: dict[str, Any], detail: str, dry_run: bool = False) -> bool:
    try:
        webhook_url, user_id = load_discord_config(config.discord_config)
    except Exception as err:  # noqa: BLE001 - a missing alert config must not stop the pause path
        print(f"[DISCORD] Skipped {kind} alert: could not load config ({type(err).__name__})", file=sys.stderr, flush=True)
        return False
    payload = build_discord_alert(kind, config, state, detail, user_id)
    if dry_run:
        payload["content"] = payload["content"].replace(f"<@{user_id}>", "<@DISCORD_USER_ID>")
        payload["allowed_mentions"]["users"] = ["DISCORD_USER_ID"]
        print(json.dumps(payload, indent=2), flush=True)
        return True
    request = urllib.request.Request(
        webhook_url, data=json.dumps(payload).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json",
                 "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36"},
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            if response.status not in (200, 204):
                raise RuntimeError(f"HTTP {response.status}")
        print(f"[DISCORD] Sent {kind} alert.", flush=True)
        return True
    except Exception as err:  # noqa: BLE001
        print(f"[DISCORD] Failed to send {kind} alert: {type(err).__name__}", file=sys.stderr, flush=True)
        return False


def pause_for_key_expiry(config: Config, state: dict[str, Any], err: Exception, fingerprint: str,
                         alert: Callable[..., bool] = send_discord_alert) -> None:
    """Record the pause and alert once per key. With a shared directory, only the first collector to pause alerts."""
    state["status"] = "paused_key_expired"
    state["lastStopReason"] = str(err)
    if state.get("lastKeyExpiredAlertKeyHash") == fingerprint:
        return
    marker = config.shared_dir / f"key-expired-{fingerprint}" if config.shared_dir else None
    if marker:
        marker.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.close(os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            state["lastKeyExpiredAlertKeyHash"] = fingerprint
            return
    if alert("key_expired", config, state, f"{err}. Cursor and archived matches were saved cleanly."):
        state["lastKeyExpiredAlertKeyHash"] = fingerprint
        state["lastKeyExpiredAlertAt"] = utc_iso()
    elif marker:
        marker.unlink()


# ---------------------------------------------------------------- reporting


def summarize(archive: Archive, state: dict[str, Any]) -> dict[str, Any]:
    by_tier: dict[str, dict[str, int]] = {tier: {} for tier in sampling.TIERS}
    last_archived_at = None
    for path in sorted(archive.samples.glob("*.jsonl")):
        for line in path.read_text(encoding="utf-8").splitlines():
            row = json.loads(line)
            if row.get("kind") == "archive":
                last_archived_at = row["archivedAt"]
                bump(by_tier[row["tier"]], row["regime"])
    seeds = collections.Counter(seed["tier"] for seed in state["seeds"])
    return {
        "platform": state["platform"],
        "status": state["status"],
        "matchesArchived": state["matchesArchived"],
        "matchesByTier": by_tier,
        "lastArchivedAt": last_archived_at,
        "startedAt": state["startedAt"],
        "pagesFetchedByTier": {
            tier: sum(int(v["pagesFetched"]) for k, v in state["strata"].items() if STRATA_BY_KEY[k].tier == tier)
            for tier in sampling.TIERS
        },
        "seedsEnrolledByTier": {
            tier: sum(int(v["seedsEnrolled"]) for k, v in state["strata"].items() if STRATA_BY_KEY[k].tier == tier)
            for tier in sampling.TIERS
        },
        "activeSeedsByTier": dict(seeds),
        "pendingMatches": len(state["pending"]),
        "historyBackfillPlayersQueued": len(state.get("historyBackfillPlayers") or ()),
        "rankPollsArchived": state["rankPollsArchived"],
        "requestsByHost": state["requestsByHost"],
        "rateLimitedByHost": state["rateLimitedByHost"],
        "rediscoveries": state["rediscoveries"],
        "rejected": state["rejected"],
        "errors": state["errors"],
        "lastStopReason": state["lastStopReason"],
        "updatedAt": state.get("updatedAt"),
        "keyFingerprint": state.get("keyFingerprint"),
        "lobbyRanks": (state.get("lobbyRanks") or {}).get("stats", {}),
    }


# ---------------------------------------------------------------- entry point


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Stratified ranked solo-queue collector (see tools/collect/README.md).")
    parser.add_argument("--platform", help="Riot platform, for example NA1. Default: COLLECT_PLATFORM or NA1.")
    parser.add_argument("--routing", help="Regional routing value. Default: derived from the platform.")
    parser.add_argument("--out-root", help="Archive directory. Default: COLLECT_OUT_ROOT.")
    parser.add_argument("--max-matches", type=int, help="Stop after this many new matches (0 = no limit).")
    parser.add_argument("--max-requests", type=int, help="Stop after this many Riot API requests (0 = no limit).")
    parser.add_argument("--no-offload", action="store_true", help="Keep everything local.")
    parser.add_argument("--no-static", action="store_true", help="Skip the Data Dragon item sync.")
    parser.add_argument("--summary", action="store_true", help="Print a JSON summary of the archive and exit.")
    parser.add_argument("--offload-now", action="store_true", help="Offload staged archives and exit.")
    parser.add_argument("--dry-run-discord", action="store_true", help="Print a redacted key-expiry alert and exit.")
    parser.add_argument("--test-discord", action="store_true", help="Send a test Discord alert and exit.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    config = load_config(args)
    archive = Archive(config)
    state = load_state(archive, config)

    if args.summary:
        summary = summarize(archive, state)
        if summary["keyFingerprint"] is not None:
            summary["keyIsCurrent"] = summary["keyFingerprint"] == key_fingerprint(load_api_key(config))
        print(json.dumps(summary, indent=2))
        return 0
    if args.dry_run_discord or args.test_discord:
        kind = "key_expired" if args.dry_run_discord else "test"
        return 0 if send_discord_alert(kind, config, state, "Manual alert check.", dry_run=args.dry_run_discord) else 1
    if args.offload_now:
        return 0 if offload_to_host(config, archive, state) else 1

    def stop(_sig: int, _frame: Any) -> None:
        global STOP_REQUESTED
        STOP_REQUESTED = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    api_key = load_api_key(config)
    fingerprint = key_fingerprint(api_key)
    client = RiotClient(api_key, shared=shared_pace_files(config))
    collector = Collector(config, client, archive, state, random.Random())
    collector.start_lobby_ranks(api_key)
    state["status"] = "running"
    state["lastStopReason"] = None
    state["keyFingerprint"] = fingerprint
    collector.save(force=True)
    try:
        if config.sync_static:
            sync_ddragon_items(client, archive, state)
        collector.run()
        state["status"] = "stopped_signal" if STOP_REQUESTED else "completed_limit"
        state["lastStopReason"] = "signal" if STOP_REQUESTED else "reached run limit"
        if config.offload_target:
            collector.offload()
        return 0
    except KeyExpiredError as err:
        if config.offload_target:
            collector.offload()
        pause_for_key_expiry(config, state, err, fingerprint)
        print(f"[PAUSED] {err}. State saved to {archive.state_path}.", flush=True)
        return 0
    except DiskCapReachedError as err:
        state["status"] = "paused_disk_cap"
        state["lastStopReason"] = str(err)
        if time.time() - int(state.get("lastDiskCapAlertEpoch", 0)) >= 6 * 3600:
            if send_discord_alert("disk_cap", config, state, str(err)):
                state["lastDiskCapAlertEpoch"] = int(time.time())
        print(f"[PAUSED] {err}. State saved to {archive.state_path}.", flush=True)
        return 0
    except KeyboardInterrupt:
        state["status"] = "stopped_signal"
        state["lastStopReason"] = "interrupt"
        if config.offload_target:
            collector.offload()
        return 0
    except Exception as err:
        state["status"] = "error"
        state["lastStopReason"] = f"{type(err).__name__}: {err}"[:300]
        raise
    finally:
        archive.local_bytes = measure_dir_bytes(archive.root)
        collector.save(force=True)


if __name__ == "__main__":
    raise SystemExit(main())
