"""Preserve OE outcomes as labels. Only prior domestic games establish home leagues.

Pre-play provenance. Game 1 of a series, and every Bo1, is forecast before the
series starts. The archive keeps no publication times for lineups or sides, and
schedule snapshots list placeholder sides for unstarted games, so both stay
unknown. Later games are forecast at their own draft lobby. The previous game
of the series has finished by then, and the competition rules fix the side
choice and both five-player lineups before the first ban. These games mark the
side and lineup as known before play. Each flag requires the previous game of
the same reconstructed series to end before this game starts.
"""

import argparse
from collections import defaultdict
from datetime import UTC, datetime
from heapq import heappop, heappush
from pathlib import Path

import orjson
import pyarrow as pa
import pyarrow.parquet as pq
from pyarrow import csv

from rift_ml.contracts.pro_schema import (
    OE_COLUMNS,
    OE_TYPES,
    PRO_GAMES_SCHEMA,
    PRO_SERIES_SCHEMA,
    PROVENANCE,
)

TIER1_LEAGUES: frozenset[str] = frozenset(
    {
        "LCK",
        "LPL",
        "LEC",
        "LCS",
        "LTA",
        "LTA N",
        "LTA S",
        "LCP",
        "CBLOL",
    }
)

INTERNATIONAL_COMPETITIONS: frozenset[str] = frozenset(
    {
        "WLDs",
        "WLRQ",
        "MSI",
        "FST",
        "EWC",
        "EM",
        "Asia Master",
        "AM",
        "ASI",
        "AC",
        "IC",
        "DCup",
        "DCGI",
        "KeSPA",
        "KeSPA Cup",
        "WSCI",
        "CCWS",
    }
)

# Leagues that are cross-league/international tournaments (not a team's domestic home league).
COMPETITION_ONLY_LEAGUES: frozenset[str] = INTERNATIONAL_COMPETITIONS | frozenset({"LTA"})


def classify_league_tier(league: str) -> str:
    if league in INTERNATIONAL_COMPETITIONS:
        return "international"
    if league in TIER1_LEAGUES:
        return "tier1"
    return "tier2"


def infer_pre_series_format(
    league, year, split, playoffs, explicit_best_of=None, *, stage="", swiss_record=None
):
    """Use tournament rules and round labels. Never infer format from observed length."""
    if explicit_best_of in (1, 2, 3, 5):
        return explicit_best_of, f"bo{explicit_best_of}"
    sp = (split or "").lower()
    r = (stage or sp).lower()

    def fmt(n):
        return (n, f"bo{n}") if n else (0, "unknown")

    if league == "MSI":
        return fmt(5 if year >= 2025 or playoffs else 3 if "play-in" in r else 0)
    if league == "WLDs":
        if playoffs or "final" in r or ("play-in" in r and year == 2025):
            return fmt(5)
        if "swiss" in r or "round" in r:
            if swiss_record is not None and sum(swiss_record) == 2 and r.endswith("round 3"):
                return fmt(3 if 2 in swiss_record else 1)
            if r.endswith(("round 1", "round 2")):
                return fmt(1)
            if r.endswith(("round 4", "round 5")):
                return fmt(3)
        return fmt(0)
    if league == "LCK" and sp == "cup":
        if (
            playoffs
            or "playoff" in r
            or "final" in r
            or "play-in round 3" in r
            or (year == 2026 and "week 3" in r)
        ):
            return fmt(5)
        return fmt(3 if "week" in r or "play-in" in r or "group" in r else 0)
    if league == "LEC" and sp in ("winter", "versus"):
        if not playoffs:
            return fmt(1)
        if r.endswith(("round 1", "round 2")):
            return fmt(3)
        return fmt(5 if "final" in r or r.endswith(("round 3", "round 4")) else 0)
    if league == "LTA":
        if "regional" in r:
            return fmt(5)
        if "split 1" in r:
            return fmt(3 if "quarter" in r else 5)
        return fmt(0)
    if league in ("LTA N", "LTA S"):
        if playoffs or "promotion" in r:
            return fmt(5)
        if sp == "split 1":
            return fmt(1 if r.endswith("round 3") else 3)
        if sp == "split 2" and "week" in r:
            return fmt(1 if r.endswith(("week 1", "week 2", "week 3")) else 3)
        if sp == "split 3":
            return fmt(3 if "week" in r else 5 if "round" in r or "final" in r else 0)
        return fmt(0)
    if league == "LPL":
        if year == 2025 and sp == "split 1":
            return (5, "bo5")
        if sp == "split 2 placements":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("split 1", "split 2", "split 3", "spring", "summer"):
            return (3, "bo3")
        return (0, "unknown")
    if league == "LCK":
        if playoffs:
            return (5, "bo5")
        if sp in ("rounds 1-2", "rounds 3-5", "spring", "summer"):
            return (3, "bo3")
        return (0, "unknown")
    if league == "LCKC":
        if sp == "kickoff":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("spring", "summer", "rounds 1-2", "rounds 3-5"):
            return (3, "bo3")
        return (0, "unknown")
    if league == "LCS":
        if sp == "lock-in":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("spring", "summer"):
            return (3, "bo3")
        return (0, "unknown")
    if league == "LEC":
        if sp == "spring":
            if playoffs:
                return (5, "bo5")
            return (3, "bo3") if year >= 2025 else (0, "unknown")
        if sp == "summer":
            return (3, "bo3") if (not playoffs and year >= 2025) else (0, "unknown")
        return (0, "unknown")
    if league == "LCP":
        if sp in ("split 1", "split 2", "split 3"):
            if not playoffs:
                return (3, "bo3")
            return (5, "bo5") if year >= 2026 else (0, "unknown")
        return (0, "unknown")
    if league == "LDL":
        if playoffs:
            return (5, "bo5")
        if sp in ("spring", "summer", "split 1", "split 2", "split 3"):
            return (3, "bo3")
        return (0, "unknown")
    if league == "FST":
        return (5, "bo5") if playoffs else (0, "unknown")
    return (0, "unknown")


def ms(date):
    dt = datetime.fromisoformat(date)
    return int((dt if dt.tzinfo else dt.replace(tzinfo=UTC)).timestamp() * 1000)


def key(date, teams):
    return date[:10], tuple(sorted(t.casefold() for t in teams))


def metadata(root):
    rounds = defaultdict(dict)
    calendar = defaultdict(set)
    schedules = defaultdict(list)
    for path in sorted(root.glob("raw/leaguepedia/*.json")):
        for m in orjson.loads(path.read_bytes()).get("matches", []):
            if not all(m.get(k) for k in ("date", "teamA", "teamB", "id", "datetimeUtc")):
                continue
            circuit = m["id"].split("/")[0]
            lg = {"LTA North": "LTA N", "LTA South": "LTA S"}.get(circuit, circuit)
            calendar[m["date"], lg].add(m["id"].rsplit("_", 2)[0])
            rounds[key(m["date"], [m["teamA"], m["teamB"]])][ms(m["datetimeUtc"])] = m["id"]
    for path in sorted(root.glob("raw/lolesports/schedule*.json")):
        source = orjson.loads(path.read_bytes())
        for event in source["events"]:
            m = event.get("match") or {}
            strategy = m.get("strategy", {})
            if strategy.get("type") != "bestOf":
                continue
            teams = [t["name"] for t in m["teams"]]
            schedules[key(event["startTime"], teams)].append((ms(source["fetchedAt"]), strategy["count"]))
    return rounds, schedules, calendar


def read_games(root):
    tables = []
    for path in sorted(root.glob("raw/oracles-elixir/*.csv")):
        table = csv.read_csv(path, convert_options=csv.ConvertOptions(column_types=OE_TYPES))
        if set(table.column_names) != set(OE_COLUMNS):
            raise ValueError(f"Unexpected OE columns in {path}")
        tables.append(table.select(OE_COLUMNS))
    rows = (
        pa.concat_tables(tables)
        .sort_by([(k, "ascending") for k in ("date", "gameid", "participantid")])
        .combine_chunks()
    )
    if len(rows) % 12:
        raise ValueError("Incomplete OE games")
    data = {}
    for i, k in enumerate(OE_COLUMNS):
        values = rows[k].chunk(0)
        if i < 10:
            arr = values.to_numpy(zero_copy_only=False).reshape(-1, 12)
            if not (arr == arr[:, 0:1]).all():
                raise ValueError(f"Inconsistent OE {k}")
            data[k] = values.take(pa.array(range(0, len(rows), 12)))
        else:
            data[k] = pa.FixedSizeListArray.from_arrays(values, 12)
    return pa.table(data)


def enrich(games, rounds, schedules, calendar):
    homes = {}
    pending = []
    series = {}
    active = {}
    extra = []
    swiss = defaultdict(lambda: [0, 0])
    cols = [
        "gameid",
        "league",
        "year",
        "split",
        "playoffs",
        "date",
        "game",
        "participantid",
        "teamname",
        "gamelength",
        "result",
    ]
    for g in games.select(cols).to_pylist():
        if g["participantid"] != [*range(1, 11), 100, 200]:
            raise ValueError(g["gameid"])
        start = ms(g["date"])
        end = start + 1000 * g["gamelength"][-1]
        lg = g["league"]
        teams = g["teamname"][-2:]
        while pending and pending[0][0] < start:
            stamp, team, league, won, year = heappop(pending)
            if league == "WLDs":
                swiss[year, team][1 - won] += 1
            else:
                homes[team] = (stamp, league)
        match_key = key(g["date"], teams)
        labels = rounds.get(match_key, {})
        nearest = min(labels, key=lambda t: abs(t - start), default=None)
        lp = labels[nearest] if nearest is not None and abs(nearest - start) < 1800000 else None
        stage = lp.rsplit("_", 2)[0] if lp else ""
        labels = calendar.get((g["date"][:10], lg), set())
        if not stage and len(labels) == 1:
            stage = next(iter(labels))
        pair = lg, g["year"], g["split"], tuple(sorted(teams))
        prev = active.get(pair)
        fresh = not prev or g["game"] <= prev[0] or start - prev[1] > 64800000
        if fresh:
            sid = g["gameid"]
            asof, explicit = max(
                (x for x in schedules.get(match_key, []) if x[0] < start), default=(None, None)
            )
            best, _ = infer_pre_series_format(
                lg,
                g["year"],
                g["split"],
                g["playoffs"],
                explicit,
                stage=stage,
                swiss_record=swiss[g["year"], teams[0]] if lg == "WLDs" and "Main Event_Round" in stage else None,
            )
            series[sid] = {
                "series_id": sid,
                "league": lg,
                "year": g["year"],
                "split": g["split"],
                "teams": sorted(teams),
                "game_ids": [],
                "creation_ms": start,
                "end_ms": end,
                "tier": classify_league_tier(lg),
                "best_of": best,
                "stage": stage,
                "schedule_as_of_ms": asof,
                "lineup_confirmed_preplay": False,
                "side_known_preplay": False,
            }
        else:
            sid = prev[2]
        active[pair] = g["game"], start, sid
        s = series[sid]
        # Lobby inputs for a later game are fixed once the previous game has ended.
        lobby = not fresh and s["end_ms"] < start
        s["game_ids"].append(g["gameid"])
        s["end_ms"] = max(s["end_ms"], end)
        row = {k: s[k] for k in PROVENANCE}
        prior = [homes.get(t, (None, None)) for t in teams]
        row.update(
            lineup_confirmed_preplay=lobby,
            side_known_preplay=lobby,
            creation_ms=start,
            end_ms=end,
            leaguepedia_id=lp,
            home_leagues=[v for _, v in prior],
            home_as_of_ms=[t for t, _ in prior],
        )
        extra.append(row)
        for team, won in zip(teams, g["result"][-2:]):
            # Only rounds one and two determine advancement stakes in round three.
            early_swiss = lg == "WLDs" and s["stage"].endswith(("Main Event_Round 1", "Main Event_Round 2"))
            if lg not in COMPETITION_ONLY_LEAGUES or early_swiss:
                heappush(pending, (end, team, lg, won, g["year"]))
    return extra, list(series.values())


# Raise this when the same archive gives other Pro tables, forecasts or scores than before.
# Readers refuse files of another version, so old and new rules never mix.
RULES_KEY = b"rift.proRules"
RULES_VERSION = 2


def check_rules(path):
    found = (pq.read_schema(path).metadata or {}).get(RULES_KEY, b"none").decode()
    if found != str(RULES_VERSION):
        raise ValueError(
            f"{path} was built with Pro rules {found}, this code needs {RULES_VERSION}. "
            "Rebuild it with `pipeline --pro`"
        )


def build(data_dir, out_dir):
    out_dir.mkdir(parents=True, exist_ok=True)
    games = read_games(data_dir)
    extra, series = enrich(games, *metadata(data_dir))
    columns = [
        games[k] if k in OE_COLUMNS else pa.array([r[k] for r in extra], type=PRO_GAMES_SCHEMA.field(k).type)
        for k in PRO_GAMES_SCHEMA.names
    ]
    tables = {
        "pro_games": pa.Table.from_arrays(columns, schema=PRO_GAMES_SCHEMA),
        "pro_series": pa.Table.from_pylist(series, schema=PRO_SERIES_SCHEMA),
    }
    for k, t in tables.items():
        t = t.replace_schema_metadata({RULES_KEY: str(RULES_VERSION)})
        pq.write_table(t, out_dir / (k + ".parquet"), compression="zstd")
    return {k: len(t) for k, t in tables.items()}


if __name__ == "__main__":
    from ..compute import require_colab

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()
    require_colab()
    print(build(**vars(args)))
