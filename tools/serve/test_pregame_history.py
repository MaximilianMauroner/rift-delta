import unittest

import numpy as np

from tools.serve.pregame_history import contrast, history_slice, prior_evidence
from tools.serve.raw_hybrid import RawHybrid, player_key, pregame


class PregameTests(unittest.TestCase):
    def setUp(self):
        self.ids = np.tile(np.arange(10), (4, 1))
        self.champs = self.ids + 1
        self.start = np.array([100, 200, 201, 301])
        self.end = np.array([200, 250, 300, 400])
        rng = np.random.default_rng(42)
        self.performance = rng.normal(size=(4, 10, 4))
        self.ratings = rng.uniform(size=(4, 10, 17))
        self.wins = np.array([1, 0, 1, 1])

    def build(self):
        return prior_evidence(
            self.ids,
            self.champs,
            self.start,
            self.end,
            self.performance,
            self.wins,
            self.ratings,
        )

    def test_completed_games_only_and_corruption_control(self):
        observed = self.build()
        np.testing.assert_array_equal(observed[:2], 0)
        self.assertTrue(observed[2].any())
        self.wins[2:] = 0
        self.ratings[2:] = 5000
        self.performance[2:] = -100
        corrupt = self.build()
        np.testing.assert_allclose(observed[:3], corrupt[:3], atol=1e-6)
        self.assertFalse(np.allclose(observed[3], corrupt[3]))

    def test_permuting_current_lane_slots_keeps_player_evidence(self):
        observed = self.build()
        order = np.array([2, 4, 0, 1, 3, 7, 5, 8, 9, 6])
        self.ids[-1] = self.ids[-1, order]
        self.champs[-1] = self.champs[-1, order]
        np.testing.assert_allclose(observed[-1, order], self.build()[-1], atol=1e-6)

    def test_forecast_symmetric_when_complete_or_one_sided(self):
        games = {
            "history": np.ones((4, 10, 18), np.float32),
            "pregame_extra": self.build(),
        }
        hist = history_slice(games, slice(None))
        size = contrast(hist).shape[1]
        params = {
            "champion": np.arange(11) / 100,
            "history": np.ones(size) * 0.001,
            "one_side": np.ones(size) * 0.002,
            "roles": np.full((11, 5), 0.2),
            "role_coef": np.array([0.1]),
        }
        basic = games["history"]
        padded = hist.copy()
        padded[:, :, 18:] = 0
        np.testing.assert_array_equal(
            pregame(params, self.champs, basic), pregame(params, self.champs, padded)
        )
        for side in (slice(0, 0), slice(5, 10)):
            hist[:, side] = 0
            observed = pregame(params, self.champs, hist)
            reverse = pregame(
                params, np.roll(self.champs, 5, axis=1), np.roll(hist, 5, axis=1)
            )
            np.testing.assert_allclose(observed + reverse, 1, atol=1e-6)
            no_history = pregame(params, self.champs, np.zeros_like(hist))
            np.testing.assert_array_equal(observed[:, 0], no_history[:, 0])
            np.testing.assert_array_equal(no_history[:, 0], no_history[:, 1])

    def test_prior_keeps_timeline_schema_and_resets_pick_history(self):
        model = RawHybrid.__new__(RawHybrid)
        key = player_key("KR_1", 100, "player")
        model.prior = np.array(
            [(key, np.ones(102), 1)],
            dtype=[("key", "S16"), ("history", "f4", 102), ("champion", "i4")],
        )
        record = {
            "match": {"metadata": {"matchId": "KR_1"}, "info": {"gameCreation": 100}}
        }
        players = [{"puuid": "player", "championId": 1}] + [{}] * 9
        self.assertEqual(model.histories(record, players).shape, (10, 18))
        self.assertTrue(model.histories(record, players, extended=True)[0].all())
        players[0]["championId"] = 10
        result = model.histories(record, players, extended=True)[0]
        np.testing.assert_array_equal(result[[18, 19, 21, 33, 39]], 1)
        np.testing.assert_array_equal(result[[2, 4, 20, 22, 38, 40, 46]], 0)
        np.testing.assert_array_equal(result[47:], 1)
