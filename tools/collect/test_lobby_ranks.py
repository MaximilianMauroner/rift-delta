from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import collector  # noqa: E402
from lobby_ranks import LobbyRanks, iso  # noqa: E402

HOUR = 3600 * 1000
GAME_END = 1_800_000_000_000


def match(match_id: str, puuids: list[str], end: int = GAME_END) -> dict:
    return {"metadata": {"matchId": match_id},
            "info": {"gameEndTimestamp": end, "participants": [{"puuid": p} for p in puuids]}}


def rows(root: pathlib.Path) -> list[dict]:
    return [json.loads(line) for p in sorted((root / "lobby-ranks").glob("*.jsonl")) for line in p.read_text().splitlines()]


class LobbyRankFlow(unittest.TestCase):
    def test_cache_keeps_newest_ladder_and_unranked_lookup_for_historical_games(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            lobby = LobbyRanks(root, "NA1", clock_ms=lambda: GAME_END + 100 * HOUR)
            lobby.record("a", None, iso(GAME_END))
            ladder = [{"puuid": "a"}, {"puuid": "b", "rank": "II"}]
            lobby.seed_ladder("GOLD", ladder, iso(GAME_END - HOUR))
            lobby.seed_ladder("IRON", ladder, iso(GAME_END - 2 * HOUR))
            lobby.on_match(match("NA1_1", ["a", "b"]))
            first, second = rows(root)
            self.assertIsNone(first["entry"])
            self.assertEqual(first["source"], "cache")
            self.assertEqual(second["entry"]["tier"], "GOLD")
            lobby.seed_ladder("MASTER", ladder, iso(GAME_END))
            lobby.on_match(match("NA1_2", ["a"], GAME_END + 24 * HOUR))
            self.assertEqual(rows(root)[-1]["entry"]["tier"], "MASTER")
            lobby.on_match(match("NA1_3", ["a"], GAME_END + 24 * HOUR + 1))
            self.assertEqual(list(lobby.waiting), ["a"])


    def test_ladder_cache_lookup_and_dedupe(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            lobby = LobbyRanks(root, "NA1", clock_ms=lambda: GAME_END + HOUR)
            lobby.seed_ladder("MASTER", [{"puuid": "apex", "leaguePoints": 120, "rank": "I", "wins": 50, "losses": 40}],
                              iso(GAME_END - HOUR))
            lobby.on_match(match("NA1_1", ["apex", "a", "b"]))
            lobby.on_match(match("NA1_2", ["a"]))
            self.assertEqual(list(lobby.waiting), ["a", "b"])
            calls: list[str] = []

            def get(url):
                calls.append(url)
                if url.endswith("/a"):
                    return [{"queueType": "RANKED_FLEX_SR", "tier": "GOLD"},
                            {"queueType": "RANKED_SOLO_5x5", "tier": "GOLD", "rank": "II", "leaguePoints": 40, "wins": 9, "losses": 8}], iso(GAME_END + HOUR)
                return None  # 404: no ranked entry

            while lobby.run_one(get, "na1.api.riotgames.com"):
                pass
            self.assertEqual(len(calls), 2)  # "a" is looked up once for both matches
            got = {(r["matchId"], r["puuid"]): r for r in rows(root)}
            self.assertEqual(got[("NA1_1", "apex")]["source"], "ladder")
            self.assertEqual(got[("NA1_1", "apex")]["entry"]["tier"], "MASTER")
            self.assertEqual(got[("NA1_1", "a")]["entry"], {"tier": "GOLD", "rank": "II", "leaguePoints": 40, "wins": 9, "losses": 8})
            self.assertEqual(got[("NA1_2", "a")]["lagMs"], HOUR)
            self.assertIsNone(got[("NA1_1", "b")]["entry"])
            # A later match within the cache lifetime needs no request.
            lobby.on_match(match("NA1_3", ["a"], GAME_END + 2 * HOUR))
            self.assertFalse(lobby.has_work())
            self.assertEqual(rows(root)[-1]["source"], "cache")

    def test_late_lookups_are_dropped(self):
        now = [GAME_END]
        with tempfile.TemporaryDirectory() as tmp:
            lobby = LobbyRanks(pathlib.Path(tmp), "NA1", max_lag_ms=6 * HOUR, clock_ms=lambda: now[0])
            lobby.on_match(match("NA1_1", ["a", "b"]))
            now[0] = GAME_END + 7 * HOUR
            self.assertFalse(lobby.has_work())
            self.assertEqual(lobby.stats["droppedLate"], 2)

    def test_match_fraction_ranks_whole_lobbies_for_a_hashed_share(self):
        with tempfile.TemporaryDirectory() as tmp:
            lobby = LobbyRanks(pathlib.Path(tmp), "EUW1", match_fraction=0.25, clock_ms=lambda: GAME_END)
            ids = [f"EUW1_{i}" for i in range(2000)]
            for match_id in ids:
                lobby.on_match(match(match_id, [f"{match_id}-{k}" for k in range(10)]))
            share = lobby.stats["matches"] / len(ids)
            self.assertAlmostEqual(share, 0.25, delta=0.03)
            self.assertEqual(lobby.stats["queued"], 10 * lobby.stats["matches"])
            self.assertEqual(lobby.sampled("EUW1_7"), LobbyRanks(pathlib.Path(tmp), "EUW1", match_fraction=0.25).sampled("EUW1_7"))

    def test_state_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            lobby = LobbyRanks(pathlib.Path(tmp), "NA1", clock_ms=lambda: GAME_END)
            lobby.on_match(match("NA1_1", ["a"]))
            other = LobbyRanks(pathlib.Path(tmp), "NA1", clock_ms=lambda: GAME_END)
            other.load_state(json.loads(json.dumps(lobby.to_state())))
            self.assertEqual(other.next_puuid(), "a")


class Worker(unittest.TestCase):
    def test_worker_thread_answers_the_queue_and_stops(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            lobby = LobbyRanks(root, "NA1", clock_ms=lambda: GAME_END)
            lobby.on_match(match("NA1_1", ["a", "b"]))
            stop = threading.Event()

            def get(url):
                return [{"queueType": "RANKED_SOLO_5x5", "tier": "IRON", "rank": "I"}], iso(GAME_END)

            thread = lobby.start_worker(get, "na1.api.riotgames.com", stop.is_set, idle_sleep=0.01)
            deadline = time.monotonic() + 5
            while lobby.has_work() and time.monotonic() < deadline:
                time.sleep(0.01)
            stop.set()
            thread.join(2)
            self.assertFalse(thread.is_alive())
            self.assertIsNone(lobby.worker_error)
            self.assertEqual(sorted(r["puuid"] for r in rows(root)), ["a", "b"])

    def test_key_expiry_is_kept_for_the_collector(self):
        with tempfile.TemporaryDirectory() as tmp:
            lobby = LobbyRanks(pathlib.Path(tmp), "NA1", clock_ms=lambda: GAME_END)
            lobby.on_match(match("NA1_1", ["a"]))

            def get(url):
                raise collector.KeyExpiredError("403")

            lobby.start_worker(get, "na1.api.riotgames.com", lambda: False).join(2)
            self.assertIsInstance(lobby.worker_error, collector.KeyExpiredError)


if __name__ == "__main__":
    unittest.main()
