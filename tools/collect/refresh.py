"""Opt-in review refresh for the collector.

The collector streams the exact gzip bytes to the lake builder while it writes the
archive. A durable SQLite outbox tracks every archived match until a
builder run publishes it. See tools/collect/README.md, "Review refresh".
"""
from __future__ import annotations

import collections
import contextlib
import dataclasses
import fcntl
import gzip
import hashlib
import json
import os
import pathlib
import queue
import re
import shutil
import signal
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Collection, Iterable, Mapping
from concurrent.futures import Future, ThreadPoolExecutor, wait
from datetime import datetime
from typing import Any

try:
    from orjson import loads as decode_inventory
except ImportError:
    decode_inventory = json.loads

MAX_ENVELOPE_BYTES = 32 * 1024 * 1024
MAX_BATCH = 128
MAX_STREAM_BYTES = 256 * 1024 * 1024
TERMINATOR = b"\0\0\0\0"
MATCH_ID = re.compile(r"[A-Za-z0-9]{1,16}_[0-9]{1,24}")
GENERATION = re.compile(r"[0-9a-f]{64}")
OUTBOX_NAME = "review-outbox.sqlite3"
METRICS_NAME = "review-refresh.json"
SAMPLE_SCHEMA = "riot-match-sample-v1"
# The builder gets only these variables. The Riot key and every collector setting stay behind.
BUILDER_ENV = ("PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "RUST_LOG", "RUST_BACKTRACE", "RAYON_NUM_THREADS", "RIFT_ML_MAX_CREATION_MS")


class RefreshError(Exception):
    pass


# ---------------------------------------------------------------- configuration


@dataclasses.dataclass(frozen=True)
class RefreshConfig:
    review_root: pathlib.Path
    data_dir: pathlib.Path
    builder: str
    batch_size: int = 100
    batch_max_age_sec: float = 900.0
    build_timeout_sec: float = 1800.0
    flush_timeout_sec: float = 60.0
    retry_base_sec: float = 30.0
    retry_max_sec: float = 1800.0
    workers: int = 0
    max_partitions: int = 64
    queue_bytes: int = 64 * 1024 * 1024


def _number(environ: Mapping[str, str], name: str, default: float, cast: Callable[[str], Any],
            low: float, high: float) -> Any:
    raw = environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = cast(raw)
    except ValueError:
        raise SystemExit(f"{name} must be a number, not {raw!r}") from None
    if not low <= value <= high:
        raise SystemExit(f"{name} must be between {low} and {high}, not {value}")
    return value


def load_refresh_config(environ: Mapping[str, str] | None = None) -> RefreshConfig | None:
    """Return the review settings, or None when the refresh is off. Both directories turn it on."""
    environ = os.environ if environ is None else environ
    root = environ.get("COLLECT_REVIEW_ROOT", "").strip()
    data = environ.get("COLLECT_REVIEW_DATA_DIR", "").strip()
    if not root and not data:
        return None
    if not (root and data):
        raise SystemExit("Set both COLLECT_REVIEW_ROOT and COLLECT_REVIEW_DATA_DIR, or neither")
    review_root, data_dir = pathlib.Path(root), pathlib.Path(data)
    for name, path in (("COLLECT_REVIEW_ROOT", review_root), ("COLLECT_REVIEW_DATA_DIR", data_dir)):
        if not path.is_absolute() or ".." in path.parts:
            raise SystemExit(f"{name} must be an absolute path without '..': {path}")
    if not data_dir.is_dir():
        raise SystemExit(f"COLLECT_REVIEW_DATA_DIR is not a directory: {data_dir}")
    if not review_root.parent.is_dir():
        raise SystemExit(f"The parent of COLLECT_REVIEW_ROOT does not exist: {review_root}")
    name = environ.get("COLLECT_REVIEW_BUILDER", "").strip() or "rift-ml-lake"
    builder = shutil.which(name, path=environ.get("PATH", os.defpath))
    if builder is None:
        raise SystemExit(f"COLLECT_REVIEW_BUILDER {name!r} is not an executable file or on PATH")
    return RefreshConfig(
        review_root=review_root,
        data_dir=data_dir,
        builder=str(pathlib.Path(builder).absolute()),
        batch_size=_number(environ, "COLLECT_REVIEW_BATCH_SIZE", 100, int, 1, MAX_BATCH),
        batch_max_age_sec=_number(environ, "COLLECT_REVIEW_BATCH_MAX_AGE_SEC", 900.0, float, 0, 7 * 86400),
        build_timeout_sec=_number(environ, "COLLECT_REVIEW_BUILD_TIMEOUT_SEC", 1800.0, float, 1, 86400),
        flush_timeout_sec=_number(environ, "COLLECT_REVIEW_FLUSH_TIMEOUT_SEC", 60.0, float, 0, 86400),
        retry_base_sec=_number(environ, "COLLECT_REVIEW_RETRY_SEC", 30.0, float, 0, 86400),
        retry_max_sec=_number(environ, "COLLECT_REVIEW_RETRY_MAX_SEC", 1800.0, float, 0, 7 * 86400),
        workers=_number(environ, "COLLECT_REVIEW_WORKERS", 0, int, 0, 1024),
        max_partitions=_number(environ, "COLLECT_REVIEW_MAX_PARTITIONS", 64, int, 1, 64),
        queue_bytes=_number(environ, "COLLECT_REVIEW_QUEUE_MIB", 64, int, 1, 256) * 1024 * 1024,
    )


def builder_env(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    environ = os.environ if environ is None else environ
    return {name: environ[name] for name in BUILDER_ENV if name in environ}


# ---------------------------------------------------------------- metrics


class Stat:
    __slots__ = ("count", "max", "recent", "total")

    def __init__(self) -> None:
        self.count = 0
        self.total = 0.0
        self.max = 0.0
        self.recent: collections.deque[float] = collections.deque(maxlen=2048)

    def add(self, value: float) -> None:
        self.count += 1
        self.total += value
        self.max = max(self.max, value)
        self.recent.append(value)

    def to_json(self) -> dict[str, Any]:
        ordered = sorted(self.recent)

        def quantile(share: float) -> float | None:
            return round(ordered[min(len(ordered) - 1, int(share * len(ordered)))], 6) if ordered else None

        return {"count": self.count, "totalSec": round(self.total, 6), "maxSec": round(self.max, 6),
                "p50Sec": quantile(0.5), "p95Sec": quantile(0.95)}


class Metrics:
    """Named durations in seconds and counters. The first dotted segment names the group."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.stats: dict[str, Stat] = {}
        self.counts: collections.Counter[str] = collections.Counter()

    def add(self, name: str, seconds: float) -> None:
        with self.lock:
            self.stats.setdefault(name, Stat()).add(max(0.0, float(seconds)))

    def count(self, name: str, amount: int = 1) -> None:
        with self.lock:
            self.counts[name] += amount

    @contextlib.contextmanager
    def timed(self, name: str):
        start = time.perf_counter()
        try:
            yield
        finally:
            self.add(name, time.perf_counter() - start)

    def to_json(self) -> dict[str, Any]:
        out: dict[str, dict[str, Any]] = {}
        with self.lock:
            for name, stat in sorted(self.stats.items()):
                group, _, rest = name.partition(".")
                out.setdefault(group, {})[rest or "all"] = stat.to_json()
            for name, value in sorted(self.counts.items()):
                group, _, rest = name.partition(".")
                out.setdefault(group, {})[rest or "all"] = value
        return out


@contextlib.contextmanager
def timed(metrics: Metrics | None, name: str):
    if metrics is None:
        yield
    else:
        with metrics.timed(name):
            yield


def sample_line(row: dict[str, Any]) -> bytes:
    return (json.dumps(row, separators=(",", ":"), sort_keys=True) + "\n").encode()


# ---------------------------------------------------------------- durable outbox


class Outbox:
    """Every archived match, from its durable archive until a builder run publishes it."""

    def __init__(self, path: pathlib.Path, *, read_only: bool = False) -> None:
        self.path = path
        if read_only:
            self.db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
            return
        self.db = sqlite3.connect(path, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.execute("PRAGMA busy_timeout=10000")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS intents (
                match_id TEXT PRIMARY KEY, sample TEXT NOT NULL, archive_sha256 TEXT NOT NULL
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS entries (
                match_id TEXT PRIMARY KEY, archive_sha256 TEXT, raw_bytes INTEGER, regime TEXT, patch TEXT,
                discovered_at TEXT, archived_at REAL NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('pending', 'published', 'conflict', 'missing')),
                batch INTEGER, attempts INTEGER NOT NULL DEFAULT 0, generation TEXT, published_at REAL, error TEXT
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS entries_open ON entries(status, batch);
            CREATE TABLE IF NOT EXISTS batches (
                id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL, status TEXT NOT NULL,
                started_at REAL NOT NULL, terminated_at REAL, finished_at REAL, items INTEGER,
                returncode INTEGER, generation TEXT, error TEXT, result TEXT
            );
        """)

    def close(self) -> None:
        self.db.close()

    @contextlib.contextmanager
    def transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield self.db
        except BaseException:
            self.db.execute("ROLLBACK")
            raise
        self.db.execute("COMMIT")

    def get(self, match_id: str) -> dict[str, Any] | None:
        row = self.db.execute("SELECT match_id, archive_sha256, status, batch, generation FROM entries WHERE match_id=?",
                              (match_id,)).fetchone()
        return dict(zip(("matchId", "archiveSha256", "status", "batch", "generation"), row)) if row else None

    def intent(self, sample: dict[str, Any], archive: bytes, progress: dict[str, Any]) -> str:
        # Keep the attribution if the process stops between archive and sample writes.
        digest = hashlib.sha256(archive).hexdigest()
        existing = self.db.execute("SELECT archive_sha256 FROM intents WHERE match_id=?", (sample["matchId"],)).fetchone()
        if existing and existing[0] != digest:
            raise RefreshError("conflicting interrupted archive")
        record = {**sample, "_progress": progress}
        self.db.execute("INSERT OR IGNORE INTO intents VALUES (?,?,?)", (
            sample["matchId"], json.dumps(record, separators=(",", ":")), digest))
        return digest

    def finish_intent(self, match_id: str) -> None:
        self.db.execute("DELETE FROM intents WHERE match_id=?", (match_id,))

    def stamp_intent(self, sample: dict[str, Any], progress: dict[str, Any]) -> None:
        # A slow archive write can change archivedAt. Preserve the exact bytes
        # about to be appended in case the sample write ends partway through.
        record = {**sample, "_progress": progress}
        self.db.execute("UPDATE intents SET sample=? WHERE match_id=?",
                        (json.dumps(record, separators=(",", ":")), sample["matchId"]))

    def checkpointed(self) -> None:
        # An entry alone does not prove that the collector's own state and
        # sample are durable. Keep the intent through that separate barrier.
        self.db.execute("DELETE FROM intents WHERE EXISTS (SELECT 1 FROM entries "
                        "WHERE entries.match_id=intents.match_id AND status='pending')")

    def unfinished(self) -> list[tuple[str, dict[str, Any], str]]:
        rows = [(mid, json.loads(row), sha) for mid, row, sha in self.db.execute("SELECT * FROM intents")]
        return sorted(rows, key=lambda row: (row[1]["archivedAt"], row[1].get("_progress", {}).get("archived", 0)))

    def insert(self, match_id: str, *, archive_sha256: str | None, raw_bytes: int | None, regime: str | None,
               discovered_at: str | None, archived_at: float, status: str, batch: int | None,
               error: str | None = None, patch: str | None = None) -> str:
        """Returns inserted, exists (same content) or conflict (another archive with this ID)."""
        with self.transaction() as db:
            existing = self.get(match_id)
            if existing is not None:
                same = existing["archiveSha256"] is None or archive_sha256 is None or existing["archiveSha256"] == archive_sha256
                if not same:
                    return "conflict"
                if existing["status"] in ("missing", "conflict") and status == "pending":
                    db.execute("UPDATE entries SET archive_sha256=?, raw_bytes=?, patch=?, status='pending', "
                               "batch=?, error=NULL WHERE match_id=?", (archive_sha256, raw_bytes, patch, batch, match_id))
                    return "inserted"
                return "exists"
            db.execute("INSERT INTO entries (match_id, archive_sha256, raw_bytes, regime, discovered_at, archived_at, "
                       "status, batch, error, patch) VALUES (?,?,?,?,?,?,?,?,?,?)",
                       (match_id, archive_sha256, raw_bytes, regime, discovered_at, archived_at, status, batch, error, patch))
        return "inserted"

    def set_status(self, match_id: str, status: str, error: str | None) -> None:
        self.db.execute("UPDATE entries SET status=?, batch=NULL, error=? WHERE match_id=?", (status, error, match_id))

    def open_batch(self, mode: str, started_at: float) -> int:
        cursor = self.db.execute("INSERT INTO batches (mode, status, started_at) VALUES (?, 'open', ?)", (mode, started_at))
        return int(cursor.lastrowid)

    def claim(self, batch: int, limit: int | None) -> list[tuple[str, float]]:
        """Assign the oldest unbatched pending entries to a batch. Returns (matchId, archivedAt)."""
        with self.transaction() as db:
            rows = db.execute("SELECT match_id, archived_at FROM entries WHERE status='pending' AND batch IS NULL "
                              "ORDER BY archived_at, match_id" + (" LIMIT ?" if limit is not None else ""),
                              (limit,) if limit is not None else ()).fetchall()
            db.executemany("UPDATE entries SET batch=? WHERE match_id=?", [(batch, mid) for mid, _ in rows])
        return [(mid, float(at)) for mid, at in rows]

    def members(self, batch: int) -> list[str]:
        return [row[0] for row in self.db.execute("SELECT match_id FROM entries WHERE batch=? AND status='pending' "
                                                  "ORDER BY archived_at, match_id", (batch,))]

    def terminate(self, batch: int, at: float, items: int) -> None:
        self.db.execute("UPDATE batches SET status='terminated', terminated_at=?, items=? WHERE id=?", (at, items, batch))

    def publish(self, batch: int, generation: str, at: float, result: dict[str, Any], returncode: int) -> list[tuple[str, float]]:
        with self.transaction() as db:
            rows = db.execute("SELECT match_id, archived_at FROM entries WHERE batch=? AND status='pending'",
                              (batch,)).fetchall()
            db.execute("UPDATE entries SET status='published', generation=?, published_at=?, error=NULL "
                       "WHERE batch=? AND status='pending'", (generation, at, batch))
            db.execute("UPDATE batches SET status='published', finished_at=?, generation=?, returncode=?, result=?, "
                       "items=? WHERE id=?",
                       (at, generation, returncode, json.dumps(result, separators=(",", ":")), len(rows), batch))
        return [(mid, float(archived)) for mid, archived in rows]

    def release(self, batch: int, status: str, at: float, error: str, returncode: int | None) -> int:
        """Return a batch's entries to the backlog after a failed or abandoned run."""
        with self.transaction() as db:
            cursor = db.execute("UPDATE entries SET batch=NULL, attempts=attempts+1, error=? WHERE batch=? "
                                "AND status='pending'", (error[:300], batch))
            db.execute("UPDATE batches SET status=?, finished_at=?, error=?, returncode=? WHERE id=?",
                       (status, at, error[:300], returncode, batch))
        return cursor.rowcount

    def release_interrupted(self, at: float) -> int:
        """Batches left open or terminated by a stopped process never confirmed a generation."""
        released = 0
        for (batch,) in self.db.execute("SELECT id FROM batches WHERE status IN ('open', 'terminated')").fetchall():
            released += self.release(batch, "interrupted", at, "collector stopped before the builder finished", None)
        # A crash between claiming and recording the batch leaves an unknown batch number behind.
        with self.transaction() as db:
            cursor = db.execute("UPDATE entries SET batch=NULL WHERE status='pending' AND batch IS NOT NULL AND batch "
                                "NOT IN (SELECT id FROM batches WHERE status IN ('open', 'terminated'))")
        return released + cursor.rowcount

    def pending(self, unbatched_only: bool = True) -> list[str]:
        sql = "SELECT match_id FROM entries WHERE status='pending'" + (" AND batch IS NULL" if unbatched_only else "")
        return [row[0] for row in self.db.execute(sql + " ORDER BY archived_at, match_id")]

    def count_pending(self) -> int:
        return int(self.db.execute("SELECT count(*) FROM entries WHERE status='pending' AND batch IS NULL").fetchone()[0])

    def published_ids(self) -> set[str]:
        return {mid for mid, in self.db.execute("SELECT match_id FROM entries WHERE status='published'")}

    def summary(self) -> dict[str, Any]:
        by_status = dict(self.db.execute("SELECT status, count(*) FROM entries GROUP BY status").fetchall())
        recent = self.db.execute("SELECT id, mode, status, started_at, terminated_at, finished_at, items, returncode, "
                                 "generation, error FROM batches ORDER BY id DESC LIMIT 5").fetchall()
        keys = ("id", "mode", "status", "startedAt", "terminatedAt", "finishedAt", "items", "returncode", "generation", "error")
        problems = self.db.execute("SELECT match_id, status, error FROM entries WHERE status IN ('conflict', 'missing') "
                                   "ORDER BY match_id LIMIT 20").fetchall()
        return {"entries": by_status, "intents": self.db.execute("SELECT count(*) FROM intents").fetchone()[0],
                "recentBatches": [dict(zip(keys, row)) for row in recent],
                "problems": [{"matchId": m, "status": s, "error": e} for m, s, e in problems]}


# ---------------------------------------------------------------- builder process


def parse_result(stdout: bytes) -> dict[str, Any]:
    lines = [line for line in stdout.splitlines() if line.strip()]
    if len(lines) != 1:
        raise RefreshError(f"builder printed {len(lines)} stdout lines, expected one JSON line")
    try:
        result = json.loads(lines[0])
    except ValueError as err:
        raise RefreshError(f"builder stdout is not JSON: {err}") from None
    if not isinstance(result, dict) or result.get("version") != 1:
        raise RefreshError("builder result must be an object with version 1")
    generation = result.get("generation")
    if not isinstance(generation, str) or not GENERATION.fullmatch(generation):
        raise RefreshError("builder result needs a 64-character lowercase hex generation")
    return result


class Build:
    """One builder process. A streaming build reads framed envelopes until the zero terminator."""

    def __init__(self, config: RefreshConfig, batch: int, *, stream: bool,
                 popen: Callable[..., subprocess.Popen], clock: Callable[[], float]) -> None:
        self.batch = batch
        self.stream = stream
        self.clock = clock
        self.started = clock()
        self.terminated_at: float | None = None if stream else self.started
        self.aborted = False
        self.done = threading.Event()
        self.returncode: int | None = None
        self.stdout = b""
        self.error: str | None = None
        self.sent = 0
        self.cap = config.queue_bytes
        self.queued_bytes = 0
        self.stream_bytes = 0
        self.lock = threading.Lock()
        args = [config.builder, "--review-root", str(config.review_root), "--data-dir", str(config.data_dir)]
        if config.workers:
            args += ["--workers", str(config.workers)]
        if stream:
            args.append("--stream")
        if config.max_partitions != 64:
            args += ["--max-partitions", str(config.max_partitions)]
        self.args = args
        self.proc = popen(args, stdin=subprocess.PIPE if stream else subprocess.DEVNULL, stdout=subprocess.PIPE,
                          env=builder_env(), cwd=str(config.data_dir), close_fds=True, start_new_session=True)
        self.queue: queue.Queue[bytes | None] = queue.Queue()
        threading.Thread(target=self._read, name=f"review-build-{batch}-out", daemon=True).start()
        if stream:
            threading.Thread(target=self._write, name=f"review-build-{batch}-in", daemon=True).start()

    def _read(self) -> None:
        try:
            with self.proc.stdout as pipe:
                self.stdout = pipe.read(65537)
                if len(self.stdout) > 65536:
                    self.error = "builder response exceeds 64 KiB"
                    self.kill()
        except Exception as err:  # noqa: BLE001 - reported as a failed build
            self.error = self.error or f"stdout: {type(err).__name__}: {err}"
        finally:
            self.returncode = self.proc.wait()
            self.done.set()
            self.queue.put(None)

    def _write(self) -> None:
        pipe = self.proc.stdin
        try:
            while (raw := self.queue.get()) is not None:
                if self.done.is_set() or self.aborted:
                    break
                if not raw:
                    pipe.write(TERMINATOR)
                    pipe.flush()
                    break
                pipe.write(struct.pack("<I", len(raw)))
                pipe.write(raw)
                pipe.flush()
                self.sent += 1
                with self.lock:
                    self.queued_bytes -= len(raw)
        except Exception as err:  # noqa: BLE001 - a broken pipe or unreadable mirror fails the batch
            self.error = f"stdin: {type(err).__name__}: {err}"[:300]
        finally:
            with contextlib.suppress(OSError, ValueError):
                pipe.close()

    @property
    def open(self) -> bool:
        return self.stream and self.terminated_at is None and self.error is None and not self.done.is_set()

    def send(self, archive: bytes, raw_bytes: int) -> bool:
        """Skip speculation under load. Durable reconciliation still sees every file."""
        envelope_bytes = max(len(archive), raw_bytes)
        if not self.open or not archive or envelope_bytes > MAX_ENVELOPE_BYTES:
            return False
        with self.lock:
            if self.queued_bytes + len(archive) > self.cap or self.stream_bytes + envelope_bytes > MAX_STREAM_BYTES:
                return False
            self.queued_bytes += len(archive)
            self.stream_bytes += envelope_bytes
        self.queue.put(archive)
        return True

    def end(self) -> None:
        self.terminated_at = self.clock()
        self.queue.put(b"")

    def abort(self) -> None:
        """Never send a zero terminator on an incomplete or failed checkpoint."""
        self.aborted = True
        self.queue.put(None)
        if not self.done.wait(2):
            self.kill()
            self.done.wait(5)

    def kill(self) -> None:
        with contextlib.suppress(OSError):
            os.killpg(self.proc.pid, signal.SIGKILL)
        with contextlib.suppress(OSError):
            self.proc.kill()

    def wait(self, timeout: float | None) -> bool:
        return self.done.wait(timeout)


# ---------------------------------------------------------------- refresh coordinator


def fsync_path(path: pathlib.Path) -> None:
    fd = os.open(path, os.O_RDONLY | (os.O_DIRECTORY if path.is_dir() else 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def durable_directory(path: pathlib.Path) -> None:
    if not path.is_dir():
        durable_directory(path.parent)
        path.mkdir(exist_ok=True)
        fsync_path(path.parent)


FileStamp = tuple[int, int, int, int, int]
RankSnapshots = dict[str, tuple[FileStamp, FileStamp]]
RANK_INCREMENTAL_THRESHOLD = 64 * 1024


def _rank_stamp(path: pathlib.Path) -> FileStamp:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise RefreshError("invalid lobby rank file")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def snapshot_ranks(out_root: pathlib.Path, data_dir: pathlib.Path, platform: str,
                   previous: RankSnapshots | None = None) -> RankSnapshots:
    """Under the lobby lock, reuse only pairs compared in this collector process."""
    target = data_dir / "raw" / f"review-{platform}" / "lobby-ranks"
    verified: RankSnapshots = {}
    needs_sync = False
    for src in sorted((out_root / "lobby-ranks").glob("*.jsonl")):
        durable_directory(target)
        dest = target / src.name
        before = _rank_stamp(src)
        try:
            retained = _rank_stamp(dest)
        except FileNotFoundError:
            retained = None
        prev_pair = previous.get(src.name) if previous else None
        if retained and prev_pair == (before, retained):
            verified[src.name] = (before, retained)
            continue
        if (
            retained
            and prev_pair is not None
            and prev_pair[1] == retained
            and before[:2] == prev_pair[0][:2]
            and before[2] > prev_pair[0][2]
            and retained[2] >= RANK_INCREMENTAL_THRESHOLD
        ):
            offset = prev_pair[0][2]
            with src.open("rb") as handle:
                handle.seek(offset)
                delta = handle.read()
            if delta and not delta.endswith(b"\n"):
                raise RefreshError("incomplete lobby rank record")
            if _rank_stamp(src) != before or _rank_stamp(dest) != retained:
                raise RefreshError("lobby rank file changed during checkpoint")
            fsync_path(src)
            with dest.open("ab") as handle:
                handle.write(delta)
                handle.flush()
                os.fsync(handle.fileno())
            retained = _rank_stamp(dest)
            needs_sync = True
            verified[src.name] = (before, retained)
            continue
        data = src.read_bytes()
        if data and not data.endswith(b"\n"):
            raise RefreshError("incomplete lobby rank record")
        earlier = dest.read_bytes() if retained else b""
        if not data.startswith(earlier):
            raise RefreshError("retained rank file conflicts with the collector")
        if _rank_stamp(src) != before or (retained and _rank_stamp(dest) != retained):
            raise RefreshError("lobby rank file changed during checkpoint")
        if not retained or data != earlier:
            fsync_path(src)
            with tempfile.NamedTemporaryFile(dir=target, delete=False) as temp:
                temp.write(data)
                temp.flush()
                os.fsync(temp.fileno())
            os.replace(temp.name, dest)
            retained = _rank_stamp(dest)
        # Matching bytes can also mean the previous attempt stopped after
        # rename but before the directory sync. Cache only after this barrier.
        needs_sync = True
        verified[src.name] = (before, retained)
    if needs_sync:
        fsync_path(target)
    return verified


def checked_envelope(mid: str, data: bytes, sample: dict[str, Any] | None = None) -> tuple[bytes, str | None]:
    raw = gzip.decompress(data)
    doc = json.loads(raw)
    match = doc["match"]
    timeline = doc.get("timeline") or {}
    if (not isinstance(timeline, dict) or not isinstance(match, dict)
            or match["metadata"]["matchId"] != mid
            or (timeline.get("metadata") or {}).get("matchId", mid) != mid):
        raise RefreshError("archive identity mismatch")
    if sample is not None and sample["gameCreation"] != match["info"]["gameCreation"]:
        raise RefreshError("archive creation does not match sampling attribution")
    return raw, match["info"].get("gameVersion")


class Refresh:
    """One writer per collector. Uncheckpointed files live outside the lake's source globs."""

    def __init__(self, config: RefreshConfig, platform: str, out_root: pathlib.Path, *,
                 clock: Callable[[], float] = time.monotonic, wall: Callable[[], float] = time.time,
                 sync_paths: Callable[[], Iterable[pathlib.Path]] = lambda: (), log: Any = None) -> None:
        if not MATCH_ID.fullmatch(f"{platform}_0"):
            raise RefreshError("invalid collector platform")
        self.config, self.platform, self.out_root = config, platform, out_root
        self.matches_dir = out_root / "matches"
        self.mirror_dir = config.data_dir / "derived" / "soloq" / "mirror" / platform / "matches"
        self.spool = config.data_dir / ".review-pending" / platform
        self.clock, self.wall, self.sync_paths = clock, wall, sync_paths
        self.metrics = Metrics()
        self.log = log or sys.stderr
        out_root.mkdir(parents=True, exist_ok=True)
        for pattern in ("derived/soloq/mirror/*/matches", "derived/soloq/tower-copy/*",
                        "raw/riot-archive*/matches", "raw/champion-regions/*/matches"):
            if any(path.resolve() == self.matches_dir.resolve() for path in config.data_dir.glob(pattern)):
                raise RefreshError("collector staging must be separate from the retained lake inputs")
        self.writer = (out_root / ".review.lock").open("a")
        self.platform_lock = None
        try:
            fcntl.flock(self.writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            durable_directory(self.spool)
            self.platform_lock = (self.spool.parent / f"{platform}.lock").open("a")
            fcntl.flock(self.platform_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            durable_directory(self.mirror_dir)
            self.outbox = Outbox(out_root / OUTBOX_NAME)
        except BaseException:
            if self.platform_lock:
                self.platform_lock.close()
            self.writer.close()
            raise
        self.build: Build | None = None
        self.members = 0
        self.oldest_member: float | None = None
        self.streamed: set[str] = set()
        self.failures = 0
        self.retry_at = 0.0
        self.last: dict[str, Any] = {}
        self.disk = ThreadPoolExecutor(max_workers=4, thread_name_prefix="review-sync")
        self.writes: dict[str, Future[os.stat_result]] = {}

    def warn(self, message: str) -> None:
        print(f"[REVIEW] {message}", file=self.log, flush=True)

    @staticmethod
    def valid_id(mid: str) -> bool:
        # A player can transfer between platforms on the same routing host.
        # Keep the actual game ID and the collecting platform separately, as
        # the ordinary collector does. The envelope must still match the ID.
        return bool(MATCH_ID.fullmatch(mid))

    def _intent_archive(self, mid: str, sample: dict[str, Any], sha: str) -> tuple[pathlib.Path, bytes] | None:
        if not self.valid_id(mid) or sample.get("matchId") != mid or sample.get("platform") != self.platform:
            raise RefreshError("invalid journal identity")
        name = f"{mid}.json.gz"
        for directory in (self.matches_dir, self.spool, self.mirror_dir):
            path = directory / name
            if path.is_file():
                data = path.read_bytes()
                if path.is_symlink() or hashlib.sha256(data).hexdigest() != sha:
                    raise RefreshError("interrupted archive digest mismatch")
                return path, data
        return None

    def finish_line(self, path: pathlib.Path, tail: bytes, recorded: Collection[str], *, sample: bool) -> bytes:
        """Append only a uniquely determined suffix, leaving uncertain bytes untouched."""
        matches = []
        for mid, record, sha in self.outbox.unfinished():
            if mid in recorded:
                continue
            record.pop("_progress", None)
            line = sample_line(record) if sample else (mid + "\n").encode()
            if line.startswith(tail):
                matches.append((mid, record, sha, line))
        if len(matches) != 1 or path.is_symlink():
            raise RefreshError(f"unverified partial record in {path.name}")
        mid, record, sha, line = matches[0]
        archive = self._intent_archive(mid, record, sha)
        if archive is None:
            raise RefreshError("partial record without a recoverable archive")
        checked_envelope(mid, archive[1])
        with path.open("ab") as stream:
            stream.write(line[len(tail):])
        self.metrics.count("recovery.partialLines")
        return line

    def _stage(self, mid: str, source: pathlib.Path, raw: bytes, data: bytes, digest: str) -> tuple[str, str]:
        """Link immutable local archives into the pending area before offload can remove them."""
        if source.is_symlink():
            raise RefreshError("invalid local archive")
        for path in (self.mirror_dir / source.name, self.spool / source.name):
            if path.is_symlink():
                raise RefreshError("retained archive is a symlink")
            if path.exists():
                existing = path.read_bytes()
                if existing != data and checked_envelope(mid, existing)[0] != raw:
                    raise RefreshError("conflicting archived content")
                return "existing", hashlib.sha256(existing).hexdigest()
        if not source.is_file():
            raise RefreshError("missing local archive")
        target = self.spool / source.name
        try:
            os.link(source, target)
            return "linked", digest
        except FileExistsError:
            raise RefreshError("competing archive writer") from None
        except OSError:
            # Cross-filesystem archive. A named temp and link keep publication no-clobber.
            with tempfile.NamedTemporaryFile(dir=self.spool) as temp:
                temp.write(data)
                temp.flush()
                os.link(temp.name, target)
            return "copied", digest

    def speculate(self, mid: str, archive: bytes, raw_bytes: int) -> None:
        if not self.valid_id(mid):
            raise RefreshError("invalid archived match ID")
        self.poll()
        if self.build is None and self.clock() >= self.retry_at and self.outbox.count_pending() < self.config.batch_size:
            batch = self.outbox.open_batch("stream", self.wall())
            self._claim(batch)
            self._spawn(batch, stream=True)
        if (self.build and self.build.open and self.members < self.config.batch_size and len(self.streamed) < self.config.batch_size
                and mid not in self.streamed and self.build.send(archive, raw_bytes)):
            self.streamed.add(mid)
            self.metrics.count("batch.speculated")
            self.metrics.count("batch.pipeBytes", len(archive) + 4)
            self.metrics.count("batch.envelopeBytes", raw_bytes)
        else:
            self.metrics.count("batch.speculationSkipped")

    def archived(self, mid: str, raw: bytes, data: bytes, *, regime: str | None,
                 discovered_at: str | None, patch: str | None, archive_sha: str | None = None, at: float | None = None) -> None:
        if not self.valid_id(mid):
            raise RefreshError("invalid archived match ID")
        now = self.wall() if at is None else at
        source = self.matches_dir / f"{mid}.json.gz"
        digest = archive_sha or hashlib.sha256(data).hexdigest()
        with timed(self.metrics, "localWrite.retain"):
            try:
                status, digest = self._stage(mid, source, raw, data, digest)
            except RefreshError as err:
                self.outbox.insert(mid, archive_sha256=digest, raw_bytes=len(raw),
                                   regime=regime, discovered_at=discovered_at, archived_at=now,
                                   status="conflict", batch=None, error=str(err), patch=patch)
                self.outbox.set_status(mid, "conflict", str(err))
                raise
            self.metrics.count(f"mirror.{status}")
        batch = self.build.batch if (self.build and self.build.open and self.members < self.config.batch_size) else None
        with timed(self.metrics, "localWrite.outbox"):
            outcome = self.outbox.insert(mid, archive_sha256=digest, raw_bytes=len(raw),
                                         regime=regime, discovered_at=discovered_at, archived_at=now,
                                         status="pending", batch=batch, patch=patch)
            if outcome == "conflict":
                self.outbox.set_status(mid, "conflict", "different content for this ID")
                raise RefreshError("different content for the same match ID")
        if outcome == "inserted" and len(self.writes) < MAX_BATCH:
            # Issue fsync while the collector is waiting for the next responses.
            # Backlogs beyond this bound are flushed in the barrier below.
            self.writes[mid] = self.disk.submit(self._sync_archive, mid, digest)
        if outcome == "inserted" and batch is not None:
            self.members += 1
            self.oldest_member = now if self.oldest_member is None else min(self.oldest_member, now)
        if discovered_at and regime:
            discovered = datetime.fromisoformat(discovered_at).timestamp()
            self.metrics.add(f"archiveLatency.{regime}", now - discovered)

    def _claim(self, batch: int) -> None:
        self.streamed.clear()
        claimed = self.outbox.claim(batch, None)
        self.members = len(claimed)
        self.oldest_member = min((at for _, at in claimed), default=None)

    def _spawn(self, batch: int, stream: bool) -> None:
        try:
            self.build = Build(self.config, batch, stream=stream,
                               popen=subprocess.Popen, clock=self.clock)
        except OSError as err:
            self._failed(batch, f"could not start builder: {err}", None)

    def _retained(self, mid: str) -> pathlib.Path:
        name = f"{mid}.json.gz"
        pending = self.spool / name
        retained = pending if pending.exists() or pending.is_symlink() else self.mirror_dir / name
        if not retained.is_file() or retained.is_symlink():
            raise RefreshError("missing retained archive")
        return retained

    @staticmethod
    def _unchanged(before: os.stat_result, after: os.stat_result) -> bool:
        return (os.path.samestat(before, after) and before.st_size == after.st_size
                and before.st_mtime_ns == after.st_mtime_ns and before.st_ctime_ns == after.st_ctime_ns)

    def _sync_archive(self, mid: str, expected: str) -> os.stat_result:
        retained = self._retained(mid)
        with retained.open("rb") as handle:
            stamp = os.fstat(handle.fileno())
            if hashlib.sha256(handle.read()).hexdigest() != expected:
                raise RefreshError("retained archive changed before publication")
            os.fsync(handle.fileno())
            if not self._unchanged(stamp, os.fstat(handle.fileno())):
                raise RefreshError("retained archive changed during sync")
        local = self.matches_dir / retained.name
        # A previous offload can finish once a local copy is safely retained.
        with contextlib.suppress(FileNotFoundError):
            if not local.samefile(retained):
                fsync_path(local)
        return stamp

    def sync(self) -> None:
        """Flush this collector's writes only. Other regions may share the same disk."""
        with timed(self.metrics, "batch.sync"):
            # Issue independent file flushes together on the same bounded I/O
            # pool as the archives. Each phase must finish before the next
            # starts, including when a single write fails.
            files, directories = [], []
            for path in [*self.sync_paths(), self.outbox.path, self.spool, self.matches_dir, self.out_root]:
                if path.is_dir():
                    directories.append(path)
                elif path.exists():
                    files.append(path)
                    wal = path.with_name(path.name + "-wal")
                    if wal.exists():
                        files.append(wal)
            self._sync_paths(files)
            for mid in self.outbox.pending(unbatched_only=False):
                write = self.writes.get(mid)
                try:
                    prior = write.result() if write else None
                    retained = self._retained(mid)
                    if prior is None or not self._unchanged(prior, retained.lstat()):
                        current = self._sync_archive(mid, self.outbox.get(mid)["archiveSha256"])
                        if not self._unchanged(current, retained.lstat()):
                            raise RefreshError("retained archive changed during sync")
                except (OSError, RefreshError):
                    self.writes.pop(mid, None)
                    raise
            self._sync_paths(directories)

    def _sync_paths(self, paths: list[pathlib.Path]) -> None:
        for offset in range(0, len(paths), MAX_BATCH):
            writes = [self.disk.submit(fsync_path, path) for path in paths[offset:offset + MAX_BATCH]]
            wait(writes)
            for write in writes:
                write.result()

    def _seal(self, batch: int, checkpoint: Callable[[], None]) -> bool:
        """Checkpoint first, then expose only these members to any concurrent builder."""
        try:
            with timed(self.metrics, "batch.checkpoint"):
                checkpoint()
            self.outbox.terminate(batch, self.wall(), self.members)
            self.sync()
            self.outbox.checkpointed()
            members = self.outbox.members(batch)
            if not self.streamed.issubset(members):
                raise RefreshError("speculative stream contains an unarchived item")
            with timed(self.metrics, "batch.admit"):
                for mid in members:
                    name = f"{mid}.json.gz"
                    pending, target = self.spool / name, self.mirror_dir / name
                    if not pending.is_file() and not target.is_file():
                        self.outbox.set_status(mid, "missing", "no retained archive")
                        raise RefreshError("missing retained archive")
                    if pending.exists():
                        if target.is_symlink() or pending.is_symlink():
                            raise RefreshError("invalid retained link")
                        if target.exists():
                            if not target.samefile(pending) and target.read_bytes() != pending.read_bytes():
                                raise RefreshError("retained file changed before publication")
                        else:
                            os.link(pending, target)
                fsync_path(self.mirror_dir)
                # These temporary links have a durable name in the lake now.
                for mid in members:
                    (self.spool / f"{mid}.json.gz").unlink(missing_ok=True)
                    self.writes.pop(mid, None)
                fsync_path(self.spool)
        except Exception as err:  # noqa: BLE001 - any failed checkpoint must abort the streaming process
            if self.build:
                self.build.abort()
                self.build = None
            self._failed(batch, f"durability step failed: {err}", None)
            return False
        if self.oldest_member is not None:
            self.metrics.add("batch.form", self.wall() - self.oldest_member)
        if self.build:
            self.build.end()
        else:
            self._spawn(batch, stream=False)
        return self.build is not None

    def _failed(self, batch: int, error: str, returncode: int | None) -> None:
        released = self.outbox.release(batch, "failed", self.wall(), error, returncode)
        self.failures += 1
        delay = min(self.config.retry_max_sec, self.config.retry_base_sec * 2 ** min(30, self.failures - 1))
        self.retry_at = self.clock() + delay
        self.members = 0
        self.oldest_member = None
        self.streamed.clear()
        self.metrics.count("batch.failed")
        self.last = {"status": "failed", "batch": batch, "error": error, "returncode": returncode,
                     "released": released, "retryInSec": delay}
        self.warn(f"batch {batch} failed ({error}), {released} entries stay queued, retry in {delay:.0f} s")
        self.write_metrics()

    def _receipt(self, build: Build) -> dict[str, Any]:
        result = parse_result(build.stdout)
        root = self.config.review_root
        if parse_result((root / "head.json").read_bytes())["generation"] != result["generation"]:
            raise RefreshError("unconfirmed builder head")
        path = root / "generations" / result["generation"]
        descriptor = (path / "manifest.json").read_bytes()
        if hashlib.sha256(descriptor).hexdigest() != result["generation"]:
            raise RefreshError("unverified builder manifest")
        manifest = json.loads(descriptor)
        sources = (path / "sources.json").read_bytes()
        if manifest["version"] != 1 or hashlib.sha256(sources).hexdigest() != manifest["files"]["sources.json"]:
            raise RefreshError("unverified source inventory")
        expected = dict(self.outbox.db.execute("SELECT match_id, archive_sha256 FROM entries WHERE batch=?", (build.batch,)))
        admitted = 0
        prefix = str(self.mirror_dir.relative_to(self.config.data_dir)) + "/"
        for source in decode_inventory(sources):
            name = source["path"]
            if not name.startswith(prefix):
                continue
            mid = name[len(prefix):].removesuffix(".json.gz")
            if mid in expected:
                if source["archive_sha256"] != expected.pop(mid):
                    raise RefreshError("published archive digest mismatch")
                if source["hit"] is not None:
                    if source["hit"][0] != mid:
                        raise RefreshError("published archive ID mismatch")
                    admitted += 1
        if expected:
            raise RefreshError("builder missed durable archives")
        result.update(parent=manifest["parent"], parser=manifest["dependencies"]["code"],
                      eligibleArchives=admitted, counts=manifest["counts"])
        return result

    def poll(self) -> None:
        build = self.build
        if build is None:
            return
        if not build.done.is_set():
            if build.terminated_at is not None and self.clock() - build.terminated_at > self.config.build_timeout_sec:
                build.error = "builder timeout"
                build.kill()
            elif build.error:
                build.kill()
            else:
                return
            if not build.wait(5):
                return
        self.build = None
        if build.returncode != 0 or build.error or build.terminated_at is None:
            self._failed(build.batch, build.error or f"premature builder exit ({build.returncode})", build.returncode)
            return
        try:
            result = self._receipt(build)
        except (RefreshError, OSError, ValueError, KeyError, TypeError, IndexError) as err:
            self._failed(build.batch, str(err), build.returncode)
            return
        now = self.wall()
        rows = self.outbox.publish(build.batch, result["generation"], now, result, build.returncode)
        duration = self.clock() - build.terminated_at
        self.metrics.add("batch.build", duration)
        for _, archived_at in rows:
            self.metrics.add("latency.archiveToGeneration", now - archived_at)
        self.metrics.count("batch.published")
        self.metrics.count("batch.publishedEntries", len(rows))
        self.metrics.count("batch.eligibleArchives", result["eligibleArchives"])
        self.members = self.failures = 0
        self.oldest_member = None
        self.streamed.clear()
        self.retry_at = 0.0
        self.last = {"status": "published", "batch": build.batch, "mode": "stream" if build.stream else "data",
                     "generation": result["generation"], "entries": len(rows),
                     "streamed": build.sent, "buildSec": round(duration, 6), "result": result}
        self.write_metrics()

    def tick(self, checkpoint: Callable[[], None], *, force: bool = False) -> None:
        self.poll()
        if self.build is not None:
            if not self.build.open:
                return
            old = self.oldest_member is not None and self.wall() - self.oldest_member >= self.config.batch_max_age_sec
            if self.members and (force or old or self.members >= self.config.batch_size):
                self._seal(self.build.batch, checkpoint)
            elif not self.members and (force or self.clock() - self.build.started >= self.config.batch_max_age_sec):
                batch = self.build.batch
                self.build.abort()
                self.build = None
                self._failed(batch, "stream ended without a committed archive", None)
            return
        if not force and self.clock() < self.retry_at:
            return
        count, oldest = self.outbox.db.execute("SELECT count(*), min(archived_at) FROM entries "
                                              "WHERE status='pending' AND batch IS NULL").fetchone()
        if count and (force or count >= self.config.batch_size or self.wall() - oldest >= self.config.batch_max_age_sec):
            batch = self.outbox.open_batch("data", self.wall())
            self._claim(batch)
            self._seal(batch, checkpoint)

    def flush(self, checkpoint: Callable[[], None], timeout: float | None = None, *,
              reconcile: bool = False) -> dict[str, Any]:
        deadline = self.clock() + (self.config.flush_timeout_sec if timeout is None else timeout)
        # An explicit offline flush also picks up rank-only changes. The
        # native builder returns the current digest when nothing has changed.
        if (reconcile and not self.build and not self.outbox.count_pending()
                and (self.config.review_root / "head.json").is_file()
                and not self.outbox.summary()["problems"]):
            batch = self.outbox.open_batch("data", self.wall())
            if not self._seal(batch, checkpoint):
                return self.summary()
        # One running build and, at most, one drain of arrivals queued behind it.
        for _ in range(2):
            self.tick(checkpoint, force=True)
            if self.build is None or self.build.terminated_at is None:
                break
            if not self.build.wait(max(0.0, deadline - self.clock())):
                self.build.error = "flush timed out"
                self.build.kill()
                self.build.wait(5)
            self.poll()
            if self.build or self.failures or not self.outbox.count_pending():
                break
        self.write_metrics()
        return self.summary()

    def _recorded_samples(self, required: set[str]) -> dict[str, dict[str, Any]]:
        recorded = {}
        for path in sorted((self.out_root / "samples").glob("*.jsonl")):
            with path.open("rb") as stream:
                if not required:
                    # Check interrupted rediscoveries without rereading the
                    # entire sample history on a clean restart.
                    if stream.seek(0, os.SEEK_END):
                        stream.seek(-1, os.SEEK_END)
                        if stream.read(1) != b"\n":
                            raise RefreshError(f"unverified partial record in {path.name}")
                    continue
                for line in stream:
                    if not line.endswith(b"\n"):
                        line = self.finish_line(path, line, recorded, sample=True)
                        # The suffix was appended on a separate descriptor.
                        stream.seek(0, os.SEEK_END)
                    row = decode_inventory(line)
                    mid = row.get("matchId")
                    if row.get("kind") != "archive" or mid not in required:
                        continue
                    if (mid in recorded or row.get("platform") != self.platform
                            or row.get("schemaVersion") != SAMPLE_SCHEMA or not row.get("gameCreation")
                            or not all(row.get(k) for k in ("regime", "stratum", "seedPuuid", "discoveredAt"))):
                        raise RefreshError(f"{mid}: ambiguous or invalid sampling attribution")
                    recorded[mid] = row
        return recorded

    def recover(self, append_sample: Callable[[dict[str, Any]], None],
                restore_discovery: Callable[[dict[str, Any]], None], seen: set[str],
                restore_progress: Callable[[dict[str, Any], dict[str, Any], bytes | None], None]) -> None:
        released = self.outbox.release_interrupted(self.wall())
        self.metrics.count("recovery.released", released)
        intents = self.outbox.unfinished()
        status = dict(self.outbox.db.execute("SELECT match_id, status FROM entries"))
        # A stop after offload or admission may leave only a spool or mirror file.
        candidates = {m: self.mirror_dir / f"{m}.json.gz" for m, state in status.items()
                      if state != "published" and (self.mirror_dir / f"{m}.json.gz").is_file()}
        for directory in (self.spool, self.matches_dir):
            for source in directory.glob("*.json.gz"):
                mid = source.name.removesuffix(".json.gz")
                if not source.name.startswith(".") and status.get(mid) != "published":
                    candidates[mid] = source
        recorded = self._recorded_samples(set(candidates) | {mid for mid, _, _ in intents})
        for mid, sample, sha in intents:
            candidates.pop(mid, None)
            progress = sample.pop("_progress", {})
            archive = self._intent_archive(mid, sample, sha)
            if archive is None:
                if mid in seen or mid in recorded:
                    raise RefreshError("interrupted archive missing after it was recorded")
                # The stop preceded the archive rename. Restore attribution
                # to the normal collector queue without making any calls.
                restore_progress(sample, progress, None)
                restore_discovery(sample)
                self.outbox.finish_intent(mid)
                self.metrics.count("recovery.requeued")
                continue
            path, data = archive
            raw, patch = checked_envelope(mid, data, sample)
            if mid not in recorded:
                append_sample(sample)
                self.metrics.count("recovery.samples")
            elif recorded[mid] != sample:
                raise RefreshError(f"{mid}: sampling attribution disagrees with archive journal")
            restore_progress(sample, progress, raw)
            self.archived(mid, raw, data, regime=sample["regime"], discovered_at=sample["discoveredAt"],
                          archive_sha=sha, patch=patch, at=path.stat().st_mtime)
        for mid, source in sorted(candidates.items()):
            if not self.valid_id(mid) or source.is_symlink():
                raise RefreshError("invalid local archive name")
            # Seen IDs only suppress duplicate requests. A valid sample is
            # required before adopting an archive without a surviving intent.
            if mid not in recorded:
                raise RefreshError(f"{mid}: orphaned archive lacks collector attribution")
            sample = recorded[mid]
            try:
                data = source.read_bytes()
                raw, patch = checked_envelope(mid, data, sample)
                restore_progress(sample, {}, raw)
                self.archived(mid, raw, data, regime=sample["regime"], discovered_at=sample["discoveredAt"],
                              patch=patch, at=source.stat().st_mtime)
            except (RefreshError, OSError, EOFError, ValueError, KeyError, TypeError) as err:
                self.outbox.insert(mid, archive_sha256=None, raw_bytes=None, regime=None, discovered_at=None,
                                   archived_at=self.wall(), status="conflict", batch=None, error=str(err))
                self.outbox.set_status(mid, "conflict", str(err))
                if mid not in seen:
                    # Do not let a new discovery overwrite unverified evidence.
                    raise RefreshError(f"{mid}: unable to recover archived match") from err
                self.warn(f"{mid}: {err}")
                continue
            self.metrics.count("recovery.restored" if mid in status else "recovery.adopted")
        for mid in self.outbox.pending():
            if not any((d / f"{mid}.json.gz").is_file() for d in (self.spool, self.mirror_dir)):
                self.outbox.set_status(mid, "missing", "no retained archive")
        self.write_metrics()

    def summary(self) -> dict[str, Any]:
        info = self.outbox.summary()
        return {**info, "enabled": True, "pending": info["entries"].get("pending", 0),
                "waiting": self.outbox.count_pending(), "batchSize": self.config.batch_size,
                "building": None if not self.build else {"batch": self.build.batch, "members": self.members,
                                                         "terminated": self.build.terminated_at is not None},
                "consecutiveFailures": self.failures, "last": self.last, "metrics": self.metrics.to_json()}

    def write_metrics(self) -> None:
        with tempfile.NamedTemporaryFile(dir=self.out_root, delete=False) as temp:
            temp.write(json.dumps(self.summary(), separators=(",", ":"), sort_keys=True).encode())
        os.replace(temp.name, self.out_root / METRICS_NAME)

    def close(self) -> None:
        try:
            if self.build:
                if self.build.terminated_at is None:
                    self.build.abort()
                elif not self.build.wait(self.config.flush_timeout_sec):
                    self.build.kill()
                    self.build.wait(5)
                if self.build.aborted:
                    self.outbox.release(self.build.batch, "interrupted", self.wall(), "stream closed", None)
                else:
                    self.poll()
        finally:
            self.disk.shutdown()
            self.outbox.close()
            self.platform_lock.close()
            self.writer.close()


def read_summary(out_root: pathlib.Path) -> dict[str, Any] | None:
    path = out_root / OUTBOX_NAME
    if not path.exists():
        return None
    outbox = Outbox(path, read_only=True)
    try:
        summary = outbox.summary()
        summary["pending"] = summary["entries"].get("pending", 0)
    finally:
        outbox.close()
    metrics = out_root / METRICS_NAME
    if metrics.exists():
        cached = json.loads(metrics.read_text(encoding="utf-8"))
        summary.update(metrics=cached.get("metrics", {}), last=cached.get("last", {}))
    return summary
