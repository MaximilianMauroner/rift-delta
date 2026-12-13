import concurrent.futures
import gzip
import hashlib
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import inference_server as api
import publish_artifacts as publisher
from tools.serve import schemas as s


def fixture():
    players = []
    champions = [98, 11, 103, 222, 89, 86, 64, 238, 51, 117]
    for i, cid in enumerate(champions):
        players.append({"participantId": i + 1, "championId": cid, "championName": api.NAMES[str(cid)],
                        "teamPosition": s.ROLES[i % 5], "puuid": f"private-{i}", "teamId": 100 if i < 5 else 200,
                        "win": i < 5, "goldEarned": 14000, "kills": 4, "assists": i, "deaths": 1,
                        "item0": 3047, "summoner1Id": 4, "summoner2Id": 12})
    players[0]["history"] = {"games": 20, "wins": 14}
    frames = []
    for minute in range(12):
        events = []
        if minute == 5:
            events = [{"type": "ELITE_MONSTER_KILL", "killerId": 2, "monsterType": "DRAGON"},
                      {"type": "BUILDING_KILL", "killerId": 7, "buildingType": "TOWER_BUILDING"}]
        if minute == 3:
            events = [{"type": "ITEM_PURCHASED", "participantId": 1, "itemId": 3047}]
        snapshots = {str(n): {"totalGold": 500 + minute * (500 if n <= 5 else 400), "xp": 300 * minute}
                     for n in range(1, 11)}
        if minute >= 5:
            snapshots["1"]["totalGold"] += 1800
        frames.append({"timestamp": minute * 60000, "participantFrames": snapshots, "events": events})
    return {"match": {"metadata": {"matchId": "KR_123"}, "info": {"gameVersion": "16.23.1", "queueId": 420,
             "gameCreation": 123456789, "participants": players, "gameDuration": 660}},
            "timeline": {"info": {"frames": frames}}}


def board():
    counts = {"blue": 0, "red": 0}
    order = []
    for team in s.ORDER:
        counts[team] += 1
        order.append({"side": team, "slot": counts[team]})
    empty = {"championId": None, "hover": False, "roleOverride": None, "riotId": None}
    return {"version": 1, "userRole": "TOP", "userSide": "red", "userPickSlot": 3, "patch": "16.23",
            "pickOrder": order, "bans": [86] + [None] * 9, "blue": [{**empty, "championId": 24, "roleOverride": "TOP"}] + [empty] * 4,
            "red": [empty] * 5, "pool": [{"championId": 98, "role": "TOP", "games": None, "wins": None}]}


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        root = Path(temp.name)
        matches = root / "raw/riot-archive-kr/matches"
        matches.mkdir(parents=True)
        with gzip.open(matches / "KR_123.json.gz", "wt") as file:
            json.dump(fixture(), file)
        cls.http = api.create_server(port=0, data_dir=root, models_dir=root / "models")
        cls.addClassCleanup(cls.http.server_close)
        thread = threading.Thread(target=cls.http.serve_forever)
        thread.start()
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.http.shutdown)
        cls.base = f"http://127.0.0.1:{cls.http.server_port}"

    def call(self, path, data=None, status=200, **headers):
        body = data if isinstance(data, bytes) or data is None else json.dumps(data).encode()
        request = Request(self.base + path, body, {"Content-Type": "application/json", **headers})
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            result = json.load(response)
            self.assertEqual(response.status, status, result)
            self.assertIn("no-store", response.headers["Cache-Control"])
            self.assertEqual(result["ok"], status == 200)
            if status != 200:
                self.assertTrue(result["error"]["code"])
                self.assertTrue(result["error"]["message"])
            return result

    def test_lookup_prefers_cross_region_timeline_over_match_only_copy(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tower = root / "derived/soloq/tower-copy/riot-archive-euw1"
            tower.mkdir(parents=True)
            record = fixture()
            (root / "KR_123.json").write_text(json.dumps({"match": record["match"]}))
            (tower / "KR_123.json").write_text(json.dumps(record))
            self.assertEqual(s.find_match(root, "KR_123"), record)

    def test_health(self):
        health = self.call(s.HEALTH)
        self.assertEqual(health["capabilities"], list(s.ROUTES))
        expected_versions = {
            "draft": "factorized-draft-45pair-v1",
            "choices": "kit-choice-runes-v1",
            "world_model": "coach-world-model-v1",
            "rating": "dual-rating-engine-v1",
            "pro_draft_grader": "pro-draft-grader-v1",
        }
        for label, version in expected_versions.items():
            model = health["models"][label]
            self.assertRegex(model["sha256"], "^[a-f0-9]{64}$")
            self.assertEqual(model["version"], version)
        self.assertEqual(set(self.http.service.adapters.keys()), set(expected_versions.keys()))
        self.assertIn("datasetCoverage", health)
        self.assertIn("p95", health["latencyMs"])

    def test_draft(self):
        draft = self.call(s.DRAFT, board())
        self.assertEqual(draft["bestPoolPick"]["champion"], 98)
        self.assertTrue(draft["bestOverallBan"])
        self.assertIsNone(draft["bestLaneBan"])
        self.assertEqual(draft["blindPickRisk"], 0)
        self.assertEqual(draft["ranking"][0], draft["bestOverallPick"])
        self.assertTrue(draft["postLockPreview"]["modelBest"]["runes"])
        self.assertEqual(len(draft["postLock"]["runes"]["shards"]), 3)
        self.assertEqual(draft["pickOrderSwap"]["currentTurn"], 6)
        self.assertEqual(draft["source"], "live-model")
        self.assertEqual(draft["adapter"], "tools.soloq.draft")
        self.assertIn("blueEntropy", draft["roleUncertainty"])
        self.assertFalse(draft["blindPickDetails"]["is_blind_pick"])
        self.assertIsInstance(draft["pickOrderSwaps"], list)
        self.assertFalse(any(api.key(r["champion"]) in ("garen", "jax") for r in draft["ranking"]))
        plain = self.call(s.DRAFT, {"role": "mid", "side": "blue", "pool": ["Lux"], "bans": ["Ahri"]})
        self.assertEqual(plain["source"], "live-model")
        self.assertTrue(plain["bestLaneBan"])
        self.assertTrue(plain["blindPickDetails"]["is_blind_pick"])
        self.assertGreater(plain["blindPickRisk"], 0)
        self.assertIn("pickOrderSwapEv", plain)

    def test_build_context_and_pins(self):
        req = {"champion": "Shen", "role": "TOP", "region": "KR", "patch": "16.23", "laneOpponent": "Ahri",
               "enemyTeam": ["Ahri"], "allyTeam": ["Vi"], "aheadEnemy": "Lux", "pinnedChoices": {"summonerSpells": [4, 14]}}
        build = self.call(s.BUILD, req)
        self.assertEqual(build["source"], "live-model")
        self.assertEqual(build["adapter"], "tools.soloq.choices+runes")
        self.assertIsNone(build["mostPlayed"])
        self.assertEqual(build["modelBest"]["summonerSpells"], [4, 14])
        self.assertIn(3111, build["modelBest"]["buildPath"])
        self.assertEqual(len(build["modelBest"]["statShards"]), 3)
        self.assertEqual(build["confidenceTier"], "descriptive")
        self.assertIsNone(build["ci90"])
        self.assertIsNone(build["adjustedPp"])
        self.assertEqual(build["effectiveN"], 0)
        self.assertTrue(build["analogChampions"])
        self.assertTrue(build["transfer"]["kitCompatibility"])
        self.assertEqual(len(build["runeAnalysis"]["shardNames"]), 3)
        self.assertEqual(build["buildPathForkSlot"], 0)
        self.assertGreaterEqual(len(build["changedChoices"]), 2)

    def test_raw_and_retained_review(self):
        retained = self.call(s.REVIEW, {"matchId": "KR_123"})
        self.assertEqual(retained, self.call(s.REVIEW, fixture()))
        self.assertEqual(retained["source"], "live-model")
        self.assertEqual(retained["fallbackRate"], 0.0)
        self.assertLess(retained["sharedImpactConservation"]["conservation_error"], 1e-9)
        self.assertNotEqual(retained["championOnly"], retained["pregameWithHistory"])
        self.assertEqual(len(retained["players"]), 10)
        self.assertEqual(len(retained["timeline"]), 12)
        self.assertEqual(len(retained["decisiveMoments"]), 3)
        self.assertEqual(len(retained["modelMoments"]), 3)
        self.assertTrue(retained["conversionMetrics"])
        self.assertIn("gold_lead_conversion", retained["conversionsDetail"])
        for player in retained["players"]:
            self.assertIn("sharedTeamImpact", player)
            self.assertFalse(player["usedFallback"])
            for k in ("performance", "impact"):
                self.assertTrue(0 <= player[k] <= 100)
        for rating in retained["ratings"]:
            self.assertEqual(rating["performance"]["status"], "ready")
            self.assertIsNotNone(rating["performance"]["score"])
            self.assertEqual(len(rating["performance"]["pillars"]), 5)
        changed = self.call(s.REVIEW, {"matchId": "KR_123", "whatIf": {"participantId": 1, "championId": 122}})
        self.assertTrue(changed["isSimulation"])
        self.assertTrue(changed["simulation"]["counterfactual"]["isSimulation"])
        self.assertEqual(changed["timeline"], retained["timeline"])
        self.assertNotEqual(changed["simulation"]["timeline"], retained["timeline"])
        self.assertNotIn("private-", json.dumps(changed))
        self.assertEqual(len(changed["ratings"]), 10)
        self.assertEqual(changed["purchases"][0]["itemId"], 3047)
        self.assertTrue(any(x["crossMapTrades"]["blue"] and x["crossMapTrades"]["red"] for x in changed["decisiveMoments"]))
        purchase = self.call(s.REVIEW, {"matchId": "KR_123", "whatIf": {"participantId": 1, "minute": 3, "itemId": 3111}})
        self.assertTrue(purchase["simulation"]["purchaseEffectsSupported"])
        self.assertEqual(purchase["simulation"]["purchases"][0]["itemId"], 3111)
        self.assertEqual(purchase["purchases"][0]["itemId"], 3047)
        # Replacing item 3047 with itself yields exact 0.0 delta; distinct items (3111 vs 3006) yield distinct deltas.
        same_item = self.call(s.REVIEW, {"matchId": "KR_123", "whatIf": {"participantId": 1, "minute": 3, "itemId": 3047}})
        self.assertEqual(same_item["simulation"]["counterfactual"]["intervention"]["item_combat_delta"], 0.0)
        self.assertTrue(all(d == 0.0 for d in same_item["simulation"]["counterfactual"]["delta_curve"]))
        self.assertEqual(same_item["simulation"]["timeline"], retained["timeline"])
        greaves = self.call(s.REVIEW, {"matchId": "KR_123", "whatIf": {"participantId": 1, "minute": 3, "itemId": 3006}})
        delta_mercs = purchase["simulation"]["counterfactual"]["intervention"]["item_combat_delta"]
        delta_greaves = greaves["simulation"]["counterfactual"]["intervention"]["item_combat_delta"]
        self.assertNotEqual(delta_mercs, 0.0)
        self.assertNotEqual(delta_greaves, 0.0)
        self.assertNotEqual(delta_mercs, delta_greaves)
        self.assertNotEqual(purchase["simulation"]["timeline"], greaves["simulation"]["timeline"])
        # On tank Shen against 4 AD enemies, Mercury's Treads (MR + tenacity) should outperform Berserker's Greaves (AS).
        self.assertGreater(delta_mercs, delta_greaves)
        archive = fixture()
        archive["timeline"]["info"]["frames"][-1]["participantFrames"]["1"]["totalGold"] += 5000
        self.assertEqual(self.call(s.REVIEW, archive)["timeline"][:-1], retained["timeline"][:-1])

    def test_profile(self):
        matches = [{"champion": "Shen", "laneOpponent": "Darius", "win": False, "patch": "16.22",
                    "duo": "friend", "deaths": 9, "opponentWinRate": .6}] * 2
        result = self.call(s.PROFILE, matches)
        self.assertEqual(result["suggestedPool"][0]["champion"], "Shen")
        self.assertEqual(result["recommendedPoolBans"], ["Darius"])
        for field in ("recurringMistakes", "sessionCurve", "duoSynergy", "patchImpact", "hardestMatchups"):
            self.assertTrue(result[field])

    def test_pro(self):
        state = {"blueTeam": {"name": "A", "rating": 1600}, "redTeam": "B", "patch": "16.23",
                 "picks": {"blue": ["Shen"], "red": ["Lux"]}, "bans": ["Jax"], "fearlessRestricted": ["Ashe"]}
        grade = self.call(s.PRO, state)
        self.assertEqual(grade["source"], "live-model")
        self.assertEqual(grade["adapter"], "tools.calibration.pro_draft_grader+state_space+style")
        self.assertEqual(grade["fearlessExcludedCount"], 1)
        self.assertIn("upsetThreatLevel", grade["styleMatchup"])
        self.assertTrue(grade["blueDraftGrade"])
        self.assertTrue(grade["redDraftGrade"])
        self.assertGreater(grade["preDraftWinProbability"], .5)
        self.assertEqual(grade["draftGrades"][-1]["blueWinProbability"], grade["postDraftWinProbability"])
        self.assertEqual(len(grade["draftGrades"]), 3)
        self.assertTrue(all(row["alternative"] != "Ashe" for row in grade["draftGrades"]))
        self.call(s.PRO, {**state, "picks": ["Ashe"]}, 400)

    def test_concurrent_determinism(self):
        with concurrent.futures.ThreadPoolExecutor(5) as pool:
            replies = list(pool.map(lambda _: self.call(s.DRAFT, board()), range(12)))
        self.assertTrue(all(row == replies[0] for row in replies))

    def test_errors(self):
        for path, data in [(s.REVIEW, {"matchId": "../bad"}), (s.REVIEW, {"match": {}}),
                           (s.DRAFT, {**board(), "userPickSlot": 9}), (s.DRAFT, {"role": "top", "side": "red", "picks": [1, 1]}),
                           (s.PROFILE, [{"champion": "Ahri", "win": 1}]), (s.BUILD, {"role": "none"}), (s.PRO, {}),
                           (s.DRAFT, b'{"a":NaN}'), (s.DRAFT, b"{")]:
            self.call(path, data, 400)
        self.call(s.REVIEW, {"matchId": "KR_MISSING"}, 404)
        self.call(s.HEALTH, None, 403, Origin="https://other.invalid")
        self.call(s.PROFILE, [], 415, **{"Content-Type": "text/plain"})
        self.call("/unknown", None, 404)
        self.call(s.DRAFT, None, 405)
        self.call(s.PROFILE, b"", 413, **{"Content-Length": str(s.MAX_BODY + 1)})


class AdapterTests(unittest.TestCase):
    def test_dynamic_model_and_absent_weights(self):
        def evaluate(data, models_dir):
            if not (models_dir / "ready").exists():
                raise FileNotFoundError()
            return {"champion": data["champion"], "confidenceTier": "lean"}

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with patch.dict("sys.modules", {"tools.soloq.choices": SimpleNamespace(evaluate=evaluate, MODEL_VERSION="test-v1")}):
                app = api.Service(root, root)
            self.assertEqual(app.health()["models"]["choices"]["version"], "test-v1")
            data = {"champion": "Shen", "role": "TOP"}
            self.assertEqual(app.run(s.BUILD, data)["confidenceTier"], "descriptive")
            (root / "ready").touch()
            self.assertEqual(app.run(s.BUILD, data)["confidenceTier"], "lean")

    def test_checksum_before_checkpoint_load(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "inference.json").write_text(json.dumps({"choices": {"version": "test", "sha256": "0" * 64}}))
            (root / "choices.pkl").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                api.Service(root, root)


class PublicationTests(unittest.TestCase):
    def test_empty_staging_and_symlink_containment(self):
        with tempfile.TemporaryDirectory() as temp:
            raw, out = Path(temp) / "raw", Path(temp) / "out"
            raw.mkdir()
            out.mkdir()
            (out / "champions").symlink_to(raw)
            with self.assertRaises(ValueError):
                publisher.publish(raw, out, 1)
            self.assertEqual(list(raw.iterdir()), [])
            publisher.publish(raw, Path(temp) / "stage", 1)
            self.assertEqual(len(s.read_json(Path(temp) / "stage/champions/tiers.json")["lists"]), 5)


    def test_bundles_and_digest(self):
        with tempfile.TemporaryDirectory() as temp:
            raw, out = Path(temp) / "raw", Path(temp) / "stage"
            (raw / "matches").mkdir(parents=True)
            (raw / "pro").mkdir()
            (raw / "pro/forecast-ledger.json").write_text('[{"asOf":"2026-01-01"}]')
            (raw / "pro/P3.json").write_text('{"model":"test"}')
            (raw / "matches/game.json").write_text(json.dumps(fixture()))
            manifest = publisher.publish(raw, out, 1)
            self.assertEqual(manifest, publisher.publish(raw, out, 1))
            self.assertEqual(manifest, s.read_json(out / "manifest.json"))
            for path, meta in manifest["files"].items():
                body = (out / path).read_bytes()
                self.assertEqual(hashlib.sha256(body).hexdigest(), meta["sha256"])
                self.assertNotIn(b"private-", body)
            self.assertEqual(len(s.read_json(out / "champions/tiers.json")["lists"]), 5)
            scaling = s.read_json(out / "game-state/scaling.json")
            for band in ("behind", "even", "ahead"):
                self.assertIn(band, scaling)
            self.assertTrue(scaling["ahead"])
            self.assertTrue(s.read_json(out / "game-state/value.json")["observations"])
            pro = s.read_json(out / "pro/summary.json")
            self.assertEqual(pro["P3"]["model"], "test")
            self.assertEqual(len(pro["prospectiveForecastLedger"]), 1)
            app = api.Service(out, out)
            build = app.run(s.BUILD, {"champion": 98, "role": "TOP"})
            self.assertEqual(build["mostPlayed"]["buildPath"], [3047])
            self.assertEqual(len(app.health()["datasetCoverage"]["patches"]), 1)
            for bad in (raw, raw / "output", publisher.RETAINED / "output"):
                with self.assertRaises(ValueError):
                    publisher.publish(raw, bad, 1)


class InferenceEvidenceTests(unittest.TestCase):
    def test_timeline_preserves_combat_events_and_expires_buffs(self):
        record = fixture()
        frames = record["timeline"]["info"]["frames"]
        frames[1]["participantFrames"]["1"].update(championStats={"attackSpeed": 144, "power": 205},
            damageStats={"trueDamageDoneToChampions": 612})
        frames[1]["events"] = [
            {"type": "WARD_PLACED", "creatorId": 1, "wardType": "CONTROL_WARD"},
            {"type": "CHAMPION_KILL", "victimId": 1, "killerId": 6},
            {"type": "ELITE_MONSTER_KILL", "killerId": 2, "monsterType": "BARON_NASHOR"},
            {"type": "BUILDING_KILL", "teamId": 200, "buildingType": "INHIBITOR_BUILDING", "laneType": "MID_LANE"},
        ]
        frames[4]["events"] = [{"type": "ITEM_UNDO", "participantId": 1, "beforeId": 3047, "afterId": 1001}]
        states = api.live_adapters._extract_timeline_states(record)[3]
        player = states[1].blue_players[0]
        self.assertEqual((player.attack_speed, player.power, player.true_dmg_to_champs), (144, 205, 612))
        self.assertEqual((player.control_wards_placed, player.last_death_age_ms), (1, 0))
        self.assertEqual(states[0].blue_objectives.baron_buff_frac, 0)
        self.assertEqual(states[1].blue_objectives.baron_buff_frac, 1)
        self.assertEqual(states[4].blue_objectives.baron_buff_frac, 0)
        self.assertEqual(states[1].blue_objectives.inhibs_down_lanes, (0, 1, 0))
        self.assertEqual(states[6].blue_objectives.inhibs_down, 0)
        self.assertEqual(states[3].blue_players[0].items, [3047])
        self.assertEqual(states[4].blue_players[0].items, [1001])

    def test_pro_scenarios_use_fitted_lineups_and_conserve_places(self):
        from tools.serve.train import write_checkpoint
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            teams = [f"Team {i}" for i in range(16)]
            swiss = dict(format="swiss", teams=teams, patch="16.21", samples=100, seed=3)
            with self.assertRaises(s.Invalid) as unavailable:
                api.Service(root, root).run(s.SIMULATE, swiss)
            self.assertEqual(unavailable.exception.status, 503)
            model = api.live_adapters.LiveProDraftAdapter()
            model.lineups = {team: ("LCK", ()) for team in teams}
            meta = write_checkpoint(root, "pro_draft_grader", model, 30, "2025-01-01")
            (root/"inference.json").write_text(json.dumps({"pro_draft_grader":meta}))
            svc = api.Service(root, root)
            result = svc.run(s.SIMULATE, swiss)
            self.assertEqual(result, svc.run(s.SIMULATE, swiss))
            self.assertAlmostEqual(sum(result["qualification"].values()), 8)
            a, b = teams[:2]
            league = dict(format="league", teams=[a, b], patch="16.21", slots=1, fixtures=[dict(a=a,b=b)])
            result = svc.run(s.SIMULATE, league)
            self.assertAlmostEqual(sum(result["qualification"].values()), 1)
            self.assertEqual(result["fixtures"][0]["qualificationDeltaIfAWins"], {a:1, b:-1})
            with self.assertRaises(s.Invalid):
                svc.run(s.SIMULATE, dict(league, teams=[a, "Unknown"]))

    def test_checkpoint_round_trip_and_draft_prefix(self):
        from tools.serve.train import write_checkpoint
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            model = api.live_adapters.LiveProDraftAdapter()
            model.grader.champ_role_effect.update({("Shen","Top"): .15, ("Lux","Mid"): .22})
            meta = write_checkpoint(root, "pro_draft_grader", model, 30, "2025-01-01")
            (root/"inference.json").write_text(json.dumps({"pro_draft_grader":meta}))
            svc = api.Service(root, root)
            self.assertTrue(svc.health()["models"]["pro_draft_grader"]["checkpoint"])
            self.assertFalse(svc.health()["models"]["draft"]["checkpoint"])
            request = dict(blueTeam="A", redTeam="B", patch="16.21", firstPickSide="red",
                picks=[dict(side="red", role="TOP", champion="Shen", turn=1)])
            prefix = svc.run(s.PRO, request.copy())
            extended = svc.run(s.PRO, dict(request, picks=request["picks"] + [
                dict(side="blue", role="MIDDLE", champion="Lux", turn=2)]))
            self.assertEqual(prefix["draftGrades"][0], extended["draftGrades"][0])
            self.assertNotEqual(prefix["postDraftWinProbability"], extended["postDraftWinProbability"])
            with self.assertRaises(FileNotFoundError):
                missing = root / "missing"
                missing.mkdir()
                (missing/"inference.json").write_bytes((root/"inference.json").read_bytes())
                api.Service(root, missing)

    def test_strict_ranks_and_inventory_are_shared_by_scoring_and_simulation(self):
        record = fixture()
        now = 1790000000000
        record["match"]["info"]["gameCreation"] = now
        record["lobbyRanks"] = [dict(puuid=f"private-{i}", asOfMs=now + i - 1, entry={"tier":"MASTER"})
                                for i in range(3)]
        data = s.validate(s.REVIEW, record, Path("."))
        adapter = api.live_adapters.LiveWorldModelAdapter()
        states = adapter.timeline_states(data)[3]
        self.assertEqual(states[0].lobby_observed.tolist(), [True] + [False] * 9)
        self.assertEqual(states[2].blue_players[0].item_combat_score, 0)
        self.assertGreater(states[3].blue_players[0].item_combat_score, 0)
        change = {"participantId":1, "minute":3, "itemId":3047}
        self.assertEqual(adapter.predict(data)["timeline"], adapter.simulate(data, change)["timeline"])

    def test_role_posteriors_respect_overrides(self):
        with tempfile.TemporaryDirectory() as temp:
            service = api.Service(temp, temp)
            result = service.run(s.DRAFT, board())["roleInference"][0]
            self.assertEqual(result["assignedRole"], "TOP")
            self.assertEqual(result["probabilities"]["TOP"], 1.)
            draft = board()
            draft["blue"][0]["roleOverride"] = None
            inferred = service.run(s.DRAFT, draft)["roleInference"][0]
            self.assertAlmostEqual(sum(inferred["probabilities"].values()), 1.)
            self.assertGreater(inferred["probabilities"]["TOP"], .2)

    def test_wait_requires_a_comparable_fountain_visit(self):
        from tools.soloq.choices.shop import shop_visits, summarize_visits
        record = fixture()
        frames = record["timeline"]["info"]["frames"]
        frames[2]["participantFrames"]["1"].update(currentGold=1250, position={"x":400, "y":400})
        frames[3]["events"][0]["timestamp"] = 121000
        adapter = api.live_adapters.LiveWorldModelAdapter()
        players = record["match"]["info"]["participants"]
        def observations():
            return list(shop_visits(record, players, adapter.timeline_states(record)[3], adapter.catalog))
        buy = observations()
        self.assertEqual(len(buy), 1)
        self.assertFalse(summarize_visits(buy, adapter.catalog))
        frames[3]["events"] = []
        wait = observations()
        row = summarize_visits(buy + wait, adapter.catalog)[98, "TOP"][0]
        self.assertEqual((row["itemId"], row["buy"]["games"], row["wait"]["games"]), (3047, 1, 1))
        frames[2]["participantFrames"]["1"]["position"] = {"x":5000,"y":5000}
        self.assertEqual(observations(), [])
