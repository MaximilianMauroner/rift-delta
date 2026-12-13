"""Unit tests for tools/calibration/pro_lake.py."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pro_lake import (
    ROLES,
    classify_league_tier,
    compute_game_xwin,
    load_pro_lake,
)

HEADER = [
    "gameid", "datacompleteness", "league", "year", "split", "playoffs", "date", "game", "patch",
    "participantid", "side", "position", "playername", "playerid", "teamname", "teamid",
    "firstPick", "champion",
    "ban1", "ban2", "ban3", "ban4", "ban5",
    "pick1", "pick2", "pick3", "pick4", "pick5",
    "gamelength", "result", "kills", "deaths", "assists", "teamkills", "teamdeaths",
    "firstblood", "firstdragon", "dragons", "opp_dragons", "elementaldrakes", "opp_elementaldrakes",
    "infernals", "mountains", "clouds", "oceans", "chemtechs", "hextechs", "elders", "opp_elders",
    "firstherald", "heralds", "opp_heralds", "void_grubs", "opp_void_grubs",
    "firstbaron", "barons", "opp_barons", "atakhans", "opp_atakhans",
    "firsttower", "towers", "opp_towers", "firstmidtower", "firsttothreetowers",
    "turretplates", "opp_turretplates", "inhibitors", "opp_inhibitors",
    "damagetochampions", "dpm", "damageshare", "damagetotowers",
    "wardsplaced", "wpm", "wardskilled", "wcpm", "controlwardsbought", "visionscore", "vspm",
    "totalgold", "earnedgold", "earned gpm", "earnedgoldshare", "goldspent", "gspd", "gpr",
    "total cs", "minionkills", "monsterkills", "monsterkillsownjungle", "monsterkillsenemyjungle", "cspm",
    "golddiffat10", "xpdiffat10", "csdiffat10",
    "golddiffat15", "xpdiffat15", "csdiffat15",
    "golddiffat20", "xpdiffat20", "csdiffat20",
    "golddiffat25", "xpdiffat25", "csdiffat25",
]


def _row(values: dict[str, object]) -> str:
    return ",".join(str(values.get(c, "")) for c in HEADER)


def _make_game_rows(
    gid: str,
    league: str,
    date_str: str,
    game_num: int,
    blue: str,
    red: str,
    blue_won: bool,
    *,
    patch: str = "15.05",
    playoffs: int = 0,
    first_pick_blue: int = 1,
    blue_champs: tuple[str, ...] = ("Rumble", "Vi", "Azir", "Varus", "Rakan"),
    red_champs: tuple[str, ...] = ("K'Sante", "Sejuani", "Orianna", "Jinx", "Nautilus"),
    gamelength: int = 1800,
    gspd: float = 0.08,
    gd15: float = 1500.0,
) -> list[str]:
    sign = 1.0 if blue_won else -1.0
    shared = dict(
        gameid=gid, datacompleteness="complete", league=league, year=2025,
        split="Spring", playoffs=playoffs, date=date_str, game=game_num, patch=patch,
        gamelength=gamelength,
    )
    rows = [
        _row({
            **shared, "participantid": 100, "side": "Blue", "position": "team",
            "teamname": blue, "teamid": f"t:{blue}", "firstPick": first_pick_blue,
            "ban1": "Skarner", "ban2": "Kalista", "ban3": "Corki", "ban4": "Poppy", "ban5": "Braum",
            "pick1": blue_champs[0], "pick2": blue_champs[1], "pick3": blue_champs[2],
            "pick4": blue_champs[3], "pick5": blue_champs[4],
            "result": 1 if blue_won else 0,
            "kills": 16 if blue_won else 8, "deaths": 8 if blue_won else 16, "assists": 35,
            "teamkills": 16 if blue_won else 8, "teamdeaths": 8 if blue_won else 16,
            "firstblood": 1 if blue_won else 0, "firstdragon": 1 if blue_won else 0,
            "dragons": 3 if blue_won else 1, "opp_dragons": 1 if blue_won else 3,
            "barons": 1 if blue_won else 0, "opp_barons": 0 if blue_won else 1,
            "towers": 8 if blue_won else 3, "opp_towers": 3 if blue_won else 8,
            "void_grubs": 4 if blue_won else 2, "opp_void_grubs": 2 if blue_won else 4,
            "turretplates": 6 if blue_won else 2, "opp_turretplates": 2 if blue_won else 6,
            "inhibitors": 2 if blue_won else 0, "opp_inhibitors": 0 if blue_won else 2,
            "gspd": sign * abs(gspd), "gpr": sign * 1.2,
            "golddiffat10": sign * abs(gd15) * 0.5, "xpdiffat10": sign * 400, "csdiffat10": sign * 12,
            "golddiffat15": sign * abs(gd15), "xpdiffat15": sign * 900, "csdiffat15": sign * 24,
            "golddiffat20": sign * abs(gd15) * 1.6, "xpdiffat20": sign * 1500, "csdiffat20": sign * 35,
            "golddiffat25": sign * abs(gd15) * 2.2, "xpdiffat25": sign * 2100, "csdiffat25": sign * 45,
        }),
        _row({
            **shared, "participantid": 200, "side": "Red", "position": "team",
            "teamname": red, "teamid": f"t:{red}", "firstPick": 1 - first_pick_blue,
            "ban1": "Maokai", "ban2": "Taliyah", "ban3": "Gnar", "ban4": "Jayce", "ban5": "Leona",
            "pick1": red_champs[0], "pick2": red_champs[1], "pick3": red_champs[2],
            "pick4": red_champs[3], "pick5": red_champs[4],
            "result": 0 if blue_won else 1,
            "kills": 8 if blue_won else 16, "deaths": 16 if blue_won else 8, "assists": 20,
            "teamkills": 8 if blue_won else 16, "teamdeaths": 16 if blue_won else 8,
            "firstblood": 0 if blue_won else 1, "firstdragon": 0 if blue_won else 1,
            "dragons": 1 if blue_won else 3, "opp_dragons": 3 if blue_won else 1,
            "barons": 0 if blue_won else 1, "opp_barons": 1 if blue_won else 0,
            "towers": 3 if blue_won else 8, "opp_towers": 8 if blue_won else 3,
            "void_grubs": 2 if blue_won else 4, "opp_void_grubs": 4 if blue_won else 2,
            "turretplates": 2 if blue_won else 6, "opp_turretplates": 6 if blue_won else 2,
            "inhibitors": 0 if blue_won else 2, "opp_inhibitors": 2 if blue_won else 0,
            "gspd": -sign * abs(gspd), "gpr": -sign * 1.2,
            "golddiffat10": -sign * abs(gd15) * 0.5, "xpdiffat10": -sign * 400, "csdiffat10": -sign * 12,
            "golddiffat15": -sign * abs(gd15), "xpdiffat15": -sign * 900, "csdiffat15": -sign * 24,
            "golddiffat20": -sign * abs(gd15) * 1.6, "xpdiffat20": -sign * 1500, "csdiffat20": -sign * 35,
            "golddiffat25": -sign * abs(gd15) * 2.2, "xpdiffat25": -sign * 2100, "csdiffat25": -sign * 45,
        }),
    ]
    positions = ("top", "jng", "mid", "bot", "sup")
    for side, team, champs, won, s_sign in (
        ("Blue", blue, blue_champs, blue_won, sign),
        ("Red", red, red_champs, not blue_won, -sign),
    ):
        for idx, (pos, champ) in enumerate(zip(positions, champs)):
            rows.append(
                _row({
                    **shared,
                    "participantid": (1 if side == "Blue" else 6) + idx,
                    "side": side,
                    "position": pos,
                    "playername": f"{team}_{pos}",
                    "playerid": f"p:{team}:{pos}",
                    "teamname": team,
                    "teamid": f"t:{team}",
                    "champion": champ,
                    "result": 1 if won else 0,
                    "kills": 3 if won else 1,
                    "deaths": 1 if won else 3,
                    "assists": 6,
                    "teamkills": 16 if won else 8,
                    "dpm": 500 + 80 * s_sign,
                    "cspm": 8.0 + 0.5 * s_sign,
                    "vspm": 1.8 + 0.2 * s_sign,
                    "golddiffat10": s_sign * 200,
                    "golddiffat15": s_sign * 350,
                    "golddiffat20": s_sign * 500,
                    "golddiffat25": s_sign * 650,
                })
            )
    return rows


class ProLakeTest(unittest.TestCase):
    def test_chronological_loading_all_tiers_series_and_fearless_pool(self):
        lines = [",".join(HEADER)]
        # Out-of-order rows across Tier-1 (LCK), Tier-2 (LCKC), and International (MSI).
        lines.extend(_make_game_rows(
            "g-msi", "MSI", "2025-05-10 12:00:00", 1, "T1", "BLG", True,
            first_pick_blue=0,
        ))
        lines.extend(_make_game_rows(
            "g-lck-2", "LCK", "2025-02-01 11:00:00", 2, "GEN", "T1", False,
            blue_champs=("Gnar", "Wukong", "Ahri", "Kai'Sa", "Leona"),
            red_champs=("Renekton", "Lee Sin", "Syndra", "Xayah", "Braum"),
        ))
        lines.extend(_make_game_rows(
            "g-lck-1", "LCK", "2025-02-01 10:00:00", 1, "T1", "GEN", True,
        ))
        lines.extend(_make_game_rows(
            "g-lckc-1", "LCKC", "2025-02-02 09:00:00", 1, "T1A", "GENA", True,
        ))
        lines.extend(_make_game_rows(
            "g-lpl-1", "LPL", "2025-02-03 09:00:00", 1, "BLG", "TES", True,
        ))

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "sample.csv"
            p.write_text("\n".join(lines), encoding="utf-8")
            lake = load_pro_lake(p)

        self.assertEqual(len(lake.games), 5)
        self.assertEqual([g.game_id for g in lake.games], ["g-lck-1", "g-lck-2", "g-lckc-1", "g-lpl-1", "g-msi"])
        self.assertEqual(lake.leagues, {"LCK": 2, "LCKC": 1, "LPL": 1, "MSI": 1})
        self.assertEqual(classify_league_tier("LCK"), "tier1")
        self.assertEqual(classify_league_tier("LCKC"), "tier2")
        self.assertEqual(classify_league_tier("MSI"), "international")

        # Series grouping: g-lck-1 and g-lck-2 belong to the same Bo3 series.
        g1, g2 = lake.games[0], lake.games[1]
        self.assertEqual(g1.series_id, g2.series_id)
        self.assertEqual(g1.series_best_of, 3)
        self.assertEqual(len(g1.prior_series_champions), 0)
        # Fearless pool for game 2 contains all 10 champions picked in game 1.
        self.assertEqual(len(g2.prior_series_champions), 10)
        self.assertIn("Azir", g2.prior_series_champions)
        self.assertIn("Jinx", g2.prior_series_champions)

        # Causal home league resolution for MSI uses prior domestic games only.
        msi = lake.games[4]
        self.assertEqual(msi.blue_home_league, "LCK")
        self.assertEqual(msi.red_home_league, "LPL")
        self.assertEqual(msi.draft.first_pick_side, "red")
        self.assertEqual(tuple(p.role for p in msi.blue_players), ROLES)

    def test_xwin_antisymmetry_under_side_swap(self):
        lines = [",".join(HEADER)]
        lines.extend(_make_game_rows("g1", "LCK", "2025-02-01 10:00:00", 1, "T1", "GEN", True, gspd=0.11, gd15=2400))
        lines.extend(_make_game_rows("g2", "LCK", "2025-02-01 11:00:00", 1, "GEN", "T1", False, gspd=0.11, gd15=2400))
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "swap.csv"
            p.write_text("\n".join(lines), encoding="utf-8")
            lake = load_pro_lake(p)
        xw1 = compute_game_xwin(lake.games[0])
        xw2 = compute_game_xwin(lake.games[1])
        self.assertGreater(xw1, 0.75)
        self.assertAlmostEqual(xw1 + xw2, 1.0, places=10)


if __name__ == "__main__":
    unittest.main()
