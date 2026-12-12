import json
import sys
import unittest
from pathlib import Path

import numpy as np

try:
    import torch
except ModuleNotFoundError as error:
    if error.name != "torch":
        raise
    raise unittest.SkipTest("Requires PyTorch") from error

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_mixture import combine, configs, experiment, series_probability


def fixture():
    rows = []
    for i in range(12):
        day = f"2025-01-{i+1:02d}"
        rows.append(dict(date=day, teamA="A", teamB="B", leagueA="L", leagueB="M",
                         event=i // 6, actual=int(i % 3 == 0), x=[0.] * 14,
                         info=dict(completed=day, gold=.04, kills=4)))
    return dict(rows=rows, folds=[dict(fit=list(range(6)), validation=list(range(6, 12)))],
                index=list(range(6, 12)), current=[.5]*6, neural=[.45]*6, gaussian=[.48]*6,
                opening=[True, False]*3, cross=[False]*4+[True]*2)


class MixtureTest(unittest.TestCase):
    def test_swaps_and_cross_region_guard(self):
        opening = np.array([True, False, True, False])
        cross = np.array([False, False, True, True])
        p = np.array([[.3]*4, [.7]*4, [.9]*4, [.6]*4])
        for config in configs():
            q = combine(config, opening, cross, *p)
            np.testing.assert_allclose(q + combine(config, opening, cross, *(1-p)), 1.)
            self.assertAlmostEqual(q[3], .3)
            self.assertAlmostEqual(q[2], .3 + config[-1] * .4)
        np.testing.assert_allclose(combine((1, 0, 0, 0, .5), opening, cross, *p[:3]), [.7, .9, .5, .3])
        with self.assertRaisesRegex(ValueError, "schedule forecast"):
            combine((1, 0, 0, .5, .5), opening, cross, *p[:3])

    def test_series_uses_one_opening_forecast_and_independent_continuations(self):
        self.assertAlmostEqual(series_probability(.7, .3, 1), .7)
        self.assertAlmostEqual(series_probability(.7, .3, 3), .7 * (1 - .7**2) + .3**3)
        for length in (1, 3, 5, 7):
            self.assertAlmostEqual(series_probability(.7, .4, length) + series_probability(.3, .6, length), 1)
        with self.assertRaises(ValueError):
            series_probability(.7, .3, 2)

    def test_selection_respects_the_validation_constraint(self):
        data = fixture()
        result = experiment(json.dumps(data).encode())
        self.assertEqual(len(result["trials"]), 24)
        eligible = [r for r in result["trials"] if r["cross"]["logLoss"] <= np.log(2)]
        self.assertEqual(len(eligible), result["eligible"])
        self.assertEqual(result["lock"]["config"], min(eligible, key=lambda r: r["pooled"]["logLoss"])["config"])

    def test_historical_replay_and_event_overlap_are_rejected(self):
        data = fixture()
        data["rows"][-1]["date"] = "2026-01-01"
        with self.assertRaisesRegex(ValueError, "2025"):
            experiment(json.dumps(data).encode())
        data = fixture()
        data["rows"][-1]["event"] = 0
        with self.assertRaisesRegex(ValueError, "Crossing"):
            experiment(json.dumps(data).encode())
        data = fixture()
        data["folds"][0]["fit"][0] = -1
        with self.assertRaisesRegex(ValueError, "indices"):
            experiment(json.dumps(data).encode())
