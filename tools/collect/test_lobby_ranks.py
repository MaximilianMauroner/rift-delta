from __future__ import annotations

import json
import pathlib
import sys
import tempfile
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

    def test_state_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            lobby = LobbyRanks(pathlib.Path(tmp), "NA1", clock_ms=lambda: GAME_END)
            lobby.on_match(match("NA1_1", ["a"]))
            other = LobbyRanks(pathlib.Path(tmp), "NA1", clock_ms=lambda: GAME_END)
            other.load_state(json.loads(json.dumps(lobby.to_state())))
            self.assertEqual(other.next_puuid(), "a")


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class IdleHook(unittest.TestCase):
    def test_waiting_on_one_host_runs_work_on_another(self):
        clock = FakeClock()
        calls: list[str] = []

        def transport(url, headers):
            calls.append(url)
            return 200, {}, b"[]"

        client = collector.RiotClient("k", transport, clock, clock.sleep, limits=((1, 10.0),))
        done: list[str] = []

        def hook(host):
            if host == "americas.api.riotgames.com" and client.ready("na1.api.riotgames.com") and not done:
                client.get("https://na1.api.riotgames.com/lol/league/v4/entries/by-puuid/x")
                done.append(host)
                return True
            return False

        client.idle_hook = hook
        client.get("https://americas.api.riotgames.com/a")
        client.get("https://americas.api.riotgames.com/b")  # waits 10 s; the na1 lookup runs inside the wait
        self.assertEqual([urlsplit_host(u) for u in calls], ["americas", "na1", "americas"])


def urlsplit_host(url: str) -> str:
    return url.split("/")[2].split(".")[0]


if __name__ == "__main__":
    unittest.main()
