"""Chronological Pro replay. Outcome updates are ordered by finish time."""

import math
from collections import Counter, defaultdict
from heapq import heappop, heappush
from typing import ClassVar

import numpy as np
import pyarrow.parquet as pq
from rift_ml.lake.pro import check_rules
from scipy.special import expit, logit

DAY = 86400000
NODES, WEIGHTS = np.polynomial.hermite.hermgauss(12)
NODES *= math.sqrt(2)
WEIGHTS /= math.sqrt(math.pi)
COLUMNS = [
    "gameid",
    "game",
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
    check_rules(lake / "pro_games.parquet")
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


class _LeagueBlock:
    """Compact exact Gaussian block for one league, its teams, and its active players."""

    __slots__ = (
        "t",
        "key_to_idx",
        "idx_to_key",
        "mu",
        "cov",
        "prior_vars",
        "half_lives",
    )

    def __init__(self, cap=64):
        self.t = None
        self.key_to_idx = {}
        self.idx_to_key = []
        self.mu = np.zeros(cap, dtype=np.float64)
        self.cov = np.zeros((cap, cap), dtype=np.float64)
        self.prior_vars = np.zeros(cap, dtype=np.float64)
        self.half_lives = np.zeros(cap, dtype=np.float64)

    def _grow(self, needed):
        cap = len(self.mu)
        if needed <= cap:
            return
        new_cap = max(cap * 2, needed)
        mu = np.zeros(new_cap, dtype=np.float64)
        mu[:cap] = self.mu
        cov = np.zeros((new_cap, new_cap), dtype=np.float64)
        cov[:cap, :cap] = self.cov
        pvar = np.zeros(new_cap, dtype=np.float64)
        pvar[:cap] = self.prior_vars
        half = np.zeros(new_cap, dtype=np.float64)
        half[:cap] = self.half_lives
        self.mu = mu
        self.cov = cov
        self.prior_vars = pvar
        self.half_lives = half

    def advance(self, t):
        if not math.isfinite(t):
            raise ValueError("Invalid snapshot time")
        if self.t is None:
            self.t = t
            return
        if t < self.t:
            raise ValueError("Invalid snapshot time")
        dt = t - self.t
        if dt == 0.0:
            return
        m = len(self.idx_to_key)
        if m > 0:
            d = np.power(2.0, -dt / self.half_lives[:m])
            self.mu[:m] *= d
            cov = self.cov[:m, :m]
            cov *= d[:, None]
            cov *= d[None, :]
            cov[np.diag_indices(m)] += self.prior_vars[:m] * (1.0 - d * d)
        self.t = t

    def add(self, key, mu, v, prior_var, half_life):
        idx = len(self.idx_to_key)
        self._grow(idx + 1)
        self.key_to_idx[key] = idx
        self.idx_to_key.append(key)
        self.mu[idx] = mu
        self.cov[idx, : idx + 1] = 0.0
        self.cov[: idx + 1, idx] = 0.0
        self.cov[idx, idx] = v
        self.prior_vars[idx] = prior_var
        self.half_lives[idx] = half_life
        return idx

    def pop(self, key, t):
        self.advance(t)
        idx = self.key_to_idx.pop(key)
        mu = float(self.mu[idx])
        v = float(self.cov[idx, idx])
        last = len(self.idx_to_key) - 1
        if idx != last:
            moved = self.idx_to_key[last]
            self.idx_to_key[idx] = moved
            self.key_to_idx[moved] = idx
            self.mu[idx] = self.mu[last]
            self.prior_vars[idx] = self.prior_vars[last]
            self.half_lives[idx] = self.half_lives[last]
            self.cov[idx, :last] = self.cov[last, :last]
            self.cov[:last, idx] = self.cov[:last, last]
            self.cov[idx, idx] = self.cov[last, last]
        self.idx_to_key.pop()
        return mu, v


class StateSpace:
    # Stationary variance and OU half-life in days. League variance carries the
    # cross-region bridge: only games between home leagues identify it, so a
    # tight prior kept international results from moving regional strength.
    priors: ClassVar = {
        "league": (2.0, 365),
        "team": (0.35, 500),
        "player": (0.08, 365),
        "side": (0.025, 40),
        "pick": (0.025, 40),
    }

    def __init__(self, priors=None):
        if priors is not None:
            self.priors = dict(priors)
        self.states = {}
        self.rosters = {}
        self.leagues = {}
        self.records = defaultdict(Counter)
        self.pick_counts = defaultdict(Counter)
        self.meta = np.zeros(4)
        self.mapping = np.zeros(2)
        self.slope = self.precision = 0.0
        self.daily_history = {}
        self.daily_uncertainty = {}
        self.daily_within_uncertainty = {}
        self.league_daily_history = {}
        self.game_history = {}
        # Per-league exact Gaussian blocks for fast covariance-aware Kalman filtering.
        self._blocks = {}
        self._key_block = {}

    def _get_block(self, lg):
        blk = self._blocks.get(lg)
        if blk is None:
            blk = _LeagueBlock()
            self._blocks[lg] = blk
        return blk

    def _ensure_in_block(self, key, lg, t):
        cur_lg = self._key_block.get(key)
        var, half = self.priors[key.split("/", 1)[0]]
        if cur_lg == lg:
            blk = self._blocks[lg]
            blk.advance(t)
            return blk.key_to_idx[key]
        if cur_lg is not None:
            mu, v = self._blocks[cur_lg].pop(key, t)
        elif key in self.states:
            mu_s, v_s, last = self.states[key]
            if t < last:
                raise ValueError("Invalid snapshot time")
            decay = 2 ** ((last - t) / half)
            mu = float(mu_s) * decay
            v = var + (float(v_s) - var) * decay**2
        else:
            mu, v = 0.0, float(var)
        blk = self._get_block(lg)
        blk.advance(t)
        idx = blk.add(key, mu, v, var, half)
        self._key_block[key] = lg
        return idx

    def export_states(self):
        out = dict(self.states)
        for blk in self._blocks.values():
            if blk.t is None:
                continue
            t = float(blk.t)
            for i, k in enumerate(blk.idx_to_key):
                out[k] = (float(blk.mu[i]), float(blk.cov[i, i]), t)
        return out

    def state(self, key, t):
        var, half = self.priors[key.split("/", 1)[0]]
        if not math.isfinite(t):
            raise ValueError("Invalid snapshot time")
        lg = self._key_block.get(key)
        if lg is not None:
            blk = self._blocks[lg]
            idx = blk.key_to_idx[key]
            mu, v, last = float(blk.mu[idx]), float(blk.cov[idx, idx]), blk.t
        else:
            mu, v, last = self.states.get(key, (0, var, t))
        if t < last:
            raise ValueError("Invalid snapshot time")
        decay = 2 ** ((last - t) / half)
        return mu * decay, var + (v - var) * decay**2

    def _sub_stats(self, keys, t):
        if not math.isfinite(t):
            raise ValueError("Invalid snapshot time")
        n = len(keys)
        means = np.zeros(n, dtype=np.float64)
        cov = np.zeros((n, n), dtype=np.float64)
        by_block = defaultdict(list)
        for pos, k in enumerate(keys):
            lg = self._key_block.get(k)
            if lg is not None:
                blk = self._blocks[lg]
                if blk.t is None or t < blk.t:
                    raise ValueError("Invalid snapshot time")
                by_block[lg].append((pos, blk.key_to_idx[k]))
            else:
                m, v = self.state(k, t)
                means[pos] = m
                cov[pos, pos] = v
        for lg, pairs in by_block.items():
            blk = self._blocks[lg]
            dt = t - blk.t
            pos_arr = np.array([p for p, _ in pairs], dtype=np.intp)
            idx_arr = np.array([i for _, i in pairs], dtype=np.intp)
            d = np.power(2.0, -dt / blk.half_lives[idx_arr])
            means[pos_arr] = blk.mu[idx_arr] * d
            sub = blk.cov[np.ix_(idx_arr, idx_arr)] * np.outer(d, d)
            sub[np.diag_indices(len(idx_arr))] += blk.prior_vars[idx_arr] * (1.0 - d * d)
            cov[np.ix_(pos_arr, pos_arr)] = sub
        return means, cov

    def snapshot_decomposed(self, team, t_days, league=None, players=None):
        league = league or self.leagues.get(team, "unknown")
        if players is None:
            players = self.rosters.get(team, [])
        keys = [f"league/{league}", f"team/{team}", *(f"player/{p}" for p in players)]
        means, cov = self._sub_stats(keys, t_days)
        missing_var = (5 - len(players)) * self.priors["player"][0]
        total_var = float(max(0.0, cov.sum())) + missing_var
        within_var = float(max(0.0, cov[1:, 1:].sum())) + missing_var
        league_var = float(max(0.0, cov[0, 0]))
        record = self.records[team]
        raw = (record["wins"] + 1) / (record["games"] + 2)
        return (
            keys,
            float(means.sum()),
            total_var,
            within_var,
            league_var,
            logit(raw),
        )

    def snapshot(self, team, t_days, league=None, players=None):
        keys, mu, total_var, _, _, raw = self.snapshot_decomposed(
            team, t_days, league=league, players=players
        )
        return keys, mu, total_var, raw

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
        side_keys = []
        side_missing = []
        side_raw = []
        for s, team in enumerate(teams):
            league = g["home_leagues"][s] or g["league"]
            players = (
                played(g, s)
                if after or g["lineup_confirmed_preplay"]
                else self.rosters.get(team, [])
            )
            keys = [f"league/{league}", f"team/{team}", *(f"player/{p}" for p in players)]
            side_keys.append(keys)
            side_missing.append((5 - len(players)) * self.priors["player"][0])
            record = self.records[team]
            side_raw.append(logit((record["wins"] + 1) / (record["games"] + 2)))
        weights = Counter(side_keys[0])
        weights.subtract(side_keys[1])
        nz_keys = [k for k, w in weights.items() if w]
        if nz_keys:
            w_vec = np.array([weights[k] for k in nz_keys], dtype=np.float64)
            means, cov = self._sub_stats(nz_keys, t)
            z = float(w_vec @ means)
            var = float(max(0.0, w_vec @ cov @ w_vec)) + side_missing[0] + side_missing[1]
        else:
            z = 0.0
            var = side_missing[0] + side_missing[1]
        raw = side_raw[0] - side_raw[1]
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
        edge_weights = self.edge(g["patch"], t, first)
        if first is not None:
            self.pick_counts[g["patch"]][first] += 1
        # Assign each side's league, team, and players to its home-league block.
        key_target_lg = {}
        for s_idx, team in enumerate(g["teamname"][-2:]):
            lg = g["home_leagues"][s_idx] or g["league"]
            key_target_lg[f"league/{lg}"] = lg
            key_target_lg[f"team/{team}"] = lg
            for p in played(g, s_idx):
                key_target_lg[f"player/{p}"] = lg
        nz_weights = [(k, float(w)) for k, w in weights.items() if w]
        for k, _ in nz_weights:
            self._ensure_in_block(k, key_target_lg[k], t)
        by_block = defaultdict(list)
        for k, w in nz_weights:
            lg = key_target_lg[k]
            by_block[lg].append((self._blocks[lg].key_to_idx[k], w))
        block_terms = []
        z = 0.0
        var = 0.0
        for lg, pairs in by_block.items():
            blk = self._blocks[lg]
            m = len(blk.idx_to_key)
            idx_arr = np.array([i for i, _ in pairs], dtype=np.intp)
            w_arr = np.array([w for _, w in pairs], dtype=np.float64)
            cov = blk.cov[:m, :m]
            s = cov[:, idx_arr] @ w_arr
            z += float(w_arr @ blk.mu[idx_arr])
            var += float(max(0.0, w_arr @ s[idx_arr]))
            block_terms.append((blk, m, s))
        edge_states = {k: self.state(k, t) for k, w in edge_weights.items() if w}
        for k, (m_e, v_e) in edge_states.items():
            w_e = edge_weights[k]
            z += w_e * m_e
            var += (w_e**2) * v_e
        p = expit(z)
        y = g["result"][10]
        score = y - p
        info = p * (1 - p)
        if self.slope and g["golddiffat15"][10] is not None:
            target = (expit(dominance(g) @ self.mapping) - 0.5) / self.slope
            score += self.precision * (target - z)
            info += self.precision
        denom = 1.0 + var * info
        for blk, m, s in block_terms:
            blk.mu[:m] += (score / denom) * s
            cov = blk.cov[:m, :m]
            cov -= (info / denom) * np.outer(s, s)
            diag = np.diag_indices(m)
            np.maximum(cov[diag], 1e-12, out=cov[diag])
        for k, (m_e, v_e) in edge_states.items():
            w_e = edge_weights[k]
            gain = w_e * v_e / denom
            self.states[k] = (m_e + gain * score, max(1e-12, v_e * (1 - gain * w_e * info)), t)
        for s_idx, team in enumerate(g["teamname"][-2:]):
            self.rosters[team] = played(g, s_idx)
            self.leagues[team] = g["home_leagues"][s_idx] or g["league"]
            self.records[team].update(games=1, wins=g["result"][10 + s_idx])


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


def replay(games, rapm_delta=False, priors=None):
    """Walk forward. Meta inputs only use finished games and lobby inputs.

    With rapm_delta, the meta layer also receives the online P2 roster delta,
    and learns its weight from earlier residuals.
    """
    from .rapm import Online

    model = StateSpace(priors=priors)
    model.meta = np.zeros(4 + rapm_delta)
    online = Online()
    rows = []
    projected = {}
    history = []
    residual = []
    series = defaultdict(list)
    daily_history = defaultdict(dict)
    daily_uncertainty = defaultdict(dict)
    daily_within_uncertainty = defaultdict(dict)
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
                keys, mu, total_var, within_var, _, _ = model.snapshot_decomposed(team, t_day)
                daily_history[team][day_label] = round(1500.0 + rating_scale * mu, 2)
                daily_uncertainty[team][day_label] = round(rating_scale * math.sqrt(total_var), 2)
                daily_within_uncertainty[team][day_label] = round(rating_scale * math.sqrt(within_var), 2)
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
    model.states = model.export_states()
    model.daily_history = dict(daily_history)
    model.daily_uncertainty = dict(daily_uncertainty)
    model.daily_within_uncertainty = dict(daily_within_uncertainty)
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
            if any(games[j]["game"] != number for number, j in enumerate(ids, 1)):
                continue
            winners = [
                games[j]["teamname"][10 + (1 - games[j]["result"][10])]
                for j in ids
            ]
            # Neither team may have clinched before the final recorded game.
            target = n // 2 + 1
            if len(ids) > n or winners.count(winners[-1]) != target:
                continue
            ps.append(series_probability(r["z"], n, r["edge"], g["side_known_preplay"]))
            ys.append(winners[-1] == g["teamname"][10])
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
