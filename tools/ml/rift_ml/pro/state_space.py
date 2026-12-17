"""Chronological Pro replay. Outcome updates are ordered by finish time."""

import math
from collections import Counter, defaultdict
from heapq import heappop, heappush
from typing import ClassVar

import numpy as np
import pyarrow.parquet as pq
from scipy.special import expit, logit

DAY = 86400000
NODES, WEIGHTS = np.polynomial.hermite.hermgauss(12)
NODES *= math.sqrt(2)
WEIGHTS /= math.sqrt(math.pi)
COLUMNS = [
    "gameid",
    "series_id",
    "creation_ms",
    "end_ms",
    "date",
    "league",
    "home_leagues",
    "patch",
    "best_of",
    "lineup_confirmed_preplay",
    "side_known_preplay",
    "teamname",
    "teamid",
    "playerid",
    "playername",
    "position",
    "result",
    "firstPick",
    "champion",
    "damageshare",
    "vspm",
    "golddiffat15",
    "xpdiffat15",
    "ckpm",
    "dpm",
    "dragons",
    "towers",
    "totalgold",
    "gamelength",
]


def read_games(lake):
    columns = COLUMNS + [
        f"{action}{i}" for action in ("pick", "ban") for i in range(1, 6)
    ]
    rows = pq.read_table(lake / "pro_games.parquet", columns=columns).to_pylist()
    for row in rows:
        row["year"] = int(row["date"][:4])
    return sorted(rows, key=lambda g: g["creation_ms"])


def chronology(games, observe):
    pending = []
    for i, g in enumerate(games):
        while pending and pending[0][0] < g["creation_ms"]:
            observe(heappop(pending)[1])
        yield i, g
        heappush(pending, (g["end_ms"], i))
    while pending:
        observe(heappop(pending)[1])


def played(g, s):
    return [
        f"{g['position'][i]}:{g['playerid'][i] or g['playername'][i]}"
        for i in range(s * 5, s * 5 + 5)
    ]


def newton(x, y, offset=0, penalty=30):
    """Odd features only, no intercept. Ridge is in RMS-standardized units."""
    scale = np.sqrt(np.mean(x * x, axis=0))
    scale[scale < 1e-8] = 1
    x = x / scale
    beta = np.zeros(x.shape[1])
    for _ in range(40):
        p = expit(offset + x @ beta)
        grad = x.T @ (p - y) + penalty * beta
        h = x.T @ ((p * (1 - p))[:, None] * x) + penalty * np.eye(len(beta))
        step = np.linalg.solve(h, grad)
        beta -= step
        if np.max(abs(step)) < 1e-8:
            return beta / scale
    raise ValueError("Newton fit did not converge")


def dominance(g):
    return np.array([g[k][10] or 0 for k in ("golddiffat15", "xpdiffat15")], float)


def calibrate(history):
    # Fit xWin on earlier games, then estimate its linear observation equation
    # against frozen pregame margins on later games. Precision is on logit scale.
    data = np.asarray(history)
    x, y, z = data[:, :2], data[:, 2], data[:, 3]
    split = len(y) * 2 // 3
    held = expit(x[split:] @ newton(x[:split], y[:split])) - 0.5
    margin = z[split:]
    slope = margin @ held / (margin @ margin + 1)
    variance = np.mean((held - slope * margin) ** 2)
    return newton(x, y), float(slope), float(slope**2 / max(variance, 1e-8))


def series_probability(z, best_of, edge=0, game1_side_known=False, shock=0.42):
    """Gauss-Hermite integration over a common matchday shock and loser choice."""
    if best_of not in (1, 3, 5):
        raise ValueError("Expected a decisive format")
    blue = expit(z + shock * NODES + edge)
    red = expit(z + shock * NODES - edge)
    target = best_of // 2 + 1
    mass = {(0, 0, 0): np.ones_like(blue)}
    total = 0.0
    for _ in range(best_of):
        next_mass = defaultdict(float)
        for (a, b, choice), w in mass.items():
            p = (
                (blue if game1_side_known else (blue + red) / 2)
                if not choice
                else (np.maximum(blue, red) if choice > 0 else np.minimum(blue, red))
            )
            if a + 1 == target:
                total += WEIGHTS @ (w * p)
            else:
                next_mass[a + 1, b, -1] += w * p
            if b + 1 < target:
                next_mass[a, b + 1, 1] += w * (1 - p)
        mass = next_mass
    return float(total)


class StateSpace:
    # Stationary variance and OU half-life in days. League variance carries the
    # cross-region bridge: only games between home leagues identify it, so a
    # tight prior kept international results from moving regional strength.
    priors: ClassVar = {
        "league": (2.0, 365),
        "team": (0.55, 300),
        "player": (0.12, 200),
        "side": (0.025, 40),
        "pick": (0.025, 40),
    }

    def __init__(self):
        self.states = {}
        self.rosters = {}
        self.leagues = {}
        self.records = defaultdict(Counter)
        self.pick_counts = defaultdict(Counter)
        self.meta = np.zeros(4)
        self.mapping = np.zeros(2)
        self.slope = self.precision = 0.0
        self.daily_history = {}
        self.league_daily_history = {}
        self.game_history = {}

    def state(self, key, t):
        var, half = self.priors[key.split("/", 1)[0]]
        mu, v, last = self.states.get(key, (0, var, t))
        if not math.isfinite(t) or t < last:
            raise ValueError("Invalid snapshot time")
        decay = 2 ** ((last - t) / half)
        return mu * decay, var + (v - var) * decay**2

    def snapshot(self, team, t_days, league=None, players=None):
        league = league or self.leagues.get(team, "unknown")
        if players is None:
            players = self.rosters.get(team, [])
        keys = [f"league/{league}", f"team/{team}", *(f"player/{p}" for p in players)]
        means, variances = zip(*(self.state(k, t_days) for k in keys))
        record = self.records[team]
        raw = (record["wins"] + 1) / (record["games"] + 2)
        return (
            keys,
            sum(means),
            sum(variances) + (5 - len(players)) * self.priors["player"][0],
            logit(raw),
        )

    def edge(self, patch, t, first=None):
        counts = self.pick_counts[patch]
        sign = (
            (counts[1] - counts[0]) / (sum(counts.values()) + 2)
            if first is None
            else 2 * first - 1
        )
        return {f"side/{patch}": 1, f"pick/{patch}": sign}

    def design(self, g, t, after=False):
        teams = g["teamname"][-2:]
        snapshots = [
            self.snapshot(
                team,
                t,
                g["home_leagues"][s] or g["league"],
                played(g, s) if after or g["lineup_confirmed_preplay"] else None,
            )
            for s, team in enumerate(teams)
        ]
        a, b = snapshots
        weights = Counter(a[0])
        weights.subtract(b[0])
        var = a[2] + b[2]
        if a[0][0] == b[0][0]:
            var -= 2 * self.state(a[0][0], t)[1]
        z = a[1] - b[1]
        raw = a[3] - b[3]
        return weights, np.array([z / math.sqrt(1 + math.pi * var / 8), raw, z])

    def lineups(self, g):
        if g["lineup_confirmed_preplay"]:
            return [played(g, s) for s in range(2)]
        return [self.rosters.get(team, []) for team in g["teamname"][-2:]]

    def predict(self, g, extra=None):
        t = g["creation_ms"] / DAY
        _, x = self.design(g, t)
        known = g["side_known_preplay"]
        # The lobby fixes the side and the draft order before the first ban.
        first = g["firstPick"][10] if known else None
        edge = sum(
            w * self.state(k, t)[0] for k, w in self.edge(g["patch"], t, first).items()
        )
        if extra is None:
            extra = np.zeros(max(0, len(self.meta) - len(x) - 1))
        # The meta layer recalibrates the lobby edge only where it is known.
        x = np.concatenate([x, [edge if known else 0.0], extra])
        # A v0.1 checkpoint has three coefficients and no lobby term.
        meta = np.pad(self.meta, (0, len(x) - len(self.meta)))
        z = x[0] + x @ meta
        p = expit(z + edge) if known else (expit(z + edge) + expit(z - edge)) / 2
        pick_edge = self.state(f"pick/{g['patch']}", t)[0]
        blue_edge = self.state(f"side/{g['patch']}", t)[0]
        return {
            "blue": blue_edge,
            "pick": pick_edge,
            "x": x.tolist(),
            "p": float(p),
            "raw": float(expit(x[1])),
            "z": float(z),
            "edge": float(edge),
            "rosters": self.lineups(g),
        }

    def observe(self, g):
        t = g["end_ms"] / DAY
        weights, _ = self.design(g, t, True)
        first = g["firstPick"][10]
        weights.update(self.edge(g["patch"], t, first))
        if first is not None:
            self.pick_counts[g["patch"]][first] += 1
        states = {k: self.state(k, t) for k, w in weights.items() if w}
        z = sum(weights[k] * m for k, (m, v) in states.items())
        var = sum(weights[k] ** 2 * v for k, (m, v) in states.items())
        p = expit(z)
        y = g["result"][10]
        score = y - p
        info = p * (1 - p)
        if self.slope and g["golddiffat15"][10] is not None:
            target = (expit(dominance(g) @ self.mapping) - 0.5) / self.slope
            score += self.precision * (target - z)
            info += self.precision
        for k, (m, v) in states.items():
            gain = weights[k] * v / (1 + var * info)
            self.states[k] = (m + gain * score, v * (1 - gain * weights[k] * info), t)
        for s, team in enumerate(g["teamname"][-2:]):
            self.rosters[team] = played(g, s)
            self.leagues[team] = g["home_leagues"][s] or g["league"]
            self.records[team].update(games=1, wins=g["result"][10 + s])


def metrics(p, y):
    p, y = np.asarray(p), np.asarray(y)
    return {
        "count": len(y),
        "logLoss": float(-np.log(np.where(y, p, 1 - p)).mean()),
        "ece": float(
            abs(np.bincount(np.minimum((10 * p).astype(int), 9), weights=p - y)).sum()
            / len(y)
        ),
    }


def cross_league(g):
    homes = [g["home_leagues"][s] or g["league"] for s in range(2)]
    return float(homes[0] != homes[1])


def replay(games, rapm_delta=False):
    """Walk forward. Meta inputs only use finished games and lobby inputs.

    With rapm_delta, the meta layer also receives the online P2 roster delta,
    and learns its weight from earlier residuals.
    """
    from .rapm import Online

    model = StateSpace()
    model.meta = np.zeros(4 + rapm_delta)
    online = Online()
    rows = []
    projected = {}
    history = []
    residual = []
    series = defaultdict(list)
    daily_history = defaultdict(dict)
    league_daily_history = defaultdict(dict)
    game_history = defaultdict(dict)
    rating_scale = 130 / math.log(10)

    def forecast(g):
        extra = []
        if rapm_delta:
            lineups = model.lineups(g)
            a, b = g["teamname"][-2:]
            extra.append(online.delta(a, lineups[0]) - online.delta(b, lineups[1]))
        return model.predict(g, np.array(extra))

    def observe(i):
        g, r = games[i], rows[i]
        t_day = g["end_ms"] / DAY
        # Rate each side before and after this game, at the same instant and with
        # the lineup that played. The difference is this game's own update,
        # without decay, roster changes, or results from other teams.
        sides = g["teamname"][-2:]
        before = [
            model.snapshot(
                team, t_day, g["home_leagues"][s] or g["league"], played(g, s)
            )[1]
            for s, team in enumerate(sides)
        ]
        model.observe(g)
        for s, team in enumerate(sides):
            after = model.snapshot(team, t_day)[1]
            game_history[team][g["gameid"]] = [
                round(1500.0 + rating_scale * before[s], 2),
                round(1500.0 + rating_scale * after, 2),
            ]
        day_label = g["date"][:10]
        for team in g["teamname"][-2:]:
            if team in model.rosters:
                keys, mu, _, _ = model.snapshot(team, t_day)
                daily_history[team][day_label] = round(1500.0 + rating_scale * mu, 2)
                lg = model.leagues[team]
                lg_mu, _ = model.state(keys[0], t_day)
                league_daily_history[lg][day_label] = round(1500.0 + rating_scale * lg_mu, 2)
        y = g["result"][10]
        residual.append([*r["x"], y])
        if g["golddiffat15"][10] is not None:
            history.append([*dominance(g), y, r["x"][2]])
        r["target"] = (
            (expit(dominance(g) @ model.mapping) - 0.5) / model.slope
            if model.slope
            else 0
        )
        r["precision"] = model.precision if g["golddiffat15"][10] is not None else 0
        if rapm_delta:
            online.observe(g, g["end_ms"] / DAY, r["target"], r["precision"])

    refit = 500
    k = len(model.meta)
    for i, g in chronology(games, observe):
        if len(history) >= refit:
            model.mapping, model.slope, model.precision = calibrate(history)
            if rapm_delta:
                online.refit()
            data = np.array(residual)
            # Column 3 holds the lobby edge, which the forecast already adds.
            model.meta = newton(data[:, :k], data[:, k], data[:, 0] + data[:, 3], 200)
            refit += 500
        rows.append(forecast(g))
        if g["side_known_preplay"] or g["lineup_confirmed_preplay"]:
            # The same forecast without lobby inputs, for the paired comparison.
            blind = dict(g, side_known_preplay=False, lineup_confirmed_preplay=False)
            projected[i] = forecast(blind)["p"]
        series[g["series_id"]].append(i)
    model.daily_history = dict(daily_history)
    model.league_daily_history = dict(league_daily_history)
    model.game_history = dict(game_history)
    return model, rows, evaluate(games, rows, series, projected)


def evaluate(games, rows, series, projected):
    report = {}
    y = np.array([g["result"][10] for g in games])
    for year in sorted({g["year"] for g in games}):
        idx = [i for i, g in enumerate(games) if g["year"] == year]
        known = [i for i in idx if i in projected]
        unknown = [i for i in idx if i not in projected]
        cross = [i for i in idx if cross_league(games[i])]

        def score(ids, key="p"):
            if not ids:
                return None
            p = [projected[i] if key == "projected" else rows[i][key] for i in ids]
            return metrics(p, y[ids])

        ps, ys = [], []
        for ids in series.values():
            i = ids[0]
            g, r = games[i], rows[i]
            n = g["best_of"]
            if g["year"] != year or n not in (1, 3, 5):
                continue
            wins = sum(
                games[j]["teamname"][10 + (1 - games[j]["result"][10])]
                == g["teamname"][10]
                for j in ids
            )
            if max(wins, len(ids) - wins) != n // 2 + 1 or len(ids) > n:
                continue
            ps.append(series_probability(r["z"], n, r["edge"], g["side_known_preplay"]))
            ys.append(wins > len(ids) - wins)
        report[str(year)] = {
            "confirmedLineups": sum(games[i]["lineup_confirmed_preplay"] for i in idx),
            "knownSides": sum(games[i]["side_known_preplay"] for i in idx),
            "game": score(idx),
            "known": score(known),
            "knownWithoutLobby": score(known, "projected"),
            "unknown": score(unknown),
            "raw": score(unknown, "raw"),
            "crossLeague": score(cross),
            "series": metrics(ps, ys) if ps else None,
        }
    return report
