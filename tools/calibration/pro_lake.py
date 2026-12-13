"""Canonical Python/NumPy Pro Lake loader for Oracle's Elixir 165-column CSVs.

Reads all Tier-1, International, and Tier-2/CL/ERL/NACL leagues with zero league
truncation, strict chronological ordering, causal home-league tracking, series
reconstruction, full draft records, and 10-player @10/@15/@20/@25 trajectories.
"""

from __future__ import annotations

import csv
import glob
import math
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Sequence

import numpy as np

DEFAULT_OE_DIR = Path("/home/codex/work/rift-delta/data/raw/oracles-elixir")

ROLES: tuple[str, ...] = ("Top", "Jungle", "Mid", "Bot", "Support")
ROLE_TO_IDX: dict[str, int] = {r: i for i, r in enumerate(ROLES)}
POSITION_TO_ROLE: dict[str, str] = {
    "top": "Top",
    "jng": "Jungle",
    "jun": "Jungle",
    "jungle": "Jungle",
    "mid": "Mid",
    "bot": "Bot",
    "adc": "Bot",
    "sup": "Support",
    "support": "Support",
}

TRAJECTORY_MINUTES: tuple[int, ...] = (10, 15, 20, 25)

EXACT_PLAYER_ID_ALIASES: dict[str, str] = {
    "oe:player:fa6ab005227d25bf19d02ca58f00cab": "oe:player:75019a36fdf85666fbd9396ae4fc7ec",
    "oe:player:ec32405553073660d757af1100d45b7": "oe:player:0a86dddc699c7e6fe7f1e43153a5cbe",
}

TIER1_LEAGUES: frozenset[str] = frozenset({
    "LCK", "LPL", "LEC", "LCS", "LTA", "LTA N", "LTA S", "LCP", "CBLOL",
})

INTERNATIONAL_COMPETITIONS: frozenset[str] = frozenset({
    "WLDs", "MSI", "FST", "EWC", "EM", "Asia Master", "ASI", "AC", "IC", "DCup", "KeSPA",
})

# Leagues that are cross-league/international tournaments (not a team's domestic home league).
COMPETITION_ONLY_LEAGUES: frozenset[str] = INTERNATIONAL_COMPETITIONS | frozenset({"LTA"})


def classify_league_tier(league: str) -> str:
    if league in INTERNATIONAL_COMPETITIONS:
        return "international"
    if league in TIER1_LEAGUES:
        return "tier1"
    return "tier2"


def _fnv1a_hex(text: str) -> str:
    h = 0x811C9DC5
    for ch in text:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def _parse_float(raw: str) -> float:
    if not raw:
        return math.nan
    try:
        v = float(raw)
        return v if math.isfinite(v) else math.nan
    except ValueError:
        return math.nan


def _parse_flag(raw: str) -> float:
    if not raw:
        return math.nan
    s = raw.strip().lower()
    if s in ("1", "1.0", "true"):
        return 1.0
    if s in ("0", "0.0", "false"):
        return 0.0
    return math.nan


def _parse_int(raw: str, default: int = 0) -> int:
    if not raw:
        return default
    try:
        return int(float(raw))
    except ValueError:
        return default


def _parse_duration_seconds(raw: str) -> float:
    if not raw:
        return math.nan
    if ":" in raw:
        parts = raw.split(":")
        if len(parts) == 2:
            try:
                return float(parts[0]) * 60.0 + float(parts[1])
            except ValueError:
                return math.nan
    return _parse_float(raw)


def _parse_datetime(raw: str) -> tuple[str, str, float]:
    """Return (YYYY-MM-DD, ISO datetime string, epoch_days float)."""
    s = raw.strip()
    if not s:
        return ("1970-01-01", "1970-01-01T00:00:00Z", 0.0)
    date_part = s[:10]
    dt: datetime | None = None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(s[:19] if len(s) >= 19 and fmt != "%Y-%m-%d" else date_part, fmt)
            dt = dt.replace(tzinfo=timezone.utc)
            break
        except ValueError:
            continue
    if dt is None:
        return (date_part, f"{date_part}T00:00:00Z", 0.0)
    iso = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    epoch_days = dt.timestamp() / 86400.0
    return (date_part, iso, epoch_days)


def _parse_patch_num(patch: str) -> float:
    s = patch.strip()
    if not s:
        return math.nan
    parts = s.split(".")
    try:
        major = int(parts[0])
        minor = int(parts[1]) if len(parts) > 1 else 0
        return major * 100.0 + minor
    except ValueError:
        return math.nan


def _canonical_player_id(raw_id: str, player_name: str, team_id: str, team_name: str) -> str:
    pid = raw_id.strip()
    if pid:
        return EXACT_PLAYER_ID_ALIASES.get(pid, pid)
    name = " ".join(player_name.strip().lower().split())
    if not name:
        return ""
    team = " ".join((team_id or team_name or "unknown-team").strip().lower().split())
    return f"oe:player:unresolved:{_fnv1a_hex(name + chr(0) + team)}"


@dataclass(slots=True)
class TimestampSlice:
    gold: float = math.nan
    xp: float = math.nan
    cs: float = math.nan
    opp_gold: float = math.nan
    opp_xp: float = math.nan
    opp_cs: float = math.nan
    gold_diff: float = math.nan
    xp_diff: float = math.nan
    cs_diff: float = math.nan
    kills: float = math.nan
    assists: float = math.nan
    deaths: float = math.nan
    opp_kills: float = math.nan
    opp_assists: float = math.nan
    opp_deaths: float = math.nan


@dataclass(slots=True)
class PlayerGameRecord:
    player_id: str
    player_name: str
    role: str
    side: str
    team_name: str
    champion: str
    won: bool
    kills: float = math.nan
    deaths: float = math.nan
    assists: float = math.nan
    double_kills: float = math.nan
    triple_kills: float = math.nan
    quadra_kills: float = math.nan
    penta_kills: float = math.nan
    first_blood_kill: float = math.nan
    first_blood_assist: float = math.nan
    first_blood_victim: float = math.nan
    damage_to_champions: float = math.nan
    dpm: float = math.nan
    damage_share: float = math.nan
    damage_taken_pm: float = math.nan
    damage_mitigated_pm: float = math.nan
    damage_to_towers: float = math.nan
    wards_placed: float = math.nan
    wpm: float = math.nan
    wards_killed: float = math.nan
    wcpm: float = math.nan
    control_wards_bought: float = math.nan
    vision_score: float = math.nan
    vspm: float = math.nan
    total_gold: float = math.nan
    earned_gold: float = math.nan
    earned_gpm: float = math.nan
    earned_gold_share: float = math.nan
    gold_spent: float = math.nan
    gspd: float = math.nan
    gpr: float = math.nan
    total_cs: float = math.nan
    minion_kills: float = math.nan
    monster_kills: float = math.nan
    monster_kills_own_jungle: float = math.nan
    monster_kills_enemy_jungle: float = math.nan
    cspm: float = math.nan
    kill_participation: float = math.nan
    traj: dict[int, TimestampSlice] = field(default_factory=dict)


@dataclass(slots=True)
class TeamSideStats:
    team_name: str
    team_id: str
    side: str
    won: bool
    first_pick: float = math.nan
    bans: tuple[str, ...] = ()
    pick_order: tuple[str, ...] = ()
    kills: float = math.nan
    deaths: float = math.nan
    assists: float = math.nan
    team_kills: float = math.nan
    team_deaths: float = math.nan
    double_kills: float = math.nan
    triple_kills: float = math.nan
    quadra_kills: float = math.nan
    penta_kills: float = math.nan
    first_blood: float = math.nan
    team_kpm: float = math.nan
    ckpm: float = math.nan
    first_dragon: float = math.nan
    dragons: float = math.nan
    opp_dragons: float = math.nan
    elemental_drakes: float = math.nan
    opp_elemental_drakes: float = math.nan
    infernals: float = math.nan
    mountains: float = math.nan
    clouds: float = math.nan
    oceans: float = math.nan
    chemtechs: float = math.nan
    hextechs: float = math.nan
    dragons_unknown: float = math.nan
    elders: float = math.nan
    opp_elders: float = math.nan
    first_herald: float = math.nan
    heralds: float = math.nan
    opp_heralds: float = math.nan
    void_grubs: float = math.nan
    opp_void_grubs: float = math.nan
    first_baron: float = math.nan
    barons: float = math.nan
    opp_barons: float = math.nan
    atakhans: float = math.nan
    opp_atakhans: float = math.nan
    first_tower: float = math.nan
    towers: float = math.nan
    opp_towers: float = math.nan
    first_mid_tower: float = math.nan
    first_to_three_towers: float = math.nan
    turret_plates: float = math.nan
    opp_turret_plates: float = math.nan
    inhibitors: float = math.nan
    opp_inhibitors: float = math.nan
    damage_to_champions: float = math.nan
    dpm: float = math.nan
    damage_taken_pm: float = math.nan
    damage_mitigated_pm: float = math.nan
    damage_to_towers: float = math.nan
    wards_placed: float = math.nan
    wpm: float = math.nan
    wards_killed: float = math.nan
    wcpm: float = math.nan
    control_wards_bought: float = math.nan
    vision_score: float = math.nan
    vspm: float = math.nan
    total_gold: float = math.nan
    earned_gold: float = math.nan
    earned_gpm: float = math.nan
    gold_spent: float = math.nan
    gspd: float = math.nan
    gpr: float = math.nan
    total_cs: float = math.nan
    minion_kills: float = math.nan
    monster_kills: float = math.nan
    monster_kills_own_jungle: float = math.nan
    monster_kills_enemy_jungle: float = math.nan
    cspm: float = math.nan
    traj: dict[int, TimestampSlice] = field(default_factory=dict)


@dataclass(slots=True)
class DraftRecord:
    first_pick_side: str  # "blue", "red", or ""
    blue_bans: tuple[str, ...]
    red_bans: tuple[str, ...]
    blue_pick_order: tuple[str, ...]
    red_pick_order: tuple[str, ...]
    blue_role_picks: tuple[str, ...]  # (Top, Jungle, Mid, Bot, Support)
    red_role_picks: tuple[str, ...]


@dataclass(slots=True)
class GameRecord:
    game_id: str
    date: str
    datetime_utc: str
    timestamp_days: float
    year: int
    league: str
    league_tier: str
    split: str
    playoffs: bool
    game_number: int
    patch: str
    patch_num: float
    data_completeness: str
    game_length_s: float
    blue_team: str
    red_team: str
    blue_team_id: str
    red_team_id: str
    blue_home_league: str
    red_home_league: str
    blue_won: bool
    blue_stats: TeamSideStats
    red_stats: TeamSideStats
    draft: DraftRecord
    blue_players: tuple[PlayerGameRecord, ...]
    red_players: tuple[PlayerGameRecord, ...]
    series_id: str = ""
    series_best_of: int = 0
    series_format: str = "unknown"
    explicit_best_of: int | None = None
    series_completed_date: str = ""
    series_completed_days: float = 0.0
    prior_series_champions: frozenset[str] = field(default_factory=frozenset)


@dataclass(slots=True)
class SeriesRecord:
    series_id: str
    league: str
    league_tier: str
    split: str
    playoffs: bool
    date: str
    completed_date: str
    start_days: float
    completed_days: float
    team_a: str
    team_b: str
    team_a_home_league: str
    team_b_home_league: str
    best_of: int
    game_indices: tuple[int, ...]
    team_a_wins: int
    team_b_wins: int
    winner: str  # "" if tied (Bo2 1-1)
    series_format: str = "unknown"


@dataclass
class ProLake:
    games: list[GameRecord]
    series: list[SeriesRecord]
    leagues: dict[str, int]
    source_files: tuple[str, ...]

    def __len__(self) -> int:
        return len(self.games)

    def filter_dates(self, start_date: str | None = None, end_date: str | None = None) -> list[GameRecord]:
        return [
            g for g in self.games
            if (start_date is None or g.date >= start_date)
            and (end_date is None or g.date <= end_date)
        ]

    def summary(self) -> dict[str, object]:
        n_games = len(self.games)
        n_complete = sum(1 for g in self.games if g.data_completeness == "complete")
        n_draft = sum(1 for g in self.games if any(g.draft.blue_pick_order) and any(g.draft.blue_bans))
        tiers: dict[str, int] = {}
        for g in self.games:
            tiers[g.league_tier] = tiers.get(g.league_tier, 0) + 1
        return {
            "games": n_games,
            "series": len(self.series),
            "leagues": len(self.leagues),
            "tier_counts": tiers,
            "complete_games": n_complete,
            "draft_games": n_draft,
            "date_min": self.games[0].date if self.games else None,
            "date_max": self.games[-1].date if self.games else None,
        }


def _extract_trajectory(row: list[str], col: dict[str, int], duration_s: float) -> dict[int, TimestampSlice]:
    out: dict[int, TimestampSlice] = {}
    for minute in TRAJECTORY_MINUTES:
        if math.isfinite(duration_s) and duration_s < minute * 60.0:
            continue
        def get_f(name: str) -> float:
            idx = col.get(name)
            return _parse_float(row[idx]) if idx is not None and idx < len(row) else math.nan

        gd = get_f(f"golddiffat{minute}")
        xd = get_f(f"xpdiffat{minute}")
        cd = get_f(f"csdiffat{minute}")
        g = get_f(f"goldat{minute}")
        if math.isnan(gd) and math.isnan(xd) and math.isnan(cd) and math.isnan(g):
            continue
        out[minute] = TimestampSlice(
            gold=g,
            xp=get_f(f"xpat{minute}"),
            cs=get_f(f"csat{minute}"),
            opp_gold=get_f(f"opp_goldat{minute}"),
            opp_xp=get_f(f"opp_xpat{minute}"),
            opp_cs=get_f(f"opp_csat{minute}"),
            gold_diff=gd,
            xp_diff=xd,
            cs_diff=cd,
            kills=get_f(f"killsat{minute}"),
            assists=get_f(f"assistsat{minute}"),
            deaths=get_f(f"deathsat{minute}"),
            opp_kills=get_f(f"opp_killsat{minute}"),
            opp_assists=get_f(f"opp_assistsat{minute}"),
            opp_deaths=get_f(f"opp_deathsat{minute}"),
        )
    return out


def _cell(row: list[str], col: dict[str, int], key: str) -> str:
    idx = col.get(key)
    return row[idx].strip() if idx is not None and idx < len(row) else ""


def _build_team_stats(row: list[str], col: dict[str, int], duration_s: float, won: bool) -> TeamSideStats:
    def f(k: str) -> float:
        return _parse_float(_cell(row, col, k))

    def fl(k: str) -> float:
        return _parse_flag(_cell(row, col, k))

    bans = tuple(_cell(row, col, f"ban{i}") for i in range(1, 6))
    picks = tuple(_cell(row, col, f"pick{i}") for i in range(1, 6))
    return TeamSideStats(
        team_name=_cell(row, col, "teamname"),
        team_id=_cell(row, col, "teamid"),
        side=_cell(row, col, "side").lower(),
        won=won,
        first_pick=fl("firstpick"),
        bans=bans,
        pick_order=picks,
        kills=f("kills"),
        deaths=f("deaths"),
        assists=f("assists"),
        team_kills=f("teamkills"),
        team_deaths=f("teamdeaths"),
        double_kills=f("doublekills"),
        triple_kills=f("triplekills"),
        quadra_kills=f("quadrakills"),
        penta_kills=f("pentakills"),
        first_blood=fl("firstblood"),
        team_kpm=f("team kpm"),
        ckpm=f("ckpm"),
        first_dragon=fl("firstdragon"),
        dragons=f("dragons"),
        opp_dragons=f("opp_dragons"),
        elemental_drakes=f("elementaldrakes"),
        opp_elemental_drakes=f("opp_elementaldrakes"),
        infernals=f("infernals"),
        mountains=f("mountains"),
        clouds=f("clouds"),
        oceans=f("oceans"),
        chemtechs=f("chemtechs"),
        hextechs=f("hextechs"),
        dragons_unknown=f("dragons (type unknown)"),
        elders=f("elders"),
        opp_elders=f("opp_elders"),
        first_herald=fl("firstherald"),
        heralds=f("heralds"),
        opp_heralds=f("opp_heralds"),
        void_grubs=f("void_grubs"),
        opp_void_grubs=f("opp_void_grubs"),
        first_baron=fl("firstbaron"),
        barons=f("barons"),
        opp_barons=f("opp_barons"),
        atakhans=f("atakhans"),
        opp_atakhans=f("opp_atakhans"),
        first_tower=fl("firsttower"),
        towers=f("towers"),
        opp_towers=f("opp_towers"),
        first_mid_tower=fl("firstmidtower"),
        first_to_three_towers=fl("firsttothreetowers"),
        turret_plates=f("turretplates"),
        opp_turret_plates=f("opp_turretplates"),
        inhibitors=f("inhibitors"),
        opp_inhibitors=f("opp_inhibitors"),
        damage_to_champions=f("damagetochampions"),
        dpm=f("dpm"),
        damage_taken_pm=f("damagetakenperminute"),
        damage_mitigated_pm=f("damagemitigatedperminute"),
        damage_to_towers=f("damagetotowers"),
        wards_placed=f("wardsplaced"),
        wpm=f("wpm"),
        wards_killed=f("wardskilled"),
        wcpm=f("wcpm"),
        control_wards_bought=f("controlwardsbought"),
        vision_score=f("visionscore"),
        vspm=f("vspm"),
        total_gold=f("totalgold"),
        earned_gold=f("earnedgold"),
        earned_gpm=f("earned gpm"),
        gold_spent=f("goldspent"),
        gspd=f("gspd"),
        gpr=f("gpr"),
        total_cs=f("total cs"),
        minion_kills=f("minionkills"),
        monster_kills=f("monsterkills"),
        monster_kills_own_jungle=f("monsterkillsownjungle"),
        monster_kills_enemy_jungle=f("monsterkillsenemyjungle"),
        cspm=f("cspm"),
        traj=_extract_trajectory(row, col, duration_s),
    )


def _build_player_record(
    row: list[str],
    col: dict[str, int],
    duration_s: float,
    won: bool,
    role: str,
    side: str,
) -> PlayerGameRecord:
    def f(k: str) -> float:
        return _parse_float(_cell(row, col, k))

    def fl(k: str) -> float:
        return _parse_flag(_cell(row, col, k))

    team_name = _cell(row, col, "teamname")
    team_id = _cell(row, col, "teamid")
    player_name = _cell(row, col, "playername")
    player_id = _canonical_player_id(_cell(row, col, "playerid"), player_name, team_id, team_name)
    kills = f("kills")
    assists = f("assists")
    tk = f("teamkills")
    kp = (kills + assists) / tk if (math.isfinite(kills) and math.isfinite(assists) and math.isfinite(tk) and tk > 0) else math.nan
    if math.isfinite(kp) and kp > 1.0:
        kp = math.nan

    return PlayerGameRecord(
        player_id=player_id,
        player_name=player_name or player_id,
        role=role,
        side=side,
        team_name=team_name,
        champion=_cell(row, col, "champion"),
        won=won,
        kills=kills,
        deaths=f("deaths"),
        assists=assists,
        double_kills=f("doublekills"),
        triple_kills=f("triplekills"),
        quadra_kills=f("quadrakills"),
        penta_kills=f("pentakills"),
        first_blood_kill=fl("firstbloodkill"),
        first_blood_assist=fl("firstbloodassist"),
        first_blood_victim=fl("firstbloodvictim"),
        damage_to_champions=f("damagetochampions"),
        dpm=f("dpm"),
        damage_share=f("damageshare"),
        damage_taken_pm=f("damagetakenperminute"),
        damage_mitigated_pm=f("damagemitigatedperminute"),
        damage_to_towers=f("damagetotowers"),
        wards_placed=f("wardsplaced"),
        wpm=f("wpm"),
        wards_killed=f("wardskilled"),
        wcpm=f("wcpm"),
        control_wards_bought=f("controlwardsbought"),
        vision_score=f("visionscore"),
        vspm=f("vspm"),
        total_gold=f("totalgold"),
        earned_gold=f("earnedgold"),
        earned_gpm=f("earned gpm"),
        earned_gold_share=f("earnedgoldshare"),
        gold_spent=f("goldspent"),
        gspd=f("gspd"),
        gpr=f("gpr"),
        total_cs=f("total cs"),
        minion_kills=f("minionkills"),
        monster_kills=f("monsterkills"),
        monster_kills_own_jungle=f("monsterkillsownjungle"),
        monster_kills_enemy_jungle=f("monsterkillsenemyjungle"),
        cspm=f("cspm"),
        kill_participation=kp,
        traj=_extract_trajectory(row, col, duration_s),
    )


def _resolve_paths(paths: str | Path | Iterable[str | Path] | None) -> list[Path]:
    if paths is None:
        return sorted(Path(p) for p in glob.glob(str(DEFAULT_OE_DIR / "*.csv")))
    if isinstance(paths, (str, Path)):
        p = Path(paths)
        if p.is_dir():
            return sorted(p.glob("*.csv")) or sorted(p.glob("*.parquet"))
        return [p]
    resolved: list[Path] = []
    for item in paths:
        p = Path(item)
        if p.is_dir():
            resolved.extend(_resolve_paths(p))
        else:
            resolved.append(p)
    return resolved


DEFAULT_MISSING_GAME_DURATION_S: float = 3600.0


def _parse_explicit_best_of(raw: str) -> int | None:
    s = raw.strip().lower().replace("-", "").replace("_", "").replace(" ", "")
    if not s:
        return None
    if s.startswith("bo"):
        s = s[2:]
    if s in ("1", "2", "3", "5"):
        return int(s)
    return None


def infer_pre_series_format(
    league: str,
    year: int,
    split: str,
    playoffs: bool,
    explicit_best_of: int | None = None,
) -> tuple[int, str]:
    """Determine series format strictly from pre-series metadata (never outcomes or game count).

    Splits that mix Bo1/Bo3/Bo5 without round-level format metadata return `(0, "unknown")` so
    format-dependent series scoring never silently applies a wrong best-of.
    """
    if explicit_best_of in (1, 2, 3, 5):
        return explicit_best_of, f"bo{explicit_best_of}"
    lg = league.strip()
    sp = split.strip().lower()
    if lg == "LPL":
        if year == 2025 and sp == "split 1":
            return (5, "bo5")
        if sp == "split 2 placements":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("split 1", "split 2", "split 3", "spring", "summer"):
            return (3, "bo3")
        return (0, "unknown")
    if lg == "LCK":
        if sp == "cup":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("rounds 1-2", "rounds 3-5", "spring", "summer"):
            return (3, "bo3")
        return (0, "unknown")
    if lg == "LCKC":
        if sp == "kickoff":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("spring", "summer", "rounds 1-2", "rounds 3-5"):
            return (3, "bo3")
        return (0, "unknown")
    if lg == "LCS":
        if sp == "lock-in":
            return (0, "unknown")
        if playoffs:
            return (5, "bo5")
        if sp in ("spring", "summer"):
            return (3, "bo3")
        return (0, "unknown")
    if lg == "LEC":
        if sp in ("winter", "versus"):
            return (0, "unknown") if playoffs else (1, "bo1")
        if sp == "spring":
            if playoffs:
                return (5, "bo5")
            return (3, "bo3") if year >= 2025 else (0, "unknown")
        if sp == "summer":
            return (3, "bo3") if (not playoffs and year >= 2025) else (0, "unknown")
        return (0, "unknown")
    if lg == "LCP":
        if sp in ("split 1", "split 2", "split 3"):
            if not playoffs:
                return (3, "bo3")
            return (5, "bo5") if year >= 2026 else (0, "unknown")
        return (0, "unknown")
    if lg in ("LTA N", "LTA S"):
        if playoffs and sp == "split 2":
            return (5, "bo5")
        return (0, "unknown")
    if lg == "LDL":
        if playoffs:
            return (5, "bo5")
        if sp in ("spring", "summer", "split 1", "split 2", "split 3"):
            return (3, "bo3")
        return (0, "unknown")
    if lg in ("MSI", "FST", "WLDs"):
        return (5, "bo5") if playoffs else (0, "unknown")
    return (0, "unknown")


def _reconstruct_series(games: list[GameRecord]) -> list[SeriesRecord]:
    """Group chronologically ordered games into series with zero future leakage into draft pools."""
    # Active open series keyed by (league, split, frozenset({team_a, team_b}))
    open_series: dict[tuple[str, str, frozenset[str]], list[int]] = {}
    completed_groups: list[list[int]] = []

    for idx, g in enumerate(games):
        pair_key = (g.league, g.split, frozenset((g.blue_team, g.red_team)))
        prev_indices = open_series.get(pair_key)
        start_new = False
        if prev_indices is None:
            start_new = True
        else:
            last_g = games[prev_indices[-1]]
            gap_days = g.timestamp_days - last_g.timestamp_days
            # New series if game_number resets to 1, does not increase, or gap exceeds 18 hours.
            if g.game_number <= last_g.game_number or gap_days > 0.75 or gap_days < -0.01:
                start_new = True
        if start_new:
            if prev_indices is not None:
                completed_groups.append(prev_indices)
            open_series[pair_key] = [idx]
        else:
            assert prev_indices is not None
            prev_indices.append(idx)

    completed_groups.extend(open_series.values())
    completed_groups.sort(key=lambda grp: (games[grp[0]].timestamp_days, games[grp[0]].game_id))

    series_list: list[SeriesRecord] = []
    for s_idx, grp in enumerate(completed_groups):
        first = games[grp[0]]
        last = games[grp[-1]]
        team_a = first.blue_team
        team_b = first.red_team
        wins_a = 0
        wins_b = 0
        prior_champs: set[str] = set()
        for g_idx in grp:
            gm = games[g_idx]
            gm.prior_series_champions = frozenset(prior_champs)
            # Record champions picked in this game for subsequent games in the series (Fearless Draft).
            for c in gm.draft.blue_role_picks + gm.draft.red_role_picks:
                if c:
                    prior_champs.add(c)
            for c in gm.draft.blue_pick_order + gm.draft.red_pick_order:
                if c:
                    prior_champs.add(c)
            if (gm.blue_team == team_a and gm.blue_won) or (gm.red_team == team_a and not gm.blue_won):
                wins_a += 1
            else:
                wins_b += 1

        best_of, series_format = infer_pre_series_format(
            first.league,
            first.year,
            first.split,
            first.playoffs,
            explicit_best_of=first.explicit_best_of,
        )

        series_id = f"{first.league}:{first.date}:{s_idx}"
        completed_date = last.date
        last_duration_s = (
            last.game_length_s
            if math.isfinite(last.game_length_s) and last.game_length_s > 0
            else DEFAULT_MISSING_GAME_DURATION_S
        )
        completed_days = last.timestamp_days + (last_duration_s / 86400.0)
        for g_idx in grp:
            games[g_idx].series_id = series_id
            games[g_idx].series_best_of = best_of
            games[g_idx].series_format = series_format
            games[g_idx].series_completed_date = completed_date
            games[g_idx].series_completed_days = completed_days

        winner = team_a if wins_a > wins_b else (team_b if wins_b > wins_a else "")
        series_list.append(
            SeriesRecord(
                series_id=series_id,
                league=first.league,
                league_tier=first.league_tier,
                split=first.split,
                playoffs=first.playoffs,
                date=first.date,
                completed_date=completed_date,
                start_days=first.timestamp_days,
                completed_days=completed_days,
                team_a=team_a,
                team_b=team_b,
                team_a_home_league=first.blue_home_league,
                team_b_home_league=first.red_home_league,
                best_of=best_of,
                game_indices=tuple(grp),
                team_a_wins=wins_a,
                team_b_wins=wins_b,
                winner=winner,
                series_format=series_format,
            )
        )
    return series_list


def _source_rows(path: Path):
    if path.suffix == ".parquet":
        import pyarrow.parquet as pq

        with pq.ParquetFile(path) as source:
            yield source.schema_arrow.names
            for batch in source.iter_batches(batch_size=4096):
                yield from zip(*(column.to_pylist() for column in batch.columns))
    else:
        with path.open(encoding="utf-8-sig", newline="") as handle:
            yield from csv.reader(handle)


def load_pro_lake(
    paths: str | Path | Iterable[str | Path] | None = None,
    *,
    leagues: Sequence[str] | None = None,
    start_date: str | None = None,
    end_date: str | None = None,
) -> ProLake:
    """Load Oracle's Elixir CSVs or Parquet snapshots into a strictly chronological, multi-tier ProLake."""
    csv_paths = _resolve_paths(paths)
    league_filter = set(leagues) if leagues is not None else None

    # Accumulate rows by game_id (deduplicating across multiple CSVs if overlapping).
    raw_games: dict[str, tuple[dict[str, int], list[list[str]]]] = {}
    seen_game_ids: set[str] = set()

    for path in csv_paths:
        file_games: dict[str, list[list[str]]] = {}
        reader = _source_rows(path)
        try:
            header = next(reader)
        except StopIteration:
            continue
        col = {name.strip().lower(): i for i, name in enumerate(header)}
        gid_idx = col.get("gameid")
        if gid_idx is None:
            continue
        league_idx = col.get("league")
        date_idx = col.get("date")
        for row in reader:
            if gid_idx >= len(row):
                continue
            gid = row[gid_idx].strip()
            if not gid or gid in seen_game_ids:
                continue
            if league_filter is not None and league_idx is not None and league_idx < len(row):
                if row[league_idx].strip() not in league_filter:
                    continue
            if (start_date is not None or end_date is not None) and date_idx is not None and date_idx < len(row):
                d_str = row[date_idx].strip()[:10]
                if start_date is not None and d_str < start_date:
                    continue
                if end_date is not None and d_str > end_date:
                    continue
            file_games.setdefault(gid, []).append(row)
        for gid, rows in file_games.items():
            seen_game_ids.add(gid)
            raw_games[gid] = (col, rows)

    games: list[GameRecord] = []
    for gid, (col, rows) in raw_games.items():
        pos_idx = col.get("position", -1)
        side_idx = col.get("side", -1)
        team_rows: list[list[str]] = []
        player_rows: list[list[str]] = []
        for r in rows:
            pos = r[pos_idx].strip().lower() if 0 <= pos_idx < len(r) else ""
            if pos == "team":
                team_rows.append(r)
            else:
                player_rows.append(r)
        if len(team_rows) < 2:
            continue

        blue_row: list[str] | None = None
        red_row: list[str] | None = None
        for r in team_rows:
            s = r[side_idx].strip().lower() if 0 <= side_idx < len(r) else ""
            if s == "blue" and blue_row is None:
                blue_row = r
            elif s == "red" and red_row is None:
                red_row = r
        if blue_row is None or red_row is None:
            blue_row, red_row = team_rows[0], team_rows[1]

        blue_team = _cell(blue_row, col, "teamname")
        red_team = _cell(red_row, col, "teamname")
        if not blue_team or not red_team or blue_team == red_team:
            continue

        blue_res = _parse_int(_cell(blue_row, col, "result"), -1)
        red_res = _parse_int(_cell(red_row, col, "result"), -1)
        if blue_res == 1 and red_res == 0:
            blue_won = True
        elif blue_res == 0 and red_res == 1:
            blue_won = False
        elif blue_res == 1:
            blue_won = True
        elif red_res == 1:
            blue_won = False
        else:
            continue

        date_str, dt_iso, ts_days = _parse_datetime(_cell(blue_row, col, "date"))
        duration_s = _parse_duration_seconds(_cell(blue_row, col, "gamelength"))
        league = _cell(blue_row, col, "league") or "Unknown"
        split = _cell(blue_row, col, "split")
        patch = _cell(blue_row, col, "patch")
        year = _parse_int(_cell(blue_row, col, "year"), _parse_int(date_str[:4], 0))
        game_number = max(1, _parse_int(_cell(blue_row, col, "game"), 1))
        playoffs = _parse_int(_cell(blue_row, col, "playoffs"), 0) == 1
        explicit_best_of = None
        for fmt_col in ("best_of", "bestof", "series_format", "format"):
            parsed_bo = _parse_explicit_best_of(_cell(blue_row, col, fmt_col))
            if parsed_bo is not None:
                explicit_best_of = parsed_bo
                break

        blue_stats = _build_team_stats(blue_row, col, duration_s, blue_won)
        red_stats = _build_team_stats(red_row, col, duration_s, not blue_won)

        blue_by_role: dict[str, PlayerGameRecord] = {}
        red_by_role: dict[str, PlayerGameRecord] = {}
        for pr in player_rows:
            pos = _cell(pr, col, "position").lower()
            role = POSITION_TO_ROLE.get(pos)
            if role is None:
                continue
            s = _cell(pr, col, "side").lower()
            if s == "blue" and role not in blue_by_role:
                blue_by_role[role] = _build_player_record(pr, col, duration_s, blue_won, role, "blue")
            elif s == "red" and role not in red_by_role:
                red_by_role[role] = _build_player_record(pr, col, duration_s, not blue_won, role, "red")

        blue_players = tuple(blue_by_role[r] for r in ROLES if r in blue_by_role)
        red_players = tuple(red_by_role[r] for r in ROLES if r in red_by_role)

        blue_role_picks = tuple(blue_by_role[r].champion if r in blue_by_role else "" for r in ROLES)
        red_role_picks = tuple(red_by_role[r].champion if r in red_by_role else "" for r in ROLES)

        if blue_stats.first_pick == 1.0 or red_stats.first_pick == 0.0:
            fp_side = "blue"
        elif red_stats.first_pick == 1.0 or blue_stats.first_pick == 0.0:
            fp_side = "red"
        else:
            fp_side = ""

        draft = DraftRecord(
            first_pick_side=fp_side,
            blue_bans=blue_stats.bans,
            red_bans=red_stats.bans,
            blue_pick_order=blue_stats.pick_order,
            red_pick_order=red_stats.pick_order,
            blue_role_picks=blue_role_picks,
            red_role_picks=red_role_picks,
        )

        games.append(
            GameRecord(
                game_id=gid,
                date=date_str,
                datetime_utc=dt_iso,
                timestamp_days=ts_days,
                year=year,
                league=league,
                league_tier=classify_league_tier(league),
                split=split,
                playoffs=playoffs,
                game_number=game_number,
                patch=patch,
                patch_num=_parse_patch_num(patch),
                data_completeness=_cell(blue_row, col, "datacompleteness"),
                game_length_s=duration_s,
                blue_team=blue_team,
                red_team=red_team,
                blue_team_id=blue_stats.team_id,
                red_team_id=red_stats.team_id,
                blue_home_league=league,
                red_home_league=league,
                blue_won=blue_won,
                blue_stats=blue_stats,
                red_stats=red_stats,
                draft=draft,
                blue_players=blue_players,
                red_players=red_players,
                explicit_best_of=explicit_best_of,
            )
        )

    # Strict chronological ordering: timestamp -> game_number -> game_id.
    games.sort(key=lambda g: (g.timestamp_days, g.game_number, g.game_id))

    # Causal domestic home-league assignment (strictly using prior domestic games only).
    last_domestic_league: dict[str, str] = {}
    for g in games:
        is_comp = g.league in COMPETITION_ONLY_LEAGUES
        if is_comp:
            g.blue_home_league = last_domestic_league.get(g.blue_team, g.league)
            g.red_home_league = last_domestic_league.get(g.red_team, g.league)
        else:
            g.blue_home_league = g.league
            g.red_home_league = g.league
            last_domestic_league[g.blue_team] = g.league
            last_domestic_league[g.red_team] = g.league

    series = _reconstruct_series(games)
    league_counts: dict[str, int] = {}
    for g in games:
        league_counts[g.league] = league_counts.get(g.league, 0) + 1

    return ProLake(
        games=games,
        series=series,
        leagues=league_counts,
        source_files=tuple(str(p) for p in csv_paths),
    )


def compute_game_xwin(game: GameRecord) -> float:
    """Rao-Blackwellized continuous game dominance target in (0, 1) from blue perspective.

    Combines multi-timestamp trajectories (@10/@15/@20/@25 gold/xp), GSPD, objective
    control (towers, drakes, barons, grubs, heralds, atakhans, plates), and binary outcome.
    Exactly antisymmetric under blue/red swap: xwin(B, A) == 1 - xwin(A, B).
    """
    b = game.blue_stats
    r = game.red_stats
    actual = 1.0 if game.blue_won else 0.0

    def diff(bv: float, rv: float) -> float:
        if math.isfinite(bv) and math.isfinite(rv):
            return bv - rv
        return math.nan

    score = 0.0
    used = 0

    def add_term(val: float, scale: float, weight: float) -> None:
        nonlocal score, used
        if math.isfinite(val):
            score += weight * math.tanh(val / scale)
            used += 1

    # Trajectory gold & xp differentials (blue minus red, since blue_stats.traj[t].gold_diff is signed).
    for minute, scale, w in ((10, 2000.0, 0.30), (15, 3200.0, 0.55), (20, 4800.0, 0.55), (25, 6500.0, 0.45)):
        sl = b.traj.get(minute)
        if sl is not None:
            add_term(sl.gold_diff, scale, w)
            add_term(sl.xp_diff, scale * 0.9, w * 0.45)

    # Economy & map dominance.
    add_term(b.gspd, 0.08, 1.35)
    add_term(b.gpr, 1.20, 0.55)
    add_term(diff(b.towers, r.towers), 4.0, 0.90)
    add_term(diff(b.dragons, r.dragons), 2.0, 0.40)
    add_term(diff(b.barons, r.barons), 1.0, 0.55)
    add_term(diff(b.void_grubs, r.void_grubs), 3.0, 0.20)
    add_term(diff(b.turret_plates, r.turret_plates), 4.0, 0.25)
    add_term(diff(b.inhibitors, r.inhibitors), 1.5, 0.35)

    if used == 0:
        return 0.80 if actual >= 0.5 else 0.20

    centered_win = 2.0 * actual - 1.0
    z = 0.55 * score + 0.65 * centered_win
    return float(1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, z)))))


if __name__ == "__main__":
    import time

    t0 = time.perf_counter()
    lake = load_pro_lake()
    dt = time.perf_counter() - t0
    print(f"Loaded ProLake in {dt:.2f}s:", lake.summary())
