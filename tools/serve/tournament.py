"""Local scenario simulations using the fitted Pro lineup posterior."""

import math
import random
from collections import defaultdict

import numpy as np

from . import schemas as s


def strengths(model, teams, patch, n, rng):
    factors = {}

    def draw(key, mean, variance):
        if key not in factors:
            factors[key] = rng.normal(mean, math.sqrt(variance), n)
        return factors[key]

    rows = []
    for team in teams:
        league, roster = model.lineups[team]
        mu, vl, alpha, vt, _, _, players = model.state_space._lineup_components(
            team, league, roster, math.nan, patch, ""
        )
        power = draw(("league", league), mu, vl) + draw(("team", team), alpha, vt)
        for key, weight, mean, var in players:
            power += weight * draw(("player", key), mean, var)
        rows.append(power)
    return np.stack(rows, axis=1)


def simulate(model, data):
    teams = [s.name(t, "team") for t in s.array(data.get("teams"), "teams", 20)]
    s.check(
        len(teams) >= 2 and len(set(teams)) == len(teams), "Expected distinct teams"
    )
    s.check(
        all(t in model.lineups for t in teams), "Unknown team in fitted lineup snapshot"
    )
    n = s.integer(data.get("samples", 1000), "samples", 1, 5000)
    seed = s.integer(data.get("seed", 0), "seed")
    patch = s.name(data.get("patch"), "patch")
    rng = np.random.default_rng(seed)
    power = strengths(model, teams, patch, n, rng)
    cfg = model.state_space.config
    side = abs(model.state_space.patch_side_logit(patch))

    def play(diff, best_of):
        shock = rng.normal(0, cfg.series_shock_std, diff.shape)
        shift = rng.choice([-side, side], diff.shape)
        wins = np.zeros_like(diff, dtype=int)
        for _ in range(best_of):
            logits = cfg.temperature * (diff + shock + shift)
            won = rng.random(diff.shape) < 1 / (1 + np.exp(-logits))
            wins += won
            shift = np.where(won, -side, side)
        return wins > best_of // 2

    if data.get("format") == "swiss":
        s.check(len(teams) == 16, "Supply the 16 teams in first-round pairing order")
        result = swiss(teams, power, play, random.Random(seed))
    else:
        s.check(data.get("format") == "league", "Expected swiss or league")
        result = league(data, teams, power, play, rng)
    return {
        **result,
        "samples": n,
        "seed": seed,
        "patch": patch,
        "format": data["format"],
    }


def swiss(teams, power, play, rng):
    n = len(power)
    wins = np.zeros_like(power, dtype=int)
    played = [set() for _ in range(n)]
    for turn in range(5):
        pairs = []
        for i, record in enumerate(wins):
            pools = defaultdict(list)
            for team, count in enumerate(record):
                if count < 3 and turn - count < 3:
                    pools[count].append(team)
            for count, pool in pools.items():
                for _ in range(500):
                    if turn:
                        rng.shuffle(pool)
                    draw = list(zip(pool[::2], pool[1::2]))
                    if all((a, b) not in played[i] for a, b in draw):
                        break
                else:
                    raise s.Invalid("No legal Swiss draw found for this scenario", 422)
                for a, b in draw:
                    played[i].update(((a, b), (b, a)))
                    pairs.append((i, a, b, 3 if count == 2 or turn - count == 2 else 1))
        rows, a, b, length = np.array(pairs).T
        for bo in np.unique(length):
            mask = length == bo
            i, x, y = rows[mask], a[mask], b[mask]
            winners = np.where(play(power[i, x] - power[i, y], bo), x, y)
            wins[i, winners] += 1
    return {
        "draw": "supplied round one, then uniform within record without rematches",
        "qualification": dict(zip(teams, (wins == 3).mean(axis=0).tolist())),
    }


def league(data, teams, power, play, rng):
    slots = s.integer(data.get("slots"), "slots", 1, len(teams) - 1)
    current = s.obj(data.get("wins", {}), "wins")
    s.check(set(current) <= set(teams), "Unknown team in wins")
    totals = np.array([s.integer(current.get(t, 0), "wins", 0, 1000) for t in teams])
    scores = totals + rng.random(power.shape)
    fixtures = []
    opponents = defaultdict(list)
    for game in s.array(data.get("fixtures"), "fixtures", 100):
        s.obj(game, "fixture")
        a, b = game.get("a"), game.get("b")
        s.check(a in teams and b in teams and a != b, "Invalid fixture")
        i, j = teams.index(a), teams.index(b)
        bo = s.integer(game.get("bestOf", 3), "bestOf", 1, 5)
        s.check(bo % 2 == 1, "Expected odd bestOf")
        won = play(power[:, i] - power[:, j], bo)
        scores[:, i] += won
        scores[:, j] += ~won
        fixtures.append((i, j, won))
        opponents[i].append(j)
        opponents[j].append(i)

    def qualify(values):
        threshold = np.partition(values, -slots, axis=1)[:, -slots]
        return (values >= threshold[:, None]).mean(axis=0)

    leverage = []
    for i, j, won in fixtures:
        forced = scores.copy()
        forced[:, i] += ~won
        forced[:, j] -= ~won
        win = qualify(forced)
        forced[:, i] -= 1
        forced[:, j] += 1
        loss = qualify(forced)
        leverage.append(
            {
                "a": teams[i],
                "b": teams[j],
                "winA": float(won.mean()),
                "qualificationDeltaIfAWins": dict(zip(teams, (win - loss).tolist())),
            }
        )
    reference = power.mean(axis=1)
    difficulty = {
        teams[i]: float((1 / (1 + np.exp(reference[:, None] - power[:, opp]))).mean())
        for i, opp in opponents.items()
    }
    return {
        "tiebreak": "uniform",
        "qualification": dict(zip(teams, qualify(scores).tolist())),
        "fixtures": leverage,
        "opponentStrengthVsFieldMean": difficulty,
    }
