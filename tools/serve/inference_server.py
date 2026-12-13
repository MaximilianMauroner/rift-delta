"""Private, local inference. Run with python3 tools/serve/inference_server.py."""
import argparse
from collections import Counter, defaultdict, deque
from hashlib import sha256
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib
import inspect
from dataclasses import asdict
from types import SimpleNamespace
import pickle
import io
import json
import math
from pathlib import Path
import sys
import threading
import time

import numpy as np

if __package__:
    from . import live_adapters, schemas as schema
else:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from tools.serve import live_adapters, schemas as schema


from tools.serve.personalization import personalize, profile


# Riot champion IDs, with a small offline roster for installations without a publication.
ROSTER = {
    "TOP": {98: "Shen", 86: "Garen", 122: "Darius", 24: "Jax", 54: "Malphite", 266: "Aatrox", 114: "Fiora"},
    "JUNGLE": {64: "Lee Sin", 11: "Master Yi", 254: "Vi", 113: "Sejuani", 32: "Amumu", 121: "Kha'Zix"},
    "MIDDLE": {103: "Ahri", 99: "Lux", 134: "Syndra", 238: "Zed", 157: "Yasuo", 61: "Orianna"},
    "BOTTOM": {222: "Jinx", 51: "Caitlyn", 22: "Ashe", 145: "Kai'Sa", 81: "Ezreal", 236: "Lucian"},
    "UTILITY": {89: "Leona", 412: "Thresh", 117: "Lulu", 40: "Janna", 555: "Pyke", 267: "Nami"},
}
NAMES = {str(k): v for group in ROSTER.values() for k, v in group.items()}
TANKS = {"shen", "malphite", "sejuani", "amumu", "leona", "thresh", "ornn", "sion", "nautilus"}
MAGIC = {"ahri", "lux", "syndra", "orianna", "amumu", "malphite", "lulu", "janna", "nami", "viktor"}
# Boots, core items, primary and secondary rune selections.
KITS = {
    "tank": ([3047, 3068, 3075, 3065], [8437, 8446, 8473, 8451, 9104, 8299]),
    "mage": ([3020, 6655, 4645, 3089], [8214, 8226, 8210, 8237, 8345, 8347]),
    "fighter": ([3047, 3078, 3053, 6333], [8010, 9111, 9104, 8299, 8473, 8451]),
    "marksman": ([3006, 6672, 3031, 3036], [8005, 8009, 9104, 8014, 8233, 8236]),
    "enchanter": ([3158, 6617, 3504, 3107], [8214, 8226, 8210, 8237, 8463, 8453]),
    "engage": ([3047, 3190, 3109, 3050], [8439, 8463, 8473, 8242, 8345, 8347]),
}


def key(c):
    return NAMES.get(str(c), str(c)).casefold()


def kit(c, role):
    if role == "UTILITY":
        return "engage" if key(c) in TANKS or key(c) == "pyke" else "enchanter"
    if key(c) in TANKS:
        return "tank"
    if key(c) in MAGIC or (role == "MIDDLE" and key(c) not in {"zed", "yasuo", "yone", "talon"}):
        return "mage"
    return "marksman" if role == "BOTTOM" else "fighter"


def evaluate(d, rows=()):
    c, role = d["champion"], d["role"]
    family = kit(c, role)
    items, runes = KITS[family]
    spells = {"JUNGLE": 11, "UTILITY": 14, "BOTTOM": 21}.get(role, 12)
    template = {"items": items, "runes": runes, "statShards": [5008 if family == "mage" else 5005, 5008, 5011],
                "summonerSpells": [4, spells], "buildPath": items}
    observed = next((r for r in rows if r["role"] == role and key(c) in (key(r["champion"]), key(r["championId"]))
                     and (not d.get("patch") or r["patch"] == d["patch"])
                     and (not d.get("region") or r["region"] == d["region"].upper())), None)
    popular = observed["mostPlayed"] if observed else None
    original = {k: (popular or {}).get(k) or v for k, v in template.items()}
    best = dict(original)
    reasons = {}
    enemy = d.get("aheadEnemy") or d.get("laneOpponent")
    if family in ("tank", "fighter", "engage") and (key(enemy) in MAGIC or sum(key(x) in MAGIC for x in d.get("enemyTeam", [])) >= 3):
        for field in ("items", "buildPath"):
            best[field] = [3111 if i == 3047 else i for i in original[field]]
            reasons[field] = "Mercury's Treads add magic resistance against the identified magic threat."
    for field, value in d.get("pinnedChoices", {}).items():
        best[field] = value
        reasons[field] = "Pinned by the player."
    if "items" in d.get("pinnedChoices", {}) and "buildPath" not in d["pinnedChoices"]:
        best["buildPath"] = best["items"]
        reasons["buildPath"] = "Follows the pinned items."
    analogs = [x for x in ROSTER[role].values() if kit(x, role) == family and key(x) != key(c)]
    return {"champion": c, "role": role, "mostPlayed": popular, "modelBest": best,
            "source": "kit-preview", "recommendationSupported": False,
            "games": observed["games"] if observed else 0, "effectiveN": 0, "ci90": None, "adjustedPp": None,
            "confidenceTier": "descriptive", "analogChampions": analogs, "transfer": {"validated": False, "kit": family},
            "changedChoices": [{"choice": k, "from": original[k], "to": v, "reason": reasons[k]}
                               for k, v in best.items() if v != original[k]]}


def recommend(d, rows, preview):
    role, side = d["role"], d["side"]
    pool = {key(schema.champion(x)): x for x in d["pool"]}
    unavailable = {key(x["champion"]) for x in d["bans"] + d["picks"]}
    candidates = {key(c): c for c in ROSTER[role].values()}
    field = [r for r in rows if (not d.get("patch") or r["patch"] == d["patch"])
             and (not d.get("region") or r["region"] == d["region"].upper())]
    counts = defaultdict(Counter)
    for row in field:
        c = row["champion"]
        if row["role"] == role:
            candidates[key(c)] = row["championId"] if "userRole" in d else c
            counts[key(c)].update(games=row["games"], wins=row["wins"])
    candidates.update({k: schema.champion(x) for k, x in pool.items()})
    allies, enemies = [], []
    lane = locked = None
    for p in d["picks"]:
        own = p["side"] == side
        c = p["champion"]
        (allies if own else enemies).append(c)
        position = d["overrides"].get(str(c), p.get("role"))
        if position == role:
            if own:
                locked = c
            else:
                lane = c
    hovers = {key(x["champion"]) for x in d["hovers"] if x["side"] == side}
    remaining = d["pickOrder"][d.get("pickSlot", 1):]
    risk = 0 if lane else sum(x["side"] != side for x in remaining) / 5
    later = max((i for i, x in enumerate(remaining) if x["side"] == side), default=0)
    ranking = []
    for k, c in candidates.items():
        if k in unavailable:
            continue
        history = pool.get(k)
        stats = history if isinstance(history, dict) else {}
        games, wins = stats.get("games", 0), stats.get("wins", 0)
        record = counts[k]
        baseline = (record["wins"] + 25) / (record["games"] + 50)
        comfort = (wins - games / 2) / (games + 30) * 0.2
        frontline = k in TANKS and not any(key(x) in TANKS for x in allies)
        physical = sum(key(x) not in MAGIC for x in enemies)
        drivers = {"baseline": 100 * (baseline - .5), "comfort": comfort * 100,
                   "synergy": int(frontline) - int(k in hovers),
                   "counter": .6 * (k == "malphite" and physical >= 2) - .6 * risk * (k not in TANKS),
                   "damageMix": .5 * (bool(allies) and k in MAGIC and not any(key(x) in MAGIC for x in allies))}
        score = .5 + sum(drivers.values()) / 100
        ranking.append({"champion": c, "score": round(score, 5), "inPool": k in pool, "poolGames": games,
                        "drivers": drivers, "games": record["games"],
                        "reason": "Adds a frontline." if frontline else "Role results and available pool history."})
    ranking.sort(key=lambda r: (-r["score"], str(r["champion"])))
    threats, popularity = {}, Counter()
    for r in field:
        popularity[r["role"]] += r["games"]
        strength = (r["wins"] + 25) / (r["games"] + 50)
        c = r["championId"] if "userRole" in d else r["champion"]
        threats[c, r["role"]] = (r["games"], max(.005, strength - .48))
    for position, roster in ROSTER.items():
        for c in roster.values():
            if (c, position) not in threats and not field:
                threats[c, position] = (1, .01)
                popularity[position] += 1
    bans = []
    for (c, position), (games, threat) in threats.items():
        if key(c) in unavailable | pool.keys() | hovers:
            continue
        prob = games / popularity[position]
        bans.append({"champion": c, "role": position, "enemy_pick_prob": prob, "threat_delta_v": threat,
                     "ban_ev_pct": 100 * prob * threat, "reason": "Pick share and smoothed outcomes." if field else
                     "Role prior only. No observed picks in this patch and region."})
    bans.sort(key=lambda x: -x["ban_ev_pct"])
    lane_ban = next((x for x in bans if x["role"] == role), None)
    best = ranking[0] if ranking else None
    pick = locked or (best and best["champion"])
    return {"bestOverallBan": bans[0] if bans else None, "bestLaneBan": lane_ban,
            "bestPoolPick": next((x for x in ranking if x["inPool"]), None), "bestOverallPick": best,
            "ranking": ranking, "blindPickRisk": risk, "pickOrderSwapEv": round(0.6 * min(risk, sum(
                x["side"] != side for x in remaining[:later]) / 5), 3),
            "isSimulatedOrder": d["simulatedOrder"], "postLockPreview": preview({**d, "champion": pick, "laneOpponent": lane,
                "enemyTeam": enemies, "allyTeam": allies}) if pick else None}


def logistic(value):
    return round(1 / (1 + math.exp(-max(-30, min(30, value)))), 6)


def composition(champs):
    # Diminishing returns to additional frontline and a single damage type.
    names = [key(x) for x in champs]
    return 0.06 * math.sqrt(len(TANKS.intersection(names))) + 0.04 * (0 < sum(c in MAGIC for c in names) < len(names))


def grade(d):
    def rating(team):
        return team.get("rating", 1500) if isinstance(team, dict) else 1500

    prior = (rating(d["blueTeam"]) - rating(d["redTeam"])) * math.log(10) / 400
    teams = {"blue": [], "red": []}
    unavailable = set(map(key, d["fearlessRestricted"]))
    turns = [(kind, p) for kind in ("bans", "picks") for p in d[kind]]
    turns.sort(key=lambda pair: pair[1].get("turn", 100))
    grades = []
    effect = 0
    for kind, p in turns:
        c, own = p["champion"], p["side"]
        sign = 1 if own == "blue" else -1
        team = teams[own if kind == "picks" else schema.SIDES[own == "blue"]]
        choices = ROSTER[p["role"]].values() if p.get("role") else NAMES.values()
        legal = [x for x in choices if key(x) not in unavailable]
        def gain(x):
            return composition(team + [x]) - composition(team)
        alternative = max((x for x in legal if key(x) != key(c)), key=gain, default=None)
        best_gain = gain(alternative) if alternative else 0
        grade = "A" if gain(c) >= best_gain else "B"
        delta = gain(c) * (1 if kind == "picks" else 0.25)
        before = logistic(prior + effect)
        effect += sign * delta
        if kind == "picks":
            team.append(c)
        unavailable.add(key(c))
        grades.append({"turn": len(grades) + 1, "side": own, "action": kind[:-1], "champion": c,
                       "grade": grade,
                       "alternative": alternative, "deltaPp": round(100 * (logistic(prior + effect) - before), 4),
                       "blueWinProbability": logistic(prior + effect)})
    return {"preDraftWinProbability": logistic(prior), "postDraftWinProbability": logistic(prior + effect),
            "draftGrades": grades}


def review(d, predictions=None):
    match, timeline = d["match"], d["timeline"]
    players = match.get("info", match)["participants"]
    frames = timeline.get("info", timeline)["frames"]
    teams = {p["participantId"]: p["teamId"] for p in players}
    lineup = {team: [schema.champion(p) for p in players if p["teamId"] == team] for team in (100, 200)}
    pre = composition(lineup[100]) - composition(lineup[200])
    prior = pre
    missing = []
    for p in players:
        history = p.get("history", {})
        games = history.get("games", 0)
        if games:
            prior += (1 if p["teamId"] == 100 else -1) * (history["wins"] - games / 2) / (games + 20) * 0.4
        else:
            missing.append(p["participantId"])
    curves = {"championOnly": [], "pregameWithHistory": [], "timeline": []}
    predictions = predictions or {}
    world = predictions.get("timeline")
    if world and len(world) != len(frames):
        raise ValueError("Timeline predictions and observed frames differ in length")
    moments, opportunities, conversions = [], Counter(), Counter()
    purchases = []
    swing = Counter()
    previous = predictions["pregameWithHistory"][0]["winProbability"] if world else logistic(prior)
    last_gold, objectives = 0, 0
    for i, frame in enumerate(frames):
        minute = round(frame.get("timestamp", i * 60000) / 60000, 3)
        gold = sum((1 if teams[int(pid)] == 100 else -1) * row.get("totalGold", 0)
                   for pid, row in frame.get("participantFrames", {}).items())
        gains = {"blue": [], "red": []}
        captured = set()
        for event in frame.get("events", []):
            kind = event["type"]
            if kind == "ITEM_PURCHASED" and event.get("participantId") in teams and event.get("itemId"):
                purchases.append({"participantId": event["participantId"], "itemId": event["itemId"],
                                  "minute": event.get("timestamp", minute * 60000) / 60000})
            if kind not in ("CHAMPION_KILL", "BUILDING_KILL", "ELITE_MONSTER_KILL"):
                continue
            team = teams.get(event.get("killerId")) or event.get("killerTeamId")
            if not team and kind == "BUILDING_KILL" and event.get("teamId") in (100, 200):
                team = 300 - event["teamId"]
            if team not in (100, 200):
                continue
            gains["blue" if team == 100 else "red"].append({"type": kind, "victimId": event.get("victimId"),
                "objective": event.get("monsterType") or event.get("buildingType"), "lane": event.get("laneType")})
            if kind != "CHAMPION_KILL":
                captured.add(team)
                objectives += 1 if team == 100 else -1
        if last_gold:
            leader = 100 if last_gold > 0 else 200
            opportunities[leader] += 1
            if leader in captured or (gold - last_gold) * last_gold > 0:
                conversions[leader] += 1
        current = world[i]["winProbability"] if world else logistic(prior + gold / 4300 + objectives * 0.12)
        for label, probability in zip(curves, (logistic(pre), logistic(prior), current)):
            curves[label].append({"minute": minute, "winProbability": probability})
        delta = round(100 * (current - previous), 4)
        moments.append({"minute": minute, "swingPp": delta, "goldChange": gold - last_gold, "crossMapTrades": gains,
                        "before": previous, "after": current})
        swing[100] += delta
        swing[200] -= delta
        previous, last_gold = current, gold

    ratings = []
    for p in players:
        team = p["teamId"]
        combat = p.get("kills", 0) + p.get("assists", 0) / 2 - p.get("deaths", 0)
        efficiency = p.get("totalDamageDealtToChampions", 0) / max(1, p.get("goldEarned", 0))
        score = 100 * logistic(combat / 8 + efficiency / 10 + p.get("visionScore", 0) / 200)
        ratings.append({"participantId": p["participantId"], "champion": schema.champion(p), "teamId": team,
                        "performance": round(score, 2), "impact": round(50 + swing[team] / 2, 2),
                        "sharedTeamImpact": round(swing[team], 4), "impactScope": "team",
                        "combatBalance": combat, "damagePerGold": round(efficiency, 3)})
    decisive = sorted(moments, key=lambda x: -abs(x["swingPp"]))[:3]
    for rank, moment in enumerate(decisive, 1):
        gains = moment["crossMapTrades"]
        def labels(side):
            return [x["objective"] or x["type"] for x in gains[side]]
        moment.update(rank=rank, timestampMs=round(moment["minute"] * 60000), title="Gold and objective swing",
                      deltaBlue=moment["swingPp"],
                      deathCost=[], eventIds=[], crossMap={"blueGained": labels("blue"), "redGained": labels("red"),
                                                        "netBluePp": moment["swingPp"]})
    return {**curves, **predictions, "players": ratings, "purchases": purchases, "missingHistory": predictions.get("missingHistory", missing), "sharedTeamImpact": dict(swing),
            "decisiveMoments": decisive,
            "conversionMetrics": [{"teamId": team, "leadWindows": opportunities[team], "converted": conversions[team]}
                                  for team in (100, 200)]}


def simulate(d, item_stats=None):
    change = d["whatIf"]
    match = d["match"]
    info = match.get("info", match)
    players = [dict(p) for p in info["participants"]]
    player = next(p for p in players if p["participantId"] == change["participantId"])
    if "itemId" in change:
        timeline = d["timeline"].get("info", d["timeline"])
        frames = [dict(f) for f in timeline["frames"]]
        target_minute = float(change["minute"])
        candidates = []
        for i, frame in enumerate(frames):
            events = [dict(e) for e in frame.get("events", [])]
            frame["events"] = events
            for j, event in enumerate(events):
                if (
                    event["type"] == "ITEM_PURCHASED"
                    and event.get("participantId") == change["participantId"]
                    and event["itemId"] == change.get("from", event["itemId"])
                ):
                    ev_minute = event.get("timestamp", frame.get("timestamp", i * 60000)) / 60000
                    diff = abs(ev_minute - target_minute)
                    if int(ev_minute) == int(target_minute) or diff <= 0.05:
                        candidates.append((diff, i, j))
        schema.check(bool(candidates), "No purchase at this minute")
        _, best_i, best_j = min(candidates, key=lambda item: item[0])
        bought = frames[best_i]["events"][best_j]
        old = bought["itemId"]
        bought["itemId"] = change["itemId"]
        before, after = (item_stats or {}).get(old), (item_stats or {}).get(change["itemId"])
        # End the simulated item's lifetime when the recorded purchase leaves inventory.
        for frame in frames[best_i:]:
            later = frame["events"][best_j + 1:] if frame is frames[best_i] else frame["events"]
            removed = False
            for event in later:
                if event.get("participantId") != change["participantId"]:
                    continue
                field = {"ITEM_UNDO": "beforeId", "ITEM_SOLD": "itemId", "ITEM_DESTROYED": "itemId"}.get(event["type"])
                if field and event.get(field) == old:
                    event[field] = change["itemId"]
                    removed = True
                    break
            if removed:
                break
            if before is not None and after is not None:
                from tools.serve.item_scenario import apply_stats
                apply_stats(frame, change["participantId"], before, after)
        return {**d, "timeline": {**d["timeline"], "info": {**timeline, "frames": frames}}}
    replacement = schema.champion(change)
    schema.check(all(key(schema.champion(p)) != key(replacement) for p in players), "Champion already in match")
    player.update(champion=replacement, championName=NAMES.get(str(replacement), str(replacement)))
    player.pop("championId", None)
    if champion_id(replacement):
        player["championId"] = champion_id(replacement)
    return {**d, "match": {**match, "info": {**info, "participants": players}}}


# Optional adapters accept a validated request dict and, if declared, models_dir and data_dir.
ADAPTERS = {
    "draft": ("tools.soloq.draft", "recommend"),
    "choices": ("tools.soloq.choices", "evaluate"),
    "world_model": ("tools.soloq.world_model", "predict"),
    "rating": ("tools.soloq.rating", "rate"),
    "pro_draft_grader": ("tools.calibration.pro_draft_grader", "grade"),
}


def champion_id(c):
    if type(c) is int or str(c).isdigit():
        return int(c)
    return next((int(i) for i, name in NAMES.items() if key(c) == name.casefold()), None)


class CheckpointReader(pickle.Unpickler):
    def find_class(self, module, name):
        # The draft CLI defines its ensemble in the executable module.
        if (module, name) == ("__main__", "EnsembleFactorizedDraftModel"):
            module = "tools.soloq.draft.train"
        return super().find_class(module, name)


def trained_draft(module, bundle, d):
    own = d.get("pickSlot", 1) - 1
    roles = {side: list(schema.ROLES) for side in schema.SIDES}
    roles[d["side"]].remove(d["role"])
    positions = []
    for i, turn in enumerate(d["pickOrder"]):
        side = turn["side"]
        if i == own:
            if side != d["side"]:
                return None
            role = d["role"]
        else:
            role = turn["role"] if turn["role"] in roles[side] else roles[side][0]
            roles[side].remove(role)
        positions.append((5 if side == "red" else 0) + schema.ROLES.index(role))
    pool = {champion_id(schema.champion(x)): x if isinstance(x, dict) else {} for x in d["pool"]}
    bans = [champion_id(x["champion"]) for x in d["bans"]]
    teams = {side: [row for row in d["picks"] + d["hovers"] if row["side"] == side] for side in schema.SIDES}
    ids = {side: [champion_id(x["champion"]) for x in team] for side, team in teams.items()}
    if None in [*pool, *bans, *ids["blue"], *ids["red"]]:
        return None
    options = {}
    for side, team in teams.items():
        options["unordered_" + side] = ids[side]
        options[side + "_hovers"] = {cid: .5 for cid, row in zip(ids[side], team) if row in d["hovers"]}
        options[side + "_overrides"] = {schema.ROLES.index(row["role"]): cid for cid, row in zip(ids[side], team)
                                        if row.get("role")}
    result = module.recommend_draft(bundle["value"], bundle["policy"], side=d["side"], own_role=d["role"],
        pick_order=positions, own_pos=own, picks=[champion_id(x["champion"]) for x in d["picks"]],
        pool=pool, banned=bans, role_prior=bundle.get("role_prior"), **options)
    ranking = [{"champion": r["champion"], "score": r["personalized_win_percent"] / 100,
                "inPool": r["in_pool"], "poolGames": r["pool_games"], "reason": r["reason"],
                "blindCvar": r["blind_pick_risk"]["cvar_20"] * 100 - 50} for r in result["recommendations"]]
    best_pool = max((x for x in ranking if x["inPool"]), key=lambda x: x["score"], default=None)
    return {"bestOverallPick": ranking[0], "bestPoolPick": best_pool, "ranking": ranking,
            "bestOverallBan": next(iter(result["best_overall_bans"]), None),
            "bestLaneBan": next(iter(result["best_lane_bans"]), None),
            "blindPickRisk": result["best_overall_pick"]["blind_pick_risk"]["downside_risk"],
            "pickOrderSwapEv": max((x["swap_ev_pct"] for x in result["pick_order_swaps"]), default=0),
            "isSimulatedOrder": d["simulatedOrder"], "source": "live-model"}


def trained_choices(module, model, data, rows):
    cid = champion_id(data["champion"])
    if cid not in model.catalog.champions:
        return None
    enemies = data.get("enemyTeam", [])
    ahead = data.get("aheadEnemy")
    magic = sum(key(c) in MAGIC for c in enemies) / len(enemies) if enemies else .5
    context = module.ChoiceContext(lane_opponent_id=champion_id(data.get("laneOpponent")),
        enemy_magic_share=magic, enemy_physical_share=1 - magic, ahead_enemy_ap=float(key(ahead) in MAGIC),
        ahead_enemy_ad=float(bool(ahead) and key(ahead) not in MAGIC), ahead_enemy_tank=float(key(ahead) in TANKS))
    result = evaluate(data, rows)
    decisions = [model.recommend(cid, data["role"], slot=slot, context=context) for slot in (1, 2, 3)]
    choice = decisions[0]["modelBest"]
    if not choice:
        return None
    result.update({k: choice[k] for k in ("adjustedPp", "ci90", "effectiveN")}, source="live-model",
                  confidenceTier=choice["confidenceTier"].lower(), analogChampions=decisions[0]["analogs"],
                  decisions=decisions)
    pins = data.get("pinnedChoices", {})
    for label in ("mostPlayed", "modelBest"):
        items = [r[label]["optionId"] for r in decisions if r[label]]
        if label == "mostPlayed" and decisions[0]["coldStart"]:
            continue
        page = result[label] or {}
        for field in ("items", "buildPath"):
            if label == "modelBest" and (field in pins or "items" in pins):
                continue
            page[field] = items
        result[label] = page
    return result


def trained_grade(module, model, d):
    lake = importlib.import_module("pro_lake")
    args = {"first_pick_side": "blue"}
    for side in schema.SIDES:
        picks = [x for x in d["picks"] if x["side"] == side]
        if len(picks) != 5:
            return None
        args[side + "_bans"] = tuple(str(x["champion"]) for x in d["bans"] if x["side"] == side)
        args[side + "_pick_order"] = tuple(str(x["champion"]) for x in picks)
        args[side + "_role_picks"] = tuple(str(x["champion"]) for x in sorted(picks,
            key=lambda row: schema.ROLES.index(row["role"]) if row.get("role") else 5))
    game = SimpleNamespace(game_id=str(d.get("gameId", "draft")), draft=lake.DraftRecord(**args), patch=d["patch"],
        blue_players=(), red_players=(), prior_series_champions=frozenset(map(str, d["fearlessRestricted"])))
    result = model.grade_draft(game, grade(d)["preDraftWinProbability"])
    return {"preDraftWinProbability": result.pre_draft_prob_blue, "postDraftWinProbability": result.post_draft_prob_blue,
            "draftGrades": [asdict(turn) for turn in result.turns], "source": "live-model"}


def trained_review(module, model, d):
    if "info" not in d["match"] or "info" not in d["timeline"]:
        return None
    players = sorted(d["match"]["info"]["participants"], key=lambda p: p["participantId"])
    ids = [champion_id(schema.champion(p)) for p in players]
    if None in ids:
        return None
    frames = d["timeline"]["info"]["frames"]
    if any(len(frame.get("participantFrames", {})) != 10 or "timestamp" not in frame for frame in frames):
        return None
    if hasattr(model, "rate_match"):
        points = d["timelineProbabilities"]
        rated = model.rate_match(d, minutes=[int(x["minute"]) for x in points],
                                 probabilities=[x["winProbability"] for x in points])
        return {"players": [{"participantId": p["participant_id"], "champion": p["champion"],
                "performance": p["performance_score"], "impact": p["impact_score"],
                "sharedTeamImpact": p["impact"]["shared_team_impact"] * 100} for p in rated["players"]],
                "conversionMetrics": rated["conversions"], "modelMoments": rated["decisive_moments"],
                "sharedImpactConservation": rated["shared_impact_conservation"]}
    history = [p.get("history", {}) for p in players]
    seen = np.array([h.get("games", 0) > 0 for h in history])
    features = np.array([[(h.get("wins", 0) - .5 * h.get("games", 0)) / (h.get("games", 0) + 10)] for h in history])
    champion = model.predict_champions_only(ids).blue_win_prob
    pre = model.predict_with_history(ids, features, seen).blue_win_prob
    points = []
    for frame in frames:
        states = []
        for p, cid in zip(players, ids):
            pf = frame["participantFrames"][str(p["participantId"])]
            states.append(module.PlayerState(champion_id=cid, role=p.get("teamPosition", "TOP"),
                total_gold=pf["totalGold"], current_gold=pf.get("currentGold", 0), xp=pf.get("xp", 0),
                level=pf.get("level", 1), cs=pf.get("minionsKilled", 0) + pf.get("jungleMinionsKilled", 0)))
        minute = frame["timestamp"] / 60000
        state = module.TimelineState(minute, frame["timestamp"], states[:5], states[5:],
                                     player_history=features, history_observed=seen)
        points.append({"minute": minute, "winProbability": model.predict_timeline(state).blue_win_prob})
    return {"timeline": points, "championOnly": [dict(p, winProbability=champion) for p in points],
            "pregameWithHistory": [dict(p, winProbability=pre) for p in points], "source": "live-model"}


class Service:
    def __init__(self, data_dir, models_dir):
        self.data_dir = Path(data_dir)
        self.models_dir = Path(models_dir)
        self.lock = threading.Lock()
        self.latencies = deque(maxlen=1024)
        self.adapters = {}
        self.models = {}
        self.rows = []
        self.generated = datetime.fromtimestamp(Path(__file__).stat().st_mtime, timezone.utc).isoformat().replace("+00:00", "Z")
        detail = self.data_dir / "champions/detail.json"
        if detail.is_file():
            self.rows = schema.read_json(detail)["champions"]
        # Only operator-installed, digest-pinned checkpoints may be unpickled. Never accept paths over HTTP.
        manifest = self.models_dir / "inference.json"
        self.checkpoints = schema.read_json(manifest) if manifest.is_file() else {}
        self._choice_model = None
        choice = self.models_dir / "choice"
        if (choice / "manifest.json").is_file():
            from tools.serve.choice_model import ChoiceModel
            self._choice_model = ChoiceModel(choice)
        self._raw_hybrid = None
        self._pro_model = None
        self._live_world_adapter = None
        for label, (package, method) in ADAPTERS.items():
            self.load(label, package, method)
            self.models[label].setdefault("generatedAt", self.generated)
            self.models[label].setdefault("checkpoint", False)

        if self._choice_model is not None:
            scope = self._choice_model.manifest
            self.models["choices"] = {
                "version": "forward-choices-v1",
                "sha256": sha256((choice / "manifest.json").read_bytes()).hexdigest(),
                "games": scope["games"],
                "throughExclusive": scope["cutoff"],
                "patches": scope["patches"],
                "regions": scope["regions"],
                "checkpoint": True,
                "fallback": self.models["choices"]["version"],
                "generatedAt": datetime.fromtimestamp((choice / "manifest.json").stat().st_mtime, timezone.utc).isoformat(),
            }

    def _build_live_adapter(self, label):
        if label == "draft":
            adapter = live_adapters.LiveDraftAdapter(self.rows)
            return adapter, adapter.recommend
        if label == "choices":
            adapter = live_adapters.LiveChoicesAdapter(self.data_dir, self.rows)
            return adapter, adapter.evaluate
        if label == "world_model":
            adapter = live_adapters.LiveWorldModelAdapter(data_dir=self.data_dir)
            self._live_world_adapter = adapter
            return adapter, adapter.predict
        if label == "rating":
            wm = self._live_world_adapter.model if self._live_world_adapter is not None else None
            adapter = live_adapters.LiveRatingAdapter(world_model=wm)
            return adapter, adapter.rate
        if label == "pro_draft_grader":
            adapter = live_adapters.LiveProDraftAdapter()
            return adapter, adapter.grade
        return None, None

    def load(self, label, package, method):
        self.models[label] = {"version": "descriptive-v1", "sha256": sha256(Path(__file__).read_bytes()).hexdigest()}
        if label in self.checkpoints:
            meta = self.checkpoints[label]
            if label == "world_model" and meta.get("format") == "raw-hybrid-v1":
                from tools.serve.raw_hybrid import RawHybrid
                self._raw_hybrid = RawHybrid(self.models_dir, meta)
                self.adapters[label] = (self._raw_hybrid.predict, {}, threading.Lock())
                self.models[label] = {**meta, "checkpoint": True}
                return
            filename = label + ".pkl"
            if meta.get("format") == "adapter-v1":
                digest = meta["sha256"]
                if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
                    raise ValueError(f"Invalid digest for {label}")
                filename = f"{label}-{digest}.pkl"
            self.load_checkpoint(label, package, self.models_dir / filename)
            return
        for name in (package, package + ".inference"):
            try:
                module = importlib.import_module(name)
            except ImportError:
                continue
            predict = getattr(module, method, None)
            if not callable(predict):
                continue
            signature = inspect.signature(predict)
            kwargs = {k: v for k, v in (("models_dir", self.models_dir), ("data_dir", self.data_dir))
                      if k in signature.parameters}
            try:
                signature.bind({}, **kwargs)
            except TypeError:
                continue
            self.adapters[label] = (predict, kwargs, threading.Lock())
            self.models[label] = {"version": str(getattr(module, "MODEL_VERSION", name)),
                                  "sha256": sha256(Path(inspect.getfile(predict)).read_bytes()).hexdigest()}
            return
        adapter, predict = self._build_live_adapter(label)
        if adapter is not None and callable(predict):
            self.adapters[label] = (predict, {}, threading.Lock())
            self.models[label] = {"version": adapter.MODEL_VERSION,
                                  "sha256": sha256(adapter.SOURCE_PATH.read_bytes()).hexdigest()}

    def load_checkpoint(self, label, package, path):
        meta = self.checkpoints[label]
        body = path.read_bytes()
        digest = sha256(body).hexdigest()
        if digest != meta["sha256"]:
            raise ValueError(f"Checksum mismatch for {label}")
        root = Path(__file__).resolve().parents[1]
        for folder in (root / "soloq/draft", root / "calibration", root / "soloq"):
            if str(folder) not in sys.path:
                sys.path.append(str(folder))
        module = importlib.import_module(package + ".recommend" if label == "draft" else package)
        model = CheckpointReader(io.BytesIO(body)).load()
        if meta.get("format") == "adapter-v1":
            method = {"draft": "recommend", "choices": "evaluate", "rating": "rate",
                      "world_model": "predict", "pro_draft_grader": "grade"}[label]
            if meta.get("onnx"):
                from tools.serve.onnx_heads import load_head
                model.head = load_head(self.models_dir, label, meta["onnx"])
            if label == "world_model":
                self._live_world_adapter = model
            if label == "pro_draft_grader":
                self._pro_model = model
            self.adapters[label] = (getattr(model, method), {}, threading.Lock())
            self.models[label] = {**meta, "checkpoint": True}
            return

        def predict(data):
            if label == "choices":
                return trained_choices(module, model, data, self.rows)
            if label == "draft":
                return trained_draft(module, model, data)
            if label == "pro_draft_grader":
                return trained_grade(module, model, data)
            return trained_review(module, model, data)
        self.adapters[label] = (predict, {}, threading.Lock())
        self.models[label] = {"version": meta["version"], "sha256": digest, "checkpoint": True}

    def infer(self, label, data):
        if label not in self.adapters:
            return None
        predict, kwargs, lock = self.adapters[label]
        try:
            with lock:
                return predict(data, **kwargs)
        except (FileNotFoundError, ImportError):
            if label in self.checkpoints:
                raise
            return None

    def builds(self, data):
        result = self.infer("choices", data) or evaluate(data, self.rows)
        analogs = self._raw_hybrid.analogs(data.get("patch"), data["champion"]) if self._raw_hybrid else []
        if self._choice_model is not None:
            result = self._choice_model.apply({**data, "loadoutAnalogs": analogs}, result)
        if self._raw_hybrid:
            result["loadoutAnalogs"] = analogs
        if data.get("personalization"):
            result["personalization"] = data["personalization"]
        return result

    def review(self, data, world=None):
        if world is None:
            world = self.infer("world_model", data)
        result = review(data, world)
        rating_data = {**data, "timelineProbabilities": result["timeline"]}
        rating_data.pop("retainedRanks", None)
        if self._raw_hybrid:
            info = data["match"].get("info", data["match"])
            ordered = sorted(info["participants"], key=lambda p: p["participantId"])
            history = self._raw_hybrid.histories(data, ordered)
            rating_data["retainedRanks"] = np.where(history[:, -1], 2000 + 1000 * history[:, -2], np.nan)
        ratings = self.infer("rating", rating_data)
        if ratings:
            result.update(ratings)
        if self._raw_hybrid:
            result["adapter"] = world["adapter"]
            result["ratingsCheckpoint"] = self.models["rating"]["checkpoint"]
        return result

    def run(self, path, data):
        d = schema.validate(path, data, self.data_dir)
        if path in (schema.BUILD, schema.DRAFT):
            d.pop("personalization", None)
            if "personalMatches" in d:
                d = personalize(d)
        if path == schema.DRAFT:
            result = self.infer("draft", d) or recommend(d, self.rows, self.builds)
            if d.get("personalization"):
                result["personalization"] = d["personalization"]
            if self._raw_hybrid:
                for pick in result["ranking"]:
                    pick["loadoutAnalogs"] = self._raw_hybrid.analogs(d.get("patch"),pick["champion"])
            if (self._choice_model or "postLockPreview" not in result) and (result.get("lockedChampion") or result["bestOverallPick"]):
                preview_champ = result.get("lockedChampion") or result["bestOverallPick"]["champion"]
                enemy = [p for p in d["picks"] if p["side"] != d["side"]]
                lane = next((p["champion"] for p in enemy if p.get("role") == d["role"]), None)
                result["postLockPreview"] = self.builds({**d, "champion": preview_champ,
                    "allyTeam": [p["champion"] for p in d["picks"] if p["side"] == d["side"]
                                 and p["champion"] != preview_champ],
                    "enemyTeam": [p["champion"] for p in enemy], "laneOpponent": lane})
            if "userRole" in d:
                return schema.board_response(d, result, self.models["draft"], champion_id)
            return result
        if path == schema.BUILD:
            return self.builds(d)
        if path == schema.SIMULATE:
            from tools.serve.tournament import simulate as simulate_tournament
            if self._pro_model is None:
                raise schema.Invalid("Simulation requires a fitted Pro checkpoint", 503, "unavailable")
            return {**simulate_tournament(self._pro_model, d), "through": self.models["pro_draft_grader"]["through"]}
        if path == schema.PRO:
            if self._raw_hybrid and self._pro_model is not None:
                d = {**d, "_transfer": self._raw_hybrid.pro_transfer(d["patch"], self._pro_model.grader.champ_role_effect)}
            else:
                d.pop("_transfer", None)
            result = self.infer("pro_draft_grader", d) or grade(d)
            if self._raw_hybrid:
                for turn in result["draftGrades"]:
                    turn["loadoutAnalogs"] = self._raw_hybrid.analogs(d.get("patch"),turn["champion"])
            return result
        if path == schema.PROFILE:
            return profile(d)
        change = d.get("whatIf")
        observed = {k: v for k, v in d.items() if k != "whatIf"}
        result = self.review(observed)
        if change:
            if self._raw_hybrid is not None and "itemId" not in change:
                info = d["match"].get("info", d["match"])
                patch = ".".join(info["gameVersion"].split(".")[:2])
                names = self._raw_hybrid.manifest["names"][patch]
                target = schema.champion(change)
                cid = target if type(target) is int else names.get(target.lower())
                schema.check(cid in names.values(), "Unknown replacement champion")
                change = {"participantId": change["participantId"], "championId": cid, "minute": change.get("minute", 0)}
                d = {**d, "whatIf": change}
            stats = None
            if self._raw_hybrid is not None and "itemId" in change:
                from tools.serve.item_scenario import stat_table
                info = d["match"].get("info", d["match"])
                stats = stat_table(self.data_dir, ".".join(info["gameVersion"].split(".")[:2]))
            alternate = simulate(d, stats)
            alternate.pop("whatIf")
            if self._raw_hybrid is not None:
                predicted = self.infer("world_model", alternate)
                for label in ("timeline", "pregameWithHistory", "championOnly"):
                    predicted[label] = [original if original["minute"] < change.get("minute", 0) else simulated
                                        for original, simulated in zip(result[label], predicted[label], strict=True)]
                predicted["nextFrameRisks"] = [
                    original if original["minute"] < change.get("minute", 0) else simulated
                    for original, simulated in zip(result["nextFrameRisks"], predicted["nextFrameRisks"], strict=True)]
                alternative = self.review(alternate, predicted)
                deltas = [b["winProbability"] - a["winProbability"]
                          for a, b in zip(result["timeline"], alternative["timeline"], strict=True)]
                result["simulation"] = {**alternative, "isSimulation": True, "whatIf": change,
                    "purchaseEffectsSupported": False,
                    "counterfactual": {"isSimulation": True, "delta_curve": deltas,
                                       "assumption": "Recorded actions held fixed. Direct item stats approximated when both items have patch data. Passives and combat outcomes are not replayed."}}
            elif self._live_world_adapter is not None:
                cf_world = self._live_world_adapter.simulate(observed, change)
                alternative = self.review(alternate, cf_world)
                result["simulation"] = {**alternative, "isSimulation": True, "whatIf": change,
                                        "purchaseEffectsSupported": True,
                                        "counterfactual": cf_world["counterfactual"]}
            else:
                alternative = self.review(alternate)
                result["simulation"] = {**alternative, "isSimulation": True, "whatIf": change,
                                        "purchaseEffectsSupported": False}
        result["isSimulation"] = bool(change)
        return schema.review_response(observed, result, self.models["world_model"])

    def health(self):
        with self.lock:
            times = list(self.latencies)
        return {"models": self.models, "capabilities": list(schema.ROUTES),
                "datasetCoverage": {"championRoles": len(self.rows), "patches": sorted({r["patch"] for r in self.rows}),
                                    "regions": sorted({r["region"] for r in self.rows})},
                "latencyMs": {"samples": len(times), "p50": float(np.median(times)) if times else None,
                              "p95": float(np.percentile(times, 95)) if times else None}}


class Handler(BaseHTTPRequestHandler):
    timeout = 15

    def log_message(self, *args):
        # Keep match IDs and query strings out of access logs.
        pass

    def send_json(self, status, value):
        def encode_scalar(x):
            if isinstance(x, np.generic):
                return x.item()
            if isinstance(x, np.ndarray):
                return x.tolist()
            raise TypeError("Expected JSON-compatible model output")
        body = json.dumps(value, allow_nan=False, separators=(",", ":"), default=encode_scalar).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def payload(self):
        if self.headers.get_content_type() != "application/json":
            raise schema.Invalid("Expected application/json", 415, "unsupported_media_type")
        lengths = self.headers.get_all("Content-Length", [])
        schema.check(len(lengths) == 1 and len(lengths[0]) <= 12 and lengths[0].isascii() and lengths[0].isdigit() and not self.headers.get("Transfer-Encoding"),
                     "Expected a single Content-Length")
        size = int(lengths[0])
        if size > schema.MAX_BODY:
            raise schema.Invalid("Request is too large", 413, "too_large")
        def invalid_number(_):
            raise schema.Invalid("Non-finite JSON number")
        try:
            raw = self.rfile.read(size)
            schema.check(len(raw) == size, "Incomplete request")
            return json.loads(raw.decode("utf-8"), parse_constant=invalid_number)
        except (ValueError, RecursionError) as error:
            raise schema.Invalid("Invalid JSON") from error

    def handle_api(self):
        service = self.server.service
        start = time.perf_counter()
        try:
            origin = self.headers.get("Origin")
            if origin and origin != "http://" + self.headers.get("Host", ""):
                raise schema.Invalid("Cross-origin request denied", 403, "forbidden")
            path = self.path.partition("?")[0]
            if path not in (*schema.ROUTES, schema.HEALTH):
                raise schema.Invalid("Unknown endpoint", 404, "not_found")
            if self.command == "OPTIONS":
                result = {}
            elif path == schema.HEALTH and self.command in ("GET", "HEAD"):
                result = service.health()
            elif path in schema.ROUTES and self.command == "POST":
                result = service.run(path, self.payload())
            else:
                raise schema.Invalid("Method not allowed", 405, "method_not_allowed")
            if path in schema.ROUTES and self.command == "POST":
                result.setdefault("confidenceTier", "descriptive")
            self.send_json(200, {"ok": True, **result})
        except schema.Invalid as error:
            self.send_json(error.status, {"ok": False, "error": {"code": error.code, "message": str(error)}})
        except (TimeoutError, ConnectionError):
            self.close_connection = True
        except Exception:
            self.send_json(500, {"ok": False, "error": {"code": "internal", "message": "Inference failed"}})
        finally:
            with service.lock:
                service.latencies.append(round((time.perf_counter() - start) * 1000, 3))

    do_HEAD = do_GET = do_POST = do_OPTIONS = do_DELETE = do_PUT = do_PATCH = handle_api


def create_server(host="127.0.0.1", port=4175, data_dir="data", models_dir=".agents/artifacts/models"):
    service = Service(data_dir, models_dir)
    server = ThreadingHTTPServer((host, port), Handler)
    server.service = service
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4175)
    parser.add_argument("--data-dir", type=Path, default=Path("data"))
    parser.add_argument("--models-dir", type=Path, default=Path(".agents/artifacts/models"))
    with create_server(**vars(parser.parse_args())) as httpd:
        print(f"Inference listening on {httpd.server_address}", flush=True)
        httpd.serve_forever()
