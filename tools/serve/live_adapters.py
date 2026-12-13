"""Live pure-NumPy model adapters connecting tools/serve/ to the merged Track 1B/1C/1D engines."""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import asdict
import math
from pathlib import Path
import sys
from types import SimpleNamespace
from typing import Any

import numpy as np

# Ensure Track 1B / 1C / 1D package roots are importable regardless of cwd.
_REPO_ROOT = Path(__file__).resolve().parents[2]
_TOOLS_ROOT = _REPO_ROOT / "tools"
for _folder in (
    _REPO_ROOT,
    _TOOLS_ROOT / "soloq" / "draft",
    _TOOLS_ROOT / "soloq" / "runes",
    _TOOLS_ROOT / "soloq" / "nn",
    _TOOLS_ROOT / "soloq" / "nn" / "pressure",
    _TOOLS_ROOT / "soloq",
    _TOOLS_ROOT / "calibration",
):
    _s = str(_folder)
    if _s not in sys.path:
        sys.path.append(_s)

# Track 1D: Draft (C4)
from causal_roles import ROLES as SOLOQ_ROLES, RolePrior
from draft_model import ConditionalPickPolicy, FactorizedDraftModel, infer_team_roles_soft
from recommend import recommend_draft

# Track 1C: Choices (C1/C3) + Runes
from tools.soloq.choices.build_paths import (
    SurvivalAwareBuildPathEvaluator,
    first_differing_slot,
)
from tools.soloq.choices.choice_engine import ChoiceContext, HierarchicalChoiceEngine
from tools.soloq.choices.kit_features import (
    CHAMPION_KIT_FEATURE_NAMES,
    ITEM_STAT_FEATURE_NAMES,
    ChampionKitProfile,
    ItemStatProfile,
    KitCatalog,
    kit_compatibility_prior,
    load_kit_catalog,
)
from tools.soloq.runes.estimate import STAT_SHARD_NAMES, decode_page, hierarchical_recommend

# Track 1D: World Model (C2) + Dual Rating Engine (C5)
from tools.soloq.world_model import CoachWorldModel, PlayerState, TeamObjectives, TimelineState, extract_causal_lobby_ranks, swap_timeline_state
from tools.soloq.choices.entity_encoder import ROLE_TO_INDEX
from tools.soloq.rating.engine import DualRatingEngine

# Track 1B: Pro Draft Grader + State Space + Style Matchups
from pro_draft_grader import DraftModelConfig, ProDraftGrader, _draft_turn_schedule
from pro_lake import DraftRecord as ProDraftRecord, ROLES as PRO_ROLES
from pro_state_space import ProStateSpaceEngine, StateSpaceConfig, series_win_probability_correlated
from pro_style_matchups import ProStyleMatchupEngine, StyleConfig

if __package__:
    from . import schemas as schema
else:
    from tools.serve import schemas as schema


SOLOQ_TO_PRO_ROLE = {
    "TOP": "Top",
    "JUNGLE": "Jungle",
    "MIDDLE": "Mid",
    "BOTTOM": "Bot",
    "UTILITY": "Support",
}

DEFAULT_ROSTER: dict[str, dict[int, str]] = {
    "TOP": {98: "Shen", 86: "Garen", 122: "Darius", 24: "Jax", 54: "Malphite", 266: "Aatrox", 114: "Fiora"},
    "JUNGLE": {64: "Lee Sin", 11: "Master Yi", 254: "Vi", 113: "Sejuani", 32: "Amumu", 121: "Kha'Zix"},
    "MIDDLE": {103: "Ahri", 99: "Lux", 134: "Syndra", 238: "Zed", 157: "Yasuo", 61: "Orianna"},
    "BOTTOM": {222: "Jinx", 51: "Caitlyn", 22: "Ashe", 145: "Kai'Sa", 81: "Ezreal", 236: "Lucian"},
    "UTILITY": {89: "Leona", 412: "Thresh", 117: "Lulu", 40: "Janna", 555: "Pyke", 267: "Nami"},
}
DEFAULT_NAMES = {str(cid): name for group in DEFAULT_ROSTER.values() for cid, name in group.items()}
TANKS = {"shen", "malphite", "sejuani", "amumu", "leona", "thresh", "ornn", "sion", "nautilus"}
MAGIC = {"ahri", "lux", "syndra", "orianna", "amumu", "malphite", "lulu", "janna", "nami", "viktor"}
KITS = {
    "tank": ([3047, 3068, 3075, 3065], [8437, 8446, 8473, 8451, 9104, 8299]),
    "mage": ([3020, 6655, 4645, 3089], [8214, 8226, 8210, 8237, 8345, 8347]),
    "fighter": ([3047, 3078, 3053, 6333], [8010, 9111, 9104, 8299, 8473, 8451]),
    "marksman": ([3006, 6672, 3031, 3036], [8005, 8009, 9104, 8014, 8233, 8236]),
    "enchanter": ([3158, 6617, 3504, 3107], [8214, 8226, 8210, 8237, 8463, 8453]),
    "engage": ([3047, 3190, 3109, 3050], [8439, 8463, 8473, 8242, 8345, 8347]),
}


def _key(c: Any, names: dict[str, str] | None = None) -> str:
    lookup = names or DEFAULT_NAMES
    return lookup.get(str(c), str(c)).casefold()


def _kit_family(c: Any, role: str, names: dict[str, str] | None = None) -> str:
    k = _key(c, names)
    if role == "UTILITY":
        return "engage" if k in TANKS or k == "pyke" else "enchanter"
    if k in TANKS:
        return "tank"
    if k in MAGIC or (role == "MIDDLE" and k not in {"zed", "yasuo", "yone", "talon"}):
        return "mage"
    return "marksman" if role == "BOTTOM" else "fighter"


def _comp_profile(cid: int, role: str, names: dict[str, str]) -> np.ndarray:
    fam = _kit_family(cid, role, names)
    if fam == "tank":
        return np.array([0.40, 0.55, 0.05, 0.85, 0.20, 0.95], dtype=np.float64)
    if fam == "engage":
        return np.array([0.35, 0.60, 0.05, 0.92, 0.25, 0.85], dtype=np.float64)
    if fam == "mage":
        return np.array([0.10, 0.85, 0.05, 0.65, 0.82, 0.20], dtype=np.float64)
    if fam == "enchanter":
        return np.array([0.15, 0.80, 0.05, 0.60, 0.78, 0.18], dtype=np.float64)
    if fam == "marksman":
        return np.array([0.82, 0.13, 0.05, 0.25, 0.90, 0.15], dtype=np.float64)
    return np.array([0.78, 0.14, 0.08, 0.45, 0.28, 0.55], dtype=np.float64)


# ---------------------------------------------------------------------------
# 1. Live Coach Draft Adapter (Track 1D: tools/soloq/draft/)
# ---------------------------------------------------------------------------
class LiveDraftAdapter:
    MODEL_VERSION = "factorized-draft-45pair-v1"
    SOURCE_PATH = _TOOLS_ROOT / "soloq" / "draft" / "recommend.py"

    def __init__(self, rows: list[dict[str, Any]] | None = None) -> None:
        self.rows = list(rows or [])
        self.names: dict[str, str] = dict(DEFAULT_NAMES)
        self.name_to_id: dict[str, int] = {name.casefold(): int(cid) for cid, name in self.names.items()}
        self.role_counts: dict[int, np.ndarray] = defaultdict(lambda: np.zeros(5, dtype=np.float64))
        self.policy_counts: list[Counter] = [Counter() for _ in range(5)]
        self.record_counts: dict[tuple[int, str], Counter] = defaultdict(Counter)

        for r_idx, role in enumerate(SOLOQ_ROLES):
            for cid in DEFAULT_ROSTER[role]:
                self.role_counts[cid][r_idx] += 20.0
                self.policy_counts[r_idx][cid] += 20

        for row in self.rows:
            cid = row.get("championId")
            role = row.get("role")
            if not isinstance(cid, int) or role not in SOLOQ_ROLES:
                continue
            cname = str(row.get("champion") or cid)
            self.names[str(cid)] = cname
            self.name_to_id[cname.casefold()] = cid
            r_idx = SOLOQ_ROLES.index(role)
            games = max(1, int(row.get("games", 1)))
            wins = int(row.get("wins", 0))
            self.role_counts[cid][r_idx] += games
            self.policy_counts[r_idx][cid] += games
            self.record_counts[(cid, role)].update(games=games, wins=wins)

        vocab = sorted(self.role_counts.keys())
        comp_profiles: dict[int, np.ndarray] = {}
        for cid in vocab:
            primary_role = SOLOQ_ROLES[int(np.argmax(self.role_counts[cid]))]
            comp_profiles[cid] = _comp_profile(cid, primary_role, self.names)

        self.role_prior = RolePrior(dict(self.role_counts), smoothing=0.5)
        self.policy = ConditionalPickPolicy(
            self.policy_counts,
            [{} for _ in range(5)],
            [{} for _ in range(5)],
            alpha_ally=0.15,
            alpha_enemy=0.15,
            temperature=1.0,
        )
        self.model = FactorizedDraftModel(vocab, rank=8, comp_profiles=comp_profiles, seed=42)
        # Seed composition weights + observed champion-role empirical-Bayes priors so scoring is non-degenerate.
        self.model.w_comp = np.array([0.04, 0.04, 0.02, 0.14, 0.10, 0.04, 0.12], dtype=np.float64)
        for (cid, role), stats in self.record_counts.items():
            idx = self.model.champ_to_idx.get(cid)
            if idx:
                r_idx = SOLOQ_ROLES.index(role)
                p = (stats["wins"] + 25.0) / (stats["games"] + 50.0)
                self.model.W_main[idx, r_idx] = math.log(p / (1.0 - p))

    def resolve_champion_id(self, value: Any) -> int | None:
        if type(value) is int:
            return value
        if isinstance(value, str):
            s = value.strip()
            if s.isdigit():
                return int(s)
            return self.name_to_id.get(s.casefold())
        return None

    def recommend(self, d: dict[str, Any]) -> dict[str, Any] | None:
        role = d["role"]
        side = d["side"]
        own_pos = d.get("pickSlot", 1) - 1
        if d["pickOrder"][own_pos]["side"] != side:
            own_pos = next(i for i, t in enumerate(d["pickOrder"]) if t["side"] == side)

        pool_map: dict[int, dict[str, Any]] = {}
        pool_original: dict[int, Any] = {}
        for entry in d["pool"]:
            raw_c = schema.champion(entry)
            cid = self.resolve_champion_id(raw_c)
            if cid is None:
                continue
            pool_original[cid] = raw_c
            pool_map[cid] = entry if isinstance(entry, dict) else {"games": 0, "wins": 0}

        banned_ids = [cid for x in d["bans"] if (cid := self.resolve_champion_id(x["champion"])) is not None]
        teams = {s: [row for row in d["picks"] + d["hovers"] if row["side"] == s] for s in schema.SIDES}
        unordered: dict[str, list[int]] = {"blue": [], "red": []}
        hovers: dict[str, dict[int, float]] = {"blue": {}, "red": {}}
        overrides: dict[str, dict[int, int]] = {"blue": {}, "red": {}}
        locked_own: int | None = None

        for s_name, rows in teams.items():
            for row in rows:
                cid = self.resolve_champion_id(row["champion"])
                if cid is None:
                    continue
                is_hover = row in d["hovers"]
                assigned = d.get("overrides", {}).get(str(row["champion"]), row.get("role"))
                if s_name == side and assigned == role:
                    if is_hover:
                        continue
                    locked_own = cid
                unordered[s_name].append(cid)
                if is_hover:
                    hovers[s_name][cid] = schema.number(row.get("confidence", 0.5), "confidence", 0, 1)
                if assigned in SOLOQ_ROLES:
                    index = SOLOQ_ROLES.index(assigned)
                    schema.check(index not in overrides[s_name], "Duplicate role override")
                    overrides[s_name][index] = cid

        blue_inf = infer_team_roles_soft(
            self.role_prior, unordered["blue"], hovers=hovers["blue"], manual_overrides=overrides["blue"],
            reserved_role=SOLOQ_ROLES.index(role) if side == "blue" else None,
        )
        red_inf = infer_team_roles_soft(
            self.role_prior, unordered["red"], hovers=hovers["red"], manual_overrides=overrides["red"],
            reserved_role=SOLOQ_ROLES.index(role) if side == "red" else None,
        )

        role_estimates = []
        for team, inference in (("blue", blue_inf), ("red", red_inf)):
            for row in teams[team]:
                cid = self.resolve_champion_id(row["champion"])
                if cid is None or cid not in unordered[team]:
                    continue
                probabilities = {r: sum(prob for slots, prob in inference.posteriors if slots[j] == cid)
                                 for j, r in enumerate(SOLOQ_ROLES)}
                role_estimates.append({
                    "side": team,
                    "slot": row.get("slot"),
                    "championId": cid,
                    "assignedRole": SOLOQ_ROLES[inference.map_assignment.tolist().index(cid)],
                    "probabilities": probabilities,
                    "overridden": cid in overrides[team].values(),
                    "hover": row in d["hovers"],
                })

        # Resolve known slots first so an earlier empty slot cannot steal a revealed lane.
        positions = [None] * 10
        occupied = {team: set() for team in schema.SIDES}

        def reserve(pos, team, lane):
            if positions[pos] is None and lane not in occupied[team]:
                occupied[team].add(lane)
                positions[pos] = (5 if team == "red" else 0) + SOLOQ_ROLES.index(lane)

        reserve(own_pos, side, role)
        for row in role_estimates:
            if row["slot"] is not None:
                for pos, turn in enumerate(d["pickOrder"]):
                    if (turn["side"], turn["slot"]) == (row["side"], row["slot"]):
                        reserve(pos, turn["side"], row["assignedRole"])
        for pos, turn in enumerate(d["pickOrder"]):
            if turn.get("role"):
                reserve(pos, turn["side"], turn["role"])
        for pos, turn in enumerate(d["pickOrder"]):
            if positions[pos] is None:
                team = turn["side"]
                reserve(pos, team, next(lane for lane in SOLOQ_ROLES if lane not in occupied[team]))

        result = recommend_draft(
            self.model,
            self.policy,
            side=side,
            own_role=role,
            pick_order=positions,
            own_pos=own_pos,
            picks=[],
            pool=pool_map,
            banned=banned_ids,
            role_prior=self.role_prior,
            unordered_blue=unordered["blue"],
            unordered_red=unordered["red"],
            blue_hovers=hovers["blue"],
            red_hovers=hovers["red"],
            blue_overrides=overrides["blue"],
            red_overrides=overrides["red"],
            samples=getattr(self.model, "rollout_samples", 12),
            seed=42,
        )

        use_ids = "userRole" in d
        ranking = []
        risks = {}

        def effect(log_odds):
            return round(50.0 * math.tanh(log_odds / 2.0), 4)

        for rec in result["recommendations"]:
            cid = int(rec["champion"])
            label = cid if use_ids else pool_original.get(cid, self.names.get(str(cid), str(cid)))
            stats = self.record_counts.get((cid, role), Counter())
            bpr = rec["blind_pick_risk"]
            risks[label] = bpr
            odds = Counter()
            for term in rec["main_terms"]:
                kind = term.get("kind", "")
                odds["matchup" if "matchup" in kind else kind] += term["log_odds"]
            drivers = {
                "baseline": round(rec["draft_win_percent"] - 50.0, 4),
                "comfort": round(rec["personalized_win_percent"] - rec["draft_win_percent"], 4),
                "synergy": effect(odds["ally_synergy"]),
                "counter": effect(odds["matchup"]),
                "damageMix": effect(odds["composition"]),
            }
            ranking.append({
                "champion": label,
                "score": round(rec["personalized_win_percent"] / 100.0, 5),
                "inPool": bool(rec["in_pool"]),
                "poolGames": int(rec["pool_games"]),
                "games": int(stats["games"]),
                "drivers": drivers,
                "blindCvar": round((bpr["cvar_20"] - bpr["expected_win_prob"]) * 100.0, 4),
                "reason": rec["reason"],
            })

        ranking.sort(key=lambda r: (-r["score"], str(r["champion"])))
        best = ranking[0] if ranking else None
        best_pool = next((x for x in ranking if x["inPool"]), None)

        def _fmt_ban(entry: dict[str, Any] | None) -> dict[str, Any] | None:
            if not entry:
                return None
            cid = int(entry["champion"])
            return {
                **entry,
                "champion": cid if use_ids else self.names.get(str(cid), str(cid)),
            }

        best_overall_ban = _fmt_ban(next(iter(result["best_overall_bans"]), None))
        best_lane_ban = _fmt_ban(next(iter(result["best_lane_bans"]), None))

        best_bpr = risks[best["champion"]]
        blind_risk = round(float(best_bpr["downside_risk"]), 6) if best_bpr["is_blind_pick"] else 0.0
        swap_ev = round(float(max((x["swap_ev_pct"] for x in result["pick_order_swaps"]), default=0.0)), 4)

        return {
            "bestOverallPick": best,
            "bestPoolPick": best_pool,
            "ranking": ranking,
            "bestOverallBan": best_overall_ban,
            "bestLaneBan": best_lane_ban,
            "blindPickRisk": blind_risk,
            "blindPickDetails": best_bpr,
            "pickOrderSwapEv": swap_ev,
            "pickOrderSwaps": result["pick_order_swaps"],
            "roleInference": role_estimates,
            "roleUncertainty": {
                "blueEntropy": round(blue_inf.entropy, 5),
                "redEntropy": round(red_inf.entropy, 5),
                "blueMapRoles": blue_inf.map_assignment.tolist(),
                "redMapRoles": red_inf.map_assignment.tolist(),
            },
            "isSimulatedOrder": d["simulatedOrder"],
            "lockedChampion": locked_own,
            "source": "live-model",
            "adapter": "tools.soloq.draft",
        }


# ---------------------------------------------------------------------------
# 2. Live Coach Choices + Runes Adapter (Track 1C: tools/soloq/choices + runes)
# ---------------------------------------------------------------------------
def _build_in_memory_kit_catalog() -> KitCatalog:
    """Fast pure-NumPy KitCatalog when local Data Dragon files are absent."""
    champ_profiles: dict[int, ChampionKitProfile] = {}
    id_by_name: dict[str, int] = {}
    for role, group in DEFAULT_ROSTER.items():
        for cid, cname in group.items():
            fam = _kit_family(cid, role, DEFAULT_NAMES)
            feats = {name: 0.0 for name in CHAMPION_KIT_FEATURE_NAMES}
            is_ranged = fam in ("mage", "marksman", "enchanter")
            feats["is_ranged"] = 1.0 if is_ranged else 0.0
            feats["is_melee"] = 0.0 if is_ranged else 1.0
            feats["attack_range"] = 550.0 if is_ranged else 150.0
            feats["uses_mana"] = 0.0 if cname.casefold() in ("garen", "shen", "zed", "yasuo", "aatrox", "lee sin") else 1.0
            feats["uses_no_resource"] = 1.0 - feats["uses_mana"]
            feats["tag_tank"] = 1.0 if fam in ("tank", "engage") else 0.0
            feats["tag_mage"] = 1.0 if fam == "mage" else 0.0
            feats["tag_fighter"] = 1.0 if fam == "fighter" else 0.0
            feats["tag_marksman"] = 1.0 if fam == "marksman" else 0.0
            feats["tag_support"] = 1.0 if fam in ("enchanter", "engage") else 0.0
            feats["ap_scaling_score"] = 0.9 if fam in ("mage", "enchanter") else (0.3 if fam == "tank" else 0.1)
            feats["ad_scaling_score"] = 0.9 if fam in ("marksman", "fighter") else 0.15
            feats["bonus_ad_scaling_score"] = 0.7 if fam in ("marksman", "fighter") else 0.1
            feats["hp_scaling_score"] = 0.85 if fam in ("tank", "engage") else (0.35 if fam == "fighter" else 0.05)
            feats["armor_mr_scaling_score"] = 0.85 if fam in ("tank", "engage") else 0.1
            feats["as_crit_scaling_score"] = 0.9 if fam == "marksman" else (0.3 if fam == "fighter" else 0.0)
            feats["magic_damage_share"] = 0.85 if fam in ("mage", "enchanter") else (0.5 if fam in ("tank", "engage") else 0.1)
            feats["physical_damage_share"] = 1.0 - feats["magic_damage_share"]
            feats["has_cc"] = 1.0 if fam in ("tank", "engage", "mage", "enchanter") else 0.4
            feats["has_crit_synergy"] = 1.0 if fam == "marksman" else 0.0
            feats["has_heal"] = 1.0 if fam == "enchanter" else 0.0
            feats["has_shield"] = 1.0 if fam in ("enchanter", "tank") else 0.0
            vec = np.array([feats[k] for k in CHAMPION_KIT_FEATURE_NAMES], dtype=np.float64)
            tags = (fam.capitalize(),)
            champ_profiles[cid] = ChampionKitProfile(
                champion_id=cid, key=cname, name=cname, tags=tags,
                partype="Mana" if feats["uses_mana"] else "None", vector=vec, features=feats,
            )
            id_by_name[cname.casefold()] = cid

    item_specs = {
        3047: ("Plated Steelcaps", "boot", {"armor": 25.0, "ms_flat": 45.0, "tier_boot": 1.0}),
        3111: ("Mercury's Treads", "boot", {"mr": 25.0, "tenacity_pct": 30.0, "ms_flat": 45.0, "tier_boot": 1.0}),
        3020: ("Sorcerer's Shoes", "boot", {"flat_magic_pen": 15.0, "ms_flat": 45.0, "tier_boot": 1.0}),
        3006: ("Berserker's Greaves", "boot", {"as_pct": 25.0, "ms_flat": 45.0, "tier_boot": 1.0}),
        3158: ("Ionian Boots of Lucidity", "boot", {"ability_haste": 15.0, "ms_flat": 45.0, "tier_boot": 1.0}),
        3068: ("Sunfire Aegis", "legendary", {"hp": 350.0, "armor": 50.0, "is_immolate_bami": 1.0, "tier_legendary": 1.0}),
        3075: ("Thornmail", "legendary", {"hp": 150.0, "armor": 75.0, "is_grievous_wounds": 1.0, "tier_legendary": 1.0}),
        3065: ("Spirit Visage", "legendary", {"hp": 400.0, "mr": 50.0, "ability_haste": 10.0, "tier_legendary": 1.0}),
        6655: ("Luden's Companion", "legendary", {"ap": 100.0, "mana": 600.0, "ability_haste": 10.0, "tier_legendary": 1.0}),
        4645: ("Shadowflame", "legendary", {"ap": 115.0, "flat_magic_pen": 15.0, "tier_legendary": 1.0}),
        3089: ("Rabadon's Deathcap", "legendary", {"ap": 130.0, "tier_legendary": 1.0}),
        3078: ("Trinity Force", "legendary", {"ad": 36.0, "hp": 333.0, "as_pct": 30.0, "ability_haste": 15.0, "is_sheen_spellblade": 1.0, "tier_legendary": 1.0}),
        3053: ("Sterak's Gage", "legendary", {"hp": 400.0, "ad": 45.0, "is_lifeline_shield": 1.0, "is_melee_favored": 1.0, "tier_legendary": 1.0}),
        6333: ("Death's Dance", "legendary", {"ad": 60.0, "armor": 50.0, "ability_haste": 15.0, "tier_legendary": 1.0}),
        6672: ("Kraken Slayer", "legendary", {"ad": 45.0, "as_pct": 40.0, "is_onhit": 1.0, "tier_legendary": 1.0}),
        3031: ("Infinity Edge", "legendary", {"ad": 70.0, "crit_pct": 25.0, "is_crit_modifier": 1.0, "tier_legendary": 1.0}),
        3036: ("Lord Dominik's Regards", "legendary", {"ad": 35.0, "crit_pct": 25.0, "pct_arm_pen": 35.0, "tier_legendary": 1.0}),
        6617: ("Moonstone Renewer", "legendary", {"ap": 25.0, "hp": 200.0, "mana_regen_pct": 125.0, "ability_haste": 20.0, "heal_shield_power_pct": 10.0, "tier_legendary": 1.0}),
        3504: ("Ardent Censer", "legendary", {"ap": 45.0, "mana_regen_pct": 125.0, "heal_shield_power_pct": 10.0, "tier_legendary": 1.0}),
        3107: ("Redemption", "legendary", {"hp": 200.0, "mana_regen_pct": 100.0, "ability_haste": 15.0, "heal_shield_power_pct": 10.0, "tier_legendary": 1.0}),
        3190: ("Locket of the Iron Solari", "legendary", {"hp": 200.0, "armor": 25.0, "mr": 25.0, "ability_haste": 10.0, "tier_legendary": 1.0}),
        3109: ("Knight's Vow", "legendary", {"hp": 200.0, "armor": 40.0, "ability_haste": 10.0, "tier_legendary": 1.0}),
        3050: ("Zeke's Convergence", "legendary", {"hp": 300.0, "armor": 25.0, "mr": 25.0, "ability_haste": 10.0, "tier_legendary": 1.0}),
    }
    item_profiles: dict[int, ItemStatProfile] = {}
    for iid, (iname, tier, overrides) in item_specs.items():
        feats = {name: 0.0 for name in ITEM_STAT_FEATURE_NAMES}
        feats.update(overrides)
        gold = 1100 if tier == "boot" else 3000
        feats["gold_total"] = float(gold)
        vec = np.array([feats[k] for k in ITEM_STAT_FEATURE_NAMES], dtype=np.float64)
        item_profiles[iid] = ItemStatProfile(
            item_id=iid, name=iname, gold_total=gold, tier=tier,
            build_from=(), build_into=(), purchasable=True, vector=vec, features=feats,
        )

    c_mat = np.stack([p.vector for p in champ_profiles.values()], axis=0)
    i_mat = np.stack([p.vector for p in item_profiles.values()], axis=0)
    return KitCatalog(
        patch="synthetic-fallback",
        champions=champ_profiles,
        items=item_profiles,
        champion_id_by_name=id_by_name,
        champion_mean=np.mean(c_mat, axis=0),
        champion_std=np.where(np.std(c_mat, axis=0) > 1e-6, np.std(c_mat, axis=0), 1.0),
        item_mean=np.mean(i_mat, axis=0),
        item_std=np.where(np.std(i_mat, axis=0) > 1e-6, np.std(i_mat, axis=0), 1.0),
    )


def choice_context(catalog, enemies, opponent, ahead):
    profiles = [catalog.champions[c].features for c in enemies if c in catalog.champions]
    threat = catalog.champions[ahead].features if ahead in catalog.champions else {}

    def average(key, default):
        return sum(p[key] for p in profiles) / len(profiles) if profiles else default

    return ChoiceContext(lane_opponent_id=opponent, enemy_magic_share=average("magic_damage_share", .5),
        enemy_physical_share=average("physical_damage_share", .5), enemy_tank_score=average("tag_tank", .25),
        enemy_heal_score=average("has_heal", .2), ahead_enemy_ap=threat.get("magic_damage_share", 0.),
        ahead_enemy_ad=threat.get("physical_damage_share", 0.), ahead_enemy_tank=threat.get("tag_tank", 0.))


class LiveChoicesAdapter:
    MODEL_VERSION = "kit-choice-runes-v1"
    SOURCE_PATH = _TOOLS_ROOT / "soloq" / "choices" / "choice_engine.py"

    def __init__(self, data_dir: Path, rows: list[dict[str, Any]] | None = None) -> None:
        self.data_dir = Path(data_dir)
        self.rows = list(rows or [])
        ddragon_local = self.data_dir / "raw" / "ddragon"
        if ddragon_local.is_dir():
            try:
                self.catalog = load_kit_catalog(ddragon_local)
            except FileNotFoundError:
                self.catalog = _build_in_memory_kit_catalog()
        else:
            self.catalog = _build_in_memory_kit_catalog()
        self.choice_engine = HierarchicalChoiceEngine()
        self.path_evaluator = SurvivalAwareBuildPathEvaluator()
        self.paths = defaultdict(list)
        self.rune_records = []
        self.visits = {}
        self.regions = {}
        self.spells = {}
        self.patch = None

    def _resolve_champion_id(self, value: Any) -> int | None:
        if type(value) is int:
            return value
        if isinstance(value, str):
            s = value.strip()
            if s.isdigit():
                return int(s)
            cid = self.catalog.champion_id_by_name.get(s.casefold())
            if cid is not None:
                return cid
            return next((int(k) for k, v in DEFAULT_NAMES.items() if v.casefold() == s.casefold()), None)
        return None

    def _kit_analogs(self, cid: int, role: str, top_k: int = 4) -> list[str]:
        if cid not in self.catalog.champions:
            fam = _kit_family(cid, role)
            return [x for x in DEFAULT_ROSTER[role].values() if _kit_family(x, role) == fam and _key(x) != _key(cid)]
        v0 = self.catalog.champion_vector_std(cid)
        n0 = float(np.linalg.norm(v0)) or 1.0
        scored = []
        for other_id, prof in self.catalog.champions.items():
            if other_id == cid:
                continue
            vo = self.catalog.champion_vector_std(other_id)
            sim = float(np.dot(v0, vo) / (n0 * (float(np.linalg.norm(vo)) or 1.0)))
            scored.append((sim, prof.name))
        scored.sort(key=lambda pair: (-pair[0], pair[1]))
        return [name for _, name in scored[:top_k]]

    def evaluate(self, d: dict[str, Any]) -> dict[str, Any]:
        c, role = d["champion"], d["role"]
        cid = self._resolve_champion_id(c)
        family = _kit_family(c, role)
        items, runes = KITS[family]
        spells = {"JUNGLE": 11, "UTILITY": 14, "BOTTOM": 21}.get(role, 12)
        template = {
            "items": list(items),
            "runes": list(runes),
            "statShards": [5008 if family == "mage" else 5005, 5008, 5011],
            "summonerSpells": [4, spells],
            "buildPath": list(items),
        }
        observed = next(
            (
                r for r in self.rows
                if r["role"] == role
                and _key(c) in (_key(r["champion"]), _key(r["championId"]))
                and (not d.get("patch") or r["patch"] == d["patch"])
                and (not d.get("region") or r["region"] == d["region"].upper())
            ),
            None,
        )
        popular = observed["mostPlayed"] if observed else None
        original = {k: list((popular or {}).get(k) or v) for k, v in template.items()}
        best = {k: list(v) for k, v in original.items()}
        reasons: dict[str, str] = {}

        enemies = d.get("enemyTeam", [])
        ahead = d.get("aheadEnemy")
        lane_opp = d.get("laneOpponent")
        magic_share = (
            sum(_key(x) in MAGIC for x in enemies) / len(enemies)
            if enemies
            else (1.0 if _key(ahead or lane_opp) in MAGIC else 0.5)
        )
        context = ChoiceContext(
            lane_opponent_id=self._resolve_champion_id(lane_opp),
            enemy_magic_share=float(magic_share),
            enemy_physical_share=float(1.0 - magic_share),
            ahead_enemy_ap=float(_key(ahead) in MAGIC),
            ahead_enemy_ad=float(bool(ahead) and _key(ahead) not in MAGIC),
            ahead_enemy_tank=float(_key(ahead) in TANKS),
        )

        enemy_magic_threat = (
            context.ahead_enemy_ap > 0.5
            or _key(lane_opp) in MAGIC
            or (len(enemies) > 0 and sum(_key(x) in MAGIC for x in enemies) >= 3)
        )
        if family in ("tank", "fighter", "engage") and enemy_magic_threat:
            for field in ("items", "buildPath"):
                updated = [3111 if i == 3047 else i for i in original[field]]
                if updated != original[field]:
                    best[field] = updated
                    reasons[field] = "Mercury's Treads add magic resistance against the identified magic threat."

        region = str(d.get("region", "ALL")).upper()
        trained = (self.patch is not None and d.get("patch", self.patch) == self.patch
                   and cid in self.catalog.champions and (region == "ALL" or region in self.regions))
        decisions = []
        decoded_runes = None
        rune_summary = None
        choice = None
        paths = []
        if trained:
            context = choice_context(self.catalog, [self._resolve_champion_id(x) for x in enemies],
                                     self._resolve_champion_id(lane_opp), self._resolve_champion_id(ahead))
            paths = self.paths.get((cid, role), [])
            rune_summary = hierarchical_recommend(self.rune_records, champion=cid, role=role,
                                                   opponent=context.lane_opponent_id)
            if rune_summary["model_best"]:
                decoded_runes = decode_page(rune_summary["model_best"]["option"])
                if decoded_runes:
                    best["runes"] = [decoded_runes[k] for k in ("keystone", "primary_slot_1", "primary_slot_2",
                                                               "primary_slot_3")] + list(decoded_runes["secondary_perks"])
                    best["statShards"] = [decoded_runes["shard_" + k] for k in ("offense", "flex", "defense")]
                    reasons["runes"] = reasons["statShards"] = "Estimated from complete observed rune pages."
            spells_seen = self.spells.get((cid, role))
            if spells_seen:
                best["summonerSpells"] = list(spells_seen.most_common(1)[0][0])
                reasons["summonerSpells"] = "Most frequent spell pair for this champion and role."
            affinity = None
            if getattr(self, "head", None) is not None:
                encoder = self.choice_engine.encoder
                probs = self.head.run(None, {"champ": np.array([encoder.champ_to_idx[cid]]),
                                             "role": np.array([ROLE_TO_INDEX[role]])})[0][0]
                affinity = dict(zip(encoder.item_ids, probs.tolist(), strict=True))
            items = []
            for slot in (1, 2, 3, 4):
                if sum(self.catalog.items[i].tier != "boot" for i in items) == 3:
                    break
                if not self.choice_engine.role_slot_item_counts.get((role, slot)):
                    break
                decision = self.choice_engine.recommend(cid, role, slot=slot, context=context, affinity=affinity)
                option = next((o for o in decision["options"] if o["optionId"] not in items and
                    (self.catalog.items[o["optionId"]].tier != "boot" or
                     not any(self.catalog.items[i].tier == "boot" for i in items))), None)
                if not option:
                    break
                decision["modelBest"] = option
                decision["boot"] = self.catalog.items[option["optionId"]].tier == "boot"
                for candidate in decision["options"]:
                    candidate["isModelBest"] = candidate is option
                decisions.append(decision)
                items.append(option["optionId"])
            if items:
                choice = decisions[0]["modelBest"]
                best["items"] = best["buildPath"] = items
                reasons["items"] = reasons["buildPath"] = "Estimated from pre-purchase states and kit affinity."
                if paths and not popular:
                    popular = {"buildPath": list(Counter(p.items for p in paths).most_common(1)[0][0])}
                    popular["items"] = popular["buildPath"]
                    original.update(popular)

        pins = d.get("pinnedChoices", {})
        for field, value in pins.items():
            best[field] = list(value)
            reasons[field] = "Pinned by the player."
        if "items" in pins and "buildPath" not in pins:
            best["buildPath"] = list(best["items"])
            reasons["buildPath"] = "Follows the pinned items."

        if "runes" in pins or "statShards" in pins:
            decoded_runes = None
        shard_labels = [STAT_SHARD_NAMES.get(int(s), str(s)) for s in best["statShards"] if isinstance(s, int)]
        kit_compat = {}
        if cid in self.catalog.champions:
            kit_compat = {str(i): round(kit_compatibility_prior(self.catalog.champions[cid], self.catalog.items[i]), 4)
                          for i in best["items"] if i in self.catalog.items}
        path_comparison = None
        fork_slot: int | None = None
        if (
            all(isinstance(x, int) for x in original["buildPath"])
            and all(isinstance(x, int) for x in best["buildPath"])
            and original["buildPath"] != best["buildPath"]
            and original["buildPath"]
            and best["buildPath"]
        ):
            fork_slot = first_differing_slot(original["buildPath"], best["buildPath"])
            if paths and fork_slot < min(len(original["buildPath"]), len(best["buildPath"])):
                path_comparison = self.path_evaluator.compare(paths, original["buildPath"], best["buildPath"],
                    {i: item.name for i, item in self.catalog.items.items()})
                if not path_comparison["effectiveN"]:
                    path_comparison = None

        if "items" in pins or "buildPath" in pins:
            choice = None
            decisions = []
        tier = choice["confidenceTier"].lower() if choice else "descriptive"

        analogs = self._kit_analogs(cid, role) if cid is not None else [
            x for x in DEFAULT_ROSTER[role].values() if _kit_family(x, role) == family and _key(x) != _key(c)
        ]

        return {
            "champion": c,
            "role": role,
            "mostPlayed": popular,
            "modelBest": best,
            "source": "live-model",
            "adapter": "tools.soloq.choices+runes",
            "recommendationSupported": tier in ("lean", "strong"),
            "games": observed["games"] if observed else len(paths),
            "effectiveN": choice["effectiveN"] if choice else 0,
            "ci90": choice["ci90"] if choice else None,
            "adjustedPp": choice["adjustedPp"] if choice else None,
            "confidenceTier": tier,
            "decisions": decisions,
            **({"pathComparison": path_comparison} if path_comparison else {}),
            "trained": trained,
            "trainingRegions": self.regions,
            "shopComparisons": self.visits.get((cid, role), []) if trained else [],
            "analogChampions": analogs,
            "transfer": {
                "validated": False,
                "kit": family,
                "catalogPatch": self.catalog.patch,
                "kitCompatibility": kit_compat,
                "context": asdict(context),
            },
            "runeAnalysis": {
                "decoded": decoded_runes,
                "shardNames": shard_labels,
                "treatment": "page",
                "estimate": rune_summary,
            },
            "buildPathForkSlot": fork_slot,
            "changedChoices": [
                {"choice": k, "from": original[k], "to": v, "reason": reasons[k]}
                for k, v in best.items()
                if v != original[k]
            ],
        }


# ---------------------------------------------------------------------------
# 3. Live Coach World Model & Dual Rating Adapters (Track 1D: C2 + C5)
# ---------------------------------------------------------------------------
def _default_champion_strengths() -> dict[tuple[int, str], float]:
    """Deterministic small non-zero champion-role priors so champion swaps shift pregame/timeline curves."""
    strengths: dict[tuple[int, str], float] = {}
    for role, group in DEFAULT_ROSTER.items():
        for idx, cid in enumerate(sorted(group.keys())):
            # Smooth small offsets in [-0.08, +0.08] logits; exact swap antisymmetry holds in CoachWorldModel.
            strengths[(cid, role)] = round(-0.08 + 0.03 * (idx % 6), 4)
    return strengths


def _normalize_archive_for_rating(d: dict[str, Any]) -> dict[str, Any]:
    """Ensure minimal fixture archives carry default 0s for optional Riot fields expected by DualRatingEngine."""
    match = d["match"]
    info = dict(match.get("info", match))
    players = []
    for p in info["participants"]:
        row = dict(p)
        row.setdefault("teamPosition", SOLOQ_ROLES[(int(row["participantId"]) - 1) % 5])
        row.setdefault("championId", next((int(k) for k, v in DEFAULT_NAMES.items() if _key(schema.champion(row)) == v.casefold()), 0))
        row.setdefault("championName", DEFAULT_NAMES.get(str(row["championId"]), str(schema.champion(row))))
        row.setdefault("totalMinionsKilled", 0)
        row.setdefault("neutralMinionsKilled", 0)
        row.setdefault("totalDamageDealtToChampions", 0)
        row.setdefault("visionScore", 0)
        row.setdefault("wardsKilled", 0)
        row.setdefault("visionWardsBoughtInGame", 0)
        row.setdefault("damageDealtToObjectives", 0)
        row.setdefault("goldEarned", 0)
        row.setdefault("kills", 0)
        row.setdefault("deaths", 0)
        row.setdefault("assists", 0)
        players.append(row)
    info["participants"] = players
    info.setdefault("gameVersion", "16.23.1")
    timeline = d["timeline"]
    t_info = dict(timeline.get("info", timeline))
    frames = []
    for idx, frame in enumerate(t_info["frames"]):
        fr = dict(frame)
        ts = int(fr.get("timestamp", idx * 60_000))
        fr["timestamp"] = ts
        pfs = {}
        for pid_str, pf in fr.get("participantFrames", {}).items():
            pf_row = dict(pf)
            pf_row.setdefault("totalGold", 500)
            pf_row.setdefault("currentGold", 0)
            pf_row.setdefault("xp", 0)
            pf_row.setdefault("level", 1)
            pf_row.setdefault("minionsKilled", 0)
            pf_row.setdefault("jungleMinionsKilled", 0)
            pfs[pid_str] = pf_row
        fr["participantFrames"] = pfs
        evs = []
        for ev in fr.get("events", []):
            ev_row = dict(ev)
            ev_row.setdefault("timestamp", ts)
            evs.append(ev_row)
        fr["events"] = evs
        frames.append(fr)
    t_info["frames"] = frames
    if "gameDuration" not in info and frames:
        info["gameDuration"] = max(60, int(frames[-1]["timestamp"] // 1000))
    return {
        "match": {**match, "info": info},
        "timeline": {**timeline, "info": t_info},
    }


COMBAT_FIELDS = {
    "attackDamage": "attack_damage", "abilityPower": "ability_power", "armor": "armor",
    "magicResist": "magic_resist", "abilityHaste": "ability_haste", "attackSpeed": "attack_speed",
    "crit": "crit", "armorPen": "armor_pen", "armorPenPercent": "armor_pen_pct", "magicPen": "magic_pen",
    "magicPenPercent": "magic_pen_pct", "lifesteal": "lifesteal", "omnivamp": "omnivamp",
    "movementSpeed": "movement_speed", "power": "power", "powerMax": "power_max",
}


def _extract_timeline_states(d: dict[str, Any], lobby=None) -> tuple[list[int], np.ndarray, np.ndarray, list[TimelineState], list[dict[str, Any]]]:
    """Build strictly causal chronological TimelineStates + purchase list from Riot match + timeline."""
    norm = _normalize_archive_for_rating(d)
    players = sorted(norm["match"]["info"]["participants"], key=lambda p: (p["teamId"], SOLOQ_ROLES.index(p["teamPosition"])))
    frames = norm["timeline"]["info"]["frames"]
    team_of = {p["participantId"]: p["teamId"] for p in players}

    blue_players_meta = [p for p in players if p["teamId"] == 100]
    red_players_meta = [p for p in players if p["teamId"] == 200]
    ordered_meta = blue_players_meta + red_players_meta
    champs10 = [int(p["championId"]) for p in ordered_meta]

    hist_rows = []
    seen_mask = []
    for p in ordered_meta:
        h = p.get("history") or {}
        games = int(h.get("games", 0))
        wins = int(h.get("wins", 0))
        seen_mask.append(games > 0)
        hist_rows.append([(wins - 0.5 * games) / (games + 20.0) if games > 0 else 0.0])
    hist_arr = np.asarray(hist_rows, dtype=np.float64)
    seen_arr = np.asarray(seen_mask, dtype=bool)

    puuids = [p.get("puuid") for p in ordered_meta]
    lobby = lobby or {}
    mmr = np.array([lobby.get(pid, 0.) for pid in puuids])
    ranked = np.array([pid in lobby for pid in puuids])
    if d.get("lobbyRanks") and all(puuids):
        mmr, ranked = extract_causal_lobby_ranks(d["lobbyRanks"], puuids, norm["match"]["info"]["gameCreation"])

    bo = TeamObjectives()
    ro = TeamObjectives()
    kills = Counter()
    deaths = Counter()
    assists = Counter()
    inventory: dict[int, list[int]] = defaultdict(list)
    purchases: list[dict[str, Any]] = []
    states: list[TimelineState] = []

    wards, control, cleared, last_death = Counter(), Counter(), Counter(), {}
    baron, elder = {}, {}
    inhibitors = {100: {}, 200: {}}
    for frame in frames:
        ts = int(frame["timestamp"])
        minute = round(ts / 60_000.0, 3)
        for ev in frame.get("events", []):
            etype = ev["type"]
            when = ev.get("timestamp", ts)
            if when > ts:
                raise schema.Invalid("Event occurs after its frame")
            if etype == "WARD_PLACED":
                wards[ev.get("creatorId")] += 1
                if ev.get("wardType") == "CONTROL_WARD":
                    control[ev.get("creatorId")] += 1
            elif etype == "WARD_KILL":
                cleared[ev.get("killerId")] += 1
            elif etype in ("ITEM_SOLD", "ITEM_DESTROYED", "ITEM_UNDO"):
                items = inventory[ev.get("participantId")]
                removed = ev.get("beforeId") if etype == "ITEM_UNDO" else ev.get("itemId")
                if removed in items:
                    items.remove(removed)
                if etype == "ITEM_UNDO" and ev.get("afterId"):
                    items.append(ev["afterId"])
            elif etype == "ITEM_PURCHASED" and ev.get("participantId") in team_of and ev.get("itemId"):
                pid = int(ev["participantId"])
                iid = int(ev["itemId"])
                inventory[pid].append(iid)
                purchases.append({"participantId": pid, "itemId": iid, "minute": ev.get("timestamp", ts) / 60_000.0})
            elif etype == "CHAMPION_KILL":
                kid = int(ev.get("killerId") or 0)
                vid = int(ev.get("victimId") or 0)
                if kid in team_of:
                    kills[kid] += 1
                if vid in team_of:
                    deaths[vid] += 1
                    last_death[vid] = when
                for aid in ev.get("assistingParticipantIds", []):
                    if aid in team_of:
                        assists[aid] += 1
            elif etype == "ELITE_MONSTER_KILL":
                taker = ev.get("killerTeamId") or team_of.get(ev.get("killerId"))
                obj = bo if taker == 100 else (ro if taker == 200 else None)
                if obj is not None:
                    mt = str(ev.get("monsterType") or "")
                    if mt == "DRAGON" and ev.get("monsterSubType") == "ELDER_DRAGON":
                        elder[taker] = when + 150_000
                    elif mt == "DRAGON":
                        obj.dragons += 1
                        if obj.dragons >= 4:
                            obj.soul = 1
                    elif mt == "BARON_NASHOR":
                        baron[taker] = when + 180_000
                    elif mt == "RIFTHERALD":
                        obj.heralds += 1
                    elif mt in ("HORDE", "VOID_GRUB"):
                        obj.voidgrubs += 1
                    elif mt == "ATAKHAN":
                        obj.atakhan += 1
            elif etype in ("BUILDING_KILL", "TURRET_PLATE_DESTROYED"):
                owner = ev.get("teamId")
                taker = (300 - owner) if owner in (100, 200) else team_of.get(ev.get("killerId"))
                obj = bo if taker == 100 else (ro if taker == 200 else None)
                if obj is not None:
                    tt = str(ev.get("towerType") or "")
                    if etype == "TURRET_PLATE_DESTROYED":
                        obj.plates += 1
                    elif ev.get("buildingType") == "INHIBITOR_BUILDING":
                        inhibitors[taker][ev.get("laneType")] = when + 300_000
                    elif tt == "INNER_TURRET":
                        obj.inner_turrets += 1
                    elif tt == "BASE_TURRET":
                        obj.base_turrets += 1
                    elif tt == "NEXUS_TURRET":
                        obj.nexus_turrets += 1
                    else:
                        obj.outer_turrets += 1

        for team, obj in ((100, bo), (200, ro)):
            obj.baron_buff_frac = max(0, baron.get(team, 0) - ts) / 180_000
            obj.elder_active = max(0, elder.get(team, 0) - ts) / 150_000
            obj.inhibs_down_lanes = tuple(int(inhibitors[team].get(lane, 0) > ts)
                                          for lane in ("TOP_LANE", "MID_LANE", "BOT_LANE"))
        pfs = frame.get("participantFrames", {})
        bp_states: list[PlayerState] = []
        rp_states: list[PlayerState] = []
        for p in ordered_meta:
            pid = int(p["participantId"])
            pf = pfs.get(str(pid), {})
            pos = pf.get("position") or {}
            cstats = pf.get("championStats") or {}
            ps = PlayerState(
                champion_id=int(p["championId"]),
                role=str(p["teamPosition"]),
                level=int(pf.get("level") or 1),
                xp=float(pf.get("xp") or 0.0),
                total_gold=float(pf.get("totalGold") or 500.0),
                current_gold=float(pf.get("currentGold") or 0.0),
                cs=float((pf.get("minionsKilled") or 0) + (pf.get("jungleMinionsKilled") or 0)),
                kills=kills[pid],
                deaths=deaths[pid],
                assists=assists[pid],
                x=float(pos.get("x") or 0.0),
                y=float(pos.get("y") or 0.0),
                hp=float(cstats.get("health", 800.0)),
                max_hp=float(cstats.get("healthMax", 800.0)),
                wards_placed=wards[pid], wards_killed=cleared[pid], control_wards_placed=control[pid],
                last_death_age_ms=ts - last_death[pid] if pid in last_death else 1e9,
                items=list(inventory[pid]),
            )
            for field, attr in COMBAT_FIELDS.items():
                if cstats.get(field) is not None:
                    setattr(ps, attr, float(cstats[field]))
            damage = pf.get("damageStats") or {}
            for kind in ("physical", "magic", "true"):
                setattr(ps, kind + "_dmg_to_champs", float(damage.get(kind + "DamageDoneToChampions") or 0))
            if p["teamId"] == 100:
                bp_states.append(ps)
            else:
                rp_states.append(ps)

        states.append(
            TimelineState(
                minute=minute,
                timestamp_ms=ts,
                blue_players=bp_states,
                red_players=rp_states,
                blue_objectives=TeamObjectives(
                    dragons=bo.dragons, soul=bo.soul, elder_active=bo.elder_active,
                    baron_buff_frac=bo.baron_buff_frac, voidgrubs=bo.voidgrubs,
                    heralds=bo.heralds, atakhan=bo.atakhan, plates=bo.plates,
                    outer_turrets=bo.outer_turrets, inner_turrets=bo.inner_turrets,
                    base_turrets=bo.base_turrets, nexus_turrets=bo.nexus_turrets,
                    inhibs_down_lanes=bo.inhibs_down_lanes,
                ),
                red_objectives=TeamObjectives(
                    dragons=ro.dragons, soul=ro.soul, elder_active=ro.elder_active,
                    baron_buff_frac=ro.baron_buff_frac, voidgrubs=ro.voidgrubs,
                    heralds=ro.heralds, atakhan=ro.atakhan, plates=ro.plates,
                    outer_turrets=ro.outer_turrets, inner_turrets=ro.inner_turrets,
                    base_turrets=ro.base_turrets, nexus_turrets=ro.nexus_turrets,
                    inhibs_down_lanes=ro.inhibs_down_lanes,
                ),
                player_history=hist_arr,
                history_observed=seen_arr, lobby_mmr=mmr, lobby_observed=ranked,
            )
        )
    return champs10, hist_arr, seen_arr, states, purchases


class LiveWorldModelAdapter:
    MODEL_VERSION = "coach-world-model-v1"
    SOURCE_PATH = _TOOLS_ROOT / "soloq" / "world_model.py"

    def __init__(self, data_dir: Path | None = None, catalog: KitCatalog | None = None) -> None:
        self.model = CoachWorldModel(
            champion_strength=_default_champion_strengths(),
            history_mean=np.array([0.0], dtype=np.float64),
            history_std=np.array([0.2], dtype=np.float64),
            history_weights=np.array([0.45], dtype=np.float64),
        )
        if catalog is not None:
            self.catalog = catalog
        else:
            ddragon_local = (Path(data_dir) / "raw" / "ddragon") if data_dir is not None else None
            if ddragon_local is not None and ddragon_local.is_dir():
                try:
                    self.catalog = load_kit_catalog(ddragon_local)
                except FileNotFoundError:
                    self.catalog = _build_in_memory_kit_catalog()
            else:
                self.catalog = _build_in_memory_kit_catalog()

    def _item_combat_score(
        self,
        champion_id: int,
        role: str,
        item_id: int,
        enemy_magic_share: float,
        enemy_physical_share: float,
    ) -> float:
        """Compute deterministic champion-kit and enemy-profile grounded item combat score."""
        item_prof = self.catalog.items.get(int(item_id))
        if item_prof is None:
            return 0.0
        f = item_prof.features
        champ_prof = self.catalog.champions.get(int(champion_id))
        kit_score = 0.0
        if champ_prof is not None:
            kit_score = 0.14 * float(kit_compatibility_prior(champ_prof, item_prof))
        else:
            fam = _kit_family(champion_id, role)
            if fam in ("tank", "engage"):
                kit_score = 0.08 * ((f["hp"] / 400.0) + (f["armor"] + f["mr"]) / 50.0) - 0.10 * (f["as_pct"] / 35.0)
            elif fam in ("mage", "enchanter"):
                kit_score = 0.10 * (f["ap"] / 80.0 + f["flat_magic_pen"] / 15.0) - 0.10 * (f["ad"] / 55.0 + f["as_pct"] / 35.0)
            elif fam == "marksman":
                kit_score = 0.10 * (f["ad"] / 55.0 + f["as_pct"] / 35.0 + f["crit_pct"] / 25.0) - 0.10 * (f["ap"] / 80.0)
            else:
                kit_score = 0.09 * (f["ad"] / 55.0 + f["hp"] / 400.0 + f["ability_haste"] / 20.0)
        # Defensive resistance alignment against enemy physical vs magic composition + tenacity.
        defense_match = (
            (f["armor"] / 50.0) * enemy_physical_share * 0.22
            + (f["mr"] / 50.0) * enemy_magic_share * 0.22
            + (f["tenacity_pct"] / 100.0) * 0.08
        )
        # Offensive / utility stat contribution + gold power scaling.
        stat_power = (
            (f["ad"] / 60.0) * 0.08
            + (f["ap"] / 90.0) * 0.08
            + (f["as_pct"] / 35.0) * 0.06
            + (f["crit_pct"] / 25.0) * 0.06
            + (f["hp"] / 400.0) * 0.06
            + (f["ability_haste"] / 20.0) * 0.05
            + (f["flat_magic_pen"] / 15.0) * 0.05
            + (f["gold_total"] / 3000.0) * 0.08
        )
        return float(kit_score + defense_match + stat_power)

    def _compute_item_combat_delta(
        self,
        champion_id: int,
        role: str,
        old_item: int | None,
        new_item: int,
        enemy_magic_share: float,
        enemy_physical_share: float,
    ) -> float:
        if old_item is not None and int(old_item) == int(new_item):
            return 0.0
        new_score = self._item_combat_score(champion_id, role, new_item, enemy_magic_share, enemy_physical_share)
        old_score = (
            self._item_combat_score(champion_id, role, int(old_item), enemy_magic_share, enemy_physical_share)
            if old_item is not None
            else 0.0
        )
        return round(float(new_score - old_score), 6)

    def timeline_states(self, d, lobby=None):
        result = _extract_timeline_states(d, lobby)
        scores = {}
        for state in result[3]:
            for team, enemies in ((state.blue_players, state.red_players), (state.red_players, state.blue_players)):
                magic = sum(_key(p.champion_id) in MAGIC for p in enemies) / len(enemies)
                for player in team:
                    for item in player.items:
                        key = (player.champion_id, player.role, item, magic)
                        if key not in scores:
                            scores[key] = self._item_combat_score(*key, 1 - magic)
                        player.item_combat_score += scores[key]
        return result

    def predict(self, d: dict[str, Any]) -> dict[str, Any]:
        champs10, hist_arr, seen_arr, states, _ = self.timeline_states(d)
        # All 3 strictly separate Win-Prob modes via CoachWorldModel:
        champ_est = self.model.predict_champions_only(champs10)
        hist_est = self.model.predict_with_history(champs10, player_history=hist_arr, history_observed=seen_arr,
            lobby_mmr=states[0].lobby_mmr, lobby_observed=states[0].lobby_observed)
        if getattr(self, "head", None) is not None:
            extract = self.model.extract_timeline_features
            features = np.stack([(extract(st) - extract(swap_timeline_state(st))) / 2 for st in states])
            probabilities = self.head.run(None, {"contrast": features})[0]
        else:
            probabilities = [est.blue_win_prob for est in self.model.predict_timeline_series(states)]
        timeline = [{"minute": st.minute, "winProbability": round(float(prob), 6)}
                    for st, prob in zip(states, probabilities, strict=True)]
        champion_only = [{"minute": st.minute, "winProbability": round(champ_est.blue_win_prob, 6)} for st in states]
        pregame_hist = [{"minute": st.minute, "winProbability": round(hist_est.blue_win_prob, 6)} for st in states]
        return {
            "timeline": timeline,
            "championOnly": champion_only,
            "pregameWithHistory": pregame_hist,
            "source": "live-model",
            "adapter": "tools.soloq.world_model",
        }

    def simulate(self, d: dict[str, Any], change: dict[str, Any]) -> dict[str, Any]:
        """Run CoachWorldModel.simulate_counterfactual directly for champion or item swaps."""
        norm = _normalize_archive_for_rating(d)
        players = sorted(norm["match"]["info"]["participants"], key=lambda p: (p["teamId"], SOLOQ_ROLES.index(p["teamPosition"])))
        blue_ids = [p["participantId"] for p in players if p["teamId"] == 100]
        red_ids = [p["participantId"] for p in players if p["teamId"] == 200]
        ordered_pids = blue_ids + red_ids
        slot = ordered_pids.index(int(change["participantId"]))
        champs10, hist_arr, seen_arr, states, purchases = self.timeline_states(d)

        if "itemId" in change:
            new_item = int(change["itemId"])
            at_minute = float(change["minute"])
            old_item = change.get("from")
            if old_item is None:
                matching = [
                    (abs(float(p["minute"]) - at_minute), p["itemId"])
                    for p in purchases
                    if int(p["participantId"]) == int(change["participantId"])
                    and (
                        int(float(p["minute"])) == int(at_minute)
                        or abs(float(p["minute"]) - at_minute) <= 0.05
                    )
                ]
                old_item = min(matching, key=lambda pair: pair[0])[1] if matching else None
            player_meta = next(p for p in players if p["participantId"] == int(change["participantId"]))
            enemy_team = [p for p in players if p["teamId"] != player_meta["teamId"]]
            enemy_magic_share = sum(_key(p["championId"]) in MAGIC for p in enemy_team) / max(1, len(enemy_team))
            enemy_physical_share = 1.0 - enemy_magic_share
            item_delta = self._compute_item_combat_delta(
                int(player_meta["championId"]),
                str(player_meta["teamPosition"]),
                int(old_item) if old_item is not None else None,
                new_item,
                enemy_magic_share,
                enemy_physical_share,
            )
            cf = self.model.simulate_counterfactual(
                states,
                slot=slot,
                at_minute=at_minute,
                old_item_id=int(old_item) if old_item is not None else None,
                new_item_id=new_item,
                item_combat_delta=item_delta,
            )
        else:
            raw_champ = schema.champion(change)
            new_cid = int(raw_champ) if str(raw_champ).isdigit() else self.catalog.champion_id_by_name.get(
                str(raw_champ).casefold())
            schema.check(new_cid is not None, "Unknown replacement champion")
            at_minute = float(change.get("minute", 0.0))
            cf = self.model.simulate_counterfactual(
                states,
                slot=slot,
                at_minute=at_minute,
                new_champion_id=new_cid,
            )
            champs10[slot] = new_cid

        champ_est = self.model.predict_champions_only(champs10)
        hist_est = self.model.predict_with_history(champs10, player_history=hist_arr, history_observed=seen_arr,
            lobby_mmr=states[0].lobby_mmr, lobby_observed=states[0].lobby_observed)
        timeline = [{"minute": pt["minute"], "winProbability": round(pt["blue_win_prob"], 6)} for pt in cf["simulated_curve"]]
        champion_only = [{"minute": pt["minute"], "winProbability": round(champ_est.blue_win_prob, 6)} for pt in cf["simulated_curve"]]
        pregame_hist = [{"minute": pt["minute"], "winProbability": round(hist_est.blue_win_prob, 6)} for pt in cf["simulated_curve"]]
        return {
            "timeline": timeline,
            "championOnly": champion_only,
            "pregameWithHistory": pregame_hist,
            "counterfactual": cf,
            "source": "live-model",
            "adapter": "tools.soloq.world_model",
        }


class LiveRatingAdapter:
    MODEL_VERSION = "dual-rating-engine-v1"
    SOURCE_PATH = _TOOLS_ROOT / "soloq" / "rating" / "engine.py"

    def __init__(self, world_model: CoachWorldModel | None = None) -> None:
        self.engine = DualRatingEngine(world_model=world_model or CoachWorldModel())

    def rate(self, d: dict[str, Any]) -> dict[str, Any]:
        norm = _normalize_archive_for_rating(d)
        frames = sorted(norm["timeline"]["info"]["frames"], key=lambda f: f["timestamp"])
        valid_minute_set: set[int] = set()
        for fr in frames[:-1]:
            m = (fr["timestamp"] + 30_000) // 60_000
            if m >= 1 and abs(fr["timestamp"] - m * 60_000) <= 5_000:
                valid_minute_set.add(int(m))

        points = d.get("timelineProbabilities") or []
        by_min: dict[int, float] = {}
        for pt in points:
            m = int(round(float(pt["minute"])))
            if m in valid_minute_set and m not in by_min:
                by_min[m] = float(pt["winProbability"])

        ranks = d.get("retainedRanks")
        if ranks is None and d.get("lobbyRanks"):
            info = norm["match"]["info"]
            ids = [p.get("puuid") for p in sorted(info["participants"], key=lambda p: p["participantId"])]
            mmr, observed = extract_causal_lobby_ranks(d["lobbyRanks"], ids, info["gameCreation"])
            ranks = np.where(observed, mmr, np.nan)
        if len(by_min) >= 2:
            mins = sorted(by_min.keys())
            probs = [by_min[m] for m in mins]
            rated = self.engine.rate_match(norm, minutes=mins, probabilities=probs, rank_mmr_by_slot=ranks)
        else:
            rated = self.engine.rate_match(norm, rank_mmr_by_slot=ranks)

        players_out = []
        for p in rated["players"]:
            players_out.append({
                "participantId": p["participant_id"],
                "champion": p["champion"],
                "role": p["role"],
                "performance": round(float(p["performance_score"]), 2),
                "impact": round(float(p["impact_score"]), 2),
                "sharedTeamImpact": round(float(p["impact"]["shared_team_impact"]) * 100.0, 4),
                "individualImpact": round(float(p["impact"]["individual_impact"]) * 100.0, 4),
                "impactScope": "individual+shared",
                "pillars": p["performance"]["pillars"],
                "evidence": p["performance"]["evidence"],
                "usedFallback": p["performance"]["used_fallback"],
            })

        from tools.soloq.rating import rating_details
        gold_conv = rated["conversions"]["gold_lead_conversion"]
        return {
            "players": players_out,
            **rating_details(rated, points),
            "dualRatings": rated["players"],
            "fallbackRate": rated["fallback_rate"],
            "sharedImpactConservation": rated["shared_impact_conservation"],
            "modelMoments": rated["decisive_moments"],
            "conversionMetrics": [
                {"teamId": 100, "leadWindows": gold_conv["blue"]["opportunities"],
                 "converted": gold_conv["blue"]["converted"]},
                {"teamId": 200, "leadWindows": gold_conv["red"]["opportunities"],
                 "converted": gold_conv["red"]["converted"]},
            ],
            "conversionsDetail": rated["conversions"],
            "adapter": "tools.soloq.rating",
        }


# ---------------------------------------------------------------------------
# 4. Live Pro Draft Grader Adapter (Track 1B: pro_draft_grader + state_space + style)
# ---------------------------------------------------------------------------
class LiveProDraftAdapter:
    MODEL_VERSION = "pro-draft-grader-v1"
    SOURCE_PATH = _TOOLS_ROOT / "calibration" / "pro_draft_grader.py"

    def __init__(self) -> None:
        self.state_space = ProStateSpaceEngine(StateSpaceConfig())
        self.style_engine = ProStyleMatchupEngine(StyleConfig())
        self.grader = ProDraftGrader(DraftModelConfig())
        self.lineups = {}
        # Populate legal role universes & lightweight domain-calibrated priors so grade_draft works immediately.
        for soloq_role, group in DEFAULT_ROSTER.items():
            pro_role = SOLOQ_TO_PRO_ROLE[soloq_role]
            names = list(group.values())
            self.grader.role_champions[pro_role] = list(names)
            for cname in names:
                self.grader.all_champions.add(cname)
                self.grader.champion_primary_role[cname] = pro_role
        self.grader._fitted = True

    def _canonical_champion(self, raw: Any) -> str:
        text = str(raw)
        if text in DEFAULT_NAMES:
            return DEFAULT_NAMES[text]
        low = text.casefold()
        for cname in self.grader.all_champions:
            if cname.casefold() == low:
                return cname
        return text

    def _team_name(self, team: Any) -> str:
        return str(team.get("name", team.get("id", "Team"))) if isinstance(team, dict) else str(team)

    def _team_rating(self, team: Any) -> float:
        return float(team.get("rating", 1500.0)) if isinstance(team, dict) else 1500.0

    def grade(self, d: dict[str, Any]) -> dict[str, Any]:
        blue_name = self._team_name(d["blueTeam"])
        red_name = self._team_name(d["redTeam"])
        blue_rating = self._team_rating(d["blueTeam"])
        red_rating = self._team_rating(d["redTeam"])

        # Pre-draft probability via ProStateSpaceEngine's calibrated correlated formula (Bo1, Blue Game 1).
        neutral_logit = (blue_rating - red_rating) * math.log(10.0) / 400.0
        pre_prob_blue, _, _ = series_win_probability_correlated(
            neutral_logit,
            total_variance=0.0,
            best_of=1,
            side_logit_blue=0.0,
            game1_a_side="blue",
            shock_std=0.0,
            temperature=1.0,
        )
        if blue_name in self.lineups and red_name in self.lineups:
            league_b, roster_b = self.lineups[blue_name]
            league_r, roster_r = self.lineups[red_name]
            pre_prob_blue = self.state_space.predict_matchup(
                blue_name, red_name, blue_home_league=league_b, red_home_league=league_r,
                blue_players=roster_b, red_players=roster_r, patch=d["patch"],
                first_pick_side=d.get("firstPickSide", "blue"),
            )["prob_blue"]
        pre_prob_blue = round(float(pre_prob_blue), 6)

        # Style matchup check via ProStyleMatchupEngine.
        style_report = self.style_engine.predict_matchup(blue_name, red_name, pre_prob_blue)

        # Build ProDraftRecord + GameRecord-compatible SimpleNamespace for ProDraftGrader.grade_draft!
        fearless = frozenset(self._canonical_champion(x) for x in d["fearlessRestricted"])
        first = d["firstPickSide"]
        schedule = _draft_turn_schedule(first)
        turns = []
        for field, action in (("bans", "ban"), ("picks", "pick")):
            for side in schema.SIDES:
                rows = sorted((r for r in d[field] if r["side"] == side), key=lambda r: r.get("turn", 100))
                schema.check(len(rows) <= 5, "Too many turns for one side")
                for slot, row in enumerate(rows):
                    position = next(i for i, t in enumerate(schedule) if t[1:] == (action, side, slot))
                    turns.append((row.get("turn", position+1), schedule[position], row))
        turns.sort(key=lambda t: t[0])
        schema.check(len({t[0] for t in turns}) == len(turns), "Duplicate draft turn")

        by_role = {side: [""] * 5 for side in schema.SIDES}
        actions = defaultdict(list)
        used = {c.casefold() for c in fearless}
        prefixes = []
        for _, (_, action, side, _), row in turns:
            champ = self._canonical_champion(row["champion"])
            schema.check(champ.casefold() not in used, "Duplicate or restricted champion")
            used.add(champ.casefold())
            actions[action, side].append(champ)
            if action == "pick":
                slots = by_role[side]
                role = SOLOQ_TO_PRO_ROLE.get(row.get("role"), self.grader.champion_primary_role.get(champ))
                idx = PRO_ROLES.index(role) if role in PRO_ROLES else slots.index("")
                if slots[idx]:
                    idx = slots.index("")
                slots[idx] = champ
            prefixes.append((tuple(by_role["blue"]), tuple(by_role["red"])))

        draft = ProDraftRecord(first, tuple(actions["ban","blue"]), tuple(actions["ban","red"]),
            tuple(actions["pick","blue"]), tuple(actions["pick","red"]), tuple(by_role["blue"]), tuple(by_role["red"]))
        def players(team):
            roster = {role: pid for pid, role in self.lineups.get(team, ("", []))[1]}
            return tuple(SimpleNamespace(role=r, player_id=roster.get(r, "")) for r in PRO_ROLES)

        game = SimpleNamespace(game_id=str(d.get("gameId", "draft")), draft=draft, patch=d["patch"],
            blue_players=players(blue_name), red_players=players(red_name), prior_series_champions=fearless)
        grader = self.grader
        transfers = {}
        if d.get("_transfer"):
            from copy import copy
            grader = copy(self.grader)
            for role in PRO_ROLES:
                for champ in self.grader.all_champions.union(*actions.values()):
                    value = d["_transfer"].get((champ.lower(), role))
                    if value is not None and (champ, role) not in self.grader.champ_role_effect:
                        transfers[champ, role] = value
            grader.champ_role_effect = {**self.grader.champ_role_effect, **transfers}
        ev = grader.grade_draft(game, pre_prob_blue, turn_schedule=[t[1] for t in turns])
        grades_out = []
        before = pre_prob_blue
        for (number, _, row), grade, (blue, red) in zip(turns, ev.turns, prefixes, strict=True):
            draft.blue_role_picks, draft.red_role_picks = blue, red
            after, _, _ = grader.predict_post_draft(game, pre_prob_blue)
            alt = grade.best_alternative
            grades_out.append({
                "turn": number, "side": grade.side, "action": grade.action, "champion": row["champion"],
                "transferred": any((champ, role) in transfers for role, champ in zip(PRO_ROLES, blue if grade.side == "blue" else red) if champ == grade.champion),
                "grade": grade.grade, "alternative": alt if alt != grade.champion else None,
                "regretWp": round(float(grade.regret_wp), 6), "legalPoolSize": grade.legal_pool_size,
                "deltaPp": round(100 * (after-before), 4), "blueWinProbability": round(after, 6),
            })
            before = after

        return {
            "preDraftWinProbability": round(float(ev.pre_draft_prob_blue), 6),
            "postDraftWinProbability": round(float(ev.post_draft_prob_blue), 6),
            "blueDraftGrade": ev.blue_draft_grade,
            "redDraftGrade": ev.red_draft_grade,
            "fearlessExcludedCount": int(ev.fearless_excluded_count),
            "components": {k: round(float(v), 6) for k, v in ev.components.items()},
            "styleMatchup": {
                "styleAdjustedProbBlue": round(float(style_report.style_adjusted_prob_a), 6),
                "styleLogitBlue": round(float(style_report.style_logit_a), 6),
                "upsetThreatLevel": style_report.upset_threat_level,
                "underdog": style_report.underdog,
                "blueStyle": style_report.team_a_style,
                "redStyle": style_report.team_b_style,
                "drivers": [asdict(dr) for dr in style_report.drivers],
            },
            "draftGrades": grades_out,
            "modelVersion": self.MODEL_VERSION,
            "source": "live-model",
            "adapter": "tools.calibration.pro_draft_grader+state_space+style",
        }
