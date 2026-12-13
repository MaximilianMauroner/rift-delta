"""Descriptive personal evidence using only completed games and pregame estimates."""

from collections import defaultdict
from statistics import mean, pstdev
from time import time

import numpy as np


def composition(catalog, ids):
    kits = [catalog.champions[int(c)].features for c in ids]
    physical = mean(k["physical_damage_share"] for k in kits)
    magic = mean(k["magic_damage_share"] for k in kits)
    return "heavy_ad" if physical > 0.65 else "heavy_ap" if magic > 0.65 else "mixed"


def clamp_pool(pool):
    for entry in pool:
        games = max(0, entry["games"])
        recent = min(games, max(0, entry.get("recentGames", 0)))
        yield dict(
            entry,
            games=games,
            recentGames=recent,
            recentWins=min(recent, entry.get("recentWins", 0)),
        )


def estimate(rows):
    residual = [int(r["win"]) - r["pregameProb"] for r in rows]
    variance = sum(r["pregameProb"] * (1 - r["pregameProb"]) for r in rows)
    return mean(residual), variance / len(rows) ** 2


def strengths(rows, key):
    groups = defaultdict(list)
    for r in rows:
        if r.get(key) is not None and r.get("pregameProb") is not None:
            groups[r[key]].append(r)
    if not groups:
        return []
    effects = [estimate(g) for g in groups.values()]
    center = mean(e for e, _ in effects)
    between = max(0.0, float(np.var([e for e, _ in effects])) - mean(v for _, v in effects))
    result = []
    for (name, g), (effect, var) in zip(groups.items(), effects):
        weight = between / (between + var) if between + var else 1.0
        adjusted = center + weight * (effect - center)
        result.append(
            {
                key: name,
                "games": len(g),
                "wins": sum(r["win"] for r in g),
                "adjustedStrength": float(np.clip(0.5 + adjusted, 0, 1)),
                "se": var**0.5,
            }
        )
    return sorted(result, key=lambda r: r["adjustedStrength"], reverse=True)


def profile(matches, as_of_ms=None, catalog=None):
    cutoff = as_of_ms if as_of_ms is not None else int(time() * 1000)
    rows = sorted(
        (
            dict(m, champion=int(m.get("championId") or m["champion"]))
            for m in matches
            if 0 < (m.get("gameEndTimestamp") or 0) < cutoff
        ),
        key=lambda m: m["gameEndTimestamp"],
    )
    performance = [m["performance"] for m in rows if m.get("performance") is not None]
    consistency = max(0.0, 100 - 2 * pstdev(performance)) if len(performance) > 1 else None
    comparable = [m for m in rows if m.get("pregameProb") is not None]
    change = None
    if len(comparable) >= 4:
        middle = len(comparable) // 2
        old, va = estimate(comparable[:middle])
        new, vb = estimate(comparable[middle:])
        change = dict(observedDeltaPp=100 * (new - old), sePp=100 * (va + vb) ** 0.5)
    comps = [composition(catalog, r["enemyTeam"]) for r in rows if catalog and r.get("enemyTeam")]
    return dict(
        matchCount=len(rows),
        excludedFutureMatches=len(matches) - len(rows),
        consistency=consistency,
        championStrength=strengths(rows, "champion"),
        hardestMatchups=strengths(rows, "laneOpponent")[::-1],
        observedChange=change,
        enemyCompositions=comps,
        sparseHistory=len(comparable) < 10,
    )


def personalize(request, catalog):
    matches = request.get("personalMatches", [])
    report = profile(matches, request.get("asOfMs"), catalog)
    pool = list(clamp_pool(request.get("pool", [])))
    if not pool:
        pool = [
            dict(championId=r["champion"], games=r["games"], wins=r["wins"])
            for r in report["championStrength"]
        ]
    mastery = {r["champion"]: r["adjustedStrength"] for r in report["championStrength"]}
    return dict(request, pool=pool, mastery=mastery), report
