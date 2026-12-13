"""Translate fitted C3 contrasts into Coach setup and build responses."""

from ..choices.build_paths import first_differing_slot
from ..entities import analogs

SLOTS = {
    "runes": ("runes", 0),
    "spells": ("spells", 0),
    "starters": ("start", 0),
    "boots": ("boot", 1),
    "core1": ("legendary", 1),
    "core2": ("legendary", 2),
    "core3": ("legendary", 3),
    "builds": ("path", 0),
}


def evaluate(model, data, body, catalog):
    patch, role = body["patch"], body["role"]
    champion = int(body.get("championId") or body["champion"])
    context = dict(
        enemy=body.get("enemyTeam") or None,
        ally=body.get("allyTeam") or None,
        ahead=body.get("aheadEnemy"),
        opponent=body.get("laneOpponent"),
    )
    best, popular, decisions, recommendations = {}, {}, {}, []
    for slot, (kind, index) in SLOTS.items():
        row = model.recommend(patch, champion, role, kind, index, **context)
        if not row:
            continue
        decisions[slot] = row
        best[slot], popular[slot] = row["modelBest"], row["mostPlayed"]
        if slot == "runes":
            for page in (best, popular):
                page["runes"], page["shards"] = page["runes"][:6], page["runes"][6:]
    for slot, option in best.items():
        row = decisions["runes" if slot == "shards" else slot]

        def label(ids):
            return " + ".join(
                catalog.items[i].name
                if slot not in ("runes", "shards", "spells") and i in catalog.items
                else str(i)
                for i in ids
            )

        result = dict(
            slot=slot,
            option=label(option),
            mostPlayed=label(popular[slot]),
            confidence=row["confidence"],
            effectiveGames=max(row["directN"], row["transferredN"]),
            analogs=[catalog.champions[c].name for c in row["analogs"]],
        )
        if row["ci90pp"] is not None:
            result.update(interval90Pp=row["ci90pp"], adjustedPp=row["deltaWRpp"])
        if slot == "builds":
            result["includesUnfinished"] = True
            if option != popular[slot]:
                result["firstDifference"] = first_differing_slot(option, popular[slot]) + 1
        recommendations.append(result)
    if not best:
        raise ValueError("No matching patch and role")
    return dict(
        modelBest=best,
        mostPlayed=popular,
        decisions=decisions,
        recommendations=recommendations,
        analogs=[
            dict(championId=c, name=catalog.champions[c].name, similarity=score)
            for c, score in analogs(data, patch, champion)
            if c in catalog.champions
        ],
    )


def setup(result, champion):
    page = result["modelBest"]
    runes = list(map(str, page["runes"]))
    return dict(
        championId=champion,
        primary=runes[:4],
        secondary=runes[4:],
        shards=list(map(str, page["shards"])),
        spells=list(map(str, page["spells"])),
        build=list(map(str, page.get("builds") or page["core1"])),
        reason="C3 matchup estimates with descriptive defaults for sparse choices",
    )
