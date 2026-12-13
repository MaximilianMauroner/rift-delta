"""Validation at the HTTP and local Riot archive boundaries."""
import gzip
import json
import math
import re
from pathlib import Path

ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")
ALIASES = {"MID": "MIDDLE", "ADC": "BOTTOM", "BOT": "BOTTOM", "SUPPORT": "UTILITY", "JG": "JUNGLE"}
SIDES = ("blue", "red")
ORDER = ("blue", "red", "red", "blue", "blue", "red", "red", "blue", "blue", "red")
DRAFT = "/api/coach/draft/recommend"
BUILD = "/api/coach/builds/evaluate"
REVIEW = "/api/coach/review/match"
PROFILE = "/api/coach/profile/analyze"
PRO = "/api/pro/draft/grade"
SIMULATE = "/api/pro/simulate"
HEALTH = "/api/models/health"
ROUTES = (DRAFT, BUILD, REVIEW, PROFILE, PRO, SIMULATE)
MAX_BODY = 4 * 1024 * 1024


class Invalid(ValueError):
    def __init__(self, message, status=400, code="invalid_request"):
        super().__init__(message)
        self.status = status
        self.code = code


def check(condition, message):
    if not condition:
        raise Invalid(message)


def obj(value, field):
    check(isinstance(value, dict), f"{field} must be an object")
    return value


def array(value, field, limit):
    check(isinstance(value, list) and len(value) <= limit, f"{field} must be an array of at most {limit} entries")
    return value


def number(value, field, low=0, high=10**14):
    check(type(value) in (int, float) and low <= value <= high and math.isfinite(value), f"Invalid {field}")
    return value


def integer(value, field, low=0, high=10**9):
    check(type(value) is int and low <= value <= high, f"Invalid {field}")
    return value


def name(value, field):
    check(isinstance(value, str) and 0 < len(value.strip()) <= 100 and value.isprintable(), f"Invalid {field}")
    return value.strip()


def champion(value):
    if isinstance(value, dict):
        value = value.get("champion", value.get("championId", value.get("championName")))
    if type(value) is int:
        return integer(value, "champion", 1)
    return name(value, "champion")


def role(value):
    key = name(value, "role").upper()
    key = ALIASES.get(key, key)
    check(key in ROLES, "Invalid role")
    return key


def side(value):
    key = name(value, "side").lower()
    check(key in SIDES, "Expected blue or red")
    return key


def read_json(path: Path):
    with (gzip.open(path, "rt") if path.suffix == ".gz" else path.open()) as source:
        return json.load(source)


def find_match(root, match_id):
    check(re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", name(match_id, "matchId")), "Invalid matchId")
    platform = match_id.split("_")[0].lower()
    folders = [folder for base in (root, root / "raw") for folder in
               (base / "matches", base / f"riot-archive-{platform}/matches", base / "riot-archive/matches", base)]
    folders.extend((root / "derived/soloq/mirror" / platform.upper() / "matches",
             root / "derived/soloq/tower-copy" / f"riot-archive-{platform}",
             root / "derived/soloq/tower-copy/riot-archive",
             root / "raw/champion-regions" / platform.upper() / "matches"))
    # Archive hosts can retain cross-region matches.
    for pattern in ("derived/soloq/tower-copy/*", "derived/soloq/mirror/*/matches",
                    "raw/riot-archive*/matches", "raw/champion-regions/*/matches"):
        folders.extend(sorted(root.glob(pattern)))
    fallback = None
    for folder in dict.fromkeys(folders):
        for suffix in (".json.gz", ".json"):
            path = folder / (match_id + suffix)
            if path.is_file() and path.resolve().is_relative_to(root.resolve()):
                record = read_json(path)
                timeline = record.get("timeline") or {}
                if len(timeline.get("info", timeline).get("frames", [])) > 1:
                    return record
                fallback = record
    if fallback is not None:
        return fallback
    raise Invalid("No retained match with this ID", 404, "not_found")


def record_stats(row):
    games = integer(row.get("games", 0), "games")
    integer(row.get("wins", 0), "wins", 0, games)


def validate_review(data, root):
    from .review_features import DAMAGE, ECON, STATS
    if "match" not in data:
        match_id = data.get("matchId") if data.get("matchId") is not None else data.get("lookup")
        record = obj(find_match(root, match_id), "archive")
        data = {**data, "matchId": match_id, "match": record.get("match"), "timeline": record.get("timeline")}
    match = obj(data.get("match"), "match")
    info = obj(match.get("info", match), "match.info")
    if "gameVersion" in info:
        name(info["gameVersion"], "gameVersion")
    if "lobbyRanks" in data:
        integer(info.get("gameCreation"), "gameCreation", 1, 10**14)
        for record in array(data["lobbyRanks"], "lobbyRanks", 1000):
            obj(record, "lobby rank")
            check(isinstance(record.get("puuid"), str), "Missing rank puuid")
            if record.get("entry") is not None:
                obj(record["entry"], "rank entry")
            entry = record.get("entry", record)
            if entry:
                number(entry.get("leaguePoints", 0), "leaguePoints")
    for team in array(info.get("teams", []), "teams", 2):
        for ban in array(obj(team, "team").get("bans", []), "bans", 5):
            integer(obj(ban, "ban").get("championId"), "ban", -1)
    players = array(info.get("participants"), "participants", 10)
    ids = set()
    for player in players:
        obj(player, "participant")
        champion(player)
        if "teamPosition" in player:
            check(isinstance(player["teamPosition"], str), "Invalid teamPosition")
        if "championId" in player:
            integer(player["championId"], "championId", 1)
        ids.add(integer(player.get("participantId"), "participantId", 1, 10))
        check(player.get("teamId") in (100, 200), "Invalid teamId")
        for key in ("kills", "deaths", "assists", "goldEarned", "visionScore", "totalDamageDealtToChampions"):
            number(player.get(key, 0), key)
        if "perks" in player:
            perks = obj(player["perks"], "perks")
            for style in array(perks.get("styles", []), "styles", 2):
                for rune in array(obj(style, "style").get("selections", []), "selections", 4):
                    integer(obj(rune, "rune").get("perk"), "perk")
            for value in obj(perks.get("statPerks", {}), "statPerks").values():
                integer(value, "shard")
        for spell in ("summoner1Id", "summoner2Id"):
            if spell in player:
                integer(player[spell], spell)
        if "history" in player:
            record_stats(obj(player["history"], "history"))
    check(len(ids) == 10 and sum(p["teamId"] == 100 for p in players) == 5, "Expected two teams of five unique players")
    timeline = obj(data.get("timeline"), "timeline")
    frames = array(obj(timeline.get("info", timeline), "timeline.info").get("frames"), "frames", 360)
    check(frames, "Expected timeline frames")
    mid = obj(match.get("metadata", {}), "metadata").get("matchId")
    tid = obj(timeline.get("metadata", {}), "metadata").get("matchId")
    check(not mid or (tid in (None, mid) and data.get("matchId", mid) == mid), "Mismatched match IDs")
    previous = -1
    for i, frame in enumerate(frames):
        timestamp = integer(obj(frame, "frame").get("timestamp", i * 60000), "timestamp")
        check(timestamp > previous, "Frame timestamps must increase")
        previous = timestamp
        for pid, row in obj(frame.get("participantFrames", {}), "participantFrames").items():
            check(pid in {str(n) for n in ids}, "Invalid participant frame")
            obj(row, "participant frame")
            for field in ECON:
                number(row.get(field, 0), field, -1e8, 1e8)
            for section, fields in (("championStats", STATS), ("damageStats", DAMAGE), ("position", ("x", "y"))):
                values = obj(row.get(section, {}), section)
                for field in fields:
                    number(values.get(field, 0), field, -1e8, 1e8)
        for event in array(frame.get("events", []), "events", 4096):
            name(obj(event, "event").get("type"), "event type")
            for key in ("killerId", "teamId", "killerTeamId", "victimId", "itemId", "participantId", "timestamp", "creatorId", "beforeId", "afterId"):
                if key in event:
                    integer(event[key], key)
            check(event.get("timestamp", timestamp) <= timestamp, "Event after frame timestamp")
    if "whatIf" in data:
        swap = obj(data["whatIf"], "whatIf")
        integer(swap.get("participantId"), "participantId", 1, 10)
        if "itemId" in swap:
            integer(swap["itemId"], "itemId", 1)
            if "from" in swap:
                integer(swap["from"], "from", 1)
            number(swap.get("minute"), "minute", 0, previous / 60000)
        else:
            champion(swap)
            if swap.get("minute") is not None:
                number(swap["minute"], "minute", 0, previous / 60000)
    return data


def turns(values, field, order):
    if isinstance(values, dict):
        check(set(values) <= set(SIDES), f"Invalid sides for {field}")
        values = [dict(v if isinstance(v, dict) else {"champion": v}, side=s)
                  for s, group in values.items() for v in array(group, field, 5) if v is not None]
    result = []
    for i, value in enumerate(array(values, field, 10)):
        if value is None:
            continue
        row = dict(value) if isinstance(value, dict) else {}
        row["champion"] = champion(value)
        row["side"] = side(row.get("side", order[i]["side"]))
        if row.get("role") or order[i].get("role"):
            row["role"] = role(row.get("role") or order[i]["role"])
        if "turn" in row:
            integer(row["turn"], "turn", 0, 20)
        result.append(row)
    return result


def unpack_board(data):
    check(data.get("version") == 1, "Unsupported board version")
    name(data.get("patch"), "patch")
    data["side"] = side(data.get("userSide"))
    data["role"] = role(data.get("userRole"))
    slot = integer(data.get("userPickSlot"), "userPickSlot", 1, 5)
    picks, hovers, seen = [], [], set()
    for team in SIDES:
        check(len(array(data.get(team), team, 5)) == 5, "Expected five side slots")
    for pos, turn in enumerate(array(data.get("pickOrder"), "pickOrder", 10)):
        team = side(obj(turn, "turn").get("side"))
        n = integer(turn.get("slot"), "slot", 1, 5)
        check((team, n) not in seen, "Duplicate slot")
        seen.add((team, n))
        own = team == data["side"] and n == slot
        if own:
            data["pickSlot"] = pos + 1
        pick = obj(data[team][n - 1], "pick")
        check(type(pick.get("hover")) is bool, "Invalid hover")
        if pick.get("championId") is not None:
            row = {"champion": integer(pick["championId"], "championId", 1), "side": team, "slot": n,
                   "role": data["role"] if own else pick.get("roleOverride"), "position": pos}
            (hovers if pick.get("hover") else picks).append(row)
    data["picks"], data["hovers"] = picks, hovers
    for entry in array(data.get("pool", []), "pool", 250):
        obj(entry, "pool entry")
        integer(entry.get("championId"), "championId", 1)
        for field in ("games", "wins"):
            if entry.get(field) is None:
                entry[field] = 0


def validate_board(data, pro):
    order = []
    for value in array(data.get("pickOrder", list(ORDER)), "pickOrder", 10):
        row = value if isinstance(value, dict) else {"side": value}
        order.append({"side": side(row.get("side")), "slot": row.get("slot"), "role": role(row["role"]) if row.get("role") else None})
    check(len(order) == 10 and sum(x["side"] == "blue" for x in order) == 5, "Expected ten pick slots")
    data["pickOrder"] = order
    data["simulatedOrder"] = not any(x["slot"] for x in order)
    for field in ("bans", "picks", "hovers"):
        data[field] = turns(data.get(field, []), field, order)
    picks = [str(p["champion"]).casefold() for p in data["picks"]]
    bans = {str(p["champion"]).casefold() for p in data["bans"]}
    check(len(set(picks)) == len(picks) and not bans.intersection(picks), "Duplicate or banned pick")
    if pro:
        data["firstPickSide"] = side(data.get("firstPickSide", order[0]["side"]))
        for field in ("blueTeam", "redTeam"):
            team = data.get(field)
            if isinstance(team, dict):
                if team.get("rating") is not None:
                    number(team["rating"], "rating", 0, 5000)
                team = team.get("name", team.get("id"))
            name(team, field)
        name(data.get("patch"), "patch")
        restricted = array(data.get("fearlessRestricted", []), "fearlessRestricted", 200)
        data["fearlessRestricted"] = [champion(x) for x in restricted]
        check(not (set(picks) | bans).intersection(str(x).casefold() for x in data["fearlessRestricted"]), "Fearless restriction")
    else:
        data["side"] = side(data.get("side"))
        integer(data.get("pickSlot", 1), "pickSlot", 1, 10)
        pool = data.get("pool", [])
        if isinstance(pool, dict):
            pool = [dict(obj(stats, "pool entry"), champion=c) for c, stats in pool.items()]
        for entry in array(pool, "pool", 250):
            champion(entry)
            if isinstance(entry, dict):
                record_stats(entry)
                for key in ("recentGames", "recentWins", "daysSincePlayed"):
                    if entry.get(key) is not None:
                        number(entry[key], key, 0)
                check((entry.get("recentWins") or 0) <= (entry.get("recentGames") or 0), "Invalid recent wins")
        data["pool"] = pool
        data["overrides"] = {k: role(v) for k, v in obj(data.get("overrides", {}), "overrides").items()}
    return data


def validate(path, data, root):
    if path == SIMULATE:
        return obj(data, "scenario")
    if path in (PROFILE, DRAFT, BUILD) and isinstance(data, dict):
        for cutoff in ("asOfMs", "beforeGameCreation", "beforeTimestamp"):
            if cutoff in data:
                number(data[cutoff], cutoff, 1)
    if path == PROFILE:
        rows = data if isinstance(data, list) else obj(data, "profile").get("matches")
        for row in array(rows, "matches", 2000):
            champion(obj(row, "match"))
            check(type(row.get("win")) is bool, "Expected win boolean")
            for field in ("laneOpponent", "duo", "patch"):
                if row.get(field) is not None:
                    name(row[field], field)
            number(0.5 if row.get("opponentWinRate") is None else row["opponentWinRate"], "opponentWinRate", 0, 1)
            number(0 if row.get("deaths") is None else row["deaths"], "deaths")
            number(50 if row.get("performance") is None else row["performance"], "performance", 0, 100)
            number(0 if row.get("gameCreation") is None else row["gameCreation"], "gameCreation")
            if "gameEndTimestamp" in row:
                number(row["gameEndTimestamp"], "gameEndTimestamp", row.get("gameCreation") or 0)
            for field in ("items","runes","summonerSpells"):
                if field in row:
                    for token in array(row[field], field, 20):
                        champion(token)
        return data if isinstance(data,dict) else {"matches": rows}
    obj(data, "request")
    if path == REVIEW:
        return validate_review(data, root)
    if path == DRAFT and "userRole" in data:
        unpack_board(data)
    if path in (DRAFT, BUILD):
        data["role"] = role(data.get("role"))
        if "personalMatches" in data:
            validate(PROFILE, array(data["personalMatches"], "personalMatches", 2000), root)
        if "rank" in data:
            if isinstance(data["rank"], str):
                name(data["rank"], "rank")
            else:
                number(data["rank"], "rank", 0, 10000)
    for field in ("region", "patch"):
        if field in data:
            name(data[field], field)
    if path in (DRAFT, PRO):
        return validate_board(data, path == PRO)
    data["champion"] = champion(data.get("champion"))
    for key in ("laneOpponent", "aheadEnemy"):
        if data.get(key) is not None:
            data[key] = champion(data[key])
    for key in ("enemyTeam", "allyTeam"):
        data[key] = [champion(v) for v in array(data.get(key, []), key, 5) if v is not None]
    for key, value in obj(data.get("pinnedChoices", {}), "pinnedChoices").items():
        check(key in ("items", "startingItems", "runes", "statShards", "summonerSpells", "buildPath"), "Unknown pinned choice")
        for option in array(value, key, 12):
            champion(option)
    return data


def sample(games=0):
    return {"games": games, "players": None, "confidence": "insufficient"}


def model_info(label, patch, meta):
    return {"id": label, "version": meta["version"], "patch": patch, "population": "Ranked solo queue",
            "trainingPatch": meta.get("patch"), "trainingRegions": meta.get("regions", {}), "checkpoint": meta.get("checkpoint", False),
            "generatedAt": meta["generatedAt"]}


def board_response(d, result, meta, cid):
    """Adapt the compact API to the versioned Coach board contract."""
    role = d["role"]
    picks = []
    for row in result["ranking"]:
        champion_id = cid(row["champion"])
        if not champion_id:
            continue
        score = round(max(0.0, min(100.0, row["score"] * 100.0)), 4)
        picks.append({**row, "rank": len(picks) + 1, "championId": champion_id, "role": role,
                      "score": score, "interval": [0, 100], "sample": sample(row.get("games", 0)),
                      "drivers": row.get("drivers", {"baseline": round(score - 50.0, 4), "synergy": 0, "counter": 0,
                                                     "damageMix": 0, "comfort": 0}),
                      "blindCvar": row.get("blindCvar", 0)})

    def ban(kind, value):
        if not value:
            return None
        row = value if isinstance(value, dict) else {"champion": value}
        champ = cid(row["champion"])
        if not champ:
            return None
        return {"kind": kind, "championId": champ, "role": row.get("primary_enemy_role", row.get("role", role)),
                "threat": 100 * row.get("threat_delta_v", row.get("max_threat_delta_v", 0)),
                "pickRate": row.get("enemy_pick_prob", 0), "expectedCost": row.get("ban_ev_pct", 0),
                "reasons": [row.get("reason", "Available outside the pool. Pick frequency may be unknown.")],
                "sample": sample()}

    post_lock = None
    preview = result.get("postLockPreview")
    if preview and cid(preview["champion"]):
        best = preview["modelBest"]
        runes = list(map(str, best["runes"]))
        items = list(map(str, best["items"]))
        if len(runes) == 6 and len(items) >= 2:
            family = preview["transfer"]["kit"]
            primary, secondary = {"tank": ("Resolve", "Precision"), "mage": ("Sorcery", "Inspiration"),
                                  "fighter": ("Precision", "Resolve"), "marksman": ("Precision", "Sorcery"),
                                  "enchanter": ("Sorcery", "Resolve"), "engage": ("Resolve", "Inspiration")}[family]
            analysis = preview.get("runeAnalysis") or {}
            page = analysis.get("decoded")
            if page:
                trees = {8000: "Precision", 8100: "Domination", 8200: "Sorcery", 8300: "Inspiration", 8400: "Resolve"}
                primary = trees.get(page["primary_style"], primary)
                secondary = trees.get(page["sub_style"], secondary)
            changes = (analysis.get("estimate") or {}).get("matchup_changes", [])
            boots = next((item for item in items if item in ("3006","3047","3111","3158","3020","3009","3117")), None)
            post_lock = {"championId": cid(preview["champion"]), "role": role, "sample": sample(preview["games"]),
                         "runes": {"primaryTree": primary, "keystone": runes[0], "primary": runes[1:4],
                                   "secondaryTree": secondary, "secondary": runes[4:],
                                   "shards": analysis.get("shardNames") or list(map(str, best["statShards"])), "matchupChanges": changes},
                         "summonerSpells": list(map(str, best["summonerSpells"])),
                         "build": {"starting": list(map(str, best.get("startingItems", []))) or [{"JUNGLE": "Gustwalker Hatchling", "UTILITY": "World Atlas",
                                                 "BOTTOM": "Doran's Blade", "MIDDLE": "Doran's Ring"}.get(role, "Doran's Shield")],
                                   "boots": boots, "core": [i for i in items if i != boots][:4], "situational": []}}
    games = sum(x["games"] for x in d["pool"])
    sparse = games < 10
    first = picks[0] if picks else None
    outside = first and not first["inPool"]
    pool = max((x for x in picks if x["inPool"]), key=lambda x: x["score"], default=None)
    trade = max((x for x in result.get("pickOrderSwaps", []) if x["recommended"]),
                key=lambda x:x["swap_ev_pct"], default=None)
    turn = trade["target_pick_index"] + 1 if trade else None
    swap = trade["swap_ev_pct"] if trade else 0.
    return {**result, "version": 1, "source": result.get("source", "local-preview"),
            "model": model_info("draft", d["patch"], meta), "ranking": picks, "bestOverallPick": first,
            "bestOutsidePick": next((x for x in picks if not x["inPool"]), None),
            "bestPoolPick": pool, "bestOverallBan": ban("overall", result["bestOverallBan"]),
            "bestLaneBan": ban("lane", result["bestLaneBan"]), "roleInference": result.get("roleInference", []),
            "history": {"poolGames": games, "sparse": sparse, "note": "Limited history." if sparse else "Pool results included."},
            "outsidePool": {"highlight": bool(outside), "reason": "ranks-first" if outside else None,
                            "explanation": "Ranks first overall." if outside else ""},
            "blindPick": {"blind": result["blindPickRisk"] > 0, "threats": [],
                          "explanation": "Risk depends on unrevealed enemy picks."},
            "pickOrderSwap": {"currentTurn": d["pickSlot"], "bestTurn": turn, "evDelta": swap,
                              "teammateSlot": d["pickOrder"][turn - 1]["slot"] if turn else None,
                              "interval": [-100, 100], "explanation": trade["reason"] if trade else "Keep the current order."},
            "postLock": post_lock, "limitations": ["Unvalidated intervals span the full range."]}


def review_response(data, result, meta):
    match = data["match"]
    info = match.get("info", match)
    players = info["participants"]
    if not all(p.get("championId") for p in players) or len(result["timeline"]) < 2:
        return result
    patch = ".".join(info.get("gameVersion", "unknown").split(".")[:2])
    missing = result["missingHistory"]
    included = [i for i in range(1, 11) if i not in missing]
    dual_by_pid = {row["participant_id"]: row for row in result.get("dualRatings", [])}
    participants, ratings = [], []
    for p in players:
        pid = p["participantId"]
        participants.append({"participantId": pid, "championId": p["championId"], "riotId": None,
            "side": "blue" if p["teamId"] == 100 else "red", "role": p.get("teamPosition") or ROLES[(pid - 1) % 5],
            "kills": p.get("kills", 0), "deaths": p.get("deaths", 0), "assists": p.get("assists", 0),
            "cs": p.get("totalMinionsKilled", 0) + p.get("neutralMinionsKilled", 0), "gold": p.get("goldEarned", 0),
            "visionScore": p.get("visionScore", 0), "historyGames": p.get("history", {}).get("games"), "isUser": False})
        dual = dual_by_pid.get(pid)
        if dual:
            perf = dual["performance"]
            imp = dual["impact"]
            ev_map = perf.get("evidence") or {}
            ratings.append({
                "participantId": pid,
                "performance": {
                    "status": "ready",
                    "score": round(float(dual["performance_score"]), 2),
                    "pillars": {
                        k: {"score": round(float(perf["pillars"][k]["score"]), 2),
                            "z": round(float(perf["pillars"][k]["z"]), 3),
                            "evidence": ev_map.get("top_positive", "") if k == max(perf["pillars"], key=lambda x: perf["pillars"][x]["z"]) else ev_map.get("top_negative", "Role-conditioned baseline.")}
                        for k in ("laning", "economy", "combat", "vision", "objectives")
                    },
                    "baselineMeta": perf.get("baseline_meta", {}),
                    "peerGroup": f"{dual['role']} hierarchical baseline",
                    "highlights": [v for v in (ev_map.get("top_positive"), ev_map.get("top_negative")) if v],
                },
                "impact": {
                    "score": round(float(dual["impact_score"]), 2),
                    "eventPp": round(float(imp["components"]["fights"] + imp["components"]["objectives"] + imp["components"]["deaths"] + imp["components"].get("vision", 0)) * 100.0, 4),
                    "economicPp": round(float(imp["components"]["economy"]) * 100.0, 4),
                    "sharedTeamPp": round(float(imp["shared_team_impact"]) * 100.0, 4),
                    "contributions": imp.get("contributions", []),
                },
            })
        else:
            ratings.append({"participantId": pid, "performance": {"status": "insufficient-peers", "score": None,
                "pillars": {k: {"score": None, "evidence": "No validated peer comparison."}
                            for k in ("laning", "economy", "combat", "vision", "objectives")},
                "peerGroup": "Unavailable", "highlights": []},
                "impact": {"score": 50, "eventPp": 0, "economicPp": 0, "contributions": []}})
    def estimate(label):
        return {"blueWinProb": result[label][0]["winProbability"], "interval": [0, 1],
                "sample": sample(), "explanation": "Fitted pregame estimate." if meta.get("format") == "raw-hybrid-v1" else "Descriptive pregame estimate."}
    curve = [{"minute": point["minute"], "blueWinProb": point["winProbability"]} for point in result["timeline"]]
    winner = next((p["teamId"] for p in players if p.get("win")), None)
    if not winner:
        return result
    lead = next((x for x in result["conversionMetrics"] if isinstance(x, dict) and x.get("teamId") == 100), {})
    n, converted = lead.get("leadWindows", 0), lead.get("converted", 0)
    return {**result, "version": 1, "source": result.get("source", "local-preview"),
        "model": model_info("world_model", patch, meta),
        "match": {"matchId": match.get("metadata", {}).get("matchId", "local"), "patch": patch,
                  "queue": str(info.get("queueId", "")), "durationSeconds": info.get("gameDuration") or
                  max(1, round(curve[-1]["minute"] * 60)), "winner": "blue" if winner == 100 else "red",
                  "fixture": bool(data.get("fixture"))},
        "participants": participants, "ratings": ratings, "championOnlyProb": estimate("championOnly"),
        "pregameWithHistoryProb": {**estimate("pregameWithHistory"), "includedParticipants": included,
                                   "missingHistory": missing, "partial": bool(missing)},
        "timelineCurve": {"points": curve, "events": result.get("nextFrameRisks", []), "calibration": meta["version"]},
        "sharedImpact": [{"side": side, "totalPp": result["sharedTeamImpact"][team], "items": []}
                         for side, team in zip(SIDES, (100, 200))],
        "conversion": {"goldLead": {"participantId": 1, "definition": "Blue extended its lead or took an objective.",
                        "opportunities": n, "converted": converted, "rate": converted / n if n else None, "peerRate": None},
                       "duoKill": {"participantId": 1, "partnerId": None, "definition": "No duo identified.",
                        "duoKills": 0, "followUpGold": None, "objectiveRate": None, "teamGainPp": None}},
        "limitations": ["Unvalidated player credit stays with the team. No player identities are disclosed."]}
