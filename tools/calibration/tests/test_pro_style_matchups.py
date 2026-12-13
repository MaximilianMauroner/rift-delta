"""Unit tests for tools/calibration/pro_style_matchups.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_lake import load_pro_lake
from pro_style_matchups import (
    N_AXES,
    ProStyleMatchupEngine,
    ProStyleTracker,
    STYLE_AXES,
    StyleConfig,
    skew_features,
    skew_matrix_from_params,
)
from tests.test_pro_lake import HEADER, _make_game_rows


def _build_lake(game_specs: list[dict]):
    lines = [",".join(HEADER)]
    for spec in game_specs:
        lines.extend(_make_game_rows(**spec))
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "style.csv"
        p.write_text("\n".join(lines), encoding="utf-8")
        return load_pro_lake(p)


class ProStyleMatchupsTest(unittest.TestCase):
    def test_skew_symmetric_bilinear_exact_antisymmetry_and_self_null(self):
        rng = np.random.default_rng(42)
        params = rng.normal(0.0, 0.3, size=10)
        M = skew_matrix_from_params(params)
        np.testing.assert_allclose(M + M.T, np.zeros((N_AXES, N_AXES)), atol=1e-14)

        engine = ProStyleMatchupEngine()
        engine.skew_params = params
        engine.M = M

        s_a = rng.normal(0.0, 1.0, size=N_AXES)
        s_b = rng.normal(0.0, 1.0, size=N_AXES)
        np.testing.assert_allclose(skew_features(s_a, s_b), -skew_features(s_b, s_a), atol=1e-14)
        self.assertAlmostEqual(engine.style_logit(s_a, s_b), -engine.style_logit(s_b, s_a), places=13)
        self.assertAlmostEqual(engine.style_logit(s_a, s_a), 0.0, places=14)

        rep_ab = engine.predict_matchup("TeamA", "TeamB", 0.40, s_a=s_a, s_b=s_b)
        rep_ba = engine.predict_matchup("TeamB", "TeamA", 0.60, s_a=s_b, s_b=s_a)
        self.assertAlmostEqual(rep_ab.style_logit_a, -rep_ba.style_logit_a, places=13)
        self.assertAlmostEqual(rep_ab.style_adjusted_prob_a + rep_ba.style_adjusted_prob_a, 1.0, places=12)
        self.assertEqual(rep_ab.underdog, "TeamA")
        self.assertEqual(rep_ba.underdog, "TeamA")
        self.assertAlmostEqual(rep_ab.underdog_upset_shift, rep_ba.underdog_upset_shift, places=12)

    def test_causal_walk_forward_styles_have_zero_future_leakage(self):
        base_specs = [
            dict(gid="g1", league="LCK", date_str="2025-02-01 10:00:00", game_num=1, blue="FastTeam", red="SlowTeam", blue_won=True, gamelength=1500, gd15=3500),
            dict(gid="g2", league="LCK", date_str="2025-02-05 10:00:00", game_num=1, blue="FastTeam", red="SlowTeam", blue_won=True, gamelength=1550, gd15=3200),
        ]
        lake_a = _build_lake(base_specs)
        lake_b = _build_lake(base_specs + [
            dict(gid="g3", league="LCK", date_str="2025-02-10 10:00:00", game_num=1, blue="SlowTeam", red="FastTeam", blue_won=True, gamelength=2700, gd15=-2000),
        ])
        sb_a, sr_a = ProStyleTracker().walk_forward_styles(lake_a)
        sb_b, sr_b = ProStyleTracker().walk_forward_styles(lake_b)
        np.testing.assert_allclose(sb_a, sb_b[:2], atol=1e-12)
        np.testing.assert_allclose(sr_a, sr_b[:2], atol=1e-12)
        # First game must have zero style (cold start, no future leakage).
        np.testing.assert_array_equal(sb_a[0], np.zeros(N_AXES))
        np.testing.assert_array_equal(sr_a[0], np.zeros(N_AXES))

    def test_upset_threat_detection_and_plain_language_drivers(self):
        engine = ProStyleMatchupEngine(StyleConfig(reg_bilinear=1.0))
        # Synthesize data where Early Tempo (axis 0) beats Scaling (axis 3): M[0, 3] > 0.
        rng = np.random.default_rng(7)
        n = 400
        s_blue = rng.normal(0.0, 1.0, size=(n, N_AXES))
        s_red = rng.normal(0.0, 1.0, size=(n, N_AXES))
        pre = np.full(n, 0.5, dtype=np.float64)
        true_z = 0.8 * (s_blue[:, 0] * s_red[:, 3] - s_blue[:, 3] * s_red[:, 0])
        y = (rng.random(n) < (1.0 / (1.0 + np.exp(-true_z)))).astype(np.float64)
        engine.fit_bilinear(s_blue, s_red, pre, y)

        # Verify M[0, 3] > 0 learned cleanly and M is skew-symmetric.
        self.assertGreater(engine.M[0, 3], 0.3)
        self.assertAlmostEqual(engine.M[0, 3], -engine.M[3, 0], places=12)

        # Underdog ("EarlyUnderdog") has strong Early Tempo (+2.0) vs Favorite ("LateFav") Scaling (+2.0).
        s_underdog = np.array([2.0, 0.0, 0.0, -0.5, 0.0])
        s_fav = np.array([-0.5, 0.0, 0.0, 2.0, 0.0])
        report = engine.predict_matchup("EarlyUnderdog", "LateFav", 0.35, s_a=s_underdog, s_b=s_fav)
        self.assertEqual(report.underdog, "EarlyUnderdog")
        self.assertGreater(report.underdog_upset_shift, 0.03)
        self.assertEqual(report.upset_threat_level, "high")
        self.assertGreater(len(report.drivers), 0)
        self.assertIn(STYLE_AXES[0], report.drivers[0].description)
        self.assertIn(STYLE_AXES[3], report.drivers[0].description)


if __name__ == "__main__":
    unittest.main()
