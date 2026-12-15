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


FORM = (
    "form_games_30d",
    "form_wins_30d",
    "form_champ_games_30d",
    "form_champ_wins_30d",
    "form_days_since_champ",
    "form_hours_since_last",
    "form_streak",
    "form_session_losses",
    "form_residual",
    "form_rating",
    "form_rated_games",
    "form_last_end_ms",
)
DAY_MS = 86400000
SESSION_MS = 7200000


@dataclass
class Form:
    window: deque = field(default_factory=deque)
    champion_end: dict = field(default_factory=dict)
    streak: int = 0
    session_losses: int = 0
    end: int | None = None
    residual: float = 0.0
    rating: float = 0.0
    rated: int = 0


class FormStream:
    """30-day form, streaks, sessions and a team-expectation residual from completed earlier matches.

    Shares HistoryStream's rule: a match counts only once its end precedes the next lobby's creation.
    """

    def __init__(self):
        self.pending = []
        self.players = defaultdict(Form)
        self.start = -1

    def observe(self, match_id, start, end, puuids, champions, blue_win):
        if start < self.start:
            raise ValueError("Matches must be chronological")
        self.start = start
        while self.pending and self.pending[0][0] < start:
            finished, _, began, results = heappop(self.pending)
            self.finish(finished, began, results)
        rows = []
        for pid, c in zip(puuids, champions, strict=True):
            a = self.players[pid]
            while a.window and a.window[0][0] < start - 30 * DAY_MS:
                a.window.popleft()
            champ = [won for _, k, won in a.window if k == c]
            last_champ = a.champion_end.get(c)
            in_session = a.end is not None and start - a.end < SESSION_MS
            rows.append(
                {
                    "form_games_30d": len(a.window),
                    "form_wins_30d": sum(won for *_, won in a.window),
                    "form_champ_games_30d": len(champ),
                    "form_champ_wins_30d": sum(champ),
                    "form_days_since_champ": -1.0 if last_champ is None else (start - last_champ) / DAY_MS,
                    "form_hours_since_last": -1.0 if a.end is None else (start - a.end) / 3600000,
                    "form_streak": a.streak,
                    "form_session_losses": a.session_losses if in_session else 0,
                    "form_residual": a.residual,
                    "form_rating": a.rating,
                    "form_rated_games": a.rated,
                    "form_last_end_ms": a.end,
                }
            )
        ratings = [self.players[pid].rating for pid in puuids]
        expected = 1 / (1 + np.exp(sum(ratings[5:]) - sum(ratings[:5])))
        results = [
            (pid, c, int(bool(blue_win) == (i < 5)), expected if i < 5 else 1 - expected)
            for i, (pid, c) in enumerate(zip(puuids, champions, strict=True))
        ]
        heappush(self.pending, (end, match_id, start, results))
        return rows

    def finish(self, end, start, results):
        for pid, c, won, expected in results:
            a = self.players[pid]
            surprise = won - expected
            a.residual = 0.85 * a.residual + 0.15 * surprise
            a.rating += 0.1 * surprise
            a.rated += 1
            a.window.append((end, c, won))
            a.champion_end[c] = end
            a.streak = (max(a.streak, 0) + 1) if won else (min(a.streak, 0) - 1)
            in_session = a.end is not None and start - a.end < SESSION_MS
            a.session_losses = (a.session_losses if in_session else 0) + (1 - won)
            a.end = end


def form_rows(matches, wanted=None):
    """matches: chronological rows with match_id, creation_ms, end_ms, puuids, champions, blue_win.

    Returns {match_id: [form row per slot]} for wanted ids (all when None).
    """
    stream = FormStream()
    out = {}
    for m in matches:
        rows = stream.observe(
            m["match_id"], m["creation_ms"], m["end_ms"], m["puuids"], m["champions"], m["blue_win"]
        )
        if wanted is None or m["match_id"] in wanted:
            out[m["match_id"]] = rows
            if wanted is not None and len(out) == len(wanted):
                break
    return out
