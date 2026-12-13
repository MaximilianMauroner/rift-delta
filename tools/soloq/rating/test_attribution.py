"""Credit efficiency, peer coverage, and service shape regressions."""

import json
import math
import unittest
from itertools import permutations

import numpy as np

from tools.soloq.rating import DualRatingEngine, PerformanceBaseline, rating_details
from tools.soloq.rating.attribution import shapley
from tools.soloq.rating.engine import METRIC_NAMES
from tools.soloq.rating.test_rating import _build_match_archive


def logistic(x):
    return 1 / (1 + math.exp(-x))


class ShapleyTests(unittest.TestCase):
    def test_exact_against_every_permutation(self):
        shifts = np.array([0.75, -0.5, 0, 0.75, -2.0])
        contributions = []
        for order in permutations(range(len(shifts))):
            state = -0.23
            row = np.empty(len(shifts))
            for j in order:
                row[j] = logistic(state + shifts[j]) - logistic(state)
                state += shifts[j]
            contributions.append(row)
        np.testing.assert_allclose(
            shapley(-0.23, shifts), np.mean(contributions, axis=0), atol=1e-14
        )

    def test_large_fight_efficiency_reproducibility_and_swap(self):
        shifts = np.linspace(-1, 1.5, 35)
        credit = shapley(-0.5, shifts)
        np.testing.assert_array_equal(credit, shapley(-0.5, shifts))
        np.testing.assert_allclose(credit, -shapley(0.5, -shifts), atol=1e-14)
        self.assertAlmostEqual(
            credit.sum(), logistic(-0.5 + shifts.sum()) - logistic(-0.5)
        )

    def test_flat_trade_and_assist_deduplication(self):
        archive = _build_match_archive(True)
        frames = archive["timeline"]["info"]["frames"]
        for frame in frames:
            for ev in frame["events"]:
                if ev.get("monsterType") == "BARON_NASHOR":
                    ev["assistingParticipantIds"] += [1, 2, 4, 6]
                    ev["private"] = "PRIVATE_PAYLOAD"
        rated = DualRatingEngine().rate_match(
            archive, minutes=[19, 20], probabilities=[0.6, 0.6]
        )
        details = rating_details(rated, [{"minute": 19}, {"minute": 20}])
        self.assertNotIn("PRIVATE_PAYLOAD", json.dumps(details))
        window = details["impactWindows"][0]
        baron = next(e for e in window["events"] if e["type"] == "BARON_NASHOR")
        self.assertEqual(baron["participants"], [1, 2, 3, 4, 5])
        self.assertGreater(baron["blueDelta"], 0)
        self.assertAlmostEqual(
            details["sharedTeamImpact"][100], 100 * baron["blueDelta"]
        )
        self.assertAlmostEqual(
            sum(e["blueDelta"] for e in window["events"])
            + window["economy"]
            + window["unexplained"],
            0,
        )
        moment = details["decisiveMoments"][0]
        self.assertGreater(moment["deathCostPp"], 0)
        self.assertEqual(moment["deltaBlue"], 0)
        self.assertTrue(moment["crossMap"]["blueGained"])
        self.assertTrue(moment["crossMap"]["redGained"])

    def test_known_bounty_moves_credit_from_economy_to_kill_once(self):
        archive = _build_match_archive(True)
        engine = DualRatingEngine()
        original = engine.rate_match(
            archive, minutes=[15, 16], probabilities=[0.6, 0.7]
        )
        event = next(
            ev
            for frame in archive["timeline"]["info"]["frames"]
            for ev in frame["events"]
            if ev.get("killerId") == 4
        )
        event.update(bounty=300, shutdownBounty=100)
        changed = engine.rate_match(archive, minutes=[15, 16], probabilities=[0.6, 0.7])
        before, after = original["windows"][0], changed["windows"][0]
        self.assertGreater(
            after["events"][0]["blueDelta"], before["events"][0]["blueDelta"]
        )
        self.assertLess(after["economy"], before["economy"])
        self.assertLess(after["error"], 1e-12)
        killer, assister = [changed["players"][i]["impact"] for i in (3, 4)]
        self.assertGreater(
            killer["components"]["fights"], assister["components"]["fights"]
        )
        self.assertAlmostEqual(
            killer["shared_team_impact"], assister["shared_team_impact"]
        )
        self.assertAlmostEqual(
            killer["components"]["fights"] + assister["components"]["fights"],
            after["events"][0]["blueDelta"],
        )

    def test_unobserved_objective_taker_stays_with_team(self):
        archive = _build_match_archive(True)
        for frame in archive["timeline"]["info"]["frames"]:
            for event in frame["events"]:
                if event.get("monsterType") == "DRAGON":
                    event.update(killerId=0, assistingParticipantIds=[])
        rated = DualRatingEngine().rate_match(
            archive, minutes=[16, 17], probabilities=[0.6, 0.65]
        )
        self.assertTrue(
            all(
                player["impact"]["components"]["objectives"] == 0
                for player in rated["players"]
            )
        )
        self.assertGreater(rating_details(rated, [])["sharedTeamImpact"][100], 0)

    def test_missing_lane_or_snapshot_leaves_change_unattributed(self):
        archive = _build_match_archive(True)
        for frame in archive["timeline"]["info"]["frames"]:
            frame["participantFrames"] = {}
            frame["events"] = []
        archive["match"]["info"]["participants"][0]["teamPosition"] = ""
        rated = DualRatingEngine().rate_match(
            archive, minutes=[10, 14], probabilities=[0.15, 0.85]
        )
        self.assertAlmostEqual(rated["fallback_rate"], 0.1)
        self.assertAlmostEqual(rated["windows"][0]["unexplained"], 0.7)
        self.assertTrue(all(p["impact"]["net_impact"] == 0 for p in rated["players"]))


class PeerTests(unittest.TestCase):
    def test_dispersion_is_conditional_and_missing_rank_is_disclosed(self):
        rng = np.random.default_rng(42)
        baseline = PerformanceBaseline()
        rows = []
        for c in (1, 2):
            for _ in range(500):
                rows.append(
                    {
                        "role": "TOP",
                        "champion_id": c,
                        "matchup_champion_id": 3,
                        "metrics": dict(
                            zip(
                                METRIC_NAMES,
                                rng.normal(100, 1 if c == 1 else 12, len(METRIC_NAMES)),
                                strict=True,
                            )
                        ),
                    }
                )
        baseline.fit(rows)
        _, narrow, detail = baseline.predict(role="TOP", champion_id=1)
        _, wide, other = baseline.predict(role="TOP", champion_id=2, rank_mmr=2000)
        self.assertGreater(wide[0], 2 * narrow[0])
        self.assertFalse(detail["rank_observed"])
        self.assertTrue(other["rank_observed"])
        self.assertEqual(detail["role_support"], 1000)
        self.assertEqual(detail["distribution"], "empirical")
        self.assertEqual(detail["champion_role_support"], 500)
        self.assertGreater(
            baseline.residual_score("TOP", 0, 2, narrow[0]),
            baseline.residual_score("TOP", 0, 2, wide[0]),
        )

    def test_empirical_batch_and_service_percentiles_match(self):
        rng = np.random.default_rng(59)
        baseline = PerformanceBaseline()
        y = rng.normal(size=(15, len(METRIC_NAMES)))
        ids = np.ones(15, dtype=int)
        baseline.fit_role(
            "TOP",
            y,
            ids,
            ids + 1,
            np.full(15, "16.21"),
            np.full(15, 1300),
            ids * 25,
            np.zeros(15),
            np.zeros(15),
        )
        mu, sd, meta = baseline.predict(
            role="TOP",
            champion_id=1,
            matchup_champion_id=2,
            rank_mmr=1300,
            duration_min=25,
            patch="16.21",
        )
        self.assertEqual(meta["rank_role_support"], 15)
        batch, _, _ = baseline.metric_scores(
            "TOP", y - mu, np.broadcast_to(sd, y.shape)
        )
        single = [baseline.metric_scores("TOP", row - mu, sd)[0] for row in y]
        np.testing.assert_allclose(batch, single, atol=1e-12)

    def test_patch_specific_loadout_transfer_for_unseen_champion(self):
        baseline = PerformanceBaseline()
        tables = {
            "16.21": np.array([[0.0], [1.0], [-1.0], [1.0]]),
            "16.22": np.array([[0.0], [1.0], [-1.0], [-1.0]]),
        }
        champions = np.tile([1, 2], 100)
        y = np.tile((100 * (champions == 1))[:, None], (1, len(METRIC_NAMES)))
        baseline.fit_role(
            "TOP",
            y,
            champions,
            np.zeros(200, int),
            np.repeat(["16.21", "16.22"], 100),
            np.full(200, np.nan),
            np.full(200, 30),
            np.zeros(200),
            np.zeros(200),
            tables=tables,
        )
        old, _, meta = baseline.predict(role="TOP", champion_id=3, patch="16.21")
        new, _, _ = baseline.predict(role="TOP", champion_id=3, patch="16.22")
        self.assertGreater(old[0], new[0] + 80)
        self.assertTrue(meta["entity_transfer"])
        self.assertEqual(meta["champion_role_support"], 0)
