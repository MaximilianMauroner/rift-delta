"""Stage versioned, aggregate-only JSON. The output root is MODEL_ARTIFACTS_DIR."""
import argparse
from collections import Counter, defaultdict
import csv
from hashlib import sha256
from itertools import islice
import json
from pathlib import Path
import re
import tempfile

import numpy as np

if __package__:
    from . import inference_server as api, schemas
else:
    import inference_server as api
    import schemas

RETAINED = Path("/home/codex/work/rift-delta/data")
DEFAULT_OUT = Path(".agents/artifacts/models/staging")


def archives(raw, limit):
    folders = [raw / "matches", *sorted(raw.glob("riot-archive*/matches"), key=lambda p: ("euw1" in str(p), str(p)))]
    files = (p for folder in folders for p in sorted(folder.glob("*.json*")) if p.name.endswith((".json", ".json.gz")))
    seen = set()
    for path in islice(files, limit):
        try:
            record = schemas.read_json(path)
        except FileNotFoundError:
            continue  # The local archive can rotate while publishing.
        info = record["match"]["info"]
        mid = record["match"].get("metadata", {}).get("matchId", path.name.split(".")[0])
        if mid in seen or info.get("queueId") != 420 or len(info["participants"]) != 10:
            continue
        if any(p.get("gameEndedInEarlySurrender") or p.get("teamPosition") not in schemas.ROLES for p in info["participants"]):
            continue
        region = info.get("platformId") or mid.split("_")[0]
        patch = ".".join(info["gameVersion"].split(".")[:2])
        if not re.fullmatch("[A-Z0-9]+", region) or not re.fullmatch(r"\d+\.\d+", patch):
            raise ValueError("Invalid archive region or patch")
        seen.add(mid)
        yield region, patch, info, record["timeline"]["info"]["frames"]


def choices(player, purchases):
    perks = player.get("perks", {})
    shards = perks.get("statPerks", {})
    return {"items": tuple(i for n in range(6) if (i := player.get(f"item{n}"))),
            "runes": tuple(s["perk"] for style in perks.get("styles", []) for s in style["selections"]),
            "statShards": tuple(shards[k] for k in ("offense", "flex", "defense") if k in shards),
            "summonerSpells": tuple(player[k] for k in ("summoner1Id", "summoner2Id") if player.get(k)),
            "buildPath": tuple(purchases)}


def mean(values):
    return round(float(np.mean(values)), 5) if values else None


def aggregate(raw, limit):
    groups = defaultdict(list)
    coverage, strata, values = Counter(), defaultdict(Counter), defaultdict(Counter)
    for region, patch, info, frames in archives(raw, limit):
        coverage[region, patch] += 1
        players = info["participants"]
        by_id = {p["participantId"]: p for p in players}
        purchases = defaultdict(list)
        lane = {}
        # EUW1 16.24 is reserved for the preregistered state evaluation.
        embargo = (region, patch) == ("EUW1", "16.24")
        for frame in frames:
            minute = frame["timestamp"] // 60000
            snapshots = frame.get("participantFrames", {})
            if minute == 10:
                lane = snapshots
            for event in frame.get("events", []):
                pid = event.get("participantId")
                if event["type"] == "ITEM_PURCHASED":
                    purchases[pid].append(event["itemId"])
                elif event["type"] == "ITEM_UNDO" and event.get("beforeId") in purchases[pid]:
                    purchases[pid].reverse()
                    purchases[pid].remove(event["beforeId"])
                    purchases[pid].reverse()
                if not embargo and event["type"] in ("BUILDING_KILL", "ELITE_MONSTER_KILL"):
                    killer = by_id.get(event.get("killerId"))
                    if killer:
                        kind = event.get("monsterType") or event.get("buildingType") or event["type"]
                        values[region, patch, minute, kind].update(games=1, wins=int(killer["win"]))
            if embargo or len(snapshots) != 10 or minute % 5 or not minute:
                continue
            delta = sum((1 if by_id[int(pid)]["teamId"] == 100 else -1) * row["totalGold"]
                        for pid, row in snapshots.items())
            for p in players:
                lead = delta if p["teamId"] == 100 else -delta
                band = "behind" if lead < -1500 else "ahead" if lead > 1500 else "even"
                strata[region, patch, minute, p["championId"], p["teamPosition"], band].update(
                    games=1, wins=int(p["win"]))
            blue = next(p for p in players if p["teamId"] == 100)
            values[region, patch, minute, f"blueGoldDiff:{round(delta / 1000)}k"].update(games=1, wins=int(blue["win"]))
        for p in players:
            opp = next((other for other in players if p["teamPosition"] == other["teamPosition"]
                        and other["teamId"] != p["teamId"]), None)
            if not opp:
                continue
            pid = p["participantId"]
            own, enemy = lane.get(str(pid)), lane.get(str(opp["participantId"]))
            diff = None
            if own and enemy:
                diff = own["totalGold"] - enemy["totalGold"] + .5 * (own.get("xp", 0) - enemy.get("xp", 0))
            cid = schemas.integer(p["championId"], "championId", 1)
            groups[region, patch, cid, p["teamPosition"]].append({
                "champion": p.get("championName", str(cid)), "win": int(p["win"]), "lane": diff,
                "time": info.get("gameCreation", 0), "player": p.get("puuid"), "opponent": opp["championId"],
                "trees": tuple(x["style"] for x in p.get("perks", {}).get("styles", [])),
                "choices": choices(p, purchases[pid])})
    return groups, coverage, strata, values


def tier_scores(games):
    histories, opponents = defaultdict(list), defaultdict(list)
    first, mains = [], []
    for row in sorted(games, key=lambda g: g["time"]):
        opponents[row["opponent"]].append(row["win"])
        if not row["player"] or not row["time"]:
            continue
        history = histories[row["player"]]
        if not history:
            first.append(row["win"])
        if len(history) >= 10:
            mains.append(row["win"])
        history.append(row["win"])
    paired = [mean(h[10:]) - mean(h[:3]) for h in histories.values() if len(h) > 10]
    return {"winsLane": mean([int(r["lane"] > 0) for r in games if r["lane"] is not None]),
            "winsGames": mean([r["win"] for r in games]),
            "bestBlindPick": min((sum(w) + 10) / (len(w) + 20) for w in opponents.values()),
            "firstTimersVsMains": {"firstObserved": mean(first), "mains": mean(mains)},
            "practiceReward": mean(paired)}


def setup_detail(detail, games):
    """Keep the original champion setup tables alongside the comparison fields."""
    def entries(field, make):
        counts = defaultdict(Counter)
        for g in games:
            value = g["choices"][field]
            if value:
                counts[value].update(games=1, wins=g["win"])
        return [{**make(value), **n, "display": False, "confidence": "descriptive", "adjustedPp": None,
                 "interval95Pp": None} for value, n in counts.items() if make(value)]

    trees = {g["choices"]["runes"]: g["trees"] for g in games if len(g["trees"]) == 2}
    pages = entries("runes", lambda ids: {"primary": trees[ids][0], "secondary": trees[ids][1],
                                         "perks": list(ids)} if ids in trees else None)
    shards = entries("statShards", lambda ids: dict(zip(("offense", "flex", "defense"), ids)) if len(ids) == 3 else None)
    spells = entries("summonerSpells", lambda ids: {"ids": list(ids)})
    inventory = defaultdict(Counter)
    for game in games:
        for item in set(game["choices"]["items"]):
            inventory[item].update(games=1, wins=game["win"])
    items = {k: [] for k in ("starters", "boots", "completed", "components", "earlyComponents", "consumables", "other", "starterSets")}
    for item, counts in inventory.items():
        bucket = "boots" if item in (3006, 3047, 3111, 3158, 3020, 3009, 3117) else "other"
        items[bucket].append({"itemId": item, "slot": None, **counts, "display": False, "confidence": "descriptive",
                              "adjustedPp": None, "interval95Pp": None})
    return {"version": 1, **detail, "platform": detail["region"], "queueId": 420, "eligibleGames": len(games),
            "publishedGames": len(games), "runeGames": sum(p["games"] for p in pages), "items": items,
            "runes": {"keystones": [], "primaryTrees": [], "secondaryTrees": [], "pages": pages, "perks": [],
                      "shards": shards, "shardRows": []}, "spells": spells, "singleSpells": [], "builds": [], "decisions": []}


def pro_summary(raw, limit):
    root = raw / "pro"
    tables = [defaultdict(Counter) for _ in range(5)]
    seen = set()
    for path in sorted((raw / "oracles-elixir").glob("*.csv"), reverse=True):
        with path.open(encoding="utf-8-sig") as file:
            for row in csv.DictReader(file):
                game = row["gameid"]
                if limit and len(seen) >= limit and game not in seen:
                    break
                seen.add(game)
                if row["result"] not in ("0", "1"):
                    continue
                won = int(row["result"])
                if row["position"] == "team":
                    tables[0][row["teamname"]].update(games=1, wins=won)
                    tables[3][row["teamname"]].update(games=1, firstDragon=int(row.get("firstdragon") == "1"),
                                                    firstTower=int(row.get("firsttower") == "1"))
                    tables[4][row["league"]].update(teamGames=1, blueWins=int(row["side"] == "Blue" and won))
                else:
                    tables[1][row["playername"]].update(games=1, wins=won)
                    tables[2][row["champion"]].update(games=1, wins=won)
    result = {"games": len(seen), "sources": {}}
    for i, table in enumerate(tables, 1):
        label = f"P{i}"
        path = root / (label + ".json")
        result[label] = schemas.read_json(path) if path.is_file() else dict(table)
        result["sources"][label] = path.name if path.is_file() else "descriptive"
    ledger = root / "forecast-ledger.json"
    result["prospectiveForecastLedger"] = schemas.read_json(ledger) if ledger.is_file() else []
    return result


def publish(raw_dir, out_dir=DEFAULT_OUT, sample_limit=None, models_dir=None):
    raw, out = Path(raw_dir).resolve(), Path(out_dir).resolve()
    if not raw.is_dir() or out.is_relative_to(raw) or out.is_relative_to(RETAINED.resolve()):
        raise ValueError("Use an existing input directory and a separate local staging directory")
    if sample_limit is not None and sample_limit < 1:
        raise ValueError("sample-limit must be positive")
    groups, coverage, strata, values = aggregate(raw, sample_limit)
    files = {}

    def write(relative, data):
        target = out / relative
        if not target.resolve().is_relative_to(out):
            raise ValueError("Artifact cannot escape staging")
        target.parent.mkdir(parents=True, exist_ok=True)
        body = (json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as file:
            file.write(body)
        Path(file.name).replace(target)
        files[relative] = {"sha256": sha256(body).hexdigest(), "bytes": len(body)}

    service = api.Service(out, models_dir) if models_dir else None
    details = []
    tiers = {q: [] for q in ("winsLane", "winsGames", "bestBlindPick", "firstTimersVsMains", "practiceReward")}
    for (region, patch, cid, role), games in sorted(groups.items()):
        identity = {"championId": cid, "champion": games[0]["champion"], "role": role, "region": region,
                    "patch": patch, "games": len(games), "wins": sum(g["win"] for g in games)}
        popular = {}
        for field in games[0]["choices"]:
            counts = Counter(g["choices"][field] for g in games if g["choices"][field])
            popular[field] = list(counts.most_common(1)[0][0]) if counts else []
        row = {**identity, "mostPlayed": popular}
        prediction = service.builds(row) if service else api.evaluate(row, [row])
        detail = {**prediction, **row}
        details.append(detail)
        write(f"champions/setup/{region}/{patch}/{cid}/{role}.json",
              setup_detail(detail, games))
        for question, score in tier_scores(games).items():
            tiers[question].append({**identity, "score": score})
    for entries in tiers.values():
        def order(row):
            score = row["score"]
            if isinstance(score, dict):
                score = score["firstObserved"]
            return row["region"], row["patch"], row["role"], score is None, -(score or 0)
        entries.sort(key=order)
    regions = [{"platform": k[0], "patch": k[1], "eligibleGames": v} for k, v in sorted(coverage.items())]
    for patch in sorted({r["patch"] for r in regions}):
        catalog = raw / "ddragon" / (patch + ".1") / "setup.json"
        if catalog.is_file():
            write(f"champions/setup/{patch}.1/setup.json", schemas.read_json(catalog))
    write("champions/setup/regions.json", regions)
    write("champions/detail.json", {"version": 1, "champions": details})
    write("champions/tiers.json", {"version": 1, "confidenceTier": "descriptive", "lists": dict(tiers),
          "definitions": {"winsLane": "Positive gold plus half XP difference at minute ten.",
                          "bestBlindPick": "Worst lane matchup with ten prior wins and ten prior losses.",
                          "firstTimersVsMains": "First observed vs ten or more earlier observed games.",
                          "practiceReward": "Returning players only. After ten games vs first three."}})
    bands = {name: [] for name in ("behind", "even", "ahead")}
    for (region, patch, minute, cid, role, band), counts in sorted(strata.items()):
        bands[band].append({"region": region, "patch": patch, "minute": minute, "championId": cid,
                            "role": role, **counts, "winRate": counts["wins"] / counts["games"]})
    write("game-state/scaling.json", {"version": 1, "confidenceTier": "descriptive", "goldBoundary": 1500, **bands})
    write("game-state/value.json", {"version": 1, "confidenceTier": "descriptive", "observations": [
        {"region": r, "patch": p, "minute": m, "kind": k, **counts, "winRate": counts["wins"] / counts["games"]}
        for (r, p, m, k), counts in sorted(values.items())]})
    pro = pro_summary(raw, sample_limit)
    digest = service.models["pro_draft_grader"].get("ratings") if service else None
    if digest:
        if not re.fullmatch("[0-9a-f]{64}", digest):
            raise ValueError("Invalid Pro ratings digest")
        body = (service.models_dir / f"pro-ratings-{digest}.json").read_bytes()
        if sha256(body).hexdigest() != digest:
            raise ValueError("Pro ratings checksum mismatch")
        ratings = json.loads(body)
        players = [{k:v for k,v in row.items() if k != "player_id"} for row in ratings["players"]]
        pro.update(P1=ratings["teams"], P2=players, P3=ratings["draft"], P4=ratings["styles"],
                   through=ratings["through"], games=ratings["games"])
        pro["sources"].update(P1="state-space", P2="multi-tier-rapm", P3="draft-grader", P4="style-tracker")
    write("pro/summary.json", {"version": 1, **pro})
    manifest = {"version": 1, "coverage": regions, "sampleLimit": sample_limit, "files": dict(files)}
    manifest["generation"] = sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
    write("manifest.json", manifest)
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--raw-dir", type=Path, default=Path("data/raw"))
    parser.add_argument("--sample-limit", type=int)
    parser.add_argument("--models-dir", type=Path)
    result = publish(**vars(parser.parse_args()))
    print(json.dumps({"generation": result["generation"], "files": len(result["files"]), "coverage": result["coverage"]}))
