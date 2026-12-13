"""Unit tests for tools/calibration/pro_player_rapm.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_lake import load_pro_lake
from pro_player_rapm import ProPlayerRAPMEngine, RAPMConfig
from tests.test_pro_lake import HEADER, _make_game_rows


def _build_lake(game_specs: list[dict]):
    lines = [",".join(HEADER)]
    for spec in game_specs:
        lines.extend(_make_game_rows(**spec))
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "rapm.csv"
        p.write_text("\n".join(lines), encoding="utf-8")
        return load_pro_lake(p)


class ProPlayerRAPMTest(unittest.TestCase):
    def test_rapm_ranks_strong_carry_above_weak_and_handles_transfers(self):
        # Create a 4-team league where team "Alpha" dominates and "Delta" struggles,
        # plus mixed scrim/swap games so players are identifiable.
        specs = []
        matchups = [
            ("Alpha", "Beta", True),
            ("Alpha", "Gamma", True),
            ("Alpha", "Delta", True),
            ("Beta", "Gamma", True),
            ("Beta", "Delta", True),
            ("Gamma", "Delta", True),
        ]
        day = 1
        for rep in range(4):
            for a, b, a_won in matchups:
                blue, red, b_won = (a, b, a_won) if rep % 2 == 0 else (b, a, not a_won)
                specs.append(dict(
                    gid=f"m-{day}",
                    league="LCK",
                    date_str=f"2025-02-{(day % 28) + 1:02d} {10 + (day % 8):02d}:00:00",
                    game_num=1,
                    blue=blue,
                    red=red,
                    blue_won=b_won,
                    gspd=0.10,
                    gd15=2200,
                ))
                day += 1

        lake = _build_lake(specs)
        rapm = ProPlayerRAPMEngine(RAPMConfig(reg_player=4.0)).fit(lake.games)

        alpha_mid, _ = rapm.player_value("p:Alpha:mid", "Mid")
        delta_mid, _ = rapm.player_value("p:Delta:mid", "Mid")
        self.assertGreater(alpha_mid, delta_mid)
        self.assertGreater(alpha_mid, 0.0)
        self.assertLess(delta_mid, 0.0)

        # Single-player upgrade transfer: Delta replaces Delta_mid with Alpha_mid.
        single = rapm.attribute_transfer(
            outgoing_players=[("p:Delta:mid", "Mid")],
            incoming_players=[("p:Alpha:mid", "Mid")],
        )
        self.assertGreater(single.delta_value, 0.0)
        self.assertGreater(single.win_prob_delta_vs_even, 0.0)
        self.assertFalse(single.simultaneous_swap)
        self.assertLess(single.ci_low, single.delta_value)
        self.assertGreater(single.ci_high, single.delta_value)

        # Simultaneous 2-player swap flags collinearity and simultaneous_swap=True.
        multi = rapm.attribute_transfer(
            outgoing_players=[("p:Delta:mid", "Mid"), ("p:Delta:jng", "Jungle")],
            incoming_players=[("p:Alpha:mid", "Mid"), ("p:Alpha:jng", "Jungle")],
        )
        self.assertTrue(multi.simultaneous_swap)
        self.assertGreater(multi.delta_value, single.delta_value)
        self.assertGreater(multi.joint_std_error, 0.0)

        # Player dependency: replacing Alpha's mid with league average drops win prob.
        alpha_roster = [(f"p:Alpha:{pos}", role) for pos, role in zip(("top", "jng", "mid", "bot", "sup"), ("Top", "Jungle", "Mid", "Bot", "Support"))]
        dep = rapm.player_dependency(alpha_roster, "p:Alpha:mid", league="LCK")
        self.assertGreater(dep.win_prob_drop, 0.0)
        self.assertLess(dep.win_prob_drop_ci_low, dep.win_prob_drop)
        self.assertGreater(dep.win_prob_drop_ci_high, dep.win_prob_drop)

    def test_targeted_ban_depletion_penalizes_narrow_pool_more_than_deep_pool(self):
        # Narrow-pool mid plays only 2 champions (Azir, Orianna); deep-pool mid plays 8 distinct champions.
        narrow_champs = ["Azir", "Orianna"]
        deep_champs = ["Azir", "Orianna", "Ahri", "Syndra", "Taliyah", "Corki", "Hwei", "Viktor"]
        specs = []
        for i in range(16):
            nc = narrow_champs[i % len(narrow_champs)]
            dc = deep_champs[i % len(deep_champs)]
            specs.append(dict(
                gid=f"n-{i}", league="LCK", date_str=f"2025-02-{(i % 20) + 1:02d} 10:00:00",
                game_num=1, blue="NarrowTeam", red="Opp", blue_won=True,
                blue_champs=("Rumble", "Vi", nc, "Varus", "Rakan"),
            ))
            specs.append(dict(
                gid=f"d-{i}", league="LCK", date_str=f"2025-02-{(i % 20) + 1:02d} 12:00:00",
                game_num=1, blue="DeepTeam", red="Opp", blue_won=True,
                blue_champs=("Rumble", "Vi", dc, "Varus", "Rakan"),
            ))
        lake = _build_lake(specs)
        rapm = ProPlayerRAPMEngine(RAPMConfig(reg_player=4.0)).fit(lake.games)

        ban_narrow = rapm.targeted_ban_depletion("p:NarrowTeam:mid", "Mid", top_n_bans=3)
        ban_deep = rapm.targeted_ban_depletion("p:DeepTeam:mid", "Mid", top_n_bans=3)
        self.assertEqual(ban_narrow.distinct_champions, 2)
        self.assertEqual(ban_deep.distinct_champions, 8)
        self.assertAlmostEqual(ban_narrow.top_n_pick_share, 1.0, places=6)
        self.assertLess(ban_deep.top_n_pick_share, 0.5)
        self.assertGreater(ban_narrow.value_drop, ban_deep.value_drop)
        self.assertGreater(ban_narrow.win_prob_drop_vs_even, ban_deep.win_prob_drop_vs_even)

    def test_strict_as_of_cutoff_prevents_future_leakage(self):
        specs = [
            dict(gid="g1", league="LCK", date_str="2025-02-01 10:00:00", game_num=1, blue="A", red="B", blue_won=True),
            dict(gid="g2", league="LCK", date_str="2025-02-20 10:00:00", game_num=1, blue="A", red="B", blue_won=False, gspd=0.20, gd15=4500),
        ]
        lake = _build_lake(specs)
        cutoff = lake.games[0].series_completed_days + 0.01
        rapm_early = ProPlayerRAPMEngine().fit(lake.games, as_of_days=cutoff)
        rapm_only_g1 = ProPlayerRAPMEngine().fit(lake.games[:1], as_of_days=cutoff)
        for key in rapm_only_g1.ratings:
            self.assertAlmostEqual(rapm_early.ratings[key].value, rapm_only_g1.ratings[key].value, places=10)


if __name__ == "__main__":
    unittest.main()
