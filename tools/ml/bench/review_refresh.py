"""Offline retained arrival replay through the collector, native worker, gateway and React.

See docs/soloq/pipeline-refresh.md. No provider, external service, bucket or existing
release is used as a destination. Each experiment owns a new private work directory.
"""
from __future__ import annotations

import argparse
import contextlib
import dataclasses
import gzip
import hashlib
import json
import os
import random
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from collections import Counter
from pathlib import Path
from statistics import median
from unittest.mock import patch

import orjson
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools/collect"))
import collector as c
import refresh

TABLES = ("matches", "history", "frames", "events")
CLIENT = ROOT / "tests/fixtures/coach/review-client.mjs"
CLOCK = time.perf_counter


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(path):
    return orjson.loads(path.read_bytes())


def describe(values):
    rows = sorted(values)
    return {"n": len(rows), "p50": round(median(rows), 4), "p95": round(rows[(len(rows) * 95 - 1) // 100], 4)}


def fingerprint(value):
    return hashlib.sha256(orjson.dumps(value, option=orjson.OPT_SORT_KEYS)).hexdigest()


def write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(orjson.dumps(data, option=orjson.OPT_INDENT_2 | orjson.OPT_SORT_KEYS) + b"\n")
    os.replace(out.name, path)


def generation(store, name="head"):
    return read(store / f"{name}.json")["generation"]


@dataclasses.dataclass
class ReplayInputs:
    older: dict[str, Path]
    rows: list[dict]
    responses: dict[str, bytes]
    digest: str
    owners: dict[str, str]
    ranks: dict[Path, Path] = dataclasses.field(default_factory=dict)


def rank_evidence(inputs):
    """The same path and byte digest order as the native builder."""
    digest = hashlib.sha256()
    size = 0
    for relative, source in sorted(inputs.ranks.items()):
        name = os.fsencode(relative)
        size += source.stat().st_size
        digest.update(len(name).to_bytes(8, "little"))
        digest.update(name)
        digest.update(bytes.fromhex(sha(source)))
    return {"files": len(inputs.ranks), "bytes": size, "sha256": digest.hexdigest()}


def fixture(archives, samples, arrivals):
    files = {path.name.removesuffix(".json.gz"): path for path in archives.glob("*.json.gz")}
    found = {}
    for path in samples.glob("*.jsonl"):
        with path.open("rb") as stream:
            for line in stream:
                row = orjson.loads(line)
                if row.get("kind") == "archive" and row["matchId"] in files:
                    assert row["matchId"] not in found
                    found[row["matchId"]] = row
    assert len(files) == len(found) > arrivals > 0
    assert len({r["platform"] for r in found.values()}) == 1
    rows = sorted(found.values(), key=lambda row: (row["archivedAt"], row["gameCreation"], row["matchId"]))
    older = {row["matchId"]: files[row["matchId"]] for row in rows[:-arrivals]}
    responses = {}
    for row in rows[-arrivals:]:
        mid = row["matchId"]
        envelope = orjson.loads(gzip.decompress(files[mid].read_bytes()))
        assert envelope["match"]["metadata"]["matchId"] == mid
        responses[mid] = orjson.dumps(envelope["match"])
        responses[mid + "/timeline"] = orjson.dumps(envelope["timeline"])
    digest = hashlib.sha256(json.dumps({p.name: sha(p) for p in files.values()}, sort_keys=True).encode()).hexdigest()
    return ReplayInputs(older, rows[-arrivals:], responses, digest, {mid: found[mid]["platform"] for mid in older})


class Discovery:
    """Replay the retained ladder page and reconstruct one recorded seed's ID response."""

    def __init__(self, directory, rows):
        row, = rows
        assert row["pageSelection"] == "apex_full_ladder" and not row["alsoDiscoveredBy"]
        assert row["regime"] == c.sampling.RETROSPECTIVE
        assert Path(row["rankPoll"]).name == row["rankPoll"]
        path = directory / row["rankPoll"]
        self.digest = sha(path)
        self.poll = orjson.loads(gzip.decompress(path.read_bytes()))
        page, = self.poll["pages"]
        assert page["receivedAt"] == row["snapshotReceivedAt"] and page["tier"] == row["tier"]
        self.ladder = orjson.dumps(page["response"])
        self.entries = page["response"]["entries"]
        self.ids = orjson.dumps([row["matchId"]])
        eligible = c.sampling.eligible_entries(self.entries)
        assert sum(entry["puuid"] == row["seedPuuid"] for entry in eligible) == 1
        # Replay the historical draw from the full page, including inactive
        # player filtering. Resolve the RNG state outside the timed interval.
        self.draw = next(n for n in range(100_000)
                         if c.sampling.sample_seeds(eligible, 1, random.Random(n))[0]["puuid"] == row["seedPuuid"])

    def configure(self, replay):
        row, = replay.rows
        config = replay.engine.config
        replay.engine.config = dataclasses.replace(config, seeds_per_page=1, retro_per_seed=1)
        replay.engine.exhausted = {key: float("inf") for key in c.STRATA_BY_KEY if key != row["stratum"]}
        replay.engine.rng = random.Random(self.draw)
        path = c.sampling.APEX_LEAGUE_PATHS[row["tier"]]
        ladder = f"https://{config.platform_host}/lol/league/v4/{path}/by-queue/{c.sampling.QUEUE_TYPE}"
        params = urllib.parse.urlencode(c.Window.from_json(row["window"]).ids_query(1))
        ids = replay.base + "by-puuid/" + urllib.parse.quote(row["seedPuuid"], safe="") + "/ids?" + params
        replay.discovery_responses = {ladder: ("ladder", self.ladder), ids: ("ids", self.ids)}

    def collect(self, replay):
        row, = replay.rows

        def recorded_timestamp():
            return row["discoveredAt"] if "ids" in replay.requested else row["snapshotReceivedAt"]

        # Historical receive times determine the sampling window. The actual
        # monotonic clock still measures all IO, pacing, parsing and writes.
        with patch.object(c, "utc_iso", recorded_timestamp):
            assert replay.engine.enroll()
        item, = replay.engine.state["pending"]
        assert item["matchId"] == row["matchId"] and replay.requested == {"ladder", "ids"}
        replay.engine.save()
        replay.engine.fetch_pending(0)
        replay.engine.save()

    def audit(self, replay, actual, state):
        row, = replay.rows
        sample, = actual
        seed, = state["seeds"]
        assert sample["rankPoll"] == seed["rankPoll"]
        path, = replay.engine.archive.polls.glob("*.json.gz")
        assert path.name == sample["rankPoll"]
        saved = orjson.loads(gzip.decompress(path.read_bytes()))
        assert saved == {**self.poll, "pollRunId": saved["pollRunId"]}
        # Rank poll file names include a random UUID. Normalize only that
        # reference after checking the whole archived response and both links.
        sample["rankPoll"] = row["rankPoll"]
        state["seeds"] = [{**seed, "rankPoll": row["rankPoll"]}]
        assert state["requestsByHost"] == {replay.engine.config.routing_host: 3, replay.engine.config.platform_host: 1}
        assert state["rankPollsArchived"] == 1


class Replay:
    def __init__(self, root, inputs, review, real_wait, discovery=None):
        self.rows, self.responses = inputs.rows, inputs.responses
        self.requested = set()
        self.waited = 0.0
        self.real_wait = real_wait
        platform = self.rows[0]["platform"]
        # A shared lake may already contain other regions' history. The
        # current collector's seen file only owns its own platform.
        self.older = [mid for mid in inputs.older if inputs.owners[mid] == platform]
        args = c.parse_args(["--out-root", str(root), "--no-offload", "--no-static", "--platform", platform])
        config = dataclasses.replace(c.load_config(args), lobby_ranks=False, history_backfill_per_player=0,
                                     history_backfill_players_per_match=0, shared_dir=None, env_file=None,
                                     review=review)
        assert not config.offload_target and not config.sync_static
        archive = c.Archive(config)
        archive.seen_path.write_text("".join(f"{mid}\n" for mid in self.older))
        self.base = f"https://{config.routing_host}/lol/match/v5/matches/"
        http = c.RiotClient("fixture", transport=self.transport,
                            clock=time.monotonic if real_wait else lambda: self.waited,
                            sleep=self.sleep)
        self.engine = c.Collector(config, http, archive, c.new_state(config), random.Random(42))
        self.discovery = discovery
        self.discovery_responses = {}
        if discovery:
            discovery.configure(self)

    def sleep(self, delay):
        if self.real_wait:
            start = CLOCK()
            time.sleep(delay)
            self.waited += CLOCK() - start
        else:
            self.waited += delay

    def transport(self, url, headers):
        assert headers["X-Riot-Token"] == "fixture"
        if url in self.discovery_responses:
            key, response = self.discovery_responses[url]
        else:
            assert url.startswith(self.base)
            key = url[len(self.base):]
            response = self.responses[key]
        assert key not in self.requested
        self.requested.add(key)
        return 200, {}, response

    def collect_rows(self, rows):
        for row in rows:
            fields = ("regime", "stratum", "tier", "division", "seedPuuid", "rankPoll",
                      "snapshotReceivedAt", "pageSelection", "window")
            first = {k: row[k] for k in fields}
            for attribution in [first, *row["alsoDiscoveredBy"]]:
                c.merge_discoveries([row["matchId"]], attribution, self.engine.known,
                                    self.engine.state["pending"], row["discoveredAt"])
            self.engine.fetch_pending(0)
            self.engine.save()

    def collect(self):
        if self.discovery:
            self.discovery.collect(self)
        else:
            self.collect_rows(self.rows)
        # The incremental collector's final batch tick already forced a checkpoint.
        if not self.engine.review or not self.engine.review.build or self.engine.review.build.terminated_at is None:
            self.engine.save(force=True)
        assert self.engine.archived_this_run == len(self.rows)
        assert self.engine.requests_total() == len(self.requested) == 2 * len(self.rows) + len(self.discovery_responses)
        assert not self.engine.state["rejected"] and not self.engine.state["pending"]

    def audit(self):
        archive = self.engine.archive
        assert archive.store.read() == self.engine.state == read(archive.state_path)
        assert len(archive.load_seen()) == len(self.older) + len(self.rows)
        hashes = []
        for row in self.rows:
            mid = row["matchId"]
            path = archive.matches / f"{mid}.json.gz"
            body = orjson.loads(gzip.decompress(path.read_bytes()))
            assert orjson.dumps(body["match"]) == self.responses[mid]
            assert orjson.dumps(body["timeline"]) == self.responses[mid + "/timeline"]
            hashes.append(sha(path))
        actual = [orjson.loads(line) for path in sorted(archive.samples.glob("*.jsonl"))
                  for line in path.read_bytes().splitlines()]
        state = {k: v for k, v in self.engine.state.items() if k not in ("startedAt", "updatedAt", "localDiskBytes")}
        if self.discovery:
            self.discovery.audit(self, actual, state)
        assert len(actual) == len(self.rows)
        for row, sample in zip(self.rows, actual, strict=True):
            for key in ("platform", "matchId", "discoveredAt", "gameCreation", "regime", "stratum",
                        "window", "seedPuuid", "alsoDiscoveredBy"):
                assert row[key] == sample[key], key
        # Per-run timestamps and the local staging size depend on the clock and
        # which collector files are present. All queue and attribution fields,
        # request/coverage counters, seen IDs and archived bytes must agree.
        return {
            "archives": hashlib.sha256("".join(hashes).encode()).hexdigest(),
            "samples": fingerprint([{k: v for k, v in item.items() if k != "archivedAt"} for item in actual]),
            "state": fingerprint(state),
            "seen": fingerprint(sorted(archive.load_seen())),
        }

    def close(self):
        if self.engine.review:
            self.engine.review.close()


class Gateway:
    def __init__(self, args, folder, flat=False, browser_dist=None, *, index=None):
        self.args = args
        binary = (args.reference if flat and index is None else args.bin) / "rift-ml-serve"
        env = {k: os.environ[k] for k in ("PATH", "ORT_DYLIB_PATH") if k in os.environ}
        if browser_dist and hasattr(args, "from_replay"):
            # Only lifecycle and idle tests shorten idle shutdown. Paired timings
            # use the normal timeout even when Chromium renders the answer.
            env["BENCH_SHORT_IDLE"] = "1"
        if index is not None:
            assert flat and index.is_file()
            env["BENCH_REVIEW_INDEX"] = str(index)
        env.update(NODE_ENV="production", TSX_TSCONFIG_PATH=str(ROOT / "tsconfig.app.json"))
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", CLIENT, "flat" if flat else "generations", folder,
             binary, args.models, args.catalog, args.patch, *([browser_dist] if browser_dist else [])],
            cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        self.deadline_misses = 0
        assert self.receive()["ready"]

    def receive(self):
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f"review client exited {self.proc.wait()}")
        return orjson.loads(line)

    def call(self, **cmd):
        self.proc.stdin.write(orjson.dumps(cmd) + b"\n")
        self.proc.stdin.flush()
        result = self.receive()
        self.deadline_misses += result.get("deadlineMisses", 0)
        return result

    def until_active(self, store, digest, timeout=60):
        start = CLOCK()
        while CLOCK() - start < timeout:
            if generation(store, "active") == digest:
                status = self.call(status=True)
                assert status["spawns"] == 1
                if status["generation"] == digest:
                    return read(store / "active.json")["validationMs"]
            time.sleep(0.005)
        raise TimeoutError("gateway did not activate candidate")

    def close(self):
        if self.proc.poll() is not None:
            return
        self.proc.stdin.close()
        self.proc.stdout.close()
        if self.proc.wait(timeout=25):
            raise RuntimeError("review client failed")


def result_key(response):
    return tuple(response[name] for name in ("wire", "typed", "render"))


def run_builder(args, data, target, *, flat=False, compact=False):
    binary = (args.reference if flat else args.bin) / "rift-ml-lake"
    cmd = [binary, "--data-dir", data, "--workers", str(args.workers),
           "--out-dir" if flat else "--review-root", target]
    if compact:
        cmd.append("--compact")
    return orjson.loads(subprocess.check_output(cmd, env=refresh.builder_env()))


class Partition:
    """Compare batches in stable order without putting the full events table in memory."""

    def __init__(self, path, schema):
        self.file = pq.ParquetFile(path)
        assert self.file.schema_arrow.equals(schema, check_metadata=True)
        self.groups = iter(range(self.file.num_row_groups))
        self.remaining = None
        self.count = 0

    def consume(self, rows):
        while rows.num_rows:
            if self.remaining is None:
                self.remaining = self.file.read_row_group(next(self.groups), use_threads=False)
            n = min(rows.num_rows, self.remaining.num_rows)
            assert n and rows.slice(0, n).equals(self.remaining.slice(0, n), check_metadata=True)
            self.count += n
            rows = rows.slice(n)
            self.remaining = self.remaining.slice(n) if self.remaining.num_rows > n else None

    def finish(self):
        assert self.remaining is None and next(self.groups, None) is None
        return self.count


def tables(full, store, new, mids):
    """Check all columns, order within partitions, counts and exact Arrow metadata."""
    folder = store / "generations" / new
    manifest = read(folder / "manifest.json")
    assert manifest["partitions"] == [manifest["parent"], "self"]
    older = store / "generations" / manifest["parent"]
    for name in ("matches", "history"):
        assert sha(full / f"{name}.parquet") == sha(folder / f"{name}.parquet")
    added = pa.array(mids, pa.string())
    counts = {}
    for name in ("frames", "events"):
        path = f"{name}.parquet"
        reference = pq.ParquetFile(full / path)
        previous = Partition(older / path, reference.schema_arrow)
        extension = Partition(folder / path, reference.schema_arrow)
        for group in range(reference.num_row_groups):
            rows = reference.read_row_group(group, use_threads=False)
            incoming = pc.is_in(rows["match_id"], value_set=added)
            previous.consume(rows.filter(pc.invert(incoming)))
            extension.consume(rows.filter(incoming))
        before, after = previous.finish(), extension.finish()
        assert before + after == reference.metadata.num_rows == manifest["counts"][name]
        counts[name] = {"earlier": before, "added": after}
    return counts


def merged_tables(store, new, merged):
    """A merge must preserve every original row group, including nested values and event bytes."""
    generations = store / "generations"
    parts = read(generations / new / "manifest.json")["partitions"]
    checked = {}
    for name in ("frames.parquet", "events.parquet"):
        output = pq.ParquetFile(generations / merged / name)
        i = 0
        for part in parts:
            original = pq.ParquetFile(generations / (new if part == "self" else part) / name)
            assert output.schema_arrow.equals(original.schema_arrow, check_metadata=True)
            for group in range(original.num_row_groups):
                rows = original.read_row_group(group, use_threads=False)
                assert rows.equals(output.read_row_group(i, use_threads=False), check_metadata=True)
                i += 1
        assert i == output.num_row_groups
        checked[name] = output.metadata.num_rows
    return checked


def changed_games(store, new):
    folder = store / "generations" / new
    parent = store / "generations" / read(folder / "manifest.json")["parent"]
    before, after = (read(d / "history-hashes.json") for d in (parent, folder))
    return sorted(mid for mid, digest in before.items() if after[mid] != digest)


def operator(store, command, *args):
    raw = subprocess.check_output(["node", ROOT / "scripts/review-control.mjs", command, store, *args])
    return orjson.loads(raw)["requested"]


def reviews(args, full, store, new, mids, previous=24):
    """Exercise the stock service, cold old data, live update, pin and rollback."""
    affected = changed_games(store, new)
    sample = random.Random(42).sample(affected, min(previous, len(affected)))
    lookups = mids + sample
    before = read(store / "generations" / new / "manifest.json")["parent"]
    with contextlib.closing(Gateway(args, full, flat=True)) as stock:
        expected = [result_key(stock.call(lookup=mid)) for mid in lookups]
    assert len(set(expected)) == len(lookups)
    assert operator(store, "pin", before) == before
    try:
        with contextlib.closing(Gateway(args, store)) as live:
            old = [result_key(live.call(lookup=mid, generation=before)) for mid in sample]
            if not old:
                live.call(lookup=read(store / "generations" / before / "manifest.json")["probes"]["new"],
                          generation=before)
            assert operator(store, "follow") == new
            live.until_active(store, new)
            after = [live.call(lookup=mid, generation=new) for mid in lookups]
            assert list(map(result_key, after)) == expected
            changed = sum(a != b for a, b in zip(old, expected[len(mids):], strict=True))
            assert operator(store, "rollback") == before
            live.until_active(store, before)
            if sample:
                assert result_key(live.call(lookup=sample[0], generation=before)) == old[0]
            assert operator(store, "follow") == new
            live.until_active(store, new)
            assert result_key(live.call(lookup=mids[0], generation=new)) == expected[0]
            assert live.call(status=True)["spawns"] == 1
    finally:
        operator(store, "follow")
    return {"incoming": len(mids), "olderChecked": len(sample), "olderRevised": changed,
            "historiesChanged": len(affected), "equalWireTypedAndReact": len(lookups),
            "responsesSha256": fingerprint(expected),
            "httpMs": describe([r["fetchMs"] for r in after]), "renderMs": describe([r["renderMs"] for r in after]),
            "rollbackAndResume": True, "workerSpawns": 1,
            "stockDeadlineMisses": stock.deadline_misses, "incrementalDeadlineMisses": live.deadline_misses}


def data_tree(folder, inputs, ddragon):
    """Make the same historical inventory for both arms. Never edit retained sources."""
    data = folder / "data"
    mirror = data / "derived/soloq/mirror"
    (data / "raw").mkdir(parents=True)
    (data / "raw/ddragon").symlink_to(ddragon)
    for relative, source in inputs.ranks.items():
        target = data / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(source)
    regions = {}
    for mid, path in inputs.older.items():
        region = inputs.owners[mid]
        if region not in regions:
            assert refresh.MATCH_ID.fullmatch(f"{region}_0")
            regions[region] = mirror / region / "matches"
            regions[region].mkdir(parents=True)
        (regions[region] / path.name).symlink_to(path)
    return data


def process_usage():
    """Linux process-tree RSS and CPU, including the workers of the typed client."""
    pids = [os.getpid()]
    seen = set()
    rss = ticks = 0
    while pids:
        pid = pids.pop()
        if pid in seen:
            continue
        seen.add(pid)
        try:
            root = Path("/proc") / str(pid)
            fields = (root / "stat").read_text().rsplit(")", 1)[1].split()
            # utime, stime, cutime, cstime. Reaped builders count exactly once in the parent.
            ticks += sum(map(int, fields[11:15]))
            rss += int(fields[21]) * os.sysconf("SC_PAGE_SIZE")
            for child in (root / "task").glob("*/children"):
                pids.extend(map(int, child.read_text().split()))
        except (FileNotFoundError, ProcessLookupError):
            continue
    return ticks / os.sysconf("SC_CLK_TCK"), rss


@contextlib.contextmanager
def meter(row):
    initial, rss = process_usage()
    stopped = threading.Event()
    peaks = [rss]

    def sample():
        while not stopped.wait(0.1):
            peaks[0] = max(peaks[0], process_usage()[1])

    thread = threading.Thread(target=sample, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stopped.set()
        thread.join()
        final, rss = process_usage()
        row.update(cpuSec=round(final - initial, 3), peakTreeRssBytes=max(peaks[0], rss))


def trial(args, inputs, root, parent, mode, real_wait):
    store = args.work / "store"
    data = data_tree(root, inputs, args.ddragon)
    flat, incremental = mode == "flat", mode in ("incremental", "cold", "merge")
    warm = mode in ("incremental", "merge", "compact")
    if incremental:
        review = refresh.RefreshConfig(store, data, str(args.bin / "rift-ml-lake"),
                                       workers=args.workers, batch_size=len(inputs.rows),
                                       max_partitions=1 if mode == "merge" else 64)
        collector_dir = root / "collector"
    else:
        review = None
        collector_dir = data / "raw/riot-archive-replay"
    row = {"mode": mode, "realPacing": real_wait}
    # Each trial starts with the same parent and a fresh gateway. The builder
    # creates this private store in main(), and no process is running at reset.
    write(store / "replay-head.tmp", {"version": 1, "generation": parent})
    os.replace(store / "replay-head.tmp", store / "head.json")
    first = inputs.rows[-1]["matchId"]
    with contextlib.ExitStack() as stack:
        replay = stack.enter_context(contextlib.closing(Replay(collector_dir, inputs, review, real_wait, args.discovery)))
        # Both arms have a running, authenticated gateway before the timer.
        # Only the incremental reader supports an already warm model swap.
        live = stack.enter_context(contextlib.closing(Gateway(
            args, root / "flat" if flat else store, flat=flat, browser_dist=args.browser_dist)))

        def display(mid, digest, *, second=False):
            cmd = {"tab": "navigate", "incoming": second} if args.browser_dist else {}
            return live.call(lookup=mid, generation=digest, **cmd)

        if warm:
            probe = read(store / "generations" / parent / "manifest.json")["probes"]["new"]
            cold = live.call(lookup=probe, generation=parent)
            row["parentColdClientMs"] = cold["fetchMs"]
            row["parentDeadlineMisses"] = live.deadline_misses
            assert live.call(subscribe=parent, timeoutMs=900_000)["subscribed"]
        with meter(row):
            begin = CLOCK()
            replay.collect()
            archived = CLOCK()
            if incremental:
                report = replay.engine.flush_review(timeout=300)
                assert report["entries"] == {"published": len(inputs.rows)} and not report["pending"], report["last"]
                new = report["last"]["generation"]
                assert report["last"]["result"]["eligibleArchives"] == len(inputs.rows)
                row["streamed"] = report["last"]["streamed"]
                row["pipeBytes"] = report["metrics"]["batch"].get("pipeBytes", 0)
                row["envelopeBytes"] = report["metrics"]["batch"].get("envelopeBytes", 0)
                row["archiveSyncSec"] = report["metrics"]["batch"]["sync"]["totalSec"]
                row["stagesSec"] = {f"{group}.{key}": duration["totalSec"]
                                    for group in ("batch", "requests", "localWrite")
                                    for key, duration in report["metrics"][group].items()
                                    if isinstance(duration, dict) and "totalSec" in duration}
            elif flat:
                run_builder(args, data, root / "flat", flat=True)
                new = None
            else:
                new = run_builder(args, data, store, compact=True)["generation"]
            built = CLOCK()
            if warm:
                # The notification is the same authenticated request as an open tab.
                assert live.call(notification=True)["next"] == new
            available = CLOCK()
            response = display(first, new)
            end = CLOCK()
        # The newest arrival can be cached by the mandatory validation probe.
        # Also time a second distinct arrival that was not a probe. Keep the
        # original one-answer timer, CPU and peak RSS comparable across runs.
        keys = [result_key(response)]
        if len(inputs.rows) > 1:
            other = display(inputs.rows[0]["matchId"], new, second=True)
            row.update(twoReviewsSec=CLOCK() - begin, otherFetchMs=other["fetchMs"],
                       otherDeadlineMisses=other["deadlineMisses"])
            keys.append(result_key(other))
        assert live.call(status=True)["spawns"] == 1
        if not flat:
            assert new != parent and generation(store, "active") == new
            row["validationMs"] = read(store / "active.json")["validationMs"]
            folder = store / "generations" / new
            manifest = read(folder / "manifest.json")
            assert manifest["parent"] == parent
            assert manifest["partitions"] == ([parent, "self"] if mode in ("incremental", "cold") else ["self"])
            row["firstWasProbe"] = first in manifest["probes"].values()
            if incremental and row["streamed"] == len(inputs.rows):
                assert row["firstWasProbe"]
                if len(inputs.rows) > 1:
                    assert inputs.rows[0]["matchId"] not in manifest["probes"].values()
        else:
            folder = root / "flat"
        row.update(archiveSec=archived - begin, limiterSec=replay.waited,
                   builderAfterCheckpointSec=built - archived, notificationAfterBuilderSec=available - built,
                   fetchMs=response["fetchMs"], renderMs=response["renderMs"], totalSec=end - begin,
                   throughBuildSec=built - begin, afterArchiveSec=end - archived,
                   requests=len(replay.requested), collectorDigests=replay.audit(),
                   deadlineMisses=response["deadlineMisses"],
                   addedBytes=sum(p.stat().st_size for p in folder.iterdir()),
                   parquet={table: sha(folder / f"{table}.parquet") for table in TABLES})
        if not flat:
            row["generation"] = new
        row.update({name: round(value, 6) for name, value in row.items() if isinstance(value, float)})
        return row, keys


def prepare_replay(description, *, browser=False):
    parser = argparse.ArgumentParser(description=description)
    for name in ("work", "archives", "samples", "ddragon", "models", "catalog"):
        parser.add_argument("--" + name, type=lambda s: Path(s).resolve(), required=True)
    parser.add_argument("--bin", type=lambda s: Path(s).resolve(), default=ROOT / "worker/target/release")
    parser.add_argument("--reference", type=lambda s: Path(s).resolve(), help="Unmodified flat release binaries")
    parser.add_argument("--patch", default="16.24")
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--arrivals", type=int, choices=range(1, 129), default=100, metavar="1..128")
    parser.add_argument("--browser-dist", type=lambda s: Path(s).resolve(), required=browser,
                        help="Production Vite output for an offline Chromium run instead of static markup")
    parser.add_argument("--additional-archives", type=lambda s: Path(s).resolve(),
                        help="Optional directory of eligible historical *.json.gz archives from a second region")
    if browser:
        parser.add_argument("--from-replay", type=lambda s: Path(s).resolve(), required=True)
    else:
        parser.add_argument("--rank-polls", type=lambda s: Path(s).resolve(),
                            help="Start a single retrospective arrival at its retained apex ladder poll")
        parser.add_argument("--rank-history", type=lambda s: Path(s).resolve(),
                            help="Immutable tree of raw/*/lobby-ranks/*.jsonl for both arms")
        parser.add_argument("--pairs", type=int, default=3)
        parser.add_argument("--paced", nargs="?", type=int, default=0, const=1, metavar="PAIRS",
                            help="Also exercise the actual limiter clock offline (default one pair, alternate order)")
        parser.add_argument("--cold", action="store_true", help="Also repeat each incremental trial with an idle worker")
        parser.add_argument("--resume", action="store_true", help="Resume an interrupted private replay after a complete trial")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    args.reference = args.reference or args.bin
    if not __debug__ or getattr(args, "pairs", 1) < 1 or getattr(args, "paced", 0) < 0 or args.workers < 1:
        parser.error("use positive worker and pair counts with assertions enabled, and zero or more elapsed pairs")
    if getattr(args, "rank_polls", None) and args.arrivals != 1:
        parser.error("--rank-polls requires --arrivals 1")
    os.umask(0o077)
    if not getattr(args, "resume", False):
        args.work.mkdir(parents=True, exist_ok=False)
    for key in list(os.environ):
        if key.startswith("COLLECT_") or key in ("RIOT_API_KEY", "DISCORD_ALERT_CONFIG"):
            del os.environ[key]
    pa.set_cpu_count(1)
    pa.set_io_thread_count(1)
    inputs = fixture(args.archives, args.samples, args.arrivals)
    if getattr(args, "rank_history", None):
        inputs.ranks = {p.relative_to(args.rank_history): p
                        for p in args.rank_history.glob("raw/*/lobby-ranks/*.jsonl")}
        assert inputs.ranks, "no retained lobby ranks"
    if args.additional_archives:
        extra = {path.name.removesuffix(".json.gz"): path for path in args.additional_archives.glob("*.json.gz")}
        assert extra and all(refresh.MATCH_ID.fullmatch(mid) and not mid.startswith(inputs.rows[0]["platform"] + "_")
                             for mid in extra)
        assert inputs.older.keys().isdisjoint(extra) and inputs.responses.keys().isdisjoint(extra)
        inputs.digest = fingerprint([inputs.digest, {p.name: sha(p) for p in extra.values()}])
        inputs.older.update(extra)
        inputs.owners.update({mid: mid.split("_", 1)[0] for mid in extra})
    return args, inputs


def main():
    args, inputs = prepare_replay(__doc__)
    args.discovery = Discovery(args.rank_polls, inputs.rows) if args.rank_polls else None
    store = args.work / "store"
    out = args.work / "timings.json"
    historical = [(c.iso_ms(row["archivedAt"]) - c.iso_ms(row["discoveredAt"])) / 1000 for row in inputs.rows]
    sources = [Path(__file__), Path(c.__file__), Path(refresh.__file__), CLIENT, ROOT / "src/domains/coach/client.ts",
               *sorted((ROOT / "scripts").glob("review-*.mjs")), ROOT / "scripts/model-inference-supervisor.mjs",
               ROOT / "scripts/model-artifacts.mjs", ROOT / "scripts/railway-server.mjs",
               *sorted(args.models.glob("*/manifest.json")), *sorted(args.catalog.glob("*.json"))]
    if args.browser_dist:
        assert (args.browser_dist / "index.html").is_file()
        sources.extend([CLIENT.with_name("review-browser.mjs"),
                        *sorted(p for p in args.browser_dist.rglob("*") if p.is_file())])
    experiment = {"archivesSha256": inputs.digest, "priorMatches": len(inputs.older), "arrivals": len(inputs.rows),
               "render": "chromium" if args.browser_dist else "static",
               "priorRegions": dict(Counter(inputs.owners.values())),
               "pairs": args.pairs, "cold": args.cold, "paced": bool(args.paced), "elapsedPairs": args.paced,
               "inputsSha256": fingerprint([inputs.rows, [sha(path) for path in sources],
                                            os.getenv("RIFT_ML_MAX_CREATION_MS")]),
               "regimes": dict(Counter(r["regime"] for r in inputs.rows)),
               "historicalDiscoveryToArchiveSec": describe(historical),
               "historicalFirstToLastArchiveSec": (c.iso_ms(inputs.rows[-1]["archivedAt"]) - c.iso_ms(inputs.rows[0]["archivedAt"])) / 1000,
               "workers": args.workers, "cpus": sorted(os.sched_getaffinity(0)), "patch": args.patch,
               "binaries": {name: {program: sha(path / f"rift-ml-{program}") for program in ("lake", "serve")}
                            for name, path in (("current", args.bin), ("reference", args.reference))}}
    if args.discovery:
        experiment["discovery"] = {"rankPollSha256": args.discovery.digest, "ladderEntries": len(args.discovery.entries),
                                   "platformRequests": 1, "routingRequests": 3, "reconstructedIds": 1}
    if inputs.ranks:
        experiment["rankHistory"] = rank_evidence(inputs)
    full = args.work / "run-0/flat"
    if args.resume:
        results = read(out)
        assert all(results[key] == value for key, value in experiment.items()), "replay inputs changed"
        assert not store.is_symlink() and "aggregate" not in results and results["runs"]
        parent = results["parent"]
        assert len(parent) == 64 and int(parent, 16) >= 0
        assert sha(store / "generations" / parent / "manifest.json") == parent
        assert all(sha(full / f"{t}.parquet") == results["runs"][0]["parquet"][t] for t in TABLES)
        results.setdefault("resumedAfterTrials", []).append(len(results["runs"]))
    else:
        past = data_tree(args.work / "parent", inputs, args.ddragon)
        start = CLOCK()
        parent = run_builder(args, past, store)["generation"]
        initial = read(store / "generations" / parent / "manifest.json")
        assert initial["counts"]["matches"] == len(inputs.older)
        results = {**experiment, "bootstrapSec": round(CLOCK() - start, 4), "parent": parent, "runs": []}
    rows = results["runs"]
    extension = next((r for r in rows if r["mode"] == "incremental"), None)
    comparisons = [("flat", "incremental") if i % 2 == 0 else ("incremental", "flat") for i in range(args.pairs)]
    # Include full compaction cost separately. Flat trials use the stock
    # builder and worker, so additional refresh metadata cannot inflate the baseline.
    schedule = []
    for pair in comparisons:
        schedule.extend((mode, False) for mode in pair)
        if args.cold:
            schedule.append(("cold", False))
    schedule.extend([("merge", False), ("compact", False)])
    for pair in range(args.paced):
        order = ("incremental", "flat") if pair % 2 == 0 else ("flat", "incremental")
        schedule.extend((mode, True) for mode in order)
    assert [(r["mode"], r["realPacing"]) for r in rows] == schedule[:len(rows)], "replay schedule changed"
    for mode, paced in schedule[len(rows):]:
        # Keep the first flat release for the exhaustive comparison. Repeated
        # flat copies and collector fixtures are disposable after the audit.
        with tempfile.TemporaryDirectory(dir=args.work) as scratch:
            root = Path(scratch) if rows else full.parent
            row, key = trial(args, inputs, root, parent, mode, paced)
        assert fingerprint(key) == results.setdefault("timedResponsesSha256", fingerprint(key))
        if rows:
            assert row["collectorDigests"] == rows[0]["collectorDigests"]
            for name in ("matches", "history"):
                assert row["parquet"][name] == rows[0]["parquet"][name]
        if mode in ("incremental", "cold"):
            if extension:
                assert extension["parquet"] == row["parquet"]
            extension = row
        elif mode != "merge" and rows:
            assert row["parquet"] == rows[0]["parquet"]
        rows.append(row)
        write(out, results)
        print(f"{mode} ({'elapsed' if paced else 'virtual'} waits) {row['totalSec']:.3f}s", flush=True)
    mids = [row["matchId"] for row in reversed(inputs.rows)]
    assert extension
    results["tables"] = tables(full, store, extension["generation"], mids)
    if inputs.ranks:
        assert rank_evidence(inputs) == results["rankHistory"], "retained rank history changed"
        for gen in {parent, *(r["generation"] for r in rows if "generation" in r)}:
            deps = read(store / "generations" / gen / "manifest.json")["dependencies"]
            assert deps["ranks"] == results["rankHistory"]["sha256"]
            assert len(deps["rank_files"]) == len(inputs.ranks)
        latest = pc.max(pq.read_table(full / "matches.parquet", columns=["creation_ms"])["creation_ms"]).as_py()
        results["rankLogsTooLate"] = sum(f["earliest_ms"] is None or f["earliest_ms"] >= latest
                                         for f in deps["rank_files"].values())
    merged = next(r["generation"] for r in rows if r["mode"] == "merge")
    results["mergedTables"] = merged_tables(store, extension["generation"], merged)
    # The current head may be the compaction or the reset for a flat trial.
    write(store / "audit-head.tmp", {"version": 1, "generation": extension["generation"]})
    os.replace(store / "audit-head.tmp", store / "head.json")
    results["reviews"] = reviews(args, full, store, extension["generation"], mids)
    results["releaseBinding"] = read(store / "active.json")["binding"]
    results["aggregate"] = {}
    for paced in ({False, True} if args.paced else {False}):
        f, inc = ([r for r in rows if r["mode"] == m and r["realPacing"] == paced] for m in ("flat", "incremental"))
        totals, denominator = describe([r["totalSec"] for r in f]), describe([r["totalSec"] for r in inc])
        results["aggregate"]["elapsed" if paced else "virtual"] = {
            "flatSec": totals, "incrementalSec": denominator,
            "ratio": round(totals["p50"] / denominator["p50"], 3),
            "lowerBoundWithoutStockStartupOrRequest": round(median(r["throughBuildSec"] for r in f) / denominator["p50"], 3),
        }
        if len(mids) > 1:
            results["aggregate"]["elapsed" if paced else "virtual"]["twoReviewsRatio"] = round(
                median(r["twoReviewsSec"] for r in f) / median(r["twoReviewsSec"] for r in inc), 3)
    if args.cold:
        cold = [r for r in rows if r["mode"] == "cold"]
        results["aggregate"]["cold"] = {
            "incrementalSec": describe([r["totalSec"] for r in cold]),
            "ratio": round(results["aggregate"]["virtual"]["flatSec"]["p50"] / median(r["totalSec"] for r in cold), 3),
        }
    write(out, results)
    print(json.dumps(results["aggregate"], indent=2))


if __name__ == "__main__":
    main()
