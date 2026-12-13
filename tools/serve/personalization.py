"""Coach personalization: opponent-aware profile analysis and draft/build enrichment.

Provides two public entry points:
- ``profile(d)``: Backward-compatible replacement for ``inference_server.profile(d)``
  using Empirical-Bayes shrunk, opponent-aware estimates across champion strength,
  matchups, enemy compositions, pool recommendations, pool bans, duo/ally synergy,
  patch impact and alerts, timeline & summary mistake tracking with causal follow-up
  improvement, consistency, and session fatigue/tilt effects.
- ``personalize(data)``: Non-mutating enrichment of Coach draft and build request
  dicts from optional ``personalMatches`` with strict chronological cutoff support
  and structured evidence.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from typing import Any

MODEL_VERSION = "coach-personalization-v1"
Z_90 = 1.6448536269514722
DEFAULT_SESSION_GAP_MS = 90 * 60 * 1000
MS_PER_DAY = 86_400_000.0
SPARSE_HISTORY_MIN_GAMES = 10

# Core offline roster matching inference_server.py so IDs and names resolve
# identically without importing inference_server (avoiding circular imports).
ROSTER: dict[str, dict[int, str]] = {
    "TOP": {
        98: "Shen",
        86: "Garen",
        122: "Darius",
        24: "Jax",
        54: "Malphite",
        266: "Aatrox",
        114: "Fiora",
    },
    "JUNGLE": {
        64: "Lee Sin",
        11: "Master Yi",
        254: "Vi",
        113: "Sejuani",
        32: "Amumu",
        121: "Kha'Zix",
    },
    "MIDDLE": {
        103: "Ahri",
        99: "Lux",
        134: "Syndra",
        238: "Zed",
        157: "Yasuo",
        61: "Orianna",
    },
    "BOTTOM": {
        222: "Jinx",
        51: "Caitlyn",
        22: "Ashe",
        145: "Kai'Sa",
        81: "Ezreal",
        236: "Lucian",
    },
    "UTILITY": {
        89: "Leona",
        412: "Thresh",
        117: "Lulu",
        40: "Janna",
        555: "Pyke",
        267: "Nami",
    },
}
ID_TO_NAME: dict[int, str] = {
    cid: name for group in ROSTER.values() for cid, name in group.items()
}
NAME_TO_ID: dict[str, int] = {name.casefold(): cid for cid, name in ID_TO_NAME.items()}
ROLE_ALIASES: dict[str, str] = {
    "MID": "MIDDLE",
    "ADC": "BOTTOM",
    "BOT": "BOTTOM",
    "SUPPORT": "UTILITY",
    "JG": "JUNGLE",
}
VALID_ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")

# Archetype sets for enemy composition vulnerability analysis.
TANKS = {
    "shen",
    "malphite",
    "sejuani",
    "amumu",
    "leona",
    "thresh",
    "ornn",
    "sion",
    "nautilus",
    "maokai",
    "zac",
    "chogath",
    "cho'gath",
    "ksante",
    "k'sante",
    "poppy",
    "braum",
    "alistar",
    "rammus",
    "skarner",
    "tahm kench",
    "mundo",
    "dr. mundo",
    "galio",
    "rell",
}
MAGIC = {
    "ahri",
    "lux",
    "syndra",
    "orianna",
    "amumu",
    "malphite",
    "lulu",
    "janna",
    "nami",
    "viktor",
    "azir",
    "leblanc",
    "katarina",
    "akali",
    "cassiopeia",
    "ryze",
    "veigar",
    "xerath",
    "brand",
    "zyra",
    "velkoz",
    "vel'koz",
    "hwei",
    "aurora",
    "taliyah",
    "karma",
    "seraphine",
    "soraka",
    "mordekaiser",
    "gwen",
    "rumble",
    "kennen",
    "lillia",
    "karthus",
    "fiddlesticks",
    "diana",
    "ekko",
    "fizz",
    "evelynn",
    "elise",
    "nidalee",
    "sylas",
    "neeko",
    "vex",
    "lissandra",
}
ENGAGE = {
    "leona",
    "thresh",
    "nautilus",
    "amumu",
    "sejuani",
    "malphite",
    "vi",
    "jarvan iv",
    "rell",
    "alistar",
    "rakan",
    "ornn",
    "zac",
    "hecarim",
    "nocturne",
    "maokai",
    "lissandra",
    "galio",
    "gnar",
    "kennen",
    "pyke",
    "blitzcrank",
}
ENCHANTERS = {
    "lulu",
    "janna",
    "nami",
    "soraka",
    "yuumi",
    "milio",
    "sona",
    "karma",
    "renata",
    "seraphine",
    "ivern",
    "taric",
}
ASSASSINS = {
    "zed",
    "kha'zix",
    "khazix",
    "pyke",
    "talon",
    "akali",
    "katarina",
    "fizz",
    "leblanc",
    "evelynn",
    "rengar",
    "shaco",
    "qiyana",
    "naafiri",
    "blue kayn",
    "kayn",
    "ekko",
    "kassadin",
    "nocturne",
    "yone",
    "yasuo",
    "master yi",
}

ARCHETYPE_DESCRIPTIONS: dict[str, str] = {
    "heavy_ap": "Enemy teams with high magic damage (3+ magic threats).",
    "heavy_ad": "Enemy teams skewed toward physical damage (4+ AD threats).",
    "heavy_frontline": "Enemy teams with multiple tanks/frontliners (2+ tanks).",
    "hard_engage": "Enemy teams with strong initiation and lockdown (2+ engage champions).",
    "sustain_enchanter": "Enemy teams anchored by an enchanter or heavy healing/shielding.",
    "dive_assassin": "Enemy teams with high burst/dive threat (2+ assassins/divers).",
}

# Prior pseudo-counts for Empirical-Bayes shrinkage.
CHAMPION_PRIOR_GAMES = 8.0
MATCHUP_PRIOR_GAMES = 8.0
DUO_PRIOR_GAMES = 6.0
PATCH_PRIOR_GAMES = 6.0
COMP_PRIOR_GAMES = 6.0
ITEM_PRIOR_GAMES = 6.0
IMPROVEMENT_PRIOR_GAMES = 4.0


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


def _logit(p: float) -> float:
    q = _clamp(p, 1e-6, 1.0 - 1e-6)
    return math.log(q / (1.0 - q))


def _mean(values: Sequence[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def _std(values: Sequence[float]) -> float:
    if len(values) < 2:
        return 0.0
    mu = _mean(values)
    return math.sqrt(sum((x - mu) ** 2 for x in values) / len(values))


def _champion_value(row: Any) -> Any:
    if isinstance(row, Mapping):
        for key in ("champion", "championId", "championName"):
            if row.get(key) is not None:
                return row[key]
        return None
    return row


def _canonical_champion(value: Any) -> str:
    if value is None:
        return ""
    if type(value) is int:
        return ID_TO_NAME.get(value, str(value)).casefold()
    text = str(value).strip()
    if text.isdigit():
        return ID_TO_NAME.get(int(text), text).casefold()
    return text.casefold()


def _resolve_champion_id(value: Any) -> int | None:
    if type(value) is int:
        return value
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit():
            return int(text)
        return NAME_TO_ID.get(text.casefold())
    return None


def _normalize_role(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().upper()
    if not cleaned:
        return None
    cleaned = ROLE_ALIASES.get(cleaned, cleaned)
    return cleaned if cleaned in VALID_ROLES else None


def _patch_sort_key(patch: str, first_seen: int) -> tuple[int, tuple[int, ...], int]:
    parts = patch.split(".")
    if parts and all(part.isdigit() for part in parts):
        return (0, tuple(int(part) for part in parts), first_seen)
    return (1, (), first_seen)


def _extract_cutoff_ms(container: Mapping[str, Any]) -> float | None:
    for key in ("asOfMs", "beforeGameCreation", "beforeTimestamp"):
        val = container.get(key)
        if type(val) in (int, float) and math.isfinite(val) and val > 0:
            return float(val)
    return None


def _expected_win_prob(match: Mapping[str, Any]) -> tuple[float, bool]:
    """Return (expected_win_prob, has_explicit_opponent_baseline)."""
    for key in ("pregameWinProbability", "expectedWinRate"):
        val = match.get(key)
        if type(val) in (int, float) and math.isfinite(val):
            return _clamp(float(val), 0.05, 0.95), True
    opp_wr = match.get("opponentWinRate")
    if type(opp_wr) in (int, float) and math.isfinite(opp_wr):
        return _clamp(1.0 - float(opp_wr), 0.05, 0.95), True
    opp_rating = match.get("opponentRating")
    own_rating = match.get("playerRating")
    if (
        type(opp_rating) in (int, float)
        and type(own_rating) in (int, float)
        and math.isfinite(opp_rating)
        and math.isfinite(own_rating)
    ):
        expected = 1.0 / (
            1.0 + 10.0 ** ((float(opp_rating) - float(own_rating)) / 400.0)
        )
        return _clamp(expected, 0.05, 0.95), True
    return 0.5, False


def _match_duration_seconds(match: Mapping[str, Any]) -> float | None:
    for key in ("durationSeconds", "gameDuration"):
        val = match.get(key)
        if type(val) in (int, float) and math.isfinite(val) and val > 0:
            return float(val)
    timeline = match.get("timeline")
    frames = _extract_timeline_frames(match)
    if frames:
        last_ts = frames[-1].get("timestamp")
        if type(last_ts) in (int, float) and last_ts > 0:
            return float(last_ts) / 1000.0
    if isinstance(timeline, Mapping):
        dur = timeline.get("durationSeconds")
        if type(dur) in (int, float) and dur > 0:
            return float(dur)
    return None


def _extract_timeline_frames(match: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    timeline = match.get("timeline")
    if isinstance(timeline, Mapping):
        info = timeline.get("info", timeline)
        frames = info.get("frames") if isinstance(info, Mapping) else None
        if isinstance(frames, list):
            return [f for f in frames if isinstance(f, Mapping)]
    frames = match.get("frames")
    if isinstance(frames, list):
        return [f for f in frames if isinstance(f, Mapping)]
    return []


def _extract_self_participant_id(match: Mapping[str, Any]) -> int | None:
    for key in ("participantId", "selfParticipantId"):
        val = match.get(key)
        if type(val) is int and 1 <= val <= 10:
            return val
    raw_match = match.get("match")
    if isinstance(raw_match, Mapping):
        info = raw_match.get("info", raw_match)
        participants = info.get("participants") if isinstance(info, Mapping) else None
        if isinstance(participants, list):
            self_idx = match.get("selfIndex")
            if type(self_idx) is int and 0 <= self_idx < len(participants):
                pid = participants[self_idx].get("participantId")
                if type(pid) is int:
                    return pid
            target_key = _canonical_champion(_champion_value(match))
            for p in participants:
                if (
                    isinstance(p, Mapping)
                    and _canonical_champion(_champion_value(p)) == target_key
                ):
                    pid = p.get("participantId")
                    if type(pid) is int:
                        return pid
    return None


def _eb_shrink_group(
    observations: Sequence[dict[str, Any]],
    *,
    prior_games: float,
    weight_key: str | None = None,
) -> dict[str, Any]:
    """Empirical-Bayes opponent-adjusted shrinkage estimator for a group of matches.

    Each observation has ``win`` (0.0/1.0), ``expected`` (in [0.05, 0.95]), and
    ``has_baseline`` (bool). Shrinks the opponent-adjusted residual ``y - e``
    toward 0 with prior pseudo-count ``prior_games``.
    """
    n = len(observations)
    if n == 0:
        return {
            "games": 0,
            "wins": 0,
            "winRate": 0.5,
            "expectedWinRate": 0.5,
            "adjustedStrength": 0.5,
            "adjustedDeltaPp": 0.0,
            "rawDeltaPp": 0.0,
            "ci90": [0.0, 0.0],
            "effectiveN": 0.0,
            "shrinkageWeight": 0.0,
            "confidenceTier": "descriptive",
            "separableFromNeutral": False,
            "opponentCoverage": 0.0,
            "_se": 0.5,
        }

    wins = sum(1 for row in observations if row["win"] >= 0.5)
    weights = [
        float(row.get(weight_key, 1.0)) if weight_key else 1.0 for row in observations
    ]
    w_sum = sum(weights)
    w_sq_sum = sum(w * w for w in weights)
    eff_n = (w_sum * w_sum / w_sq_sum) if w_sq_sum > 0 else float(n)

    weighted_win = sum(w * row["win"] for w, row in zip(weights, observations))
    weighted_exp = sum(w * row["expected"] for w, row in zip(weights, observations))
    weighted_res = weighted_win - weighted_exp
    weighted_var = sum(
        w * row["expected"] * (1.0 - row["expected"])
        for w, row in zip(weights, observations)
    )

    raw_wr = wins / n
    mean_exp = sum(row["expected"] for row in observations) / n
    raw_delta = (weighted_res / w_sum) if w_sum > 0 else 0.0

    # Shrink residual toward 0 using effective sample size / weight sum.
    denom = w_sum + prior_games
    shrunk_delta = weighted_res / denom
    sigma_sq = (weighted_var + 0.25 * prior_games) / denom
    se = math.sqrt(max(1e-9, sigma_sq / denom))

    ci_lo = (shrunk_delta - Z_90 * se) * 100.0
    ci_hi = (shrunk_delta + Z_90 * se) * 100.0
    separable = (ci_lo > 0.0) or (ci_hi < 0.0)
    z_abs = abs(shrunk_delta) / se if se > 0 else 0.0
    baseline_count = sum(1 for row in observations if row["has_baseline"])
    opp_cov = baseline_count / n

    if eff_n >= 15.0 and separable:
        tier = "strong"
    elif eff_n >= 6.0 and (separable or z_abs >= 1.25):
        tier = "lean"
    else:
        tier = "descriptive"

    adjusted_strength = _clamp(0.5 + shrunk_delta, 0.01, 0.99)
    return {
        "games": n,
        "wins": wins,
        "winRate": round(raw_wr, 4),
        "expectedWinRate": round(mean_exp, 4),
        "adjustedStrength": round(adjusted_strength, 4),
        "adjustedDeltaPp": round(shrunk_delta * 100.0, 2),
        "rawDeltaPp": round(raw_delta * 100.0, 2),
        "ci90": [round(ci_lo, 2), round(ci_hi, 2)],
        "effectiveN": round(eff_n, 2),
        "shrinkageWeight": round(w_sum / denom, 4),
        "confidenceTier": tier,
        "separableFromNeutral": separable,
        "opponentCoverage": round(opp_cov, 4),
        "_se": se,
    }


def _strip_private(row: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in row.items() if not k.startswith("_")}


def _eb_diff(
    group_a: Sequence[dict[str, Any]],
    group_b: Sequence[dict[str, Any]],
    *,
    prior_games: float = 6.0,
) -> dict[str, Any]:
    """Shrunk difference (A - B) in opponent-adjusted win probability (pp) with 90% CI."""
    est_a = _eb_shrink_group(group_a, prior_games=prior_games)
    est_b = _eb_shrink_group(group_b, prior_games=prior_games)
    if est_a["games"] == 0 or est_b["games"] == 0:
        return {
            "deltaPp": None,
            "ci90": None,
            "separable": False,
            "gamesA": est_a["games"],
            "gamesB": est_b["games"],
        }
    delta_pp = est_a["adjustedDeltaPp"] - est_b["adjustedDeltaPp"]
    se_diff = math.sqrt(est_a["_se"] ** 2 + est_b["_se"] ** 2) * 100.0
    lo = delta_pp - Z_90 * se_diff
    hi = delta_pp + Z_90 * se_diff
    return {
        "deltaPp": round(delta_pp, 2),
        "ci90": [round(lo, 2), round(hi, 2)],
        "separable": (lo > 0.0) or (hi < 0.0),
        "gamesA": est_a["games"],
        "gamesB": est_b["games"],
    }


def _prepare_matches(
    raw_matches: Sequence[Mapping[str, Any]],
    cutoff_ms: float | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Chronologically sort matches and strictly exclude matches at/after cutoff_ms."""
    indexed = list(enumerate(raw_matches))
    excluded = 0
    kept: list[tuple[float, int, Mapping[str, Any]]] = []
    for idx, row in indexed:
        if not isinstance(row, Mapping):
            continue
        ts_raw = row.get("gameCreation", 0)
        ts = (
            float(ts_raw)
            if type(ts_raw) in (int, float) and math.isfinite(ts_raw)
            else 0.0
        )
        end = row.get("gameEndTimestamp", ts)
        if cutoff_ms is not None and (
            ts <= 0 or type(end) not in (int, float) or not ts <= end < cutoff_ms
        ):
            excluded += 1
            continue
        kept.append((ts, idx, row))
    kept.sort(key=lambda item: (item[0], item[1]))

    normalized: list[dict[str, Any]] = []
    for pos, (ts, _orig_idx, row) in enumerate(kept):
        champ = _champion_value(row)
        expected, has_baseline = _expected_win_prob(row)
        win_val = 1.0 if bool(row.get("win")) else 0.0
        residual = win_val - expected
        perf_raw = row.get("performance")
        if type(perf_raw) in (int, float) and math.isfinite(perf_raw):
            perf = _clamp(float(perf_raw), 0.0, 100.0)
            has_perf = True
        else:
            # Opponent-adjusted 0-100 score: equals 100*win when expected==0.5.
            perf = _clamp(50.0 + 100.0 * residual, 0.0, 100.0)
            has_perf = False
        lane_opp = row.get("laneOpponent")
        lane_opp_str = (
            str(lane_opp).strip()
            if lane_opp is not None and str(lane_opp).strip()
            else None
        )
        duo = row.get("duo")
        duo_str = str(duo).strip() if duo is not None and str(duo).strip() else None
        patch = row.get("patch")
        patch_str = (
            str(patch).strip() if patch is not None and str(patch).strip() else None
        )
        role = _normalize_role(row.get("role") or row.get("teamPosition"))
        deaths_raw = row.get("deaths")
        deaths = (
            float(deaths_raw)
            if type(deaths_raw) in (int, float) and math.isfinite(deaths_raw)
            else None
        )
        duration = _match_duration_seconds(row)
        frames = _extract_timeline_frames(row)
        normalized.append(
            {
                "index": pos,
                "raw": row,
                "champion": champ,
                "championKey": _canonical_champion(champ),
                "role": role,
                "win": win_val,
                "expected": expected,
                "has_baseline": has_baseline,
                "residual": residual,
                "performance": perf,
                "hasPerformance": has_perf,
                "gameCreation": ts,
                "durationSeconds": duration,
                "deaths": deaths,
                "laneOpponent": lane_opp_str,
                "laneOpponentKey": _canonical_champion(lane_opp_str)
                if lane_opp_str
                else "",
                "duo": duo_str,
                "duoChampion": row.get("duoChampion"),
                "patch": patch_str,
                "enemyTeam": list(row.get("enemyTeam") or row.get("enemies") or ()),
                "allyTeam": list(row.get("allyTeam") or row.get("allies") or ()),
                "frames": frames,
                "selfParticipantId": _extract_self_participant_id(row),
            }
        )
    return normalized, excluded


def _classify_enemy_comp(match: dict[str, Any]) -> list[str]:
    """Identify enemy composition archetypes from enemyTeam (or custom enemyCompTags)."""
    raw = match["raw"]
    explicit_tags = raw.get("enemyCompTags")
    tags: list[str] = []
    if isinstance(explicit_tags, list):
        for tag in explicit_tags:
            if isinstance(tag, str) and tag.strip():
                tags.append(tag.strip())
    enemies = match["enemyTeam"]
    if not enemies:
        return list(dict.fromkeys(tags))
    keys = [_canonical_champion(c) for c in enemies if c is not None]
    if not keys:
        return list(dict.fromkeys(tags))
    ap_count = sum(1 for k in keys if k in MAGIC)
    tank_count = sum(1 for k in keys if k in TANKS)
    engage_count = sum(1 for k in keys if k in ENGAGE)
    enchanter_count = sum(1 for k in keys if k in ENCHANTERS)
    assassin_count = sum(1 for k in keys if k in ASSASSINS)
    ad_count = len(keys) - ap_count

    if ap_count >= 3:
        tags.append("heavy_ap")
    if len(keys) >= 4 and ad_count >= 4:
        tags.append("heavy_ad")
    if tank_count >= 2:
        tags.append("heavy_frontline")
    if engage_count >= 2:
        tags.append("hard_engage")
    if enchanter_count >= 1:
        tags.append("sustain_enchanter")
    if assassin_count >= 2:
        tags.append("dive_assassin")
    return list(dict.fromkeys(tags))


def _detect_match_mistakes(match: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Evaluate mistake detectors on one match, returning observed opportunities & triggers.

    Returns ``{pattern: {"triggered": bool, "source": "timeline"|"match_summary", "detail": str}}``
    only for detectors whose required evidence fields exist in this match.
    """
    raw = match["raw"]
    results: dict[str, dict[str, Any]] = {}
    frames = match["frames"]
    self_pid = match["selfParticipantId"]
    duration = match["durationSeconds"]
    deaths = match["deaths"]

    # 1. Timeline-derived mistake detectors (strictly from observed frames/events).
    if frames and self_pid is not None:
        self_deaths: list[tuple[float, int]] = []
        ward_times: list[float] = []
        enemy_obj_times: list[float] = []
        self_team: int | None = None
        if isinstance(raw.get("match"), Mapping):
            info = raw["match"].get("info", raw["match"])
            for p in info.get("participants", []):
                if isinstance(p, Mapping) and p.get("participantId") == self_pid:
                    self_team = p.get("teamId")
                    break
        if self_team is None:
            self_team = 100 if self_pid <= 5 else 200

        unspent_gold_deaths = 0
        for f_idx, frame in enumerate(frames):
            f_ts = float(frame.get("timestamp", f_idx * 60_000))
            pf_map = frame.get("participantFrames") or {}
            self_pf = pf_map.get(str(self_pid)) if isinstance(pf_map, Mapping) else None
            current_gold = (
                float(self_pf.get("currentGold", 0))
                if isinstance(self_pf, Mapping)
                else 0.0
            )
            for ev in frame.get("events", []):
                if not isinstance(ev, Mapping):
                    continue
                ev_type = ev.get("type")
                ev_ts = float(ev.get("timestamp", f_ts))
                if ev_type == "WARD_PLACED" and ev.get("creatorId") == self_pid:
                    ward_times.append(ev_ts)
                elif ev_type == "CHAMPION_KILL" and ev.get("victimId") == self_pid:
                    self_deaths.append((ev_ts, f_idx))
                    if current_gold >= 1500.0:
                        unspent_gold_deaths += 1
                elif ev_type == "ELITE_MONSTER_KILL":
                    killer_team = ev.get("killerTeamId")
                    if killer_team is None and type(ev.get("killerId")) is int:
                        killer_team = 100 if ev["killerId"] <= 5 else 200
                    if killer_team in (100, 200) and killer_team != self_team:
                        enemy_obj_times.append(ev_ts)

        early_deaths = sum(1 for ts, _ in self_deaths if ts <= 10 * 60_000)
        results["Early lane deaths (2+ before 10m)"] = {
            "triggered": early_deaths >= 2,
            "source": "timeline",
            "detail": f"{early_deaths} deaths before 10:00",
        }

        if enemy_obj_times:
            pre_obj = sum(
                1
                for d_ts, _ in self_deaths
                if any(0 <= o_ts - d_ts <= 45_000 for o_ts in enemy_obj_times)
            )
            results["Pre-objective death before enemy objective"] = {
                "triggered": pre_obj >= 1,
                "source": "timeline",
                "detail": f"{pre_obj} deaths within 45s before enemy epic monster",
            }

        unwarded = sum(
            1
            for d_ts, _ in self_deaths
            if not any(0 <= d_ts - w_ts <= 90_000 for w_ts in ward_times)
        )
        results["Deaths without recent ward coverage"] = {
            "triggered": unwarded >= 2,
            "source": "timeline",
            "detail": f"{unwarded} deaths without a ward placed in prior 90s",
        }

        if any(
            isinstance((f.get("participantFrames") or {}).get(str(self_pid)), Mapping)
            for f in frames
        ):
            results["Dying with 1500+ unspent gold"] = {
                "triggered": unspent_gold_deaths >= 1,
                "source": "timeline",
                "detail": f"{unspent_gold_deaths} deaths while holding 1500+ unspent gold",
            }

        # Check mid-game gold lead throw (peak 10-16m lead >= 1500 followed by loss).
        mid_frames = [
            f
            for f in frames
            if 10 * 60_000 <= float(f.get("timestamp", 0)) <= 16 * 60_000
            and isinstance(f.get("participantFrames"), Mapping)
            and len(f["participantFrames"]) >= 10
        ]
        if mid_frames:
            peak_gold = max(
                sum(
                    (1.0 if (100 if int(pid_s) <= 5 else 200) == self_team else -1.0)
                    * float(pf.get("totalGold", 0))
                    for pid_s, pf in f["participantFrames"].items()
                    if pid_s.isdigit() and int(pid_s) >= 1 and isinstance(pf, Mapping)
                )
                for f in mid_frames
            )
            if peak_gold >= 1500.0:
                results["Unconverted mid-game gold lead"] = {
                    "triggered": match["win"] < 0.5,
                    "source": "timeline",
                    "detail": f"Led by {int(peak_gold)}g around 10-16m",
                }

    # 2. Pre-extracted timeline summary fields (when full frames aren't attached).
    if "Early lane deaths (2+ before 10m)" not in results and type(
        raw.get("earlyDeaths")
    ) in (int, float):
        ed = int(raw["earlyDeaths"])
        results["Early lane deaths (2+ before 10m)"] = {
            "triggered": ed >= 2,
            "source": "match_summary",
            "detail": f"{ed} early deaths",
        }
    if "Pre-objective death before enemy objective" not in results and type(
        raw.get("preObjectiveDeaths")
    ) in (int, float):
        pod = int(raw["preObjectiveDeaths"])
        results["Pre-objective death before enemy objective"] = {
            "triggered": pod >= 1,
            "source": "match_summary",
            "detail": f"{pod} pre-objective deaths",
        }
    if "Deaths without recent ward coverage" not in results and type(
        raw.get("unwardedDeaths")
    ) in (int, float):
        ud = int(raw["unwardedDeaths"])
        results["Deaths without recent ward coverage"] = {
            "triggered": ud >= 2,
            "source": "match_summary",
            "detail": f"{ud} unwarded deaths",
        }
    if "Dying with 1500+ unspent gold" not in results and type(
        raw.get("unspentGoldDeaths")
    ) in (int, float):
        ugd = int(raw["unspentGoldDeaths"])
        results["Dying with 1500+ unspent gold"] = {
            "triggered": ugd >= 1,
            "source": "match_summary",
            "detail": f"{ugd} deaths with unspent gold",
        }
    if "Unconverted mid-game gold lead" not in results and isinstance(
        raw.get("leadThrown"), bool
    ):
        results["Unconverted mid-game gold lead"] = {
            "triggered": bool(raw["leadThrown"]),
            "source": "match_summary",
            "detail": "Mid-game lead unconverted",
        }

    # 3. Standard summary detectors (compatible with inference_server.py & ProfileInsights.tsx).
    if deaths is not None:
        results["Eight or more deaths"] = {
            "triggered": deaths >= 8.0,
            "source": "match_summary",
            "detail": f"{int(deaths)} deaths",
        }
        if duration is not None and duration >= 300.0:
            d_per_10 = deaths * 600.0 / duration
            results["High death rate (3+ per 10m)"] = {
                "triggered": d_per_10 >= 3.0,
                "source": "match_summary",
                "detail": f"{d_per_10:.2f} deaths per 10m",
            }

    vision = raw.get("visionScore")
    if (
        type(vision) in (int, float)
        and math.isfinite(vision)
        and duration is not None
        and duration >= 600.0
    ):
        v_per_min = float(vision) / (duration / 60.0)
        threshold = 1.0 if match["role"] == "UTILITY" else 0.5
        results["Low vision pace"] = {
            "triggered": v_per_min < threshold,
            "source": "match_summary",
            "detail": f"{v_per_min:.2f} vision/min (target >= {threshold:.1f})",
        }

    return results


def _analyze_mistakes(
    matches: Sequence[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Track recurring mistakes and measure causal improvement on later comparable games."""
    # pattern -> list of (match_idx, match, triggered, source, detail)
    history: dict[str, list[tuple[int, dict[str, Any], bool, str, str]]] = defaultdict(
        list
    )
    for idx, m in enumerate(matches):
        detected = _detect_match_mistakes(m)
        for pattern, info in detected.items():
            history[pattern].append(
                (idx, m, info["triggered"], info["source"], info["detail"])
            )

    recurring: list[dict[str, Any]] = []
    for pattern, records in history.items():
        triggers = [rec for rec in records if rec[2]]
        if len(triggers) < 2:
            continue
        # Trigger point is the second occurrence (when the pattern becomes "recurring").
        trigger_match_idx = triggers[1][0]
        trigger_roles = {rec[1]["role"] for rec in triggers[:2] if rec[1]["role"]}

        before_records = [rec for rec in records if rec[0] <= trigger_match_idx]
        after_all = [rec for rec in records if rec[0] > trigger_match_idx]
        # Prefer comparable subsequent opportunities (same role if role info exists).
        if trigger_roles:
            comparable_after = [
                rec for rec in after_all if rec[1]["role"] in trigger_roles
            ]
            if not comparable_after:
                comparable_after = after_all
        else:
            comparable_after = after_all

        before_rate = sum(1 for rec in before_records if rec[2]) / len(before_records)
        follow_n = len(comparable_after)
        improved_n = sum(1 for rec in comparable_after if not rec[2])
        after_rate = ((follow_n - improved_n) / follow_n) if follow_n else None
        imp_rate = (improved_n / follow_n) if follow_n else None

        # Shrunk improvement rate toward baseline non-mistake rate (1 - before_rate) / 0.50.
        if follow_n > 0:
            prior_avoid = _clamp(1.0 - before_rate, 0.25, 0.75)
            shrunk_imp = (improved_n + IMPROVEMENT_PRIOR_GAMES * prior_avoid) / (
                follow_n + IMPROVEMENT_PRIOR_GAMES
            )
            se_imp = math.sqrt(
                max(
                    1e-9,
                    shrunk_imp
                    * (1.0 - shrunk_imp)
                    / (follow_n + IMPROVEMENT_PRIOR_GAMES),
                )
            )
            reduction_pp = (before_rate - (1.0 - shrunk_imp)) * 100.0
            ci_lo = (shrunk_imp - Z_90 * se_imp) * 100.0
            ci_hi = (shrunk_imp + Z_90 * se_imp) * 100.0
            if (
                follow_n >= 3
                and (after_rate is not None and after_rate <= before_rate - 0.20)
                and shrunk_imp >= 0.60
            ):
                status = "improving"
            elif follow_n >= 3 and (after_rate is not None and after_rate >= 0.50):
                status = "persisting"
            else:
                status = "mixed"
        else:
            shrunk_imp = None
            reduction_pp = None
            ci_lo = ci_hi = None
            status = "awaiting_followup"

        champ_counts = Counter(
            rec[1]["champion"] for rec in triggers if rec[1]["champion"] is not None
        )
        sources = {rec[3] for rec in triggers}
        source = "timeline" if "timeline" in sources else "match_summary"
        recurring.append(
            {
                "pattern": pattern,
                "games": len(triggers),
                "opportunities": len(records),
                "rate": round(len(triggers) / len(records), 4),
                "source": source,
                "beforeRate": round(before_rate, 4),
                "afterRate": round(after_rate, 4) if after_rate is not None else None,
                "followUpOpportunities": follow_n,
                "improvedGames": improved_n,
                "improvementRate": round(imp_rate, 4) if imp_rate is not None else None,
                "shrunkImprovementRate": round(shrunk_imp, 4)
                if shrunk_imp is not None
                else None,
                "shrunkImprovementCi90Pct": [
                    round(max(0.0, ci_lo), 2),
                    round(min(100.0, ci_hi), 2),
                ]
                if ci_lo is not None
                else None,
                "mistakeReductionPp": round(reduction_pp, 2)
                if reduction_pp is not None
                else None,
                "status": status,
                "champions": [c for c, _ in champ_counts.most_common(3)],
                "evidence": (
                    f"{improved_n}/{follow_n} subsequent comparable games avoided this pattern."
                    if follow_n > 0
                    else "Observed repeatedly; awaiting subsequent comparable games to measure improvement."
                ),
            }
        )

    recurring.sort(key=lambda r: (-r["games"], r["source"] != "timeline", r["pattern"]))
    total_follow = sum(r["followUpOpportunities"] for r in recurring)
    total_improved = sum(r["improvedGames"] for r in recurring)
    summary = {
        "trackedPatterns": len(recurring),
        "improvingCount": sum(1 for r in recurring if r["status"] == "improving"),
        "persistingCount": sum(1 for r in recurring if r["status"] == "persisting"),
        "awaitingFollowUpCount": sum(
            1 for r in recurring if r["status"] == "awaiting_followup"
        ),
        "totalFollowUpOpportunities": total_follow,
        "overallImprovementRate": round(total_improved / total_follow, 4)
        if total_follow
        else None,
        "patterns": recurring,
    }
    return recurring, summary


def _analyze_sessions(
    matches: Sequence[dict[str, Any]],
    session_gap_ms: float = DEFAULT_SESSION_GAP_MS,
) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
    """Compute rolling session curve, overall consistency, and fatigue/tilt effects."""
    curve: list[dict[str, Any]] = []
    session_perf: list[float] = []
    session_id = 0
    last_end_ts = -1e18
    prev_win_in_session: bool | None = None
    loss_streak_in_session = 0

    by_pos: dict[int, list[dict[str, Any]]] = defaultdict(list)
    pos_perf: dict[int, list[float]] = defaultdict(list)
    early_session: list[dict[str, Any]] = []
    late_session: list[dict[str, Any]] = []
    early_perf: list[float] = []
    late_perf: list[float] = []
    post_loss_obs: list[dict[str, Any]] = []
    non_post_loss_obs: list[dict[str, Any]] = []
    after_two_losses_obs: list[dict[str, Any]] = []
    post_loss_deaths: list[float] = []
    non_post_loss_deaths: list[float] = []

    all_perfs: list[float] = []
    all_residuals: list[float] = []
    all_deaths: list[float] = []
    longest_session = 0
    has_timestamps = any(m["gameCreation"] > 0 for m in matches)

    for idx, m in enumerate(matches):
        ts = m["gameCreation"]
        new_session = (idx == 0) or (
            has_timestamps
            and ts > 0
            and last_end_ts > 0
            and (ts - last_end_ts) > session_gap_ms
        )
        if new_session:
            session_id += 1
            session_perf = []
            prev_win_in_session = None
            loss_streak_in_session = 0

        pos_in_session = len(session_perf) + 1
        longest_session = max(longest_session, pos_in_session)
        post_loss = prev_win_in_session is False
        after_two_losses = loss_streak_in_session >= 2

        perf = m["performance"]
        session_perf.append(perf)
        recent = session_perf[-5:]
        roll_mean = _mean(recent)
        roll_cons = _clamp(100.0 - 2.0 * _std(recent), 0.0, 100.0)
        tilt_val = (
            round(_mean(session_perf[:3]) - roll_mean, 2)
            if len(session_perf) >= 5
            else None
        )

        curve.append(
            {
                "game": idx + 1,
                "sessionId": session_id,
                "sessionGame": pos_in_session,
                "performance": round(roll_mean, 4),
                "consistency": round(roll_cons, 2),
                "tilt": tilt_val,
                "adjustedResidualPp": round(m["residual"] * 100.0, 2),
                "postLoss": post_loss,
                "timestampMs": int(ts) if ts > 0 else None,
            }
        )

        bucket = min(pos_in_session, 4)
        by_pos[bucket].append(m)
        pos_perf[bucket].append(perf)
        if pos_in_session <= 2:
            early_session.append(m)
            early_perf.append(perf)
        elif pos_in_session >= 4:
            late_session.append(m)
            late_perf.append(perf)

        if post_loss:
            post_loss_obs.append(m)
            if m["deaths"] is not None:
                post_loss_deaths.append(m["deaths"])
        else:
            non_post_loss_obs.append(m)
            if m["deaths"] is not None:
                non_post_loss_deaths.append(m["deaths"])
        if after_two_losses:
            after_two_losses_obs.append(m)

        all_perfs.append(perf)
        all_residuals.append(m["residual"])
        if m["deaths"] is not None:
            all_deaths.append(m["deaths"])

        # Update end timestamp for next inter-game gap calculation.
        dur_ms = (m["durationSeconds"] * 1000.0) if m["durationSeconds"] else 0.0
        last_end_ts = (ts + dur_ms) if ts > 0 else ts
        if m["win"] >= 0.5:
            prev_win_in_session = True
            loss_streak_in_session = 0
        else:
            prev_win_in_session = False
            loss_streak_in_session += 1

    # Consistency metrics.
    n = len(matches)
    perf_std = _std(all_perfs)
    res_std = _std(all_residuals)
    death_vol = _std(all_deaths) if len(all_deaths) >= 2 else None
    raw_cons = _clamp(100.0 - 2.0 * perf_std, 0.0, 100.0)
    # Shrink consistency toward neutral 50 on tiny samples.
    shrunk_cons = (n * raw_cons + 4.0 * 50.0) / (n + 4.0) if n else 50.0

    # Lag-1 autocorrelation of opponent-adjusted residuals (streakiness).
    streakiness: float | None = None
    if n >= 6 and res_std > 1e-9:
        mu_r = _mean(all_residuals)
        num = sum(
            (all_residuals[i] - mu_r) * (all_residuals[i - 1] - mu_r)
            for i in range(1, n)
        )
        den = sum((r - mu_r) ** 2 for r in all_residuals)
        streakiness = round(_clamp(num / den, -1.0, 1.0), 4) if den > 1e-9 else 0.0

    cons_tier = "strong" if n >= 20 else ("lean" if n >= 8 else "descriptive")
    consistency = {
        "score": round(shrunk_cons, 2) if n else None,
        "performanceStd": round(perf_std, 2) if n >= 2 else None,
        "residualStd": round(res_std, 4) if n >= 2 else None,
        "deathVolatility": round(death_vol, 2) if death_vol is not None else None,
        "streakiness": streakiness,
        "games": n,
        "confidenceTier": cons_tier if n else "none",
        "note": (
            "Higher consistency reflects lower game-to-game spread in opponent-adjusted performance."
            if n >= 5
            else "Too few games to estimate stable consistency; score is shrunk toward neutral."
        ),
    }

    # Session game-number breakdown.
    by_session_game: list[dict[str, Any]] = []
    for bucket in sorted(by_pos):
        est = _strip_private(_eb_shrink_group(by_pos[bucket], prior_games=6.0))
        by_session_game.append(
            {
                "sessionGame": f"{bucket}+" if bucket == 4 else str(bucket),
                "sessionGameNumber": bucket,
                **est,
                "meanPerformance": round(_mean(pos_perf[bucket]), 2),
            }
        )

    # Fatigue: long sessions (game 4+) vs fresh games (game 1-2), plus linear slope.
    fatigue_diff = _eb_diff(late_session, early_session, prior_games=6.0)
    slope_pp: float | None = None
    if len(curve) >= 4:
        xs = [float(min(c["sessionGame"], 6)) for c in curve]
        ys = [m["residual"] * 100.0 for m in matches]
        x_bar = _mean(xs)
        y_bar = _mean(ys)
        var_x = sum((x - x_bar) ** 2 for x in xs)
        if var_x > 1e-9:
            cov_xy = sum((x - x_bar) * (y - y_bar) for x, y in zip(xs, ys))
            # Shrink slope toward 0 by adding prior variance weight.
            slope_pp = round(cov_xy / (var_x + 6.0), 2)
    perf_delta = (
        round(_mean(late_perf) - _mean(early_perf), 2)
        if late_perf and early_perf
        else None
    )
    fatigue_detected = bool(
        fatigue_diff["deltaPp"] is not None
        and fatigue_diff["deltaPp"] < -3.0
        and fatigue_diff["separable"]
        and len(late_session) >= 4
    )
    fatigue = {
        "earlyGames": len(early_session),
        "lateGames": len(late_session),
        "deltaPp": fatigue_diff["deltaPp"],
        "ci90": fatigue_diff["ci90"],
        "performanceDelta": perf_delta,
        "slopePpPerGame": slope_pp,
        "detected": fatigue_detected,
        "caveat": (
            "Measured across session games 4+ vs games 1-2 after opponent adjustment."
            if late_session
            else "No long sessions (4+ consecutive games) observed yet."
        ),
    }

    # Tilt: immediately after a loss in the same session vs fresh / post-win.
    tilt_diff = _eb_diff(post_loss_obs, non_post_loss_obs, prior_games=6.0)
    two_loss_diff = _eb_diff(after_two_losses_obs, non_post_loss_obs, prior_games=6.0)
    post_loss_death_delta = (
        round(_mean(post_loss_deaths) - _mean(non_post_loss_deaths), 2)
        if post_loss_deaths and non_post_loss_deaths
        else None
    )
    tilt_detected = bool(
        tilt_diff["deltaPp"] is not None
        and tilt_diff["deltaPp"] < -3.0
        and tilt_diff["separable"]
        and len(post_loss_obs) >= 4
    )
    tilt = {
        "postLossGames": len(post_loss_obs),
        "baselineGames": len(non_post_loss_obs),
        "deltaPp": tilt_diff["deltaPp"],
        "ci90": tilt_diff["ci90"],
        "afterTwoLossesGames": len(after_two_losses_obs),
        "afterTwoLossesDeltaPp": two_loss_diff["deltaPp"],
        "postLossDeathDelta": post_loss_death_delta,
        "detected": tilt_detected,
        "caveat": "Observed post-loss difference after adjusting for known opponent strength; results alone cannot prove tilt.",
    }

    caveats: list[str] = []
    if not has_timestamps and n > 1:
        caveats.append(
            "Match timestamps were absent; consecutive games were grouped into one session."
        )
    if n < 10:
        caveats.append(
            "Fewer than 10 games recorded; fatigue and tilt estimates remain descriptive."
        )

    session_effects = {
        "sessionCount": session_id,
        "longestSession": longest_session,
        "sessionGapMinutes": round(session_gap_ms / 60_000.0, 1),
        "bySessionGame": by_session_game,
        "fatigue": fatigue,
        "tilt": tilt,
        "recommendedSessionCap": 3 if fatigue_detected else None,
        "caveats": caveats,
    }
    return curve, consistency, session_effects


def _assign_tier_groups(rows: list[dict[str, Any]]) -> None:
    """Group choices into the same tier when 90% intervals overlap."""
    if not rows:
        return
    group = 1
    leader_lo = rows[0]["ci90"][0]
    rows[0]["tierGroup"] = group
    for row in rows[1:]:
        if row["ci90"][1] < leader_lo:
            group += 1
            leader_lo = row["ci90"][0]
        row["tierGroup"] = group


def _analyze_patches(
    matches: Sequence[dict[str, Any]],
    pool_keys: set[str],
    patch_meta: Mapping[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Compute semantic patch impact and pool/build patch alerts."""
    by_patch: dict[str, list[dict[str, Any]]] = defaultdict(list)
    first_seen: dict[str, int] = {}
    for idx, m in enumerate(matches):
        p = m["patch"]
        if p:
            if p not in first_seen:
                first_seen[p] = idx
            by_patch[p].append(m)

    ordered_patches = sorted(
        by_patch.keys(), key=lambda p: _patch_sort_key(p, first_seen[p])
    )
    patch_rows: list[dict[str, Any]] = []
    champ_by_patch: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    item_by_patch: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    rune_by_patch: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    champ_label_map: dict[str, Any] = {}

    for p in ordered_patches:
        rows = by_patch[p]
        est = _strip_private(_eb_shrink_group(rows, prior_games=PATCH_PRIOR_GAMES))
        by_champ: dict[str, list[dict[str, Any]]] = defaultdict(list)
        by_item: dict[str, list[dict[str, Any]]] = defaultdict(list)
        by_rune: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for m in rows:
            ck = m["championKey"]
            champ_label_map[ck] = m["champion"]
            by_champ[ck].append(m)
            for item in m["raw"].get("items") or m["raw"].get("buildPath") or ():
                if item is not None:
                    by_item[str(item)].append(m)
            keystone = m["raw"].get("keystone")
            if (
                keystone is None
                and isinstance(m["raw"].get("runes"), list)
                and m["raw"]["runes"]
            ):
                keystone = m["raw"]["runes"][0]
            if keystone is not None:
                by_rune[str(keystone)].append(m)

        champ_summary = []
        for ck, crows in by_champ.items():
            c_est = _strip_private(
                _eb_shrink_group(crows, prior_games=CHAMPION_PRIOR_GAMES)
            )
            champ_by_patch[ck][p] = c_est
            champ_summary.append({"champion": champ_label_map[ck], **c_est})
        champ_summary.sort(
            key=lambda r: (-r["adjustedStrength"], -r["games"], str(r["champion"]))
        )

        for ik, irows in by_item.items():
            item_by_patch[ik][p] = _strip_private(
                _eb_shrink_group(irows, prior_games=ITEM_PRIOR_GAMES)
            )
        for rk, rrows in by_rune.items():
            rune_by_patch[rk][p] = _strip_private(
                _eb_shrink_group(rrows, prior_games=ITEM_PRIOR_GAMES)
            )

        patch_rows.append(
            {
                "patch": p,
                **est,
                "deltaPp": None,
                "rawDeltaPp": None,
                "opponentShiftPp": None,
                "champions": champ_summary,
            }
        )

    for i in range(1, len(patch_rows)):
        prev = patch_rows[i - 1]
        curr = patch_rows[i]
        curr["deltaPp"] = round(
            100.0 * (curr["adjustedStrength"] - prev["adjustedStrength"]), 2
        )
        curr["rawDeltaPp"] = round(100.0 * (curr["winRate"] - prev["winRate"]), 2)
        curr["opponentShiftPp"] = round(
            100.0 * (prev["expectedWinRate"] - curr["expectedWinRate"]), 2
        )

    alerts: list[dict[str, Any]] = []
    # 1. Observed pool champion shifts across consecutive patches.
    for ck, p_map in champ_by_patch.items():
        champ_patches = [p for p in ordered_patches if p in p_map]
        if len(champ_patches) < 2:
            continue
        prev_p, curr_p = champ_patches[-2], champ_patches[-1]
        prev_est, curr_est = p_map[prev_p], p_map[curr_p]
        delta_pp = round(
            100.0 * (curr_est["adjustedStrength"] - prev_est["adjustedStrength"]), 2
        )
        opp_shift_pp = round(
            100.0 * (prev_est["expectedWinRate"] - curr_est["expectedWinRate"]), 2
        )
        if abs(delta_pp) >= 3.0:
            severity = (
                "high"
                if abs(delta_pp) >= 6.0 and curr_est["games"] >= 4
                else ("medium" if abs(delta_pp) >= 4.0 else "watch")
            )
            direction = "rising" if delta_pp > 0 else "falling"
            alerts.append(
                {
                    "kind": "champion_shift",
                    "target": champ_label_map[ck],
                    "inPool": ck in pool_keys,
                    "patch": curr_p,
                    "previousPatch": prev_p,
                    "deltaPp": delta_pp,
                    "opponentShiftPp": opp_shift_pp,
                    "games": curr_est["games"],
                    "confidenceTier": curr_est["confidenceTier"],
                    "severity": severity,
                    "direction": direction,
                    "message": (
                        f"{champ_label_map[ck]} adjusted strength moved {delta_pp:+.1f} pp from {prev_p} to {curr_p}"
                        f" ({curr_est['games']} games; opponent difficulty shift {opp_shift_pp:+.1f} pp)."
                    ),
                }
            )

    # 2. Observed item and rune shifts across patches.
    for kind, store in (("item_shift", item_by_patch), ("rune_shift", rune_by_patch)):
        for key_id, p_map in store.items():
            seen_patches = [p for p in ordered_patches if p in p_map]
            if len(seen_patches) < 2:
                continue
            prev_p, curr_p = seen_patches[-2], seen_patches[-1]
            prev_est, curr_est = p_map[prev_p], p_map[curr_p]
            delta_pp = round(
                100.0 * (curr_est["adjustedStrength"] - prev_est["adjustedStrength"]), 2
            )
            if abs(delta_pp) >= 3.0 and (prev_est["games"] + curr_est["games"]) >= 4:
                alerts.append(
                    {
                        "kind": kind,
                        "target": key_id,
                        "inPool": True,
                        "patch": curr_p,
                        "previousPatch": prev_p,
                        "deltaPp": delta_pp,
                        "opponentShiftPp": round(
                            100.0
                            * (
                                prev_est["expectedWinRate"]
                                - curr_est["expectedWinRate"]
                            ),
                            2,
                        ),
                        "games": curr_est["games"],
                        "confidenceTier": curr_est["confidenceTier"],
                        "severity": "medium" if abs(delta_pp) >= 5.0 else "watch",
                        "direction": "rising" if delta_pp > 0 else "falling",
                        "message": f"{kind.split('_')[0].title()} {key_id} shifted {delta_pp:+.1f} pp between {prev_p} and {curr_p}.",
                    }
                )

    # 3. Uncommon personal builds performing above opponent expectation.
    by_champ_all: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for m in matches:
        by_champ_all[m["championKey"]].append(m)
    for ck, crows in by_champ_all.items():
        if len(crows) < 6:
            continue
        item_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for m in crows:
            items = m["raw"].get("items") or m["raw"].get("buildPath") or ()
            if items:
                item_groups[str(items[0])].append(m)
        for item_id, irows in item_groups.items():
            usage = len(irows) / len(crows)
            if len(irows) >= 2 and usage <= 0.35:
                est = _strip_private(
                    _eb_shrink_group(irows, prior_games=ITEM_PRIOR_GAMES)
                )
                if est["adjustedDeltaPp"] >= 4.0:
                    alerts.append(
                        {
                            "kind": "uncommon_build",
                            "target": f"{champ_label_map[ck]}:{item_id}",
                            "champion": champ_label_map[ck],
                            "item": item_id,
                            "inPool": ck in pool_keys,
                            "patch": ordered_patches[-1] if ordered_patches else None,
                            "previousPatch": None,
                            "deltaPp": est["adjustedDeltaPp"],
                            "opponentShiftPp": 0.0,
                            "games": est["games"],
                            "usageShare": round(usage, 4),
                            "confidenceTier": est["confidenceTier"],
                            "severity": "watch",
                            "direction": "rising",
                            "message": (
                                f"Uncommon item {item_id} on {champ_label_map[ck]} ({usage:.0%} usage, {est['games']} games)"
                                f" is {est['adjustedDeltaPp']:+.1f} pp after opponent adjustment."
                            ),
                        }
                    )

    # 4. External patchMeta (measured champion/item/rune deltas and indirect beneficiaries).
    if isinstance(patch_meta, Mapping):
        latest_patch = str(
            patch_meta.get("patch") or (ordered_patches[-1] if ordered_patches else "")
        )
        prev_patch = patch_meta.get("previousPatch")
        user_items = {
            str(it)
            for m in matches
            for it in (m["raw"].get("items") or m["raw"].get("buildPath") or ())
            if it is not None
        }
        user_runes = {
            str(r)
            for m in matches
            for r in (
                (m["raw"].get("runes") or ())
                if isinstance(m["raw"].get("runes"), list)
                else ()
            )
            if r is not None
        }
        for section, kind in (
            ("champions", "champion_shift"),
            ("items", "item_shift"),
            ("runes", "rune_shift"),
        ):
            entries = patch_meta.get(section)
            if not isinstance(entries, Mapping):
                continue
            for target, delta in entries.items():
                if type(delta) not in (int, float) or not math.isfinite(delta):
                    continue
                delta_pp = round(float(delta), 2)
                if abs(delta_pp) < 1.0:
                    continue
                if section == "champions":
                    t_key = _canonical_champion(target)
                    relevant = t_key in pool_keys or t_key in champ_label_map
                elif section == "items":
                    relevant = str(target) in user_items
                else:
                    relevant = str(target) in user_runes
                if not relevant:
                    continue
                alerts.append(
                    {
                        "kind": kind,
                        "target": target,
                        "inPool": True,
                        "patch": latest_patch or None,
                        "previousPatch": prev_patch,
                        "deltaPp": delta_pp,
                        "opponentShiftPp": 0.0,
                        "games": 0,
                        "confidenceTier": "lean",
                        "severity": "high" if abs(delta_pp) >= 2.5 else "medium",
                        "direction": "rising" if delta_pp > 0 else "falling",
                        "source": "patch_meta",
                        "message": f"Patch {latest_patch} moved {target} by {delta_pp:+.1f} pp in population data.",
                    }
                )
        indirect = patch_meta.get("indirectBeneficiaries")
        if isinstance(indirect, list):
            for entry in indirect:
                if not isinstance(entry, Mapping):
                    continue
                champ = entry.get("champion")
                ck = _canonical_champion(champ)
                if ck in pool_keys or ck in champ_label_map:
                    delta_pp = round(float(entry.get("deltaPp", 0.0)), 2)
                    alerts.append(
                        {
                            "kind": "indirect_benefit",
                            "target": champ,
                            "inPool": ck in pool_keys,
                            "patch": latest_patch or None,
                            "previousPatch": prev_patch,
                            "deltaPp": delta_pp,
                            "opponentShiftPp": 0.0,
                            "games": 0,
                            "confidenceTier": "lean",
                            "severity": "medium",
                            "direction": "rising" if delta_pp >= 0 else "falling",
                            "source": "patch_meta",
                            "message": str(
                                entry.get("reason")
                                or f"{champ} benefits indirectly on patch {latest_patch}."
                            ),
                        }
                    )

    severity_rank = {"high": 0, "medium": 1, "watch": 2}
    alerts.sort(
        key=lambda a: (
            severity_rank.get(a["severity"], 3),
            -abs(a["deltaPp"]),
            str(a["target"]),
        )
    )
    return patch_rows, alerts


def profile(d: Mapping[str, Any] | Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Analyze personal match history with opponent-aware EB shrinkage and evidence.

    Drop-in compatible replacement for ``inference_server.profile(d)``.
    """
    if isinstance(d, Mapping):
        raw_matches = d.get("matches") or []
        cutoff_ms = _extract_cutoff_ms(d)
        gap_ms = float(d.get("sessionGapMs", DEFAULT_SESSION_GAP_MS))
        patch_meta = d.get("patchMeta") or d.get("patchBaselines")
        explicit_pool = d.get("pool")
    else:
        raw_matches = list(d)
        cutoff_ms = None
        gap_ms = DEFAULT_SESSION_GAP_MS
        patch_meta = None
        explicit_pool = None

    matches, excluded_future = _prepare_matches(raw_matches, cutoff_ms=cutoff_ms)
    total_matches = len(matches)
    latest_ts = max((m["gameCreation"] for m in matches), default=0.0)
    has_timestamps = latest_ts > 0.0

    # Group observations.
    champ_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    champ_labels: dict[str, Any] = {}
    opp_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    opp_labels: dict[str, str] = {}
    opp_pool_champs: dict[str, Counter] = defaultdict(Counter)
    enemy_all_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    enemy_all_labels: dict[str, str] = {}
    duo_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    solo_obs: list[dict[str, Any]] = []
    comp_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    comp_threats: dict[str, Counter] = defaultdict(Counter)
    ally_combos: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    ally_combo_labels: dict[tuple[str, str], tuple[Any, str]] = {}
    ally_combo_duo_games: Counter = Counter()

    for m in matches:
        ck = m["championKey"]
        champ_labels[ck] = m["champion"]
        champ_groups[ck].append(m)

        if m["laneOpponent"]:
            ok = m["laneOpponentKey"]
            opp_labels[ok] = m["laneOpponent"]
            opp_groups[ok].append(m)
            opp_pool_champs[ok][m["champion"]] += 1
            enemy_all_labels[ok] = m["laneOpponent"]
            enemy_all_groups[ok].append({**m, "_is_lane": True})

        seen_enemy_keys = {m["laneOpponentKey"]} if m["laneOpponent"] else set()
        for enemy in m["enemyTeam"]:
            if enemy is None:
                continue
            ek = _canonical_champion(enemy)
            if not ek or ek in seen_enemy_keys:
                continue
            seen_enemy_keys.add(ek)
            enemy_all_labels.setdefault(ek, str(enemy))
            enemy_all_groups[ek].append({**m, "_is_lane": False})

        for archetype in _classify_enemy_comp(m):
            comp_groups[archetype].append(m)
            for enemy in m["enemyTeam"]:
                if enemy is not None:
                    comp_threats[archetype][str(enemy)] += 1

        if m["duo"]:
            duo_groups[m["duo"]].append(m)
        else:
            solo_obs.append(m)

        # Track ally / duo champion combinations.
        ally_seen: set[str] = set()
        if m["duoChampion"] is not None:
            ak = _canonical_champion(m["duoChampion"])
            if ak and ak != ck:
                ally_seen.add(ak)
                pair = (ck, ak)
                ally_combo_labels[pair] = (m["champion"], str(m["duoChampion"]))
                ally_combos[pair].append(m)
                if m["duo"]:
                    ally_combo_duo_games[pair] += 1
        for ally in m["allyTeam"]:
            if ally is None:
                continue
            ak = _canonical_champion(ally)
            if not ak or ak == ck or ak in ally_seen:
                continue
            ally_seen.add(ak)
            pair = (ck, ak)
            ally_combo_labels[pair] = (m["champion"], str(ally))
            ally_combos[pair].append(m)
            if m["duo"]:
                ally_combo_duo_games[pair] += 1

    # 1. Champion strength (opponent-aware, shrunk, with practice progression & tier grouping).
    champ_strengths: list[dict[str, Any]] = []
    champ_recency: dict[str, dict[str, Any]] = {}
    for ck, rows in champ_groups.items():
        est = _strip_private(_eb_shrink_group(rows, prior_games=CHAMPION_PRIOR_GAMES))
        # Recency metrics relative to latest match in history (deterministic).
        if has_timestamps:
            last_played = max(r["gameCreation"] for r in rows)
            days_since = (
                max(0.0, (latest_ts - last_played) / MS_PER_DAY)
                if last_played > 0
                else 0.0
            )
            recent_rows = [
                r
                for r in rows
                if r["gameCreation"] > 0
                and (latest_ts - r["gameCreation"]) <= 14.0 * MS_PER_DAY
            ]
            recency_weight = sum(
                2.0 ** (-max(0.0, (latest_ts - r["gameCreation"]) / MS_PER_DAY) / 30.0)
                if r["gameCreation"] > 0
                else 0.5
                for r in rows
            )
        else:
            days_since = 0.0
            recent_rows = [r for r in rows if r["index"] >= max(0, total_matches - 10)]
            recency_weight = sum(
                2.0 ** (-(total_matches - 1 - r["index"]) / 10.0) for r in rows
            )

        # Practice effect: late half vs early half on this champion (chronological).
        practice_delta: float | None = None
        if len(rows) >= 4:
            mid = len(rows) // 2
            practice_delta = _eb_diff(rows[mid:], rows[:mid], prior_games=4.0)[
                "deltaPp"
            ]

        roles = [
            r
            for r, _ in Counter(
                row["role"] for row in rows if row["role"]
            ).most_common()
        ]
        recent_wins = sum(1 for r in recent_rows if r["win"] >= 0.5)
        pool_score = recency_weight * (
            0.5 + est["adjustedStrength"]
        ) + 0.5 * math.log1p(len(rows))
        champ_recency[ck] = {
            "recentGames": len(recent_rows),
            "recentWins": recent_wins,
            "daysSincePlayed": round(days_since, 2),
            "recencyWeight": round(recency_weight, 4),
            "practiceDeltaPp": practice_delta,
            "poolScore": round(pool_score, 4),
            "roles": roles,
        }
        champ_strengths.append(
            {
                "champion": champ_labels[ck],
                **est,
                "practiceDeltaPp": practice_delta,
                "roles": roles,
            }
        )

    champ_strengths.sort(
        key=lambda r: (
            -r["adjustedStrength"],
            -r["ci90"][0],
            -r["games"],
            str(r["champion"]),
        )
    )
    _assign_tier_groups(champ_strengths)

    # 2. Suggested champion pool (volume + recency + opponent-adjusted strength).
    suggested_pool: list[dict[str, Any]] = []
    for row in champ_strengths:
        ck = _canonical_champion(row["champion"])
        rec = champ_recency[ck]
        if rec["recentGames"] >= 3 and row["adjustedDeltaPp"] > 0:
            reason = "Active recent play with positive opponent-adjusted results."
        elif row["games"] >= 5 and rec["daysSincePlayed"] <= 21:
            reason = "Consistent volume and recent comfort."
        elif rec["daysSincePlayed"] > 45:
            reason = f"High historical games, but {int(rec['daysSincePlayed'])} days since last played."
        else:
            reason = "Ranked games, recency, and opponent-adjusted strength."
        suggested_pool.append(
            {
                **row,
                **rec,
                "reason": reason,
            }
        )
    suggested_pool.sort(
        key=lambda r: (
            -r["poolScore"],
            -r["adjustedStrength"],
            -r["games"],
            str(r["champion"]),
        )
    )
    top_pool = suggested_pool[:5]

    if isinstance(explicit_pool, list) and explicit_pool:
        pool_keys = {_canonical_champion(_champion_value(x)) for x in explicit_pool}
    else:
        pool_keys = {_canonical_champion(r["champion"]) for r in top_pool}

    # 3. Hardest lane matchups (opponent-aware, shrunk).
    hardest_matchups: list[dict[str, Any]] = []
    for ok, rows in opp_groups.items():
        est = _strip_private(_eb_shrink_group(rows, prior_games=MATCHUP_PRIOR_GAMES))
        hardest_matchups.append(
            {
                "laneOpponent": opp_labels[ok],
                **est,
                "poolChampionsFaced": [
                    c for c, _ in opp_pool_champs[ok].most_common(3)
                ],
            }
        )
    hardest_matchups.sort(
        key=lambda r: (r["adjustedStrength"], -r["games"], r["laneOpponent"])
    )

    # 4. Enemy composition weaknesses.
    comp_weaknesses: list[dict[str, Any]] = []
    for archetype, rows in comp_groups.items():
        est = _strip_private(_eb_shrink_group(rows, prior_games=COMP_PRIOR_GAMES))
        comp_weaknesses.append(
            {
                "archetype": archetype,
                **est,
                "topThreats": [c for c, _ in comp_threats[archetype].most_common(3)],
                "description": ARCHETYPE_DESCRIPTIONS.get(archetype, archetype),
            }
        )
    comp_weaknesses.sort(
        key=lambda r: (r["adjustedStrength"], -r["games"], r["archetype"])
    )

    # 5. Pool ban recommendations (exposure * shrunk threat, lane + cross-role).
    ban_recs: list[dict[str, Any]] = []
    for ek, rows in enemy_all_groups.items():
        if ek in pool_keys:
            continue
        est = _strip_private(_eb_shrink_group(rows, prior_games=MATCHUP_PRIOR_GAMES))
        if est["adjustedStrength"] >= 0.5:
            continue
        lane_games = sum(1 for r in rows if r.get("_is_lane"))
        off_games = len(rows) - lane_games
        scope = (
            "lane"
            if off_games == 0
            else ("enemy_team" if lane_games == 0 else "combined")
        )
        weighted_exposure = (lane_games + 0.65 * off_games) / max(1, total_matches)
        threat_pp = max(0.0, (0.5 - est["adjustedStrength"]) * 100.0)
        ban_ev_pp = weighted_exposure * threat_pp
        ban_recs.append(
            {
                "champion": enemy_all_labels[ek],
                "games": est["games"],
                "wins": est["wins"],
                "laneGames": lane_games,
                "adjustedStrength": est["adjustedStrength"],
                "adjustedDeltaPp": est["adjustedDeltaPp"],
                "ci90": est["ci90"],
                "exposure": round(len(rows) / max(1, total_matches), 4),
                "threatPp": round(threat_pp, 2),
                "banEvPp": round(ban_ev_pp, 3),
                "scope": scope,
                "confidenceTier": est["confidenceTier"],
                "reason": (
                    f"Faced in {len(rows)}/{total_matches} games ({lane_games} in lane) with "
                    f"{est['adjustedDeltaPp']:+.1f} pp opponent-adjusted performance."
                ),
            }
        )
    ban_recs.sort(
        key=lambda r: (-r["banEvPp"], r["adjustedStrength"], -r["games"], r["champion"])
    )
    recommended_bans = [r["champion"] for r in ban_recs[:3]]

    # 6. Duo synergy & allied champion combinations.
    solo_baseline_obs = solo_obs or matches
    duo_synergy: list[dict[str, Any]] = []
    for partner, rows in duo_groups.items():
        est = _strip_private(_eb_shrink_group(rows, prior_games=DUO_PRIOR_GAMES))
        vs_solo = (
            _eb_diff(rows, solo_baseline_obs, prior_games=DUO_PRIOR_GAMES)
            if solo_obs
            else {
                "deltaPp": None,
                "ci90": None,
                "separable": False,
            }
        )
        combo_counter: Counter = Counter()
        for r in rows:
            if r["duoChampion"] is not None:
                combo_counter[f"{r['champion']} + {r['duoChampion']}"] += 1
        duo_synergy.append(
            {
                "duo": partner,
                **est,
                "vsSoloDeltaPp": vs_solo["deltaPp"],
                "vsSoloCi90": vs_solo["ci90"],
                "separableFromSolo": vs_solo["separable"],
                "topCombos": [label for label, _ in combo_counter.most_common(3)],
            }
        )
    duo_synergy.sort(key=lambda r: (-r["adjustedStrength"], -r["games"], r["duo"]))

    duo_combos: list[dict[str, Any]] = []
    for pair, rows in ally_combos.items():
        if len(rows) < 2:
            continue
        own_label, ally_label = ally_combo_labels[pair]
        est = _strip_private(_eb_shrink_group(rows, prior_games=DUO_PRIOR_GAMES))
        champ_baseline = champ_groups[pair[0]]
        vs_champ = _eb_diff(rows, champ_baseline, prior_games=DUO_PRIOR_GAMES)
        duo_combos.append(
            {
                "champion": own_label,
                "ally": ally_label,
                **est,
                "confirmedDuoGames": ally_combo_duo_games[pair],
                "vsChampionBaselinePp": vs_champ["deltaPp"],
            }
        )
    duo_combos.sort(
        key=lambda r: (
            -r["adjustedStrength"],
            -r["games"],
            str(r["champion"]),
            r["ally"],
        )
    )

    # 7. Patch impact & alerts.
    patch_impact, patch_alerts = _analyze_patches(
        matches, pool_keys, patch_meta=patch_meta
    )

    # 8. Timeline & summary mistakes + causal improvement.
    recurring_mistakes, mistake_improvement = _analyze_mistakes(matches)

    # 9. Session curve, consistency, fatigue & tilt.
    session_curve, consistency, session_effects = _analyze_sessions(
        matches, session_gap_ms=gap_ms
    )

    # 10. Evidence summary & caveats.
    opp_adjusted_count = sum(1 for m in matches if m["has_baseline"])
    timeline_count = sum(1 for m in matches if m["frames"])
    caveats: list[str] = []
    if total_matches < SPARSE_HISTORY_MIN_GAMES:
        caveats.append(
            f"Only {total_matches} eligible games; estimates are heavily shrunk toward neutral priors."
        )
    if total_matches > 0 and opp_adjusted_count < total_matches:
        caveats.append(
            f"Opponent baselines were available in {opp_adjusted_count}/{total_matches} games; remaining games use a 50% baseline."
        )
    if total_matches > 0 and timeline_count == 0:
        caveats.append(
            "No match timelines attached; mistake tracking uses summary match stats only."
        )
    caveats.extend(session_effects["caveats"])

    return {
        # Backward-compatible keys matching inference_server.profile(d) and ProfileInsights Zod contract:
        "suggestedPool": top_pool,
        "championStrength": champ_strengths,
        "hardestMatchups": hardest_matchups[:10],
        "recommendedPoolBans": recommended_bans,
        "recurringMistakes": recurring_mistakes,
        "sessionCurve": session_curve,
        "duoSynergy": duo_synergy,
        "patchImpact": patch_impact,
        # Expanded Coach personalization analytics & evidence:
        "banRecommendations": ban_recs[:10],
        "enemyCompositionWeaknesses": comp_weaknesses,
        "duoCombinations": duo_combos[:10],
        "patchAlerts": patch_alerts,
        "mistakeImprovement": mistake_improvement,
        "consistency": consistency,
        "sessionEffects": session_effects,
        "evidence": {
            "modelVersion": MODEL_VERSION,
            "totalMatches": len(raw_matches),
            "eligibleMatches": total_matches,
            "excludedFutureMatches": excluded_future,
            "opponentAdjustedMatches": opp_adjusted_count,
            "opponentCoverage": round(opp_adjusted_count / total_matches, 4)
            if total_matches
            else 0.0,
            "timelineMatches": timeline_count,
            "distinctChampions": len(champ_groups),
            "patches": [row["patch"] for row in patch_impact],
            "asOfMs": int(cutoff_ms) if cutoff_ms is not None else None,
            "caveats": list(dict.fromkeys(caveats)),
        },
        "source": MODEL_VERSION,
    }


def _personal_mastery_logit(
    games: int,
    wins: int,
    *,
    adjusted_delta_pp: float = 0.0,
    recent_games: int = 0,
    recent_wins: int = 0,
    days_since_played: float = 0.0,
    prior_games: float = 12.0,
    max_abs_logit: float = 0.35,
) -> float:
    """Opponent-aware shrunk personal mastery log-odds adjustment."""
    if games <= 0:
        return 0.0
    opp_adj_wr = _clamp(0.5 + adjusted_delta_pp / 100.0, 0.05, 0.95)
    raw_post_wr = (wins + 0.5 * prior_games) / (games + prior_games)
    # Blend opponent-adjusted shrunk strength with EB win rate.
    post_wr = 0.65 * opp_adj_wr + 0.35 * raw_post_wr
    if recent_games > 0:
        recent_wr = (recent_wins + 0.5 * 6.0) / (recent_games + 6.0)
        blend = min(0.40, recent_games / (recent_games + 8.0))
        post_wr = (1.0 - blend) * post_wr + blend * recent_wr
    rust_decay = math.exp(-max(0.0, float(days_since_played)) / 130.0)
    comfort = 0.03 * math.log1p(games) / math.log1p(50.0)
    return round(
        _clamp((_logit(post_wr) + comfort) * rust_decay, -max_abs_logit, max_abs_logit),
        5,
    )


def _extract_personal_matches(data: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    raw = data.get("personalMatches")
    if isinstance(raw, list):
        return raw
    if isinstance(raw, Mapping) and isinstance(raw.get("matches"), list):
        return raw["matches"]
    history = data.get("personalHistory")
    if isinstance(history, Mapping) and isinstance(history.get("matches"), list):
        return history["matches"]
    return []


def _format_pool_entry(
    champion_val: Any,
    stats: Mapping[str, Any],
    *,
    existing: Any = None,
    use_ids: bool = False,
    role: str | None = None,
) -> dict[str, Any]:
    """Build a pool entry dict compatible with LiveDraftAdapter, recommend_draft, and board_response."""
    base = dict(existing) if isinstance(existing, Mapping) else {}
    if use_ids:
        cid = _resolve_champion_id(champion_val)
        if cid is not None:
            base["championId"] = cid
        elif "championId" not in base:
            base["champion"] = champion_val
    else:
        if "championId" in base and "champion" not in base:
            pass
        else:
            base["champion"] = champion_val
    if role and not base.get("role"):
        base["role"] = role

    existing_games = int(base.get("games") or 0)
    existing_wins = int(base.get("wins") or 0)
    if existing_games <= 0:
        games = int(stats["games"])
        wins = int(stats["wins"])
    else:
        games = existing_games
        wins = min(existing_wins, games)

    recent_games = int(stats.get("recentGames", 0))
    recent_wins = min(int(stats.get("recentWins", 0)), recent_games)
    days_since = float(stats.get("daysSincePlayed", 0.0))
    mastery_logit = _personal_mastery_logit(
        games,
        wins,
        adjusted_delta_pp=float(stats.get("adjustedDeltaPp", 0.0)),
        recent_games=recent_games,
        recent_wins=recent_wins,
        days_since_played=days_since,
    )
    base.update(
        {
            "games": games,
            "wins": wins,
            "recent_games": recent_games,
            "recent_wins": recent_wins,
            "days_since_played": days_since,
            "adjustedStrength": stats["adjustedStrength"],
            "adjustedDeltaPp": stats["adjustedDeltaPp"],
            "expectedWinRate": stats["expectedWinRate"],
            "ci90": stats["ci90"],
            "confidenceTier": stats["confidenceTier"],
            "personalMasteryLogit": mastery_logit,
        }
    )
    return base


def _summarize_build_history(
    champ_matches: Sequence[dict[str, Any]],
    champion_label: Any,
    pinned: Mapping[str, Any],
) -> dict[str, Any]:
    """Summarize personal item, rune, and summoner spell outcomes on one champion."""
    n = len(champ_matches)
    if n == 0:
        return {
            "champion": champion_label,
            "games": 0,
            "items": [],
            "runes": [],
            "summonerSpells": [],
            "uncommonBuilds": [],
            "respectedPins": list(pinned.keys()),
        }

    item_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    first_item_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    rune_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    spell_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for m in champ_matches:
        raw = m["raw"]
        items = raw.get("items") or raw.get("buildPath") or ()
        if isinstance(items, list):
            seen_i: set[str] = set()
            for idx, it in enumerate(items):
                if it is None:
                    continue
                key = str(it)
                if idx == 0:
                    first_item_groups[key].append(m)
                if key not in seen_i:
                    seen_i.add(key)
                    item_groups[key].append(m)
        keystone = raw.get("keystone")
        if keystone is None and isinstance(raw.get("runes"), list) and raw["runes"]:
            keystone = raw["runes"][0]
        if keystone is not None:
            rune_groups[str(keystone)].append(m)
        spells = raw.get("summonerSpells")
        if isinstance(spells, list) and spells:
            spell_key = "+".join(str(s) for s in sorted(spells, key=str))
            spell_groups[spell_key].append(m)

    def _rank_choices(
        groups: dict[str, list[dict[str, Any]]], label_key: str
    ) -> list[dict[str, Any]]:
        rows = []
        for choice_id, obs in groups.items():
            est = _strip_private(_eb_shrink_group(obs, prior_games=ITEM_PRIOR_GAMES))
            rows.append(
                {
                    label_key: choice_id,
                    **est,
                    "usageRate": round(len(obs) / n, 4),
                }
            )
        rows.sort(key=lambda r: (-r["adjustedStrength"], -r["games"], r[label_key]))
        return rows

    items_ranked = _rank_choices(item_groups, "item")
    runes_ranked = _rank_choices(rune_groups, "keystone")
    spells_ranked = _rank_choices(spell_groups, "spells")
    uncommon = [
        row
        for row in _rank_choices(first_item_groups, "item")
        if row["games"] >= 2
        and row["usageRate"] <= 0.35
        and row["adjustedDeltaPp"] > 2.0
    ]
    return {
        "champion": champion_label,
        "games": n,
        "items": items_ranked[:8],
        "runes": runes_ranked[:5],
        "summonerSpells": spells_ranked[:5],
        "uncommonBuilds": uncommon[:3],
        "respectedPins": list(pinned.keys()),
    }


def personalize(data: Mapping[str, Any]) -> dict[str, Any]:
    """Return a non-mutating enriched draft or build input dict using optional ``personalMatches``.

    Strictly respects any ``asOfMs`` / ``beforeGameCreation`` / ``beforeTimestamp``
    cutoff so future matches never leak into draft or build personalization.
    """
    enriched = dict(data)
    raw_matches = _extract_personal_matches(data)
    cutoff_ms = _extract_cutoff_ms(data)
    is_draft = any(
        k in data for k in ("pool", "picks", "side", "userRole", "pickOrder")
    )
    is_build = ("champion" in data) and not is_draft
    kind = "draft" if is_draft else ("build" if is_build else "generic")
    req_role = _normalize_role(data.get("role") or data.get("userRole"))
    req_patch = str(data["patch"]).strip() if data.get("patch") else None

    prepared, excluded_future = _prepare_matches(raw_matches, cutoff_ms=cutoff_ms)
    enriched["personalMatches"] = [m["raw"] for m in prepared]
    if not prepared:
        enriched["personalization"] = {
            "applied": False,
            "kind": kind,
            "modelVersion": MODEL_VERSION,
            "asOfMs": int(cutoff_ms) if cutoff_ms is not None else None,
            "excludedFutureMatches": excluded_future,
            "matchCount": 0,
            "roleMatchCount": 0,
            "sparseHistory": True,
            "confidenceTier": "none",
            "poolEnriched": False,
            "poolChanges": [],
            "recommendedPoolBans": [],
            "matchupEvidence": [],
            "enemyCompAlerts": [],
            "duoEvidence": [],
            "patchAlerts": [],
            "mistakeAlerts": [],
            "sessionState": None,
            "evidence": {
                "games": 0,
                "comparableGames": 0,
                "distinctChampions": 0,
                "patches": [],
                "caveats": [
                    "No eligible personal matches available before cutoff."
                    if excluded_future > 0
                    else "No personal match history provided."
                ],
            },
        }
        return enriched

    # Full chronological profile on eligible matches only (never passing future matches).
    eligible_raw = [m["raw"] for m in prepared]
    prof = profile(
        {
            "matches": eligible_raw,
            "patchMeta": data.get("patchMeta") or data.get("patchBaselines"),
            "sessionGapMs": data.get("sessionGapMs", DEFAULT_SESSION_GAP_MS),
        }
    )

    # Optional role-filtered profile when role tags are present in personalMatches.
    role_matches = [m for m in prepared if m["role"] == req_role] if req_role else []
    has_role_tags = any(m["role"] is not None for m in prepared)
    role_prof = (
        profile(
            {
                "matches": [m["raw"] for m in role_matches],
                "patchMeta": data.get("patchMeta"),
            }
        )
        if (req_role and role_matches)
        else prof
    )

    all_champ_by_key: dict[str, dict[str, Any]] = {}
    for row in prof["championStrength"]:
        all_champ_by_key[_canonical_champion(row["champion"])] = dict(row)
    for row in prof["suggestedPool"]:
        all_champ_by_key[_canonical_champion(row["champion"])].update(row)
    role_champ_by_key: dict[str, dict[str, Any]] = {}
    for row in role_prof["championStrength"]:
        role_champ_by_key[_canonical_champion(row["champion"])] = dict(row)
    for row in role_prof["suggestedPool"]:
        role_champ_by_key[_canonical_champion(row["champion"])].update(row)

    # Ensure recentGames/daysSincePlayed exist even for champions outside top-5 suggestedPool.
    latest_ts = max((m["gameCreation"] for m in prepared), default=0.0)
    by_ck_all: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_ck_role: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for m in prepared:
        by_ck_all[m["championKey"]].append(m)
        if req_role and m["role"] == req_role:
            by_ck_role[m["championKey"]].append(m)

    def _fill_recency(
        store: dict[str, dict[str, Any]],
        grouped: dict[str, list[dict[str, Any]]],
        total_n: int,
    ) -> None:
        for ck, entry in store.items():
            if "recentGames" in entry:
                continue
            obs = grouped.get(ck, [])
            if latest_ts > 0:
                last_p = max((r["gameCreation"] for r in obs), default=0.0)
                days = (
                    max(0.0, (latest_ts - last_p) / MS_PER_DAY) if last_p > 0 else 0.0
                )
                rec_obs = [
                    r
                    for r in obs
                    if r["gameCreation"] > 0
                    and (latest_ts - r["gameCreation"]) <= 14.0 * MS_PER_DAY
                ]
            else:
                days = 0.0
                rec_obs = [r for r in obs if r["index"] >= max(0, total_n - 10)]
            entry["recentGames"] = len(rec_obs)
            entry["recentWins"] = sum(1 for r in rec_obs if r["win"] >= 0.5)
            entry["daysSincePlayed"] = round(days, 2)

    _fill_recency(all_champ_by_key, by_ck_all, len(prepared))
    _fill_recency(
        role_champ_by_key,
        by_ck_role if role_matches else by_ck_all,
        len(role_matches) if role_matches else len(prepared),
    )

    def _stats_for(ck: str) -> tuple[dict[str, Any] | None, str]:
        if req_role and role_matches and ck in role_champ_by_key:
            return role_champ_by_key[ck], "role_history"
        if ck in all_champ_by_key:
            return all_champ_by_key[ck], "all_role_history"
        return None, "none"

    # Session state from the tail of the chronological curve.
    latest_curve = prof["sessionCurve"][-1] if prof["sessionCurve"] else None
    session_state = {
        "currentSessionGame": latest_curve["sessionGame"] if latest_curve else 0,
        "rollingPerformance": latest_curve["performance"] if latest_curve else None,
        "rollingConsistency": latest_curve["consistency"] if latest_curve else None,
        "recentTilt": latest_curve["tilt"] if latest_curve else None,
        "fatigueDetected": prof["sessionEffects"]["fatigue"]["detected"],
        "tiltDetected": prof["sessionEffects"]["tilt"]["detected"],
        "recommendedSessionCap": prof["sessionEffects"]["recommendedSessionCap"],
    }

    matchup_by_key = {
        _canonical_champion(r["laneOpponent"]): r for r in prof["hardestMatchups"]
    }
    # Build full opponent lookup across all matches (not truncated to top 10).
    opp_obs_all: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for m in prepared:
        if m["laneOpponent"]:
            opp_obs_all[m["laneOpponentKey"]].append(m)
    for ok, obs in opp_obs_all.items():
        if ok not in matchup_by_key:
            est = _strip_private(_eb_shrink_group(obs, prior_games=MATCHUP_PRIOR_GAMES))
            matchup_by_key[ok] = {"laneOpponent": obs[-1]["laneOpponent"], **est}

    pool_enriched = False
    pool_changes: list[dict[str, Any]] = []
    matchup_evidence: list[dict[str, Any]] = []
    enemy_comp_alerts: list[dict[str, Any]] = []
    duo_evidence: list[dict[str, Any]] = []
    recommended_bans = list(prof["banRecommendations"])
    relevant_patch_alerts: list[dict[str, Any]] = []
    mistake_alerts: list[dict[str, Any]] = []
    build_history: dict[str, Any] | None = None
    build_guidance: list[dict[str, Any]] = []

    if is_draft:
        use_ids = "userRole" in data
        existing_pool = list(data.get("pool") or [])
        enriched_pool: list[dict[str, Any]] = []
        pool_champ_keys: set[str] = set()

        if existing_pool:
            for entry in existing_pool:
                raw_champ = _champion_value(entry)
                ck = _canonical_champion(raw_champ)
                pool_champ_keys.add(ck)
                stats, src = _stats_for(ck)
                if stats is not None:
                    updated = _format_pool_entry(
                        raw_champ,
                        stats,
                        existing=entry,
                        use_ids=use_ids,
                        role=req_role,
                    )
                    enriched_pool.append(updated)
                    pool_enriched = True
                    pool_changes.append(
                        {
                            "champion": _champion_value(updated),
                            "source": src,
                            "games": updated["games"],
                            "wins": updated["wins"],
                            "recentGames": updated["recent_games"],
                            "recentWins": updated["recent_wins"],
                            "daysSincePlayed": updated["days_since_played"],
                            "adjustedStrength": updated["adjustedStrength"],
                            "adjustedDeltaPp": updated["adjustedDeltaPp"],
                            "ci90": updated["ci90"],
                            "confidenceTier": updated["confidenceTier"],
                            "personalMasteryLogit": updated["personalMasteryLogit"],
                            "reason": (
                                f"Enriched pool entry from {src.replace('_', ' ')}: "
                                f"{updated['wins']}W-{updated['games'] - updated['wins']}L "
                                f"({updated['adjustedDeltaPp']:+.1f} pp opponent-adjusted)."
                            ),
                        }
                    )
                else:
                    # Keep user's explicit pool entry untouched (copying dict if dict).
                    enriched_pool.append(
                        dict(entry) if isinstance(entry, Mapping) else entry
                    )
        else:
            # Empty pool: suggest pool from role-matched (if available) or overall history.
            source_pool = (
                role_prof["suggestedPool"]
                if (req_role and role_matches)
                else prof["suggestedPool"]
            )
            src = (
                "suggested_role_pool"
                if (req_role and role_matches)
                else "suggested_pool"
            )
            for row in source_pool:
                ck = _canonical_champion(row["champion"])
                pool_champ_keys.add(ck)
                updated = _format_pool_entry(
                    row["champion"],
                    row,
                    use_ids=use_ids,
                    role=req_role,
                )
                enriched_pool.append(updated)
                pool_enriched = True
                pool_changes.append(
                    {
                        "champion": _champion_value(updated),
                        "source": src,
                        "games": updated["games"],
                        "wins": updated["wins"],
                        "recentGames": updated["recent_games"],
                        "recentWins": updated["recent_wins"],
                        "daysSincePlayed": updated["days_since_played"],
                        "adjustedStrength": updated["adjustedStrength"],
                        "adjustedDeltaPp": updated["adjustedDeltaPp"],
                        "ci90": updated["ci90"],
                        "confidenceTier": updated["confidenceTier"],
                        "personalMasteryLogit": updated["personalMasteryLogit"],
                        "reason": row["reason"],
                    }
                )

        enriched["pool"] = enriched_pool

        # Draft board context: revealed enemies, allies, and unavailable bans/picks.
        own_side = str(data.get("side") or data.get("userSide") or "blue").lower()
        picks = list(data.get("picks") or [])
        if not picks and ("blue" in data or "red" in data):
            for side_name in ("blue", "red"):
                for slot in data.get(side_name) or ():
                    if (
                        isinstance(slot, Mapping)
                        and slot.get("championId") is not None
                        and not slot.get("hover")
                    ):
                        picks.append(
                            {
                                "champion": slot["championId"],
                                "side": side_name,
                                "role": slot.get("roleOverride"),
                            }
                        )
        bans = data.get("bans") or []
        unavailable = {
            _canonical_champion(_champion_value(x))
            for x in list(picks) + list(bans)
            if x is not None and _champion_value(x) is not None
        }
        recommended_bans = [
            b
            for b in prof["banRecommendations"]
            if _canonical_champion(b["champion"]) not in unavailable
        ][:5]

        revealed_enemies: list[Any] = []
        revealed_allies: list[Any] = []
        for p in picks:
            if not isinstance(p, Mapping):
                continue
            p_champ = _champion_value(p)
            if p_champ is None:
                continue
            p_side = str(p.get("side", "")).lower()
            if p_side and p_side != own_side:
                revealed_enemies.append(p_champ)
            elif p_side == own_side:
                revealed_allies.append(p_champ)

        for enemy in revealed_enemies:
            ek = _canonical_champion(enemy)
            if ek in matchup_by_key:
                matchup_evidence.append(
                    {
                        "enemy": enemy,
                        **matchup_by_key[ek],
                    }
                )

        if revealed_enemies:
            enemy_tags = set(
                _classify_enemy_comp({"raw": {}, "enemyTeam": revealed_enemies})
            )
            for weakness in prof["enemyCompositionWeaknesses"]:
                if (
                    weakness["archetype"] in enemy_tags
                    and weakness["adjustedStrength"] < 0.5
                ):
                    enemy_comp_alerts.append(weakness)

        ally_keys = {_canonical_champion(a) for a in revealed_allies}
        for combo in prof["duoCombinations"]:
            if (
                _canonical_champion(combo["ally"]) in ally_keys
                and _canonical_champion(combo["champion"]) in pool_champ_keys
            ):
                duo_evidence.append(combo)

        relevant_patch_alerts = [
            a
            for a in prof["patchAlerts"]
            if (
                not req_patch
                or a.get("patch") == req_patch
                or a.get("kind") == "uncommon_build"
            )
            and (
                a.get("inPool")
                or _canonical_champion(a.get("target")) in pool_champ_keys
            )
        ]
        mistake_alerts = [
            m
            for m in prof["recurringMistakes"]
            if not pool_champ_keys
            or any(
                _canonical_champion(c) in pool_champ_keys
                for c in m.get("champions", [])
            )
        ]

    elif is_build:
        target_champ = _champion_value(data)
        target_ck = _canonical_champion(target_champ)
        champ_obs = [m for m in prepared if m["championKey"] == target_ck]
        if req_role and any(m["role"] == req_role for m in champ_obs):
            champ_role_obs = [m for m in champ_obs if m["role"] == req_role]
        else:
            champ_role_obs = champ_obs
        pinned = (
            data.get("pinnedChoices")
            if isinstance(data.get("pinnedChoices"), Mapping)
            else {}
        )
        build_history = _summarize_build_history(champ_role_obs, target_champ, pinned)

        stats, src = _stats_for(target_ck)
        if stats is not None:
            pool_changes.append(
                {
                    "champion": target_champ,
                    "source": src,
                    "games": stats["games"],
                    "wins": stats["wins"],
                    "recentGames": stats.get("recentGames", 0),
                    "recentWins": stats.get("recentWins", 0),
                    "daysSincePlayed": stats.get("daysSincePlayed", 0.0),
                    "adjustedStrength": stats["adjustedStrength"],
                    "adjustedDeltaPp": stats["adjustedDeltaPp"],
                    "ci90": stats["ci90"],
                    "confidenceTier": stats["confidenceTier"],
                    "reason": f"Personal {target_champ} record ({stats['wins']}W-{stats['games'] - stats['wins']}L).",
                }
            )

        lane_opp = data.get("laneOpponent")
        enemy_team = list(data.get("enemyTeam") or ())
        check_enemies = []
        if lane_opp is not None:
            check_enemies.append(lane_opp)
        for enemy in enemy_team:
            if enemy is not None and _canonical_champion(enemy) not in {
                _canonical_champion(x) for x in check_enemies
            }:
                check_enemies.append(enemy)
        for enemy in check_enemies:
            ek = _canonical_champion(enemy)
            specific = [m for m in champ_obs if m["laneOpponentKey"] == ek]
            if specific:
                est = _strip_private(
                    _eb_shrink_group(specific, prior_games=MATCHUP_PRIOR_GAMES)
                )
                matchup_evidence.append(
                    {
                        "champion": target_champ,
                        "enemy": enemy,
                        "scope": "champion_vs_enemy",
                        **est,
                    }
                )
            elif ek in matchup_by_key:
                matchup_evidence.append(
                    {
                        "champion": target_champ,
                        "enemy": enemy,
                        "scope": "overall_vs_enemy",
                        **matchup_by_key[ek],
                    }
                )

        if enemy_team:
            enemy_tags = set(_classify_enemy_comp({"raw": {}, "enemyTeam": enemy_team}))
            for weakness in prof["enemyCompositionWeaknesses"]:
                if (
                    weakness["archetype"] in enemy_tags
                    and weakness["adjustedStrength"] < 0.5
                ):
                    enemy_comp_alerts.append(weakness)

        relevant_patch_alerts = [
            a
            for a in prof["patchAlerts"]
            if (
                _canonical_champion(a.get("target")) == target_ck
                or _canonical_champion(a.get("champion")) == target_ck
                or a.get("kind") in ("item_shift", "rune_shift")
            )
            and (
                not req_patch
                or a.get("patch") == req_patch
                or a.get("kind") == "uncommon_build"
            )
        ]
        mistake_alerts = [
            m
            for m in prof["recurringMistakes"]
            if any(_canonical_champion(c) == target_ck for c in m.get("champions", []))
        ]
        for m_alert in mistake_alerts:
            if (
                "death" in m_alert["pattern"].casefold()
                and m_alert["status"] != "improving"
            ):
                build_guidance.append(
                    {
                        "kind": "survivability_caution",
                        "pattern": m_alert["pattern"],
                        "games": m_alert["games"],
                        "status": m_alert["status"],
                        "note": (
                            f"Recurring '{m_alert['pattern']}' ({m_alert['games']} games) on {target_champ}; "
                            "favor defensive boots or survivability components when unpinned."
                        ),
                    }
                )
        if build_history["uncommonBuilds"]:
            for ub in build_history["uncommonBuilds"]:
                build_guidance.append(
                    {
                        "kind": "uncommon_personal_build",
                        "item": ub["item"],
                        "games": ub["games"],
                        "adjustedDeltaPp": ub["adjustedDeltaPp"],
                        "note": (
                            f"Personal uncommon choice item {ub['item']} has {ub['adjustedDeltaPp']:+.1f} pp "
                            f"opponent-adjusted performance over {ub['games']} games."
                        ),
                    }
                )

    else:
        relevant_patch_alerts = prof["patchAlerts"]
        mistake_alerts = prof["recurringMistakes"]

    pool_games_total = (
        sum(
            int(e.get("games", 0))
            for e in enriched.get("pool", [])
            if isinstance(e, Mapping)
        )
        if is_draft
        else len(prepared)
    )
    sparse = len(prepared) < SPARSE_HISTORY_MIN_GAMES or (
        is_draft and pool_games_total < SPARSE_HISTORY_MIN_GAMES
    )
    overall_tier = (
        "strong"
        if len(prepared) >= 20
        else ("lean" if len(prepared) >= 8 else "descriptive")
    )

    caveats = list(prof["evidence"]["caveats"])
    if req_role and not has_role_tags:
        caveats.append(
            "Personal matches lacked role tags; all-role champion history was used."
        )
    if is_build and build_history and build_history["respectedPins"]:
        caveats.append(
            f"Explicit pinned choices preserved unchanged: {', '.join(build_history['respectedPins'])}."
        )

    personalization_block: dict[str, Any] = {
        "applied": True,
        "kind": kind,
        "modelVersion": MODEL_VERSION,
        "asOfMs": int(cutoff_ms) if cutoff_ms is not None else None,
        "excludedFutureMatches": excluded_future,
        "matchCount": len(prepared),
        "roleMatchCount": len(role_matches),
        "sparseHistory": sparse,
        "confidenceTier": overall_tier,
        "poolEnriched": pool_enriched,
        "poolChanges": pool_changes,
        "recommendedPoolBans": recommended_bans,
        "matchupEvidence": matchup_evidence,
        "enemyCompAlerts": enemy_comp_alerts,
        "duoEvidence": duo_evidence,
        "patchAlerts": relevant_patch_alerts,
        "mistakeAlerts": mistake_alerts,
        "sessionState": session_state,
        "evidence": {
            "games": len(prepared),
            "comparableGames": prof["evidence"]["opponentAdjustedMatches"],
            "opponentCoverage": prof["evidence"]["opponentCoverage"],
            "distinctChampions": prof["evidence"]["distinctChampions"],
            "patches": prof["evidence"]["patches"],
            "caveats": list(dict.fromkeys(caveats)),
        },
    }
    if is_build:
        personalization_block["buildHistory"] = build_history
        personalization_block["buildGuidance"] = build_guidance

    enriched["personalization"] = personalization_block
    return enriched
