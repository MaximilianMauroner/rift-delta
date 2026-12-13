import gzip
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import numpy as np
from test_serve import board

from tools.serve import schemas
from tools.serve.coach_program import evidence, freeze, reserve_arrivals
from tools.serve.inference_server import Service
from tools.serve.raw_hybrid import RawHybrid
from tools.serve.review_corpus import history_arrays, read_ranks
from tools.serve.review_coverage import inspect_frames
from tools.serve.role_gold import holder_design


class CoachProgramTests(unittest.TestCase):
    def test_zero_is_an_observation_and_terminal_gaps_are_separate(self):
        frames = [
            {"participantFrames": {"1": {"championStats": {"abilityPower": 0}}}},
            {"participantFrames": {"1": {"championStats": {"abilityPower": None}}}},
        ]
        counts, missing = inspect_frames(frames)
        self.assertEqual(counts["trainingMissingPlayers"], 9)
        self.assertEqual(missing["training.championStats.abilityPower"], 0)
        self.assertEqual(missing["terminal.championStats.abilityPower"], 1)

    def test_late_arrivals_stay_hidden_even_if_they_gain_timelines(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            baseline = path / "baseline.json"
            baseline.write_text('[{"match_id":"A"}]')
            index = path / "index.json"
            index.write_text('[{"match_id":"A"},{"match_id":"B"}]')
            self.assertEqual(reserve_arrivals(path, baseline), 1)
            self.assertEqual(index.read_text(), baseline.read_text())
            index.write_text('[{"match_id":"B","timeline":true},{"match_id":"C"}]')
            self.assertEqual(reserve_arrivals(path), 1)
            self.assertEqual(json.loads(index.read_text()), [{"match_id": "C"}])

    def test_reserved_matches_stay_out_on_refresh(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            with sqlite3.connect(path / "index.db") as db:
                db.execute("CREATE TABLE archive(mid,reason,start,region)")
                db.execute(
                    "INSERT INTO archive VALUES ('KR_1','holdout',1797120000001,'KR')"
                )
            (path / "index.json").write_text("[]")
            self.assertEqual(freeze(path)["games"], 1)
            (path / "index.json").write_text('[{"match_id":"KR_1"}]')
            with self.assertRaisesRegex(ValueError, "Reserved"):
                freeze(path)

    def test_poll_time_and_queue_are_checked_and_roles_use_completed_games(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            polls = path / "derived/soloq/mirror/KR/rank-polls"
            polls.mkdir(parents=True)
            for queue in ("RANKED_SOLO_5x5", "RANKED_FLEX_SR"):
                record = {
                    "queueType": queue,
                    "pages": [
                        {
                            "tier": "GOLD",
                            "division": "I",
                            "receivedAt": 200,
                            "response": [{"puuid": "p0", "leaguePoints": 10}],
                        }
                    ],
                }
                (polls / (queue + ".json.gz")).write_bytes(
                    gzip.compress(json.dumps(record).encode())
                )
            ranks = read_ranks(path)
            self.assertEqual(len(ranks["p0"]), 1)
            rows = [{"creation": t, "end": t + 50} for t in (100, 200, 300)]
            ids = [[f"p{i}" for i in range(10)] for _ in rows]
            ids[2][0], ids[2][1] = ids[2][1], ids[2][0]
            teams = np.tile(np.arange(1, 11)[None, :, None], (3, 1, 1))
            teams[2, [0, 1]] = teams[2, [1, 0]]
            hist = history_arrays(
                rows, ids, teams, np.zeros((3, 10, 4)), [0, 1, 0], ranks
            )
            self.assertEqual(hist[1, 0, -1], 0)
            self.assertEqual(hist[2, 1, -1], 1)
            self.assertEqual(hist[2, 1, 4], 1)
            self.assertEqual(hist[2, 1, 15], 10)

    def test_personal_matches_have_one_cutoff_for_pool_and_build(self):
        with tempfile.TemporaryDirectory() as temp:
            service = Service(temp, temp)
            matches = [
                {
                    "championId": 98,
                    "win": True,
                    "gameCreation": 10,
                    "gameEndTimestamp": 90,
                },
                {
                    "championId": 98,
                    "win": False,
                    "gameCreation": 20,
                    "gameEndTimestamp": 100,
                },
                {"championId": 98, "win": False},
            ]
            inputs = {"personalMatches": matches, "asOfMs": 100}
            draft = service.run(schemas.DRAFT, {**board(), **inputs})
            build = service.run(schemas.BUILD, dict(champion=98, role="TOP", **inputs))
            for response in (draft, build):
                self.assertEqual(response["personalization"]["matchCount"], 1)
                self.assertEqual(
                    response["personalization"]["excludedFutureMatches"], 2
                )
            result = service.run(schemas.PROFILE, {"matches": matches, "asOfMs": 100})
            self.assertEqual(result["championStrength"][0]["games"], 1)

    def test_gold_interactions_change_sign_and_never_center_using_test_games(self):
        champions = np.arange(20).reshape(2, 10)
        gold = np.arange(20).reshape(2, 10) * 1000
        fit = np.array([True, False])
        design, _, _ = holder_design(champions, gold, fit)
        reversed_design, _, _ = holder_design(
            np.roll(champions, 5, 1), np.roll(gold, 5, 1), fit
        )
        np.testing.assert_allclose(design.toarray(), -reversed_design.toarray())
        gold[1] += 99999
        changed, _, _ = holder_design(champions, gold, fit)
        np.testing.assert_allclose(design.toarray()[0], changed.toarray()[0])

    def test_shared_pro_projection_only_fills_unseen_pairs(self):
        raw = RawHybrid.__new__(RawHybrid)
        raw.patches = ["16.23"]
        raw.manifest = {"names": {"16.23": {"one": 1, "two": 2, "three": 3}}}
        raw.params = {"16.23/champion": np.array([[0, 0], [1, 0], [0, 1], [1, 0]])}
        effects = {("One", "Top"): 0.2, ("Two", "Top"): -0.2}
        self.assertEqual(raw.pro_transfer("16.24", effects), {})
        transfer = raw.pro_transfer("16.23", effects)
        self.assertEqual(list(transfer), [("three", "Top")])
        self.assertGreater(transfer["three", "Top"], 0)

    def test_missing_quality_evidence_cannot_greenlight_a_candidate(self):
        checks = evidence(
            {
                "folds": [],
                "timeline": {"loss": 0.476, "ece": 0.006},
                "history": {"loss": 0.68},
            },
            {"partialWins": 4, "completeWins": 3},
            {"risk": {"splitCorrelation": None}, "swap": {"splitCorrelation": 0.5}},
            {"eligible": {}, "hiddenTransfer": {"validated": False}},
            {"held": {"counts": {"games": 0}, "maxConservationError": 0.01}},
        )
        self.assertFalse(any(checks.values()))
