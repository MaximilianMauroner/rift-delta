"""Offline publication, crash recovery and pacing through the actual collector."""

from __future__ import annotations

import contextlib
import dataclasses
import gzip
import io
import json
import os
import pathlib
import random
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import collector as c
import refresh
from test_collector import FakeClock, make_config, seed

# The Rust publisher itself is exercised with full schema/value checks in
# tools/ml/tests/test_native_lake.py. Use a gated pipe peer here so interrupted
# checkpoints and failure timing are deterministic even without a Rust toolchain.
PEER = r'''#!/usr/bin/env python3
import gzip, hashlib, json, os, struct, sys, time
from pathlib import Path
assert not {'RIOT_API_KEY','COLLECT_ENV_FILE','PROTOTYPE_SESSION_SECRET'}.intersection(os.environ)
args=sys.argv[1:]
store=Path(args[args.index('--review-root')+1])
data=Path(args[args.index('--data-dir')+1])
out=store.parent/'collector'
mode=(data/'mode').read_text() if (data/'mode').exists() else ''
if mode=='exit': sys.exit(7)
mid_data={}
if '--stream' in args:
    while True:
        size=sys.stdin.buffer.read(4)
        if len(size)!=4: sys.exit(8)
        n=struct.unpack('<I',size)[0]
        if n==0:break
        archive=sys.stdin.buffer.read(n)
        assert len(archive)==n
        mid_data[json.loads(gzip.decompress(archive))['match']['metadata']['matchId']]=archive
if mode=='hang': time.sleep(30)
if mode=='hold':
    (data/'waiting').touch()
    for _ in range(1000):
        if (data/'release').exists():break
        time.sleep(0.01)
assert (out/'state.json').is_file() and (out/'state.sqlite3').is_file()
seen=set((out/'seen_matches.txt').read_text().splitlines())
pending=json.loads((out/'state.json').read_text())['pending']
assert not pending or (mode=='waiting_for_quota' and [r['matchId'] for r in pending]==['NA1_2'])
files=[]
sha=lambda b:hashlib.sha256(b).hexdigest()
for p in sorted(data.glob('derived/soloq/mirror/*/matches/*.json.gz')):
    raw=gzip.decompress(p.read_bytes())
    mid=json.loads(raw)['match']['metadata']['matchId']
    assert mid in seen
    assert mid_data.pop(mid,p.read_bytes())==p.read_bytes()
    files.append({'path':str(p.relative_to(data)), 'hit':[mid,1,2], 'envelope_sha256':sha(raw),
                  'archive_sha256':sha(p.read_bytes())})
assert not mid_data
if mode=='omit':files=[]
sources=json.dumps(files).encode()
meta=json.dumps(dict(version=1, parent=None, files={'sources.json':sha(sources)},
                     dependencies={'code':'b'*64}, counts={'matches':len(files)})).encode()
digest=sha(meta)
folder=store/'generations'/digest
folder.mkdir(parents=True,exist_ok=True)
(folder/'manifest.json').write_bytes(meta if mode!='corrupt' else b'{}')
(folder/'sources.json').write_bytes(sources)
answer=json.dumps({'version':1,'generation':digest})
(store/'head.json').write_text(answer)
print(answer if mode!='garbage' else 'not a receipt')
'''


def match(mid):
    return {"metadata": {"matchId": mid}, "info": {
        "gameCreation": 1111, "gameVersion": "16.23.1.1", "queueId": 420, "mapId": 11,
        "participants": [{"puuid": f"p{i}"} for i in range(10)],
    }}


def timeline(mid):
    return {"metadata": {"matchId": mid}, "info": {"frames": [{}, {}]}}


class RefreshTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name)
        self.data = self.root / "data"
        self.data.mkdir()
        self.builder = self.root / "peer"
        self.builder.write_text(PEER)
        self.builder.chmod(0o700)
        self.config = refresh.RefreshConfig(self.root / "store", self.data, str(self.builder), batch_size=2)
        self.env = {"COLLECT_REVIEW_ROOT": str(self.config.review_root), "COLLECT_REVIEW_DATA_DIR": str(self.data),
                    "COLLECT_REVIEW_BUILDER": str(self.builder), "COLLECT_OUT_ROOT": str(self.root / "collector"),
                    "RIOT_API_KEY": "fixture-only", "PROTOTYPE_SESSION_SECRET": "not-passed"}
        self.clock = FakeClock()

    def collector(self, **options):
        def transport(url, _headers):
            key = url.split("/matches/")[1]
            response = timeline(key.split("/")[0]) if key.endswith("/timeline") else match(key)
            return 200, {}, json.dumps(response).encode()

        config = make_config(self.root / "collector", lobby_ranks=False, review=dataclasses.replace(self.config, **options))
        archive = c.Archive(config)
        api = c.RiotClient("fixture", transport, self.clock, self.clock.sleep, limits=((2, 1.0),))
        engine = c.Collector(config, api, archive, c.load_state(archive, config), random.Random(42))
        engine.review.log = io.StringIO()
        return engine

    def add(self, engine, mid):
        att = c.attribution_for(seed("p1"), c.Window(c.sampling.FORWARD, 1000, 1200))
        c.merge_discoveries([mid], att, engine.known, engine.state["pending"], c.utc_iso(1000))
        engine.fetch_pending(0)

    def test_opt_in_and_limits(self):
        self.assertIsNone(refresh.load_refresh_config({}))
        self.assertEqual(refresh.load_refresh_config(self.env).batch_size, 100)
        for option in ({"COLLECT_REVIEW_ROOT": ""}, {"COLLECT_REVIEW_BATCH_SIZE": "129"},
                       {"COLLECT_REVIEW_DATA_DIR": "../x"}, {"COLLECT_REVIEW_QUEUE_MIB": "512"},
                       {"COLLECT_REVIEW_MAX_PARTITIONS": "65"}, {"COLLECT_REVIEW_MAX_PARTITIONS": "0"}):
            with self.assertRaises(SystemExit):
                refresh.load_refresh_config({**self.env, **option})
        env = refresh.builder_env({**self.env, "RIFT_ML_MAX_CREATION_MS": "123"})
        self.assertEqual(env, {"RIFT_ML_MAX_CREATION_MS": "123"})

    def test_ladder_poll_must_be_durable_before_seed_enrollment(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            page = {"tier": "GRANDMASTER", "receivedAt": c.utc_iso(1000), "response": {"entries": []}}
            directory = engine.archive.polls
            flush = refresh.fsync_path
            flushed = []

            def interrupted(path):
                if path == directory:
                    raise OSError("poll directory unavailable")
                flush(path)
                flushed.append(path)

            with (patch.object(refresh, "fsync_path", interrupted),
                  self.assertRaisesRegex(OSError, "poll directory")):
                engine.archive_page("apex_full_ladder", page)
            self.assertEqual(engine.state["rankPollsArchived"], 0)
            self.assertEqual(engine.state["seeds"], [])
            self.assertEqual(len(flushed), 1)
            self.assertEqual(flushed[0].parent, directory)
            self.assertEqual(json.loads(gzip.decompress(flushed[0].read_bytes()))["pages"], [page])
            name = engine.archive_page("apex_full_ladder", page)
            self.assertEqual(json.loads(gzip.decompress((directory / name).read_bytes()))["pages"], [page])
            self.assertEqual(engine.state["rankPollsArchived"], 1)

    def test_pooled_reconnect_spends_quota_on_each_attempt(self):
        from unittest.mock import MagicMock

        first, second = MagicMock(), MagicMock()
        first.getresponse.side_effect = c.http.client.RemoteDisconnected()
        response = second.getresponse.return_value.__enter__.return_value
        response.status, response.headers, response.read.return_value = 200, {}, b"{}"
        pace = self.root / "shared.json"
        client = c.RiotClient("fixture", c.PooledTransport(), self.clock, self.clock.sleep,
                              limits=((1, 2.0),), shared={"host": pace})
        client.metrics = refresh.Metrics()
        with patch("collector.http.client.HTTPSConnection", side_effect=[first, second]):
            self.assertEqual(client.get("https://host/path")[0], {})
        self.assertEqual(client.requests["host"], 2)
        self.assertEqual(sum(self.clock.slept), 2)
        metrics = client.metrics.to_json()
        self.assertEqual(metrics["requests"]["quota"]["totalSec"], 2)
        self.assertEqual(metrics["requests"]["transport"]["count"], 2)
        self.assertEqual(metrics["retries"]["reconnect"], 1)

    def test_archive_tee_pacing_and_checkpoint(self):
        with patch.dict(os.environ, self.env):
            engine = self.collector()
            with contextlib.closing(engine.review) as review:
                self.add(engine, "NA1_1")
                self.assertFalse(any(review.mirror_dir.iterdir()))
                self.assertEqual(len(list(review.spool.iterdir())), 1)
                self.assertFalse((self.root / "store/head.json").exists())
                with self.assertRaises(BlockingIOError):
                    self.collector()
                self.add(engine, "NA1_2")
                result = engine.flush_review()
                self.assertEqual(result["entries"], {"published": 2})
                self.assertEqual(result["last"]["streamed"], 2)
                self.assertGreater(result["metrics"]["batch"]["envelopeBytes"], result["metrics"]["batch"]["pipeBytes"])
                self.assertEqual(result["metrics"]["requests"]["quota"]["totalSec"], 1)
                self.assertEqual(result["metrics"]["pending"][c.sampling.FORWARD]["count"], 2)
                self.assertEqual(result["metrics"]["localWrite"]["encode"]["count"], 2)
                self.assertEqual(result["last"]["result"]["eligibleArchives"], 2)
                self.assertEqual(engine.requests_total(), 4)
                self.assertEqual(engine.archive.store.read(), engine.state)
                self.assertFalse(any(review.spool.iterdir()))
                self.assertEqual(len(list(review.mirror_dir.iterdir())), 2)
        self.assertEqual(refresh.read_summary(self.root / "collector")["pending"], 0)

    def test_transferred_player_keeps_original_match_id_and_collector_on_recovery(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            self.add(engine, "LA1_123")
            self.assertEqual(engine.requests_total(), 2)
            self.assertTrue((review.spool / "LA1_123.json.gz").is_file())
            self.assertFalse(any(review.mirror_dir.iterdir()))
        # The games of transferred players still belong to this seed's
        # sampling log and checkpoint, including after an interrupted stream.
        resumed = self.collector()
        with contextlib.closing(resumed.review) as review:
            self.assertEqual(resumed.known, {"LA1_123"})
            self.assertEqual(resumed.flush_review()["entries"], {"published": 1})
            self.assertEqual(list(review.mirror_dir.iterdir()), [review.mirror_dir / "LA1_123.json.gz"])
            samples = [json.loads(line) for path in resumed.archive.samples.glob("*.jsonl")
                       for line in path.read_text().splitlines()]
            self.assertEqual([(r["platform"], r["matchId"]) for r in samples], [("NA1", "LA1_123")])
            self.assertEqual(resumed.requests_total(), 2)

    def test_interrupted_quota_wait_keeps_the_discovery_and_charged_match_request(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            engine.client.limits = ((1, 5.0),)
            with patch.object(engine.client, "sleep", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                self.add(engine, "NA1_1")
            engine.save(force=True)
            self.assertEqual(engine.requests_total(), 1)
            self.assertEqual(review.outbox.unfinished(), [])
        resumed = self.collector()
        with contextlib.closing(resumed.review):
            self.assertEqual([r["matchId"] for r in resumed.state["pending"]], ["NA1_1"])
            resumed.fetch_pending(0)
            self.assertEqual(resumed.flush_review()["entries"], {"published": 1})
            self.assertEqual(resumed.requests_total(), 3)

    def test_key_expiry_between_match_and_timeline_keeps_sampling_attribution(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            replies = [(200, {}, json.dumps(match("NA1_2")).encode()), (401, {}, b"{}")]
            with patch.object(engine.client, "transport", side_effect=replies), self.assertRaises(c.KeyExpiredError):
                self.add(engine, "NA1_2")
            engine.save(force=True)
        resumed = self.collector()
        with contextlib.closing(resumed.review):
            self.assertEqual(resumed.requests_total(), 2)
            self.assertEqual(len(resumed.state["pending"]), 1)
            item = resumed.state["pending"][0]
            self.assertEqual((item["matchId"], item["attributions"][0]["seedPuuid"]), ("NA1_2", "p1"))
            resumed.fetch_pending(0)
            self.assertEqual(resumed.flush_review()["entries"], {"published": 1})
            self.assertEqual(resumed.requests_total(), 4)

    def test_one_forbidden_resource_does_not_block_the_next_discovery(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            ids = ["NA1_21", "NA1_22"]
            att = c.attribution_for(seed("p1"), c.Window(c.sampling.FORWARD, 1000, 1200))
            c.merge_discoveries(ids, att, engine.known, engine.state["pending"], c.utc_iso(1000))
            with (patch.object(engine.client, "transport", return_value=(403, {}, b"denied")),
                  self.assertRaises(c.RiotHTTPError)):
                engine.step()
            self.assertEqual([row["matchId"] for row in engine.state["pending"]], [ids[1]])
            self.assertTrue(engine.step())
            self.assertEqual(engine.flush_review()["entries"], {"published": 1})
            self.assertEqual(engine.known, {ids[1]})
            self.assertEqual(engine.requests_total(), 3)

    def test_failed_intent_does_not_drop_the_discovery_or_reorder_the_queue(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            ids = ["NA1_11", "NA1_12", "NA1_13"]
            att = c.attribution_for(seed("p1"), c.Window(c.sampling.FORWARD, 1000, 1200))
            c.merge_discoveries(ids, att, engine.known, engine.state["pending"], c.utc_iso(1000))
            with (patch.object(review.outbox, "intent", side_effect=sqlite3.OperationalError("disk full")),
                  self.assertRaises(sqlite3.OperationalError)):
                engine.fetch_pending(1)
            self.assertEqual(review.outbox.unfinished(), [])
            self.assertFalse(any(engine.archive.matches.iterdir()))
            engine.save(force=True)
        resumed = self.collector(batch_size=3)
        with contextlib.closing(resumed.review):
            self.assertEqual([row["matchId"] for row in resumed.state["pending"]], ids)
            self.assertEqual(resumed.state["pending"][1]["attributions"], [att])
            self.assertEqual(resumed.requests_total(), 2)
            for _ in ids:
                resumed.fetch_pending(0)
            self.assertEqual(resumed.flush_review()["entries"], {"published": len(ids)})
            self.assertEqual(resumed.requests_total(), 8)

    def test_no_uncommitted_next_batch_in_older_generation(self):
        (self.data / "mode").write_text("hold")
        engine = self.collector(batch_size=1)
        with contextlib.closing(engine.review) as review:
            self.add(engine, "NA1_1")
            self.add(engine, "NA1_2")
            self.assertEqual([p.name for p in review.mirror_dir.iterdir()], ["NA1_1.json.gz"])
            self.assertEqual(review.outbox.pending(), ["NA1_2"])
            (self.data / "release").touch()
            summary = engine.flush_review()
            self.assertEqual(summary["entries"], {"published": 2})
            rows = list(review.outbox.db.execute("SELECT result FROM batches ORDER BY id"))
            self.assertEqual([json.loads(r[0])["counts"]["matches"] for r in rows], [1, 2])

    def test_partial_batch_publishes_only_after_its_age_limit(self):
        engine = self.collector(batch_size=100, batch_max_age_sec=30)
        with contextlib.closing(engine.review) as review:
            now = [1000.0]
            review.wall = lambda: now[0]
            self.add(engine, "NA1_1")
            now[0] += 29.99
            review.tick(engine._review_checkpoint)
            self.assertTrue(review.build.open)
            self.assertFalse(any(review.mirror_dir.iterdir()))
            now[0] += 0.02
            review.tick(engine._review_checkpoint)
            self.assertIsNotNone(review.build.terminated_at)
            summary = engine.flush_review()
            self.assertEqual(summary["entries"], {"published": 1})
            self.assertEqual(summary["metrics"]["batch"]["form"]["totalSec"], 30.01)

    def check_age_during_wait(self, *, shared):
        (self.data / "mode").write_text("waiting_for_quota")
        engine = self.collector(batch_size=100, batch_max_age_sec=3)
        with contextlib.closing(engine.review) as review:
            review.wall = self.clock
            engine.client.limits = ((2, 10.0),)
            host = engine.config.routing_host
            if shared:
                engine.client.shared = {host: self.root / "shared.json"}
            self.add(engine, "NA1_1")
            first = review.build
            transport = engine.client.transport
            requests = []

            def after_wait(url, headers):
                requests.append(self.clock())
                if len(requests) == 1:
                    self.assertTrue(first.wait(2))
                    review.poll()
                    self.assertEqual(review.summary()["entries"], {"published": 1})
                    checkpoint = engine.archive.store.read()
                    self.assertEqual(checkpoint["requestsByHost"], {host: 2})
                    self.assertEqual([row["matchId"] for row in checkpoint["pending"]], ["NA1_2"])
                    self.assertEqual(checkpoint["matchesArchived"], 1)
                    self.assertEqual(review.metrics.to_json()["batch"]["form"]["totalSec"], 3.0)
                return transport(url, headers)

            engine.client.transport = after_wait
            self.add(engine, "NA1_2")
            self.assertEqual(requests, [1010.0, 1010.0])
            self.assertEqual(engine.flush_review()["entries"], {"published": 2})
            self.assertEqual(engine.requests_total(), 4)

    def test_batch_ages_during_local_quota_wait(self):
        self.check_age_during_wait(shared=False)

    def test_batch_ages_during_shared_quota_wait(self):
        self.check_age_during_wait(shared=True)

    def test_quota_checkpoint_keeps_an_unfinished_history_lookup(self):
        engine = self.collector(batch_size=100, batch_max_age_sec=1)
        entry = {**seed("p2"), "anchorMs": 1_790_000_000_000}
        with contextlib.closing(engine.review) as review:
            review.wall = self.clock
            self.add(engine, "NA1_1")
            engine.state["historyBackfillPlayers"] = [entry]
            with patch.object(engine.client, "transport", return_value=(401, {}, b"")):
                with self.assertRaises(c.KeyExpiredError):
                    engine.poll_history_backfill()
            self.assertEqual(engine.archive.store.read()["historyBackfillPlayers"], [entry])
            self.assertEqual(engine.state["historyBackfillPlayers"], [entry])
            self.assertNotIn("p2", engine.state["historyBackfilledPuuids"])
            self.assertEqual(engine.flush_review()["entries"], {"published": 1})
        resumed = self.collector()
        with contextlib.closing(resumed.review):
            self.assertEqual(resumed.state["historyBackfillPlayers"], [entry])
            with patch.object(resumed.client, "transport", return_value=(403, {}, b"")):
                with self.assertRaises(c.RiotHTTPError):
                    resumed.poll_history_backfill()
            self.assertEqual(resumed.state["historyBackfillPlayers"], [])
            self.assertIn("p2", resumed.state["historyBackfilledPuuids"])

    def test_new_archive_after_sync_cannot_change_before_admission(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            self.add(engine, "NA1_1")
            review.sync()
            pending = review.spool / "NA1_1.json.gz"
            original = pending.read_bytes()
            pending.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
            with self.assertRaisesRegex(refresh.RefreshError, "changed"):
                engine._protect_offload()
            result = engine.flush_review()
            self.assertEqual(result["entries"], {"pending": 1})
            self.assertFalse(any(review.mirror_dir.iterdir()))
            self.assertFalse((review.config.review_root / "head.json").exists())
            pending.write_bytes(original)
            self.assertEqual(engine.flush_review()["entries"], {"published": 1})

    def test_metadata_sync_failure_never_commits_partial_batch(self):
        engine = self.collector(max_partitions=4)
        with contextlib.closing(engine.review) as review:
            self.add(engine, "NA1_1")
            self.assertEqual(review.build.args[-2:], ["--max-partitions", "4"])
            flush = refresh.fsync_path

            def failed_sync(path):
                if path == engine.archive.state_path:
                    raise OSError("checkpoint flush failed")
                flush(path)

            with patch.object(refresh, "fsync_path", failed_sync):
                result = engine.flush_review()
            self.assertEqual(result["entries"], {"pending": 1})
            self.assertIn("checkpoint flush failed", result["last"]["error"])
            self.assertFalse(any(review.mirror_dir.iterdir()))
            self.assertFalse((review.config.review_root / "head.json").exists())
            self.assertEqual(engine.flush_review()["entries"], {"published": 1})

    def test_interruption_before_archive_requeues_original_discovery_offline(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            with (patch.object(engine.archive, "write_match", side_effect=OSError("disk full")),
                  self.assertRaises(OSError)):
                self.add(engine, "NA1_1")
            self.assertEqual(engine.flush_review()["intents"], 1)
            self.assertIsNone(review.build)
            engine.save(force=True)
        for _ in range(2):
            recovered = self.collector()
            with contextlib.closing(recovered.review):
                self.assertEqual(recovered.requests_total(), 2)
                self.assertEqual([row["matchId"] for row in recovered.state["pending"]], ["NA1_1"])
                self.assertEqual(recovered.state["pending"][0]["attributions"][0]["seedPuuid"], "p1")
                self.assertEqual(recovered.review.summary()["intents"], 0)
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            recovered.fetch_pending(0)
            self.assertEqual(recovered.flush_review()["entries"], {"published": 1})

    def test_offloaded_spool_survives_interrupted_outbox_insert(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            with (patch.object(review.outbox, "insert", side_effect=OSError("interruption")),
                  self.assertRaises(OSError)):
                self.add(engine, "NA1_3")
            self.assertTrue((review.spool / "NA1_3.json.gz").is_file())
            (engine.archive.matches / "NA1_3.json.gz").rename(self.root / "moved")
            engine.save(force=True)
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            self.assertEqual(recovered.flush_review()["entries"], {"published": 1})
            self.assertEqual(recovered.requests_total(), 2)

    def test_orphan_archive_and_seen_id_are_not_sampling_attribution(self):
        engine = self.collector()
        mid = "NA1_41"
        data = c.match_archive_bytes(match(mid), timeline(mid))
        with contextlib.closing(engine.review) as review:
            path = engine.archive.matches / f"{mid}.json.gz"
            path.write_bytes(data)
        # A power loss can leave the archive but no journal or sample. Neither
        # the file name, an old seen line nor a rediscovery proves attribution.
        for state in ("archive", "seen", "rediscovery", "spool"):
            if state == "seen":
                self.assertFalse(engine.archive.seen_path.exists())
                engine.archive.seen_path.write_text(mid + "\n")
            elif state == "rediscovery":
                engine.archive.append_sample({"kind": "rediscovery", "matchId": mid, "platform": "NA1"})
            elif state == "spool":
                path = path.rename(review.spool / path.name)
            with self.subTest(state=state):
                with self.assertRaisesRegex(refresh.RefreshError, "attribution"), contextlib.closing(self.collector().review):
                    pass
                self.assertEqual(path.read_bytes(), data)
                self.assertFalse(any(review.mirror_dir.iterdir()))
                self.assertFalse((review.config.review_root / "head.json").exists())

    def test_recover_verified_legacy_archive_with_missing_seen_line(self):
        engine = self.collector()
        mid = "NA1_42"
        with contextlib.closing(engine.review):
            # Simulate retaining the ordinary collector's original archive
            # and sample but no refresh journal.
            with patch.object(engine, "review", None):
                self.add(engine, mid)
            engine.save(force=True)
            engine.archive.seen_path.rename(self.root / "old-seen")
            samples = next(engine.archive.samples.glob("*.jsonl"))
            original = samples.read_bytes()
        for _ in range(2):
            recovered = self.collector()
            with contextlib.closing(recovered.review):
                self.assertEqual(recovered.known, {mid})
                self.assertEqual(recovered.archive.seen_path.read_text(), mid + "\n")
                self.assertEqual(recovered.flush_review()["entries"], {"published": 1})
                self.assertEqual(recovered.requests_total(), 2)
                self.assertEqual(samples.read_bytes(), original)
                self.assertEqual(recovered.strata_stats()["GOLD_IV"]["archived"][c.sampling.FORWARD], 1)

    def test_ambiguous_or_mismatched_sample_blocks_journal_recovery(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            self.add(engine, "NA1_43")
            sample_path = next(engine.archive.samples.glob("*.jsonl"))
            original = sample_path.read_bytes()
        for altered in (original + original, original.replace(b'"NA1"', b'"BR1"'),
                        original.replace(b'"p1"', b'"p7"')):
            self.assertNotEqual(altered, original)
            sample_path.write_bytes(altered)
            with self.assertRaisesRegex(refresh.RefreshError, "attribution"), contextlib.closing(self.collector().review):
                pass
            self.assertEqual(sample_path.read_bytes(), altered)
            self.assertFalse(any(review.mirror_dir.iterdir()))
        sample_path.write_bytes(original)
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            self.assertEqual(recovered.flush_review()["entries"], {"published": 1})
            self.assertEqual(recovered.requests_total(), 2)

    def test_published_outbox_restores_seen_after_offload_without_republishing(self):
        engine = self.collector()
        mid = "NA1_44"
        with contextlib.closing(engine.review):
            self.add(engine, mid)
            generation = engine.flush_review()["last"]["generation"]
            (engine.archive.matches / f"{mid}.json.gz").rename(self.root / "moved")
            engine.archive.seen_path.rename(self.root / "old-seen")
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            self.assertEqual(recovered.known, {mid})
            self.assertEqual(recovered.archive.seen_path.read_text(), mid + "\n")
            self.assertEqual(recovered.state["matchesArchived"], 1)
            result = recovered.flush_review()
            self.assertEqual(result["entries"], {"published": 1})
            self.assertEqual(result["last"], {})
            self.assertEqual([b["generation"] for b in result["recentBatches"]], [generation])

    def test_verified_intent_repairs_seen_after_interrupted_checkpoint(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_6")
            # Only the pending copy and journal survived. Deduplication must
            # recover too, or the next discovery would issue two extra calls.
            (engine.archive.matches / "NA1_6.json.gz").rename(self.root / "moved")
            engine.archive.seen_path.rename(self.root / "old-seen")
        for _ in range(2):
            recovered = self.collector()
            with contextlib.closing(recovered.review):
                self.assertEqual(recovered.known, {"NA1_6"})
                self.assertEqual(recovered.state["matchesArchived"], 1)
                self.assertEqual(recovered.archive.seen_path.read_text(), "NA1_6\n")
                self.assertEqual(recovered.flush_review()["entries"], {"published": 1})
                self.assertEqual(recovered.requests_total(), 2)

    def test_missing_offloaded_spool_is_reported_then_repaired(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            self.add(engine, "NA1_7")
            engine.save(force=True)
            engine._protect_offload()
            (engine.archive.matches / "NA1_7.json.gz").rename(self.root / "moved")
            spool = review.spool / "NA1_7.json.gz"
            spool.rename(self.root / "unavailable")
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            self.assertEqual(recovered.flush_review()["entries"], {"missing": 1})
            with self.assertRaises(refresh.RefreshError):
                recovered._protect_offload()
        (self.root / "unavailable").rename(spool)
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            self.assertEqual(recovered.flush_review()["entries"], {"published": 1})
            self.assertEqual(recovered.requests_total(), 2)

    def test_durable_before_zero_and_offload_recovery(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            self.add(engine, "NA1_3")
            engine.save(force=True)
            engine._protect_offload()
            # Simulate the original being moved after staging.
            (engine.archive.matches / "NA1_3.json.gz").rename(self.root / "offloaded")
            with patch.object(engine, "save", side_effect=OSError("disk unavailable")):
                summary = engine.flush_review()
                self.assertEqual(summary["pending"], 1)
            self.assertFalse((self.root / "store/head.json").exists())
            self.assertFalse(any(review.mirror_dir.iterdir()))
        recovered = self.collector()
        with contextlib.closing(recovered.review):
            self.assertEqual(recovered.flush_review()["entries"], {"published": 1})
            self.assertEqual(recovered.requests_total(), 2)

    def test_missing_original_sample_is_restored_exactly_once(self):
        engine = self.collector()
        with (contextlib.closing(engine.review),
              patch.object(engine.archive, "append_sample", side_effect=OSError("interruption")),
              self.assertRaises(OSError)):
            self.add(engine, "NA1_1")
        for _ in range(2):
            engine = self.collector()
            with contextlib.closing(engine.review):
                self.assertEqual(engine.flush_review()["pending"], 0)
                samples = [json.loads(row) for f in engine.archive.samples.glob("*.jsonl") for row in f.read_text().splitlines()]
                self.assertEqual(len(samples), 1)
                self.assertEqual(samples[0]["matchId"], "NA1_1")
                self.assertNotIn("_progress", samples[0])
                self.assertEqual(engine.known, {"NA1_1"})
                self.assertEqual(engine.requests_total(), 2)
                self.assertEqual(engine.strata_stats()["GOLD_IV"]["archived"][c.sampling.FORWARD], 1)

    def test_partial_seen_and_sample_lines_are_completed_from_verified_intent_once(self):
        engine = self.collector(batch_size=10)
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_15")
            # Ensure the timestamp of the sample is later than the intent.
            original = c.utc_iso
            stamps = iter(range(c.iso_ms(original()) + 1, 2**63))
            with patch.object(c, "utc_iso", side_effect=lambda ms=None: original(next(stamps) if ms is None else ms)):
                self.add(engine, "NA1_123")
            seen = engine.archive.seen_path
            samples = next(engine.archive.samples.glob("*.jsonl"))
            expected_seen, expected_samples = seen.read_bytes(), samples.read_bytes()
            seen.write_bytes(expected_seen[:-3])
            samples.write_bytes(expected_samples[:-20])
            with self.assertRaises(BlockingIOError):
                self.collector()
            self.assertEqual(seen.read_bytes(), expected_seen[:-3])
        for _ in range(2):
            recovered = self.collector()
            with contextlib.closing(recovered.review):
                self.assertEqual(recovered.known, {"NA1_15", "NA1_123"})
                self.assertEqual(recovered.flush_review()["entries"], {"published": 2})
                self.assertEqual(seen.read_bytes(), expected_seen)
                self.assertEqual(samples.read_bytes(), expected_samples)

    def test_unrelated_partial_sample_is_never_guessed_or_overwritten(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_1")
            samples = next(engine.archive.samples.glob("*.jsonl"))
            damaged = b'{"missing":"identity"'
            samples.write_bytes(damaged)
        with self.assertRaises(refresh.RefreshError):
            self.collector()
        self.assertEqual(samples.read_bytes(), damaged)
        self.assertFalse((self.root / "store/head.json").exists())

    def test_partial_rediscovery_without_an_archive_intent_blocks_further_appends(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_2")
            self.assertEqual(engine.flush_review()["intents"], 0)
            samples = next(engine.archive.samples.glob("*.jsonl"))
            damaged = samples.read_bytes() + b'{"kind":"rediscovery","match'
            samples.write_bytes(damaged)
        with self.assertRaisesRegex(refresh.RefreshError, "partial record"), contextlib.closing(self.collector().review):
            pass
        self.assertEqual(samples.read_bytes(), damaged)

    def test_uncheckpointed_counters_survive_restart_without_double_accounting(self):
        engine = self.collector(batch_size=10)
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_9")
            engine.save(force=True)
            self.add(engine, "NA1_4")
            self.assertEqual(engine.review.summary()["intents"], 2)
        for _ in range(2):
            engine = self.collector()
            with contextlib.closing(engine.review):
                self.assertEqual(engine.requests_total(), 4)
                self.assertEqual(engine.strata_stats()["GOLD_IV"]["archived"][c.sampling.FORWARD], 2)
                result = engine.flush_review()
                self.assertEqual(result["entries"], {"published": 2})
                self.assertEqual(result["intents"], 0)
                self.assertEqual(engine.archive.store.read(), engine.state)

    def test_rank_only_flush_reconciles_without_fetching_again(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_9")
            batch = engine.flush_review()["last"]["batch"]
            ranks = engine.archive.root / "lobby-ranks"
            ranks.mkdir()
            observed = b'{"puuid":"p1","asOf":1000,"entry":null}\n'
            (ranks / "rank.jsonl").write_bytes(observed)
            result = engine.flush_review(reconcile=True)
            self.assertEqual(result["last"]["entries"], 0)
            self.assertGreater(result["last"]["batch"], batch)
            self.assertEqual(result["last"]["mode"], "data")
            self.assertEqual(engine.requests_total(), 2)
            self.assertEqual((self.data / "raw/review-NA1/lobby-ranks/rank.jsonl").read_bytes(), observed)

    def test_rank_checkpoint_reuses_only_verified_pairs_and_detects_same_size_edits(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            source = engine.archive.root / "lobby-ranks"
            target = self.data / "raw/review-NA1/lobby-ranks"
            source.mkdir()
            first = b'{"puuid":"a","asOf":10}\n'
            later = b'{"puuid":"b","asOf":20}\n'
            for name in ("closed.jsonl", "open.jsonl"):
                (source / name).write_bytes(first)
            engine._review_checkpoint()
            original = pathlib.Path.read_bytes
            reads = []

            def read_file(path):
                if path.parent in (source, target):
                    reads.append(path)
                return original(path)

            with patch.object(pathlib.Path, "read_bytes", read_file):
                engine._review_checkpoint()
                self.assertEqual(reads, [])
                (source / "open.jsonl").write_bytes(first + later)
                engine._review_checkpoint()
                self.assertEqual(reads, [source / "open.jsonl", target / "open.jsonl"])
            self.assertEqual((target / "open.jsonl").read_bytes(), first + later)
            for directory in (target, source):
                path = directory / "closed.jsonl"
                before = path.stat()
                path.write_bytes(later)
                os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
                with self.assertRaisesRegex(refresh.RefreshError, "conflicts"):
                    engine._review_checkpoint()
                path.write_bytes(first)
                engine._review_checkpoint()
            (target / "closed.jsonl").rename(self.root / "detached")
            engine._review_checkpoint()
            self.assertEqual((target / "closed.jsonl").read_bytes(), first)

    def test_rank_checkpoint_retries_directory_sync_after_a_rename(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            source = engine.archive.root / "lobby-ranks"
            target = self.data / "raw/review-NA1/lobby-ranks"
            source.mkdir()
            (source / "open.jsonl").write_bytes(b'{"puuid":"a","asOf":10}\n')
            flush = refresh.fsync_path

            def fail_sync(path):
                if path == target:
                    raise OSError("rank directory unavailable")
                flush(path)

            with patch.object(refresh, "fsync_path", fail_sync):
                for _ in range(2):
                    with self.assertRaisesRegex(OSError, "rank directory unavailable"):
                        engine._review_checkpoint()
                    self.assertTrue((target / "open.jsonl").exists())
            engine._review_checkpoint()
            self.assertEqual((target / "open.jsonl").read_bytes(), (source / "open.jsonl").read_bytes())

    def test_interrupted_stream_and_offline_flush_without_a_key(self):
        engine = self.collector()
        with contextlib.closing(engine.review):
            self.add(engine, "NA1_1")
        self.assertFalse((self.root / "store/head.json").exists())
        with (patch.dict(os.environ, {**self.env, "RIOT_API_KEY": ""}),
              patch.object(c, "load_api_key", side_effect=AssertionError),
              patch.object(c, "offload_to_host", side_effect=AssertionError)):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(c.main(["--review-flush"]), 0)
            self.assertEqual(json.loads(output.getvalue())["entries"], {"published": 1})
            with contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(c.main(["--summary"]), 0)
            self.assertEqual(json.loads(output.getvalue())["review"]["entries"], {"published": 1})

    def test_no_acknowledgement_without_a_matching_manifest_and_source(self):
        for i, mode in enumerate(("corrupt", "omit", "garbage", "exit", "hang"), 1):
            with self.subTest(mode=mode):
                (self.data / "mode").write_text(mode)
                engine = self.collector(queue_bytes=1)
                with contextlib.closing(engine.review) as review:
                    self.add(engine, f"NA1_{i}")
                    result = engine.flush_review(timeout=0.25 if mode == "hang" else 3.0)
                    self.assertGreaterEqual(result["consecutiveFailures"], 1)
                    self.assertEqual(review.outbox.pending(), [f"NA1_{i}"])
                    self.assertGreater(result["metrics"]["batch"]["speculationSkipped"], 0)
                    (self.data / "mode").write_text("")
                    self.assertEqual(engine.flush_review()["entries"], {"published": i})

    def test_conflict_and_ranks(self):
        engine = self.collector()
        with contextlib.closing(engine.review) as review:
            self.add(engine, "../NA1_1")
            self.assertEqual(engine.requests_total(), 0)
            self.assertEqual(engine.state["rejected"], {"invalid_match_id": 1})
            target = review.mirror_dir / "NA1_1.json.gz"
            target.write_bytes(c.match_archive_bytes(match("NA1_2"), timeline("NA1_2")))
            with self.assertRaises(refresh.RefreshError):
                self.add(engine, "NA1_1")
            self.assertEqual(review.summary()["entries"], {"conflict": 1})
            self.assertEqual(json.loads(gzip.decompress(target.read_bytes()))["match"]["metadata"]["matchId"], "NA1_2")
            with self.assertRaises(refresh.RefreshError):
                engine._protect_offload()
        ranks = engine.archive.root / "lobby-ranks/ranks.jsonl"
        ranks.parent.mkdir()
        ranks.write_text('{"puuid":"x"}\n')
        refresh.snapshot_ranks(engine.archive.root, self.data, "NA1")
        retained = self.data / "raw/review-NA1/lobby-ranks/ranks.jsonl"
        self.assertEqual(retained.read_bytes(), ranks.read_bytes())
        ranks.write_text('{"puuid":"y"}\n')
        with self.assertRaisesRegex(refresh.RefreshError, "conflicts"):
            refresh.snapshot_ranks(engine.archive.root, self.data, "NA1")
        ranks.write_text('{"puuid":"x"}\n{"puuid":')
        with self.assertRaises(refresh.RefreshError):
            refresh.snapshot_ranks(engine.archive.root, self.data, "NA1")
        self.assertEqual(retained.read_text(), '{"puuid":"x"}\n')


if __name__ == "__main__":
    unittest.main()
