"""Unit tests for tools/calibration/pro_draft_grader.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_draft_grader import DraftModelConfig, ProDraftGrader, _draft_turn_schedule
from pro_lake import load_pro_lake
from tests.test_pro_lake import HEADER, _make_game_rows


def _build_lake(game_specs: list[dict]):
    lines = [",".join(HEADER)]
    for spec in game_specs:
        lines.extend(_make_game_rows(**spec))
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "draft.csv"
        p.write_text("\n".join(lines), encoding="utf-8")
        return load_pro_lake(p)


class ProDraftGraderTest(unittest.TestCase):
    def test_draft_components_and_post_draft_exact_team_swap_antisymmetry(self):
        # Train on games where OP comp ("Rumble", "Vi", "Azir", "Varus", "Rakan") beats weak comp.
        op_comp = ("Rumble", "Vi", "Azir", "Varus", "Rakan")
        weak_comp = ("Garen", "Teemo", "Malzahar", "Ashe", "Yuumi")
        specs = []
        for i in range(24):
            if i % 2 == 0:
                specs.append(dict(
                    gid=f"d-{i}", league="LCK", date_str=f"2025-02-{(i % 20) + 1:02d} 10:00:00",
                    game_num=1, blue="TeamA", red="TeamB", blue_won=True,
                    blue_champs=op_comp, red_champs=weak_comp,
                ))
            else:
                specs.append(dict(
                    gid=f"d-{i}", league="LCK", date_str=f"2025-02-{(i % 20) + 1:02d} 12:00:00",
                    game_num=1, blue="TeamB", red="TeamA", blue_won=False,
                    blue_champs=weak_comp, red_champs=op_comp,
                ))
        lake = _build_lake(specs)
        pre = np.full(len(lake.games), 0.5, dtype=np.float64)
        grader = ProDraftGrader(DraftModelConfig(reg_champ_role=4.0, draft_scale_reg=1.0)).fit(lake.games, pre)

        c_ab = grader.raw_draft_components_from_lineups(op_comp, weak_comp, patch="15.05")
        c_ba = grader.raw_draft_components_from_lineups(weak_comp, op_comp, patch="15.05")
        for key in c_ab:
            self.assertAlmostEqual(c_ab[key], -c_ba[key], places=12, msg=f"{key} broke antisymmetry")

        g_by_id = {g.game_id: g for g in lake.games}
        p_ab, dz_ab, _ = grader.predict_post_draft(g_by_id["d-0"], 0.5)
        p_ba, dz_ba, _ = grader.predict_post_draft(g_by_id["d-1"], 0.5)
        self.assertGreater(p_ab, 0.5)
        self.assertAlmostEqual(dz_ab, -dz_ba, places=10)
        self.assertAlmostEqual(p_ab + p_ba, 1.0, places=10)

    def test_turn_by_turn_grading_and_fearless_draft_legality(self):
        # Build a 2-game series so game 2 has 10 Fearless prior-series champions excluded!
        g1_blue = ("Rumble", "Vi", "Azir", "Varus", "Rakan")
        g1_red = ("K'Sante", "Sejuani", "Orianna", "Jinx", "Nautilus")
        g2_blue = ("Gnar", "Wukong", "Ahri", "Kai'Sa", "Leona")
        g2_red = ("Renekton", "Lee Sin", "Syndra", "Xayah", "Braum")
        specs = []
        for rep in range(10):
            specs.append(dict(
                gid=f"tr-{rep}-a", league="LCK", date_str=f"2025-02-{rep + 1:02d} 10:00:00",
                game_num=1, blue="T1", red="GEN", blue_won=(rep % 2 == 0),
                blue_champs=g1_blue, red_champs=g1_red,
            ))
            specs.append(dict(
                gid=f"tr-{rep}-b", league="LCK", date_str=f"2025-02-{rep + 1:02d} 11:00:00",
                game_num=2, blue="GEN", red="T1", blue_won=(rep % 2 == 1),
                blue_champs=g2_blue, red_champs=g2_red, first_pick_blue=0,
            ))
        lake = _build_lake(specs)
        pre = np.full(len(lake.games), 0.5, dtype=np.float64)
        grader = ProDraftGrader(DraftModelConfig(reg_champ_role=4.0)).fit(lake.games, pre)

        # Grade game 2 (which has red firstPick AND 10 Fearless-banned champions from game 1).
        g2 = lake.games[1]
        ev = grader.grade_draft(g2, 0.5)
        self.assertEqual(ev.first_pick_side, "red")
        self.assertEqual(ev.fearless_excluded_count, 10)
        self.assertEqual(len(ev.turns), 20)
        # First turn must be a Red ban when red has first pick.
        self.assertEqual(ev.turns[0].side, "red")
        self.assertEqual(ev.turns[0].action, "ban")
        # No recommended best_alternative on ANY turn may be a Fearless-banned champion from game 1!
        for turn in ev.turns:
            self.assertNotIn(
                turn.best_alternative,
                g2.prior_series_champions,
                f"Turn {turn.turn} recommended illegal Fearless-banned champion {turn.best_alternative}",
            )
            self.assertGreaterEqual(turn.regret_wp, 0.0)
            self.assertIn(turn.grade, {"A+", "A", "B+", "B", "C", "D", "F"})

        # Verify schedule has exactly 10 bans and 10 picks for both first-pick orientations.
        for fp in ("blue", "red"):
            sched = _draft_turn_schedule(fp)
            self.assertEqual(len(sched), 20)
            self.assertEqual(sum(1 for _, act, _, _ in sched if act == "ban"), 10)
            self.assertEqual(sum(1 for _, act, _, _ in sched if act == "pick"), 10)


if __name__ == "__main__":
    unittest.main()
