"""Offline tests for the stratified collector. Run: python3 -B -m unittest discover -s tools/collect"""
from __future__ import annotations

import collections
import copy
import gzip
import json
import pathlib
import random
import sys
import tempfile
import time
import unittest
import urllib.parse
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import collector  # noqa: E402
import sampling  # noqa: E402
from sampling import FORWARD, RETROSPECTIVE, STRATA, Window  # noqa: E402

HOUR = collector.HOUR_MS


class ReferenceStore(collector.StateStore):
    """Original flat checkpoint algorithm."""

    def write(self, state):
        meta = dict(state)
        rows = {}
        lobby = dict(meta.get("lobbyRanks") or {})
        if lobby:
            meta["lobbyRanks"] = lobby
        for name, field in self.queues.items():
            items = lobby.pop("waiting", []) if name == "waiting" else meta.pop(name, [])
            # Monotone positions survive pops from anywhere in the queue.
            # A normal pop/append never rewrites the remaining player IDs.
            position = -1
            for item in items:
                key = item[field] if field else item[0]
                if (name, key) in rows:
                    raise ValueError(f"duplicate entry in {name}")
                previous = self.previous.get((name, key))
                position = max(position + 1, previous[0] if previous else 0)
                rows[name, key] = [position, item]
        rows.update({("seen", k): v for k, v in meta.pop("historyBackfilledPuuids", {}).items()})
        rows.update({("meta", k): v for k, v in meta.items()})
        removed = self.previous.keys() - rows.keys()
        changed = {k: copy.deepcopy(v) for k, v in rows.items() if k not in self.previous or self.previous[k] != v}
        if not changed and not removed:
            return
        db = self._connect()
        with db:
            db.executemany("DELETE FROM checkpoint WHERE section=? AND id=?", removed)
            db.executemany("INSERT OR REPLACE INTO checkpoint VALUES (?,?,?)",
                           ((section, key, json.dumps(v, separators=(",", ":"))) for (section, key), v in changed.items()))
        for key in removed:
            del self.previous[key]
        self.previous.update(changed)


class Checkpoint(unittest.TestCase):
    def test_checkpoint_matches_flat_diff(self):
        with tempfile.TemporaryDirectory() as root:
            actual = collector.StateStore(pathlib.Path(root) / "actual")
            reference = ReferenceStore(pathlib.Path(root) / "reference")
            self.addCleanup(actual.close)
            self.addCleanup(reference.close)
            seeds = [{"puuid": str(i), "history": []} for i in range(10)]
            state = {"seeds": seeds, "lobbyRanks": {"waiting": [["a", 1], ["b", 2]]},
                     "historyBackfilledPuuids": {"a": 1}, "pending": [{"matchId": "x"}]}

            def compare(duplicate=False):
                for store in (reference, actual):
                    if duplicate:
                        with self.assertRaisesRegex(ValueError, "duplicate entry in seeds"):
                            store.write(state)
                    else:
                        store.write(state)
                sql = "SELECT * FROM checkpoint ORDER BY 1,2"
                self.assertEqual(list(reference._connect().execute(sql)), list(actual._connect().execute(sql)))

            compare()
            actual.close()
            self.assertEqual(actual.read()["seeds"], seeds)
            for item in (seeds[0], {"puuid": "0", "history": [1]}, {"puuid": "new"}):
                seeds[0:0] = [item, item]
                compare(duplicate=True)
                del seeds[:2]
            seeds.append(seeds.pop(0))
            compare()
            state["lobbyRanks"]["waiting"].reverse()
            state["historyBackfilledPuuids"].clear()
            state.pop("pending")
            rng = random.Random(42)
            for i in range(40):
                seeds.pop(rng.randrange(len(seeds)))
                seeds.append({"puuid": str(10 + i), "history": []})
                rng.choice(seeds)["history"].append(i)
                if i % 5 == 0:
                    rng.shuffle(seeds)
                compare()


class Allocation(unittest.TestCase):
    def test_every_tier_gets_an_equal_share(self):
        by_tier = collections.defaultdict(float)
        for stratum in STRATA:
            by_tier[stratum.tier] += stratum.weight
        self.assertEqual(set(by_tier), set(sampling.TIERS))
        for share in by_tier.values():
            self.assertAlmostEqual(share, 1 / len(sampling.TIERS))

    def test_enrollment_reaches_every_tier_early_and_balances_tiers(self):
        stats: dict = {}
        tiers = []
        for _ in range(400):
            stratum = sampling.next_stratum(stats)
            stats.setdefault(stratum.key, {"seedsEnrolled": 0})["seedsEnrolled"] += 1
            tiers.append(stratum.tier)
        self.assertEqual(set(tiers[:40]), set(sampling.TIERS))
        counts = collections.Counter(tiers)
        self.assertLessEqual(max(counts.values()) - min(counts.values()), 4)

    def test_low_yield_stratum_gets_more_seeds(self):
        # Challenger seeds share most games with each other, so each seed adds few new matches.
        stats = {s.key: {"seedsEnrolled": 100, "seedsPolled": 100, "forwardDiscoveries": 200} for s in STRATA}
        stats["CHALLENGER"] = {"seedsEnrolled": 100, "seedsPolled": 100, "forwardDiscoveries": 40}
        self.assertEqual(sampling.next_stratum(stats).key, "CHALLENGER")
        self.assertNotEqual(sampling.next_stratum(stats, exclude={"CHALLENGER"}).key, "CHALLENGER")

    def test_outstanding_seeds_count_at_the_observed_yield(self):
        stats = {"seedsEnrolled": 30, "seedsPolled": 10, "forwardDiscoveries": 10}
        expected_yield = (10 + sampling.PRIOR_YIELD * sampling.PRIOR_WEIGHT) / (10 + sampling.PRIOR_WEIGHT)
        self.assertAlmostEqual(sampling.expected_forward_matches(stats), 10 + 20 * expected_yield)
        # A stratum whose seeds found nothing still counts outstanding seeds at the floor yield.
        dry = {"seedsEnrolled": 1005, "seedsPolled": 1000, "forwardDiscoveries": 0}
        self.assertAlmostEqual(sampling.expected_forward_matches(dry), 5 * sampling.YIELD_FLOOR)


class Pages(unittest.TestCase):
    def test_probing_finds_the_last_page_then_samples_uniformly(self):
        last_page = 37
        bound: dict = {"lo": 0, "hi": None}
        rng = random.Random(1)
        probes = 0
        while True:
            page, how = sampling.choose_page(bound, rng)
            if how == "uniform":
                break
            probes += 1
            bound = sampling.update_page_bound(bound, page, 205 if page <= last_page else 0)
        self.assertEqual(bound, {"lo": last_page, "hi": last_page + 1})
        self.assertLess(probes, 15)
        pages = {sampling.choose_page(bound, rng)[0] for _ in range(2000)}
        self.assertEqual(min(pages), 1)
        self.assertLessEqual(max(pages), last_page + 1)

    def test_shrinking_and_growing_populations_move_the_bound(self):
        self.assertEqual(sampling.update_page_bound({"lo": 10, "hi": 11}, 8, 0), {"lo": 7, "hi": 8})
        self.assertEqual(sampling.update_page_bound({"lo": 10, "hi": 11}, 11, 5), {"lo": 11, "hi": None})

    def test_empty_division_keeps_probing_page_one(self):
        self.assertEqual(sampling.choose_page({"lo": 0, "hi": 1}, random.Random(0)), (1, "probe"))

    def test_seed_sampling_skips_inactive_and_missing_puuids(self):
        entries = [{"puuid": "a"}, {"puuid": "b", "inactive": True}, {"puuid": ""}, {}, "bad", {"puuid": "c"}]
        self.assertEqual({e["puuid"] for e in sampling.sample_seeds(entries, 10, random.Random(0))}, {"a", "c"})


class Windows(unittest.TestCase):
    snapshot = 1_765_000_000_123

    def test_forward_window_holds_only_games_created_after_the_snapshot(self):
        window = sampling.forward_window(self.snapshot, 24 * HOUR)
        self.assertEqual(window.regime, FORWARD)
        self.assertFalse(window.contains(self.snapshot))
        self.assertFalse(window.contains(self.snapshot - 60_000))
        self.assertTrue(window.contains(self.snapshot + 1))
        self.assertFalse(window.contains(self.snapshot + 24 * HOUR))
        query = window.ids_query(100)
        self.assertGreaterEqual(query["startTime"] * 1000, self.snapshot)
        self.assertEqual(query["queue"], 420)

    def test_retrospective_window_has_its_own_regime(self):
        window = sampling.retrospective_window(self.snapshot, 24 * HOUR)
        self.assertEqual(window.regime, RETROSPECTIVE)
        self.assertNotEqual(window.regime, FORWARD)
        self.assertTrue(window.contains(self.snapshot - 1))
        self.assertFalse(window.contains(self.snapshot))
        self.assertEqual(Window.from_json(window.to_json()), window)

    def test_match_validation(self):
        match = {"info": {"queueId": 420, "mapId": 11, "participants": [{}] * 10, "gameCreation": 5}}
        timeline = {"info": {"frames": [{}]}}
        self.assertIsNone(sampling.match_rejection(match, timeline))
        self.assertEqual(sampling.match_rejection({"info": {**match["info"], "queueId": 440}}, timeline), "wrong_queue")
        self.assertEqual(sampling.match_rejection(match, {"info": {"frames": []}}), "missing_timeline_frames")
        self.assertEqual(sampling.match_rejection({"info": {**match["info"], "gameCreation": True}}, timeline),
                         "missing_game_creation")

    def test_routing(self):
        self.assertEqual(sampling.routing_for("na1"), "AMERICAS")
        self.assertEqual(sampling.routing_for("EUW1"), "EUROPE")
        with self.assertRaises(ValueError):
            sampling.routing_for("XX9")


def seed(puuid: str, stratum: str = "GOLD_IV") -> dict:
    tier = stratum.split("_")[0]
    return {"puuid": puuid, "stratum": stratum, "tier": tier, "division": "IV", "rankPoll": "p.json.gz",
            "snapshotReceivedAt": "2026-12-08T00:00:00.000Z", "pageSelection": "uniform_page_3"}


class Dedupe(unittest.TestCase):
    def test_merges_seeds_and_skips_archived_and_repeated_ids(self):
        pending: list = []
        forward = Window(FORWARD, 100, 200)
        retro = Window(RETROSPECTIVE, 0, 100)
        new, archived = collector.merge_discoveries(
            ["NA1_1", "NA1_2", "NA1_2", "NA1_old", None], collector.attribution_for(seed("a"), retro),
            {"NA1_old"}, pending, "t")
        self.assertEqual((new, archived), (["NA1_1", "NA1_2"], ["NA1_old"]))
        new, _ = collector.merge_discoveries(["NA1_2", "NA1_3"], collector.attribution_for(seed("b", "IRON_I"), forward),
                                             set(), pending, "t")
        self.assertEqual(new, ["NA1_3"])
        self.assertEqual([item["matchId"] for item in pending], ["NA1_1", "NA1_2", "NA1_3"])
        self.assertEqual(len(pending[1]["attributions"]), 2)
        self.assertEqual(collector.item_regime(pending[1]), FORWARD)
        # The same seed and window reporting the same ID again adds nothing.
        collector.merge_discoveries(["NA1_2"], collector.attribution_for(seed("b", "IRON_I"), forward), set(), pending, "t")
        self.assertEqual(len(pending[1]["attributions"]), 2)

    def test_resolution_prefers_forward_and_drops_windows_that_miss_the_game(self):
        item = {"attributions": [
            collector.attribution_for(seed("a"), Window(RETROSPECTIVE, 0, 100)),
            collector.attribution_for(seed("b"), Window(FORWARD, 50, 200)),
        ]}
        self.assertEqual([a["regime"] for a in collector.resolve_attributions(item, 60)], [FORWARD, RETROSPECTIVE])
        self.assertEqual([a["regime"] for a in collector.resolve_attributions(item, 10)], [RETROSPECTIVE])
        self.assertEqual(collector.resolve_attributions(item, 500), [])

    def test_pending_order_favors_the_least_collected_stratum(self):
        strata = {s.key: collector.empty_stratum_stats() for s in STRATA}
        strata["GOLD_IV"]["archived"][RETROSPECTIVE] = 3
        pending: list = []
        collector.merge_discoveries(["g"], collector.attribution_for(seed("a"), Window(RETROSPECTIVE, 0, 1)), set(), pending, "t")
        collector.merge_discoveries(["i"], collector.attribution_for(seed("b", "IRON_I"), Window(RETROSPECTIVE, 0, 1)),
                                    set(), pending, "t")
        self.assertEqual(collector.next_pending_index(pending, strata, RETROSPECTIVE), 1)
        self.assertIsNone(collector.next_pending_index(pending, strata, FORWARD))


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0
        self.slept: list[float] = []

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds


def scripted(responses: list):
    calls: list[str] = []

    def transport(url, headers):
        calls.append(url)
        assert headers.get("X-Riot-Token") == "k"
        status, extra, body = responses.pop(0)
        return status, extra, json.dumps(body).encode()

    return transport, calls


class Http(unittest.TestCase):
    def test_retry_delay(self):
        self.assertEqual(collector.retry_delay(429, "7", 0), 7.25)
        self.assertEqual(collector.retry_delay(429, None, 1), 4.0)
        self.assertEqual(collector.retry_delay(429, "soon", 0), 2.0)
        self.assertEqual(collector.retry_delay(503, None, 0), 1.5)
        self.assertEqual(collector.retry_delay(0, None, 10), 60.0)
        self.assertIsNone(collector.retry_delay(400, None, 0))
        for absurd in ("inf", "nan", "-1"):
            self.assertEqual(collector.retry_delay(429, absurd, 0), 2.0)
        self.assertEqual(collector.retry_delay(429, "999999999", 0), collector.MAX_RETRY_AFTER_SEC + 0.25)

    def test_restored_waits_are_finite_and_capped(self):
        clock = FakeClock()
        with patch("time.time", clock):
            client = collector.RiotClient("k", scripted([])[0], clock, clock.sleep)
            now, cap = clock(), collector.MAX_RETRY_AFTER_SEC
            state = {"retryAfterByHost": {"null": None, "inf": float("inf"), "nan": float("nan"), "text": "soon",
                                          "past": now - 1, "soon": now + 300, "far": now + 10 * cap, "huge": 10**400}}
            client.restore_retry_after(state)
        waits = {"soon": now + 300, "far": now + cap, "huge": now + cap}
        self.assertEqual(client.blocked_until, waits)
        self.assertEqual(state["retryAfterByHost"], waits)
        self.assertIs(client.retry_after, state["retryAfterByHost"])

    def test_limiter_wait(self):
        limits = ((2, 1.0), (3, 10.0))
        self.assertEqual(collector.limiter_wait([], 5.0, limits), 0.0)
        self.assertAlmostEqual(collector.limiter_wait([4.5, 4.9], 5.0, limits), 0.5)
        self.assertAlmostEqual(collector.limiter_wait([1.0, 3.0, 4.5], 5.0, limits), 6.0)

    def test_429_waits_for_retry_after_then_succeeds(self):
        clock = FakeClock()
        transport, calls = scripted([(429, {"retry-after": "3"}, {}), (200, {}, ["NA1_1"])])
        client = collector.RiotClient("k", transport, clock, clock.sleep, limits=((100, 1.0),))
        body, _ = client.get("https://americas.api.riotgames.com/x")
        self.assertEqual(body, ["NA1_1"])
        self.assertEqual(len(calls), 2)
        self.assertGreaterEqual(sum(clock.slept), 3.25)
        self.assertEqual(client.rate_limited["americas.api.riotgames.com"], 1)
        self.assertEqual(client.requests["americas.api.riotgames.com"], 2)

    def test_rate_limit_spaces_requests_per_host(self):
        clock = FakeClock()
        transport, _ = scripted([(200, {}, {})] * 4)
        client = collector.RiotClient("k", transport, clock, clock.sleep, limits=((2, 10.0),))
        client.get("https://na1.api.riotgames.com/a")
        client.get("https://na1.api.riotgames.com/a")
        client.get("https://americas.api.riotgames.com/a")
        self.assertEqual(clock.slept, [])
        client.get("https://na1.api.riotgames.com/a")
        self.assertAlmostEqual(sum(clock.slept), 10.0)

    def test_collectors_on_one_routing_value_share_its_pace(self):
        clock = FakeClock()
        with tempfile.TemporaryDirectory() as tmp:
            shared = {"americas.api.riotgames.com": pathlib.Path(tmp) / "pace.json"}
            na1, br1 = (collector.RiotClient("k", scripted([(200, {}, {})] * 3)[0], clock, clock.sleep,
                                             limits=((2, 10.0),), shared=shared) for _ in range(2))
            na1.get("https://americas.api.riotgames.com/a")
            br1.get("https://br1.api.riotgames.com/a")
            br1.get("https://americas.api.riotgames.com/a")
            self.assertEqual(clock.slept, [])
            na1.get("https://americas.api.riotgames.com/a")
            self.assertAlmostEqual(sum(clock.slept), 10.0)

    def test_a_429_blocks_every_collector_on_the_shared_host(self):
        class Waited(Exception):
            pass

        def stop(_seconds):
            raise Waited()

        clock = FakeClock()
        url = "https://europe.api.riotgames.com/x"
        with tempfile.TemporaryDirectory() as tmp:
            shared = {"europe.api.riotgames.com": pathlib.Path(tmp) / "pace.json"}
            euw1 = collector.RiotClient("k", scripted([(429, {"retry-after": "5"}, {})])[0], clock, stop,
                                        limits=((100, 1.0),), shared=shared)
            eun1 = collector.RiotClient("k", scripted([(200, {}, {})])[0], clock, clock.sleep,
                                        limits=((100, 1.0),), shared=shared)
            with self.assertRaises(Waited):  # euw1 gets the 429, then waits for the shared block
                euw1.get(url)
            self.assertEqual(euw1.blocked_until, {})
            eun1.get(url)
            self.assertAlmostEqual(sum(clock.slept), 5.25)

    def test_401_raises_key_expired_without_retry(self):
        transport, calls = scripted([(401, {}, {})])
        client = collector.RiotClient("k", transport, FakeClock(), lambda s: None)
        with self.assertRaisesRegex(collector.KeyExpiredError, "na1.api.riotgames.com/x"):
            client.get("https://na1.api.riotgames.com/x")
        self.assertEqual(len(calls), 1)

    def test_401_during_new_key_rollout_is_retried(self):
        clock = FakeClock()
        transport, calls = scripted([(200, {}, {}), (401, {}, {}), (401, {}, {}), (200, {}, {"ok": 1})])
        client = collector.RiotClient("k", transport, clock, clock.sleep, key_grace=300)
        client.get("https://europe.api.riotgames.com/x")  # one accepted request does not end the rollout
        self.assertEqual(client.get("https://europe.api.riotgames.com/y")[0], {"ok": 1})
        self.assertEqual(len(calls), 4)
        self.assertAlmostEqual(sum(clock.slept), 45, delta=1)

    def test_401_that_outlasts_the_rollout_raises_key_expired(self):
        clock = FakeClock()
        transport, calls = scripted([(401, {}, {})] * collector.MAX_RETRIES)
        client = collector.RiotClient("k", transport, clock, clock.sleep, key_grace=300)
        with self.assertRaises(collector.KeyExpiredError):
            client.get("https://europe.api.riotgames.com/x")
        self.assertGreaterEqual(sum(clock.slept), 300)
        clock.sleep(1)
        transport, calls = scripted([(401, {}, {})])
        client.transport = transport
        with self.assertRaises(collector.KeyExpiredError):  # after the grace period, expiry pauses at once
            client.get("https://europe.api.riotgames.com/x")
        self.assertEqual(len(calls), 1)

    def test_stop_signal_interrupts_the_rollout_wait(self):
        clock = FakeClock()
        def stop(seconds):
            clock.sleep(seconds)
            collector.STOP_REQUESTED = True
        client = collector.RiotClient("k", scripted([(401, {}, {})])[0], clock, stop, key_grace=300)
        self.addCleanup(setattr, collector, "STOP_REQUESTED", False)
        with self.assertRaises(KeyboardInterrupt):
            client.get("https://europe.api.riotgames.com/x")
        self.assertLessEqual(sum(clock.slept), 1)

    def test_single_403_skips_the_request_and_names_it(self):
        transport, calls = scripted([(403, {}, {"status": {"message": "Forbidden"}}), (200, {}, {"ok": 1})])
        client = collector.RiotClient("k", transport, FakeClock(), lambda s: None)
        with self.assertRaisesRegex(collector.RiotHTTPError, "HTTP 403 for na1.api.riotgames.com/x: .*Forbidden"):
            client.get("https://na1.api.riotgames.com/x")
        self.assertEqual(client.get("https://na1.api.riotgames.com/y")[0], {"ok": 1})
        self.assertEqual(len(calls), 2)

    def test_consecutive_403s_raise_key_expired(self):
        limit = collector.FORBIDDEN_STREAK_LIMIT
        transport, calls = scripted([(403, {}, {})] * limit)
        client = collector.RiotClient("k", transport, FakeClock(), lambda s: None)
        for index in range(limit - 1):
            with self.assertRaises(collector.RiotHTTPError):
                client.get(f"https://na1.api.riotgames.com/x{index}")
        with self.assertRaisesRegex(collector.KeyExpiredError, f"403 for {limit} resources in a row"):
            client.get("https://na1.api.riotgames.com/last")
        self.assertEqual(len(calls), limit)

    def test_repeated_403s_on_one_resource_never_raise_key_expired(self):
        attempts = collector.FORBIDDEN_STREAK_LIMIT + 2
        transport, calls = scripted([(403, {}, {})] * attempts)
        client = collector.RiotClient("k", transport, FakeClock(), lambda s: None)
        for start in range(attempts):
            with self.assertRaises(collector.RiotHTTPError) as raised:
                client.get(f"https://americas.api.riotgames.com/ids?start={start}")
            self.assertNotIsInstance(raised.exception, collector.KeyExpiredError)
        self.assertEqual(len(calls), attempts)

    def test_404_returns_none_and_400_raises(self):
        transport, _ = scripted([(404, {}, {}), (400, {}, {})])
        client = collector.RiotClient("k", transport, FakeClock(), lambda s: None)
        self.assertIsNone(client.get("https://na1.api.riotgames.com/x"))
        with self.assertRaises(collector.RiotHTTPError):
            client.get("https://na1.api.riotgames.com/x?api_key=secret")

    def test_key_expiry_alerts_once_per_key(self):
        sent = []
        config = make_config(pathlib.Path("/nonexistent"))
        state = {"lastKeyExpiredAlertKeyHash": None}
        alert = lambda *args: sent.append(args) or True  # noqa: E731
        for _ in range(2):
            collector.pause_for_key_expiry(config, state, collector.KeyExpiredError("HTTP 401"), "abc", alert)
        self.assertEqual(len(sent), 1)
        self.assertEqual(state["status"], "paused_key_expired")
        collector.pause_for_key_expiry(config, state, collector.KeyExpiredError("HTTP 401"), "def", alert)
        self.assertEqual(len(sent), 2)

    def test_only_the_first_collector_on_a_shared_key_alerts(self):
        sent = []
        with tempfile.TemporaryDirectory() as tmp:
            configs = [make_config(pathlib.Path("/x"), platform=p, shared_dir=pathlib.Path(tmp)) for p in ("NA1", "KR")]
            failing = lambda *args: sent.append(args) and False  # noqa: E731
            collector.pause_for_key_expiry(configs[0], {}, collector.KeyExpiredError("HTTP 401"), "abc", failing)
            alert = lambda *args: sent.append(args) or True  # noqa: E731
            states = [{}, {}]
            for config, state in zip(configs, states):
                collector.pause_for_key_expiry(config, state, collector.KeyExpiredError("HTTP 401"), "abc", alert)
        self.assertEqual(len(sent), 2)  # the failed alert, then one retry by the next collector
        self.assertEqual([s["lastKeyExpiredAlertKeyHash"] for s in states], ["abc", "abc"])
        self.assertIn("lastKeyExpiredAlertAt", states[0])
        self.assertNotIn("lastKeyExpiredAlertAt", states[1])

    def test_discord_alert_names_the_template_unit(self):
        payload = collector.build_discord_alert("key_expired", make_config(pathlib.Path("/x")), {}, "detail", "123")
        self.assertIn("rift-delta-collect@na1.service", payload["embeds"][0]["fields"][-1]["value"])
        shared = make_config(pathlib.Path("/x"), shared_dir=pathlib.Path("/run/x"))
        payload = collector.build_discord_alert("key_expired", shared, {}, "detail", "123")
        self.assertIn("rift-delta-collect.target", payload["embeds"][0]["fields"][-1]["value"])

    def test_discord_alert_keeps_the_existing_payload_shape(self):
        payload = collector.build_discord_alert("key_expired", make_config(pathlib.Path("/x")), {}, "detail", "123")
        self.assertTrue(payload["content"].startswith("<@123>"))
        self.assertEqual(payload["allowed_mentions"], {"parse": [], "users": ["123"]})
        self.assertEqual({f["name"] for f in payload["embeds"][0]["fields"]} >= {"Platform", "Next Step"}, True)


class Archives(unittest.TestCase):
    def test_match_envelope_is_byte_identical_on_retry(self):
        first = collector.match_archive_bytes({"a": 1}, {"b": 2})
        self.assertEqual(first, collector.match_archive_bytes({"a": 1}, {"b": 2}))
        self.assertEqual(json.loads(gzip.decompress(first)),
                         {"schemaVersion": "riot-match-timeline-v1", "match": {"a": 1}, "timeline": {"b": 2}})


def make_config(root: pathlib.Path, **changes) -> collector.Config:
    base = dict(
        platform="NA1", routing="AMERICAS", out_root=root, env_file=None, max_matches=0, max_requests=0,
        max_disk_bytes=1 << 30, offload_host="", offload_path="", offload_every_matches=100,
        forward_window_ms=24 * HOUR, forward_checks_ms=(0,), retro_window_ms=24 * HOUR, retro_per_seed=5,
        retro_queue_target=1000, seeds_per_page=1, max_active_seeds=1, apex_refresh_ms=3 * HOUR,
        sync_static=False, discord_config=pathlib.Path("/nonexistent"),
    )
    base.update(changes)
    return collector.Config(**base)


class CollectorPerformance(unittest.TestCase):
    def test_dynamic_limits_are_per_host_and_honor_counts_and_caps(self):
        clock = FakeClock()
        headers = {"x-app-rate-limit": "500:10,30000:600", "x-app-rate-limit-count": "450:10,555:600"}
        client = collector.RiotClient("k", lambda *_: (200, headers, b"{}"), clock, clock.sleep)
        client.get("https://a/test")
        self.assertEqual(client.host_limits["a"], ((450, 10.5), (27000, 602.0)))
        self.assertEqual(client.blocked_until["a"], clock.now + 10.5)
        client._observe("a", {"x-app-rate-limit": "1:1,broken"})
        self.assertEqual(client.host_limits["a"][0], (450, 10.5))
        self.assertNotIn("b", client.host_limits)
        capped = collector.RiotClient("k", limits=((2, 1.0),))
        capped._observe("b", headers)
        self.assertIn((2, 1.0), capped.host_limits["b"])

    def test_shared_clients_preserve_long_advertised_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            clock = FakeClock()
            shared = {"a": pathlib.Path(tmp) / "pace.json"}
            first = collector.RiotClient("k", scripted([(200, {"x-app-rate-limit": "2:600"}, {})])[0],
                                         clock, clock.sleep, shared=shared)
            second = collector.RiotClient("k", scripted([(200, {}, {})])[0], clock, clock.sleep, shared=shared)
            first.get("https://a/test")
            clock.now += 600
            second.get("https://a/test")
            self.assertEqual(sum(clock.slept), 2)

    def test_offload_uses_one_control_socket_and_a_fixed_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp), offload_host="test", offload_path="/test")
            archive = collector.Archive(config)
            first = archive.matches / "first.json.gz"
            first.write_bytes(b"fixture")
            archive.transfer_files = [first]
            (archive.matches / "later.json.gz").write_bytes(b"after")
            commands = []

            def record(command, **kwargs):
                commands.append(command)
                for arg in command:
                    if arg.startswith("--files-from="):
                        self.assertEqual(pathlib.Path(arg.split("=", 1)[1]).read_bytes(), b"first.json.gz\0")

            with patch("collector.subprocess.run", side_effect=record):
                self.assertTrue(collector.offload_to_host(config, archive, collector.new_state(config)))
            control = next(arg for arg in commands[0] if arg.startswith("ControlPath="))
            self.assertTrue(any("--remove-source-files" in command for command in commands))
            for command in commands[1:]:
                self.assertIn(control, command[command.index("-e") + 1])

    def test_reuses_connection_and_reconnects_once(self):
        with patch("collector.http.client.HTTPSConnection") as constructor:
            from unittest.mock import MagicMock
            first, second = MagicMock(), MagicMock()
            constructor.side_effect = [first, second]
            first.getresponse.side_effect = collector.http.client.RemoteDisconnected()
            response = second.getresponse.return_value.__enter__.return_value
            response.status, response.headers, response.read.return_value = 200, {"Foo": "bar"}, b"ok"
            transport = collector.PooledTransport()
            for _ in range(2):
                self.assertEqual(transport("https://host/path?a=b", {}), (200, {"foo": "bar"}, b"ok"))
            first.close.assert_called_once()
            self.assertEqual(constructor.call_count, 2)
            self.assertEqual(second.request.call_count, 2)

    def test_incremental_migration_and_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp))
            archive = collector.Archive(config)
            original = collector.new_state(config)
            original.update(seeds=[{"puuid": "a", "checksAtMs": [1]}],
                            pending=[{"matchId": k} for k in ("z", "a", "c")],
                            historyBackfilledPuuids={"a": 22},
                            lobbyRanks={"waiting": [["a", [{"matchId": "z"}]]], "stats": {}})
            collector.snapshot(archive, original)
            state = collector.load_state(archive, config)
            self.assertEqual(state, original)
            with collector.contextlib.closing(collector.sqlite3.connect(archive.store.path)) as db:
                self.assertEqual(db.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            state["seeds"][0]["checksAtMs"].append(2)
            state["pending"].pop(1)
            state["historyBackfilledPuuids"].clear()
            state["lobbyRanks"]["waiting"][0][1].append({"matchId": "c"})
            with patch("collector.json.dumps", wraps=json.dumps) as dumps:
                archive.store.write(state)
                self.assertEqual(dumps.call_count, 2)
            self.assertEqual(collector.load_state(collector.Archive(config), config), state)
            self.assertEqual(json.loads(archive.state_path.read_text()), original)

    def test_background_offload_merges_only_worker_counters(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp), offload_host="test", offload_path="/test")
            archive = collector.Archive(config)
            state = collector.new_state(config)
            run = collector.Collector(config, collector.RiotClient("k"), archive, state, random.Random())
            gate = collector.threading.Event()

            def transfer(config, other, result):
                gate.wait(5)
                result["offloadedFilesTotal"] += 1
                other.local_bytes = -1
                return True

            with patch("collector.offload_to_host", side_effect=transfer) as send:
                run.since_offload = 1
                run.schedule_offload()
                run.since_offload += 1
                run.schedule_offload()
                state["matchesArchived"] = 2
                gate.set()
                run.finish_offload()
                send.assert_called_once()
            self.assertEqual((state["matchesArchived"], state["offloadedFilesTotal"], run.since_offload), (2, 1, 1))
            self.assertGreater(archive.local_bytes, 0)

    def test_deterministic_fast_compression(self):
        with patch("collector.gzip.compress", wraps=gzip.compress) as compress:
            collector.match_archive_bytes({}, {})
            collector.rank_poll_archive_bytes("NA1", FORWARD, {})
            for call in compress.call_args_list:
                self.assertEqual(call.kwargs, {"compresslevel": 3, "mtime": 0})


class FakeRiot:
    """Answers league, ids and match requests. Game times are relative to the league snapshot."""

    def __init__(self, games: dict[str, int]) -> None:
        self.games = games
        self.snapshot_ms: int | None = None
        self.calls: list[str] = []

    def __call__(self, url, headers):
        self.calls.append(url)
        parsed = urllib.parse.urlsplit(url)
        query = dict(urllib.parse.parse_qsl(parsed.query))
        path = parsed.path
        if "/league/v4/" in path:
            self.snapshot_ms = int(time.time() * 1000)
            entries = [{"puuid": "p1", "rank": "I", "leaguePoints": 10, "wins": 1, "losses": 1,
                        "queueType": "RANKED_SOLO_5x5", "tier": "IRON"}]
            body = {"queue": "RANKED_SOLO_5x5", "tier": "MASTER", "entries": entries} if "leagues" in path else entries
            return 200, {}, json.dumps(body).encode()
        if path.endswith("/ids"):
            start, end = int(query["startTime"]) * 1000, int(query["endTime"]) * 1000
            ids = [m for m, offset in self.games.items() if start <= self.snapshot_ms + offset < end]
            return 200, {}, json.dumps(ids[: int(query["count"])]).encode()
        match_id = path.split("/")[5]
        created = self.snapshot_ms + self.games[match_id]
        if path.endswith("/timeline"):
            return 200, {}, json.dumps({"info": {"frames": [{}]}}).encode()
        info = {"queueId": 420, "mapId": 11, "participants": [{"puuid": f"p{i}"} for i in range(1, 11)], "gameCreation": created}
        return 200, {}, json.dumps({"metadata": {"matchId": match_id}, "info": info}).encode()


class CollectorFlow(unittest.TestCase):
    def test_persistent_failures_yield_to_healthy_work(self):
        for history in (False, True):
            with self.subTest(history=history), tempfile.TemporaryDirectory() as tmp:
                clock = FakeClock()
                config = make_config(pathlib.Path(tmp), max_active_seeds=0, history_backfill_per_player=1)
                archive = collector.Archive(config)
                self.addCleanup(archive.store.close)
                state = collector.new_state(config)
                riot = FakeRiot({"NA1_0": 1000, "NA1_1": 1000, "NA1_2": 1000})
                riot.snapshot_ms = 0
                if history:
                    state["historyBackfillPlayers"] = [dict(seed(str(i)), anchorMs=2000) for i in range(3)]
                else:
                    collector.merge_discoveries(list(riot.games), collector.attribution_for(seed("p"), Window(FORWARD, 0, HOUR)),
                                                set(), state["pending"], "original")

                def transport(url, headers):
                    if history:
                        return (200, {}, b"[]") if "/2/ids?" in url else (503, {}, b"")
                    if url.endswith("/timeline") and "NA1_2" not in url:
                        return 503, {}, b""
                    return riot(url, headers)

                client = collector.RiotClient("offline", transport, clock, clock.sleep, limits=((1000, 1.0),))
                run = collector.Collector(config, client, archive, state, random.Random(0))
                with patch("time.time", clock):
                    for _ in range(3):
                        try:
                            run.step()
                        except collector.RiotHTTPError as err:
                            self.assertEqual(err.status, 503)
                if history:
                    self.assertIn("2", state.get("historyBackfilledPuuids", {}))
                else:
                    self.assertIn("NA1_2", run.known)

    def test_retry_after_survives_restart_for_another_game_on_same_host(self):
        clock = FakeClock()
        with tempfile.TemporaryDirectory() as tmp, patch("time.time", clock):
            config = make_config(pathlib.Path(tmp), max_active_seeds=0)
            archive = collector.Archive(config)
            state = collector.new_state(config)
            ids = ["NA1_1", "NA1_2"]
            collector.merge_discoveries(ids, collector.attribution_for(seed("p"), Window(FORWARD, 0, HOUR)),
                                        set(), state["pending"], "original")
            transport, _ = scripted([(429, {"retry-after": "300"}, {})] * collector.MAX_RETRIES)
            client = collector.RiotClient("k", transport, clock, clock.sleep)
            run = collector.Collector(config, client, archive, state, random.Random(0))
            with self.assertRaises(collector.RiotHTTPError):
                run.step()
            deadline = clock() + 300.25
            run.save(force=True)
            archive.store.close()
            clock.sleep(61)
            archive = collector.Archive(config)
            self.addCleanup(archive.store.close)
            attempts = []

            def success(url, headers):
                attempts.append(clock())
                return 404, {}, b""

            fresh = collector.RiotClient("k", success, clock, clock.sleep)
            resumed = collector.Collector(config, fresh, archive, archive.store.read(), random.Random(0))
            other = next(i for i, item in enumerate(resumed.state["pending"]) if item["matchId"] == ids[1])
            resumed.fetch_pending(other)
            self.assertEqual(attempts, [deadline])

    def test_games_that_keep_failing_do_not_stop_new_players(self):
        clock = FakeClock()
        pending = []
        ids = [f"NA1_{i}" for i in range(400)]
        source = collector.attribution_for(seed("p"), Window(RETROSPECTIVE, 0, HOUR))
        collector.merge_discoveries(ids, source, set(), pending, "original")
        with patch("time.time", clock), tempfile.TemporaryDirectory() as tmp:
            archive = collector.Archive(config := make_config(pathlib.Path(tmp)))
            self.addCleanup(archive.store.close)
            strata = collector.Collector(config, collector.RiotClient("k"), archive, collector.new_state(config),
                                         random.Random(0)).strata_stats()

            def load(count, waiting):
                items = [dict(item) for item in pending[:count]]
                for item in items[:waiting]:
                    item["retryAtMs"] = int(clock() * 1000) + HOUR
                return collector.scan_pending(items, strata)[1][RETROSPECTIVE]

            self.assertEqual(load(40, 0), 40)
            self.assertEqual(load(40, 40), 4)
            # An outage can still not queue without end.
            self.assertEqual(load(400, 400), 40)

    def test_transient_failure_survives_restart(self):
        for history in (False, True):
            with self.subTest(history=history), tempfile.TemporaryDirectory() as tmp:
                config = make_config(pathlib.Path(tmp), retro_per_seed=0,
                                     history_backfill_per_player=5,
                                     history_backfill_players_per_match=int(history))
                riot = FakeRiot({"NA1_1": HOUR, "NA1_2": -HOUR})
                client = collector.RiotClient("offline", riot, sleep=lambda _: None, limits=((1000, 1.0),))
                archive = collector.Archive(config)
                run = collector.Collector(config, client, archive, collector.new_state(config), random.Random(0))
                run.enroll()
                config = run.config = collector.dataclasses.replace(config, max_active_seeds=0)
                run.check_seed(0)
                if history:
                    run.fetch_pending(0)

                def outage(url, headers):
                    if url.endswith("/timeline") or "/ids?" in url:
                        return 503, {}, b""
                    return riot(url, headers)

                with patch.object(client, "transport", outage), self.assertRaises(collector.RiotHTTPError):
                    run.step()
                run.save(force=True)
                archive.store.close()
                archive = collector.Archive(config)
                self.addCleanup(archive.store.close)
                state = archive.store.read()
                run = collector.Collector(config, client, archive, state, random.Random(0))
                self.assertFalse(state.get("historyBackfilledPuuids"))
                self.assertFalse(run.step())
                with patch("time.time", return_value=time.time() + 3600):
                    self.assertTrue(run.step())
                    if history:
                        self.assertTrue(state["historyBackfilledPuuids"])
                        self.assertTrue(run.step())
                    self.assertFalse(run.step())
                rows = [json.loads(line)["matchId"] for p in archive.samples.glob("*.jsonl")
                        for line in p.read_text().splitlines() if json.loads(line)["kind"] == "archive"]
                self.assertCountEqual(rows, ["NA1_1", "NA1_2"] if history else ["NA1_1"])

    def test_startup_replaces_the_old_snapshot_soon_after_boot(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {"COLLECT_OUT_ROOT": tmp}):
            config = collector.load_config(collector.parse_args(["--platform", "NA1"]))
            archive = collector.Archive(config)
            self.addCleanup(archive.store.close)
            archive.state_path.write_text('{"status": "stopped_signal"}')
            state = collector.new_state(config)
            state["status"] = "running"
            run = collector.Collector(config, collector.RiotClient("k"), archive, state, random.Random(0))
            with patch.object(collector.time, "monotonic", return_value=13.0):
                run.save(force=True)
            self.assertEqual(json.loads(archive.state_path.read_text())["status"], "running")

    def test_initial_retro_forbidden_still_schedules_forward_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp))
            state = collector.new_state(config)
            client = collector.RiotClient("offline", FakeRiot({}), limits=((1000, 1.0),))
            run = collector.Collector(config, client, collector.Archive(config), state, random.Random(0))
            with patch.object(run, "poll_seed", side_effect=collector.RiotHTTPError(403, "https://example.test/ids")):
                with self.assertRaises(collector.RiotHTTPError):
                    run.enroll()
            self.assertEqual(len(state["seeds"]), 1)
            seed = state["seeds"][0]
            self.assertIn(seed["puuid"], run.active)
            self.assertEqual(run.due_seed_index(seed["checksAtMs"][0]), 0)
            with patch.object(run, "poll_seed", return_value=0):
                run.check_seed(0)
            self.assertFalse(run.active)
            self.assertFalse(run.seed_due)


    def test_schedule_preserves_ties_and_retries_after_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp))
            state = collector.new_state(config)
            window = sampling.forward_window(0, HOUR).to_json()
            state["seeds"] = [dict(seed(name), forward=window, forwardFound=0, checksAtMs=checks)
                              for name, checks in [("a", [20]), ("b", [10, 20]), ("c", [10])]]
            archive = collector.Archive(config)
            run = collector.Collector(config, collector.RiotClient("offline"), archive, state, random.Random(0))
            self.assertIsNone(run.due_seed_index(9))
            with patch.object(run, "poll_seed", side_effect=RuntimeError("retry")):
                with self.assertRaises(RuntimeError):
                    run.check_seed(run.due_seed_index(10))
            with patch.object(run, "poll_seed", return_value=0):
                self.assertEqual(run.due_seed_index(10), 1)
                run.check_seed(1)
                self.assertEqual(run.due_seed_index(10), 2)
                run.check_seed(2)
            run.save(force=True)
            restored = collector.load_state(collector.Archive(config), config)
            run = collector.Collector(config, run.client, archive, restored, random.Random(0))
            with patch.object(run, "poll_seed", return_value=0):
                for name in ("a", "b"):
                    self.assertEqual(run.due_seed_index(20), 0)
                    self.assertEqual(restored["seeds"][0]["puuid"], name)
                    run.check_seed(0)
                    self.assertNotIn(name, run.active)
            self.assertIsNone(run.due_seed_index(20))

    def test_snapshot_batches_preserve_json_and_failed_write_keeps_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "state.json"
            state = {"seeds": [{"puuid": str(i)} for i in range(1025)], "pending": [], "other": {"a": "é"}}
            collector.write_snapshot(path, state)
            expected = json.dumps(state, separators=(",", ":")) + "\n"
            self.assertEqual(path.read_text(), expected)
            with self.assertRaises(TypeError):
                collector.write_snapshot(path, {**state, "invalid": object()})
            self.assertEqual(path.read_text(), expected)


    def test_default_archive_recovers_original_sample_once(self):
        for stop in ("rename", "seen", "partial", "sample"):
            with self.subTest(stop=stop), tempfile.TemporaryDirectory() as tmp:
                config = make_config(pathlib.Path(tmp), max_active_seeds=0)
                riot = FakeRiot({"NA1_1": HOUR})
                riot.snapshot_ms = 0
                state = collector.new_state(config)
                archive = collector.Archive(config)
                client = collector.RiotClient("offline", riot)
                run = collector.Collector(config, client, archive, state, random.Random(0))
                for i in (1, 2):
                    attribution = collector.attribution_for(seed(str(i)), Window(FORWARD, i, 2 * HOUR))
                    collector.merge_discoveries(["NA1_1"], attribution, set(), state["pending"], "original")
                original = state["pending"][0]["attributions"]
                append = archive.append_sample

                def interrupt(sample):
                    if stop == "sample":
                        append(sample)
                    if stop == "partial":
                        archive.sample_path(sample).write_bytes(collector.refresh.sample_line(sample)[:30])
                    raise OSError("interrupted")

                def rename(mid, data, offload):
                    collector.atomic_write_bytes(archive.matches / f"{mid}.json.gz", data)
                    raise OSError("interrupted")

                fault = (patch.object(archive, "write_match", rename) if stop == "rename"
                         else patch.object(archive, "append_sample", interrupt))
                with fault, self.assertRaisesRegex(OSError, "interrupted"):
                    run.fetch_pending(0)
                for _ in range(2):
                    run.save(force=True)
                    archive.store.close()
                    archive = collector.Archive(config)
                    run = collector.Collector(config, client, archive, archive.store.read(), random.Random(0))
                    while run.step():
                        pass
                self.addCleanup(archive.store.close)
                rows = [json.loads(line) for p in archive.samples.glob("*.jsonl") for line in p.read_text().splitlines()]
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["alsoDiscoveredBy"], original[1:])
                self.assertEqual({k: rows[0][k] for k in original[0]}, original[0])
                self.assertEqual(archive.seen_path.read_text().splitlines(), ["NA1_1"])
                self.assertEqual(len(riot.calls), 2)

    def test_seed_snapshot_precedes_forward_matches_and_samples_are_labelled(self):
        games = {"NA1_before": -2 * HOUR, "NA1_after": 2_000}
        riot = FakeRiot(games)
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            # One seed and a queue target of one, so step() drains the queue instead of enrolling again.
            config = make_config(root, retro_queue_target=0)
            archive = collector.Archive(config)
            state = collector.new_state(config)
            client = collector.RiotClient("k", riot, limits=((1000, 1.0),))
            run = collector.Collector(config, client, archive, state, random.Random(0))
            run.enroll()
            polls = list((root / "rank-polls").glob("*.json.gz"))
            self.assertEqual(len(polls), 1)
            poll = json.loads(gzip.decompress(polls[0].read_bytes()))
            self.assertEqual(poll["schemaVersion"], "riot-rank-poll-v1")
            snapshot_ms = collector.iso_ms(poll["pages"][0]["receivedAt"])
            riot.snapshot_ms = snapshot_ms
            stratum = state["seeds"][0]["stratum"]
            for _ in range(10):
                if not (state["seeds"] or state["pending"]):
                    break
                self.assertTrue(run.step())
            self.assertEqual((state["seeds"], state["pending"]), ([], []))
            rows = [json.loads(line) for p in (root / "samples").glob("*.jsonl") for line in p.read_text().splitlines()]
            by_match = {row["matchId"]: row for row in rows if row["kind"] == "archive"}
            self.assertEqual(by_match["NA1_before"]["regime"], RETROSPECTIVE)
            self.assertEqual(by_match["NA1_after"]["regime"], FORWARD)
            self.assertGreater(by_match["NA1_after"]["gameCreation"], snapshot_ms)
            self.assertEqual(by_match["NA1_after"]["rankPoll"], polls[0].name)
            self.assertEqual({row["stratum"] for row in by_match.values()}, {stratum})
            self.assertEqual(state["strata"][stratum]["seedsPolled"], 1)
            self.assertEqual(sorted(p.name for p in (root / "matches").iterdir()),
                             ["NA1_after.json.gz", "NA1_before.json.gz"])
            self.assertEqual((root / "seen_matches.txt").read_text().split(), ["NA1_after", "NA1_before"])  # forward first
            # A second seed finding the same games fetches nothing new.
            fetched = sum("/matches/NA1_" in url for url in riot.calls)
            collector.merge_discoveries(list(games), collector.attribution_for(seed("z"), Window(FORWARD, 0, 1)),
                                        run.known, state["pending"], "t")
            self.assertEqual(state["pending"], [])
            self.assertEqual(fetched, 4)

    def test_due_checks_and_forward_downloads_take_turns(self):
        riot = FakeRiot({"NA1_one": 2000, "NA1_two": 3000})
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp), forward_checks_ms=(HOUR, 4 * HOUR, 25 * HOUR), retro_per_seed=0)
            state = collector.new_state(config)
            client = collector.RiotClient("k", riot, limits=((1000, 1.0),))
            archive = collector.Archive(config)
            run = collector.Collector(config, client, archive, state, random.Random(0))
            run.enroll()
            with patch("time.time", return_value=time.time() + 26 * 3600):
                run.step()
                self.assertEqual(len(state["pending"]), 2)
                run.step()
                self.assertEqual(state["matchesArchived"], 1)
                run.step()
            self.assertEqual(len(state["seeds"][0]["checksAtMs"]), 1)
            self.assertEqual(state["matchesArchived"], 1)
            self.assertEqual(state["rediscoveries"], 1)
            rows = [json.loads(line) for path in archive.samples.glob("*.jsonl") for line in path.read_text().splitlines()]
            self.assertEqual(collector.summarize(archive, state)["lastArchivedAt"], rows[0]["archivedAt"])

    def test_a_403_on_a_due_seed_drops_that_check(self):
        riot = FakeRiot({})
        forbid: list[bool] = []

        def transport(url, headers):
            if forbid and urllib.parse.urlsplit(url).path.endswith("/ids"):
                return 403, {}, b"<html>blocked</html>"
            return riot(url, headers)

        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp))
            state = collector.new_state(config)
            client = collector.RiotClient("k", transport, limits=((1000, 1.0),))
            run = collector.Collector(config, client, collector.Archive(config), state, random.Random(0))
            run.enroll()
            stratum = state["seeds"][0]["stratum"]
            forbid.append(True)
            with self.assertRaisesRegex(collector.RiotHTTPError, "HTTP 403"):
                run.check_seed(0)
            self.assertEqual(state["seeds"], [])
            self.assertEqual(state["strata"][stratum]["seedsPolled"], 1)

    def test_a_403_on_one_ladder_lets_the_other_ranks_enroll(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp), retro_per_seed=0, max_active_seeds=100)
            riot = FakeRiot({})
            ladders: list[str] = []
            master_open = False

            def transport(url, headers):
                if "/lol/league/" in url:
                    ladders.append(url)
                if "/masterleagues/" in url and not master_open:
                    return 403, {}, b""
                return riot(url, headers)

            client = collector.RiotClient("offline", transport, sleep=lambda _: None, limits=((1000, 1.0),))
            archive = collector.Archive(config)
            self.addCleanup(archive.store.close)
            run = collector.Collector(config, client, archive, collector.new_state(config), random.Random(0))
            with patch("time.monotonic", return_value=1000.0) as clock:
                with self.assertRaisesRegex(collector.RiotHTTPError, "HTTP 403"):
                    run.enroll()
                self.assertTrue(run.enroll())
                self.assertEqual(len(ladders), 2)
                self.assertNotIn("/masterleagues/", ladders[1])
                self.assertTrue(run.state["seeds"])

                master_open = True
                clock.return_value = 1000.0 + 601
                run.enroll()
                self.assertIn("/masterleagues/", ladders[2])

    def test_limit_applies_to_timeline_retry_and_reconnect(self):
        for mode in ("timeline", "retry", "reconnect"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                config = make_config(pathlib.Path(tmp), max_requests=1)
                riot = FakeRiot({"NA1_1": HOUR})
                riot.snapshot_ms = 0
                state = collector.new_state(config)
                collector.merge_discoveries(["NA1_1"], collector.attribution_for(seed("p"), Window(FORWARD, 0, 2 * HOUR)),
                                            set(), state["pending"], "original")
                client = collector.RiotClient("offline", riot, sleep=lambda _: None, limits=((1000, 1.0),))
                if mode == "retry":
                    client.transport = lambda *_: (503, {}, b"")
                if mode == "reconnect":
                    client.transport = collector.PooledTransport()
                archive = collector.Archive(config)
                self.addCleanup(archive.store.close)
                run = collector.Collector(config, client, archive, state, random.Random(0))
                with patch("collector.http.client.HTTPSConnection") as constructor:
                    constructor.return_value.request.side_effect = OSError("disconnected")
                    run.run()
                    if mode == "reconnect":
                        self.assertEqual(constructor.return_value.request.call_count, 1)
                self.assertEqual(run.requests_total(), 1)
                self.assertEqual(state["pending"][0]["matchId"], "NA1_1")

    def test_inflight_lobby_request_reserves_last_attempt(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(pathlib.Path(tmp), max_requests=1, lobby_ranks=True)
            archive = collector.Archive(config)
            self.addCleanup(archive.store.close)
            client = collector.RiotClient("offline", FakeRiot({}))
            run = collector.Collector(config, client, archive, collector.new_state(config), random.Random(0))
            with patch.object(run.lobby, "start_worker"):
                run.start_lobby_ranks("offline")
            entered, release = collector.threading.Event(), collector.threading.Event()

            def lookup(*args):
                entered.set()
                release.wait(5)
                return 200, {}, b"[]"

            run.rank_client.transport = lookup
            worker = collector.threading.Thread(target=run.rank_client.get, args=("https://fixture/lookup",))
            worker.start()
            try:
                self.assertTrue(entered.wait(5))
                self.assertFalse(run.budget_left())
                self.assertEqual(run.requests_total(), 1)
            finally:
                release.set()
                worker.join()

    def test_history_backfill_fetches_prior_matches_without_recursing_or_leaking_future(self):
        # Forward match at +2h; prior match at -3h; future match at +5h (must be excluded by backfill window).
        riot = FakeRiot({"NA1_fwd": 2 * HOUR, "NA1_prior": -3 * HOUR, "NA1_later": 5 * HOUR})
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                pathlib.Path(tmp),
                retro_per_seed=0,
                retro_queue_target=0,
                max_active_seeds=1,
                history_backfill_per_player=5,
                history_backfill_players_per_match=2,
                history_backfill_window_ms=7 * 24 * HOUR,
            )
            state = collector.new_state(config)
            client = collector.RiotClient("k", riot, limits=((1000, 1.0),))
            archive = collector.Archive(config)
            run = collector.Collector(config, client, archive, state, random.Random(0))
            run.enroll()
            run.config = collector.dataclasses.replace(config, max_active_seeds=0)
            snapshot_ms = collector.iso_ms(state["seeds"][0]["snapshotReceivedAt"])
            riot.snapshot_ms = snapshot_ms
            # Check forward seed after window closes so NA1_fwd and NA1_later are queued as forward.
            with patch("time.time", return_value=(snapshot_ms + 26 * HOUR) / 1000):
                self.assertTrue(run.step())  # check_seed discovers NA1_fwd and NA1_later
                self.assertEqual(len(state["pending"]), 2)
                # Forward fetches happen before any backfill polling or fetching.
                self.assertTrue(run.step())  # fetch NA1_fwd -> enqueues 2 lobby participants for backfill
                self.assertEqual(len(state["historyBackfillPlayers"]), 2)
                self.assertTrue(run.step())  # fetch NA1_later (forward still has priority over backfill)
                # Now forward is empty; spare budget polls backfill players and fetches NA1_prior.
                for _ in range(10):
                    if not (state["historyBackfillPlayers"] or state["pending"]):
                        break
                    run.step()
            rows = [json.loads(line) for p in archive.samples.glob("*.jsonl") for line in p.read_text().splitlines()]
            by_match = {row["matchId"]: row for row in rows if row["kind"] == "archive"}
            self.assertEqual(by_match["NA1_fwd"]["regime"], FORWARD)
            self.assertEqual(by_match["NA1_prior"]["regime"], sampling.HISTORY_BACKFILL)
            self.assertLess(by_match["NA1_prior"]["gameCreation"], by_match["NA1_fwd"]["gameCreation"])
            # Backfill archive must not recursively enqueue participants again.
            self.assertEqual(state["historyBackfillPlayers"], [])


if __name__ == "__main__":
    unittest.main()
