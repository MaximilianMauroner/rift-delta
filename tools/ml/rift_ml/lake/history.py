"""Only completed matches enter player and role statistics."""

from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from heapq import heappop, heappush

import numpy as np

from rift_ml.contracts.soloq_schema import ROLES

TIERS = "IRON BRONZE SILVER GOLD PLATINUM EMERALD DIAMOND MASTER GRANDMASTER CHALLENGER".split()
RESIDUALS = ("gold", "xp", "dmg", "vision", "death")
STATS = ("goldEarned", "champExperience", "totalDamageDealtToChampions", "visionScore", "deaths")


def rank_observation(rec):
    stamp = rec.get("asOf", rec.get("asOfMs"))
    try:
        if isinstance(stamp, str) and not stamp.isdigit():
            dt = datetime.fromisoformat(stamp)
            stamp = round((dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp() * 1000)
        stamp = int(stamp)
    except (ValueError, TypeError):
        return None
    entry = rec.get("entry", rec) or {}
    tier = entry.get("tier", "").upper()
    if stamp < 0 or tier not in TIERS:
        return None
    lp = max(0, float(entry.get("leaguePoints") or 0))
    i = TIERS.index(tier)
    mmr = (
        2800 + lp
        if i >= 7
        else 400 * i + {"I": 300, "II": 200, "III": 100}.get(entry.get("rank"), 0) + min(lp, 100)
    )
    return stamp, mmr


def causal_ranks(records, puuids, start):
    best = {}
    for rec in records:
        pid = rec["puuid"]
        if pid not in puuids:
            continue
        obs = rank_observation(rec)
        if obs and best.get(pid, (-1,))[0] < obs[0] < start:
            best[pid] = obs
    return [best.get(pid, (None, None)) for pid in puuids]


def extract_causal_lobby_ranks(rank_records, puuids, game_creation_ms):
    ranks = causal_ranks(rank_records, puuids, game_creation_ms)
    return np.array([v or 0 for _, v in ranks]), np.array([t is not None for t, _ in ranks])


@dataclass
class Player:
    games: int = 0
    wins: int = 0
    champions: Counter = field(default_factory=Counter)
    victories: Counter = field(default_factory=Counter)
    roles: Counter = field(default_factory=Counter)
    recent: deque = field(default_factory=lambda: deque(maxlen=20))
    end: int | None = None
    session: int = 0
    skill: float = 0.0
    var: float = 1.0
    residuals: np.ndarray = field(default_factory=lambda: np.zeros(5))

    def session_at(self, start):
        return self.session if self.end is not None and start - self.end < 7200000 else 0


class OnlineRoleScaler:
    def __init__(self):
        self.n = 0
        self.mean = np.zeros(5)
        self.m2 = np.zeros(5)

    def update(self, x):
        delta = x - self.mean
        z = delta / np.sqrt(np.maximum(self.m2 / max(1, self.n - 1), 1e-8)) if self.n >= 2 else np.zeros(5)
        self.n += 1
        self.mean += delta / self.n
        self.m2 += delta * (x - self.mean)
        return z.clip(-4, 4)


class HistoryStream:
    def __init__(self):
        self.pending = []
        self.players = defaultdict(Player)
        self.scalers = defaultdict(OnlineRoleScaler)
        self.start = -1

    def observe(self, match, players, ranks):
        start = match["creation_ms"]
        if start < self.start:
            raise ValueError("Matches must be chronological")
        self.start = start
        while self.pending and self.pending[0][0] < start:
            end, _, prior, results = heappop(self.pending)
            self.finish(end, prior, results)
        rows = []
        results = []
        for i, (p, (stamp, mmr)) in enumerate(zip(players, ranks, strict=True)):
            pid, c = p["puuid"], p["championId"]
            a = self.players[pid]
            if stamp is not None and stamp >= start:
                raise ValueError("Late rank")
            rows.append(
                dict(
                    match_id=match["match_id"],
                    player_slot=i,
                    puuid=pid,
                    games=a.games,
                    wins=a.wins,
                    champ_games=a.champions[c],
                    champ_wins=a.victories[c],
                    role_counts=[a.roles[k] for k in ROLES],
                    recent_games=len(a.recent),
                    recent_wins=sum(a.recent),
                    session_games=a.session_at(start),
                    skill=a.skill,
                    skill_var=a.var,
                    last_end_ms=a.end,
                    pregame_rank_mmr=mmr,
                    pregame_rank_observed=stamp is not None,
                    rank_as_of_ms=stamp,
                    **{k + "_residual": v for k, v in zip(RESIDUALS, a.residuals)},
                )
            )
            x = np.array([p[k] for k in STATS]) * 60 / match["duration_s"]
            results.append((pid, c, p["teamPosition"], int(p["win"]), x))
        heappush(self.pending, (match["end_ms"], match["match_id"], start, results))
        return rows

    def finish(self, end, start, results):
        # Scalar Kalman update on signed team result with a shared observation.
        signs = np.array([1 if r[3] else -1 for r in results]) / 5
        team = [self.players[r[0]] for r in results]
        error = 1 - signs @ [p.skill for p in team]
        variance = 1 + signs**2 @ [p.var for p in team]
        for (pid, c, role, won, x), a, h in zip(results, team, signs):
            gain = a.var * h / variance
            a.skill += gain * error
            a.var = (1 - gain * h) * a.var + 0.005
            a.residuals = 0.8 * a.residuals + 0.2 * self.scalers[role].update(x)
            a.games += 1
            a.wins += won
            a.champions[c] += 1
            a.victories[c] += won
            a.roles[role] += 1
            a.recent.append(won)
            a.session = a.session_at(start) + 1
            a.end = end
