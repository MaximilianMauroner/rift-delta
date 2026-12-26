"""Compare skill orders among similar games from the moment they split.

    python -m rift_ml.choices.skills --lake lake --ddragon ddragon/16.23.1 --output out

Three decisions per champion and role, plus Kha'Zix's evolutions:

* start: the first three points. Only facts known before the game are adjusted for.
* first: which basic skill reaches rank 3 first. Adjusts for the game before the fourth point.
* second: which other basic skill reaches rank 3 next. Adjusts for the game before the first point
  that raises either of them again.

Rank 3 stands for the max order because nearly every game gets that far. Waiting for rank 5 would
drop short games, and which games are short depends on who is winning.

The rules for showing a difference are fixed in tools/champions/README.md. Training needs Colab.
"""

import argparse
import json
import os
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from hashlib import blake2b, file_digest
from itertools import product
from math import log
from pathlib import Path

import numpy as np
import orjson
from rift_ml.choices.estimator import estimate
from scipy.linalg import cho_factor, cho_solve
from scipy.special import expit
from scipy.stats import norm

# The same boundary as rift_ml.lake.soloq.eligible. The lake may hold later games, so it is applied again.
MAX_CREATION_MS = 1797070329045
REGIONAL_DAY_MS = 1797033600000
# The lake has no start time. A regional game created just before the sealed day may start in it.
START_MARGIN_MS = 30 * 60_000

APHELIOS, ZERI, UDYR, KHAZIX = 523, 221, 77, 121
ULTIMATE = 4
OTHER_ORDER = 9
KINDS = ("start", "first", "second", "evolve")
ROLES = ("TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY")

MIN_ARM = 200
MIN_SHARE = 0.05
MIN_EFFECTIVE = 150
MAX_IMBALANCE = 0.10
MIN_OVERLAP = 0.35
MIN_AGREEMENT = 0.80
MAX_ENDED_GAP = 0.03
EVEN = 0.03
FDR = 0.05


def usable(match_id, region, patch, creation_ms):
    if match_id.startswith("EUW1_") and patch == "16.24":
        return False
    if creation_ms > MAX_CREATION_MS:
        return False
    return region == "EUW1" or creation_ms < REGIONAL_DAY_MS - START_MARGIN_MS


def spent(champion, points, first_level_up):
    """Points as (slot, time) without free ranks. Matches spentPoints in tools/champions/skill-orders.ts."""
    if champion == APHELIOS:
        return [p for p in points if p[0] != ULTIMATE]
    if champion == ZERI and points and first_level_up is not None and points[0][1] >= first_level_up:
        return [(1, 0), *points]
    return points


def max_order(slots):
    ranks, order = Counter(), []
    for slot in slots:
        ranks[slot] += 1
        if ranks[slot] == 5:
            order.append(slot)
    return order


def finished_choice(kind, given, order):
    """The skill a finished max order shows for this decision, 0 when the game was too short to tell,
    or OTHER_ORDER when it started with a different skill than `given`."""
    if kind == "first":
        return order[0] if order else 0
    if kind != "second" or len(order) < 2:
        return 0
    return order[1] if order[0] == given[0] else OTHER_ORDER


def decisions(champion, points, evolutions=()):
    """Yield (kind, given, choice, time, leaning). `choice` is None when the game ended first."""
    slots = [slot for slot, _ in points]
    if len(slots) >= 3:
        yield "start", (), tuple(slots[:3]), 0, None
    if len(slots) >= 4:
        basics = (1, 2, 3, 4) if champion == UDYR else (1, 2, 3)
        ranks, first, at = Counter(), None, None
        fork = leaning = second = None
        for i, slot in enumerate(slots):
            if slot not in basics:
                continue
            ranks[slot] += 1
            if first is None:
                if ranks[slot] == 3:
                    first, at = slot, i
                continue
            if slot == first:
                continue
            if fork is None and ranks[slot] >= 2:
                fork, leaning = i, slot
            if ranks[slot] == 3:
                second = slot
                break
        early = next((s for s in slots[3:] if s in basics), None)
        yield "first", (), first, points[3][1], early
        if at is not None and fork is not None:
            yield "second", (first,), second, points[fork][1], leaning
    seen = []
    for slot, time in evolutions:
        if slot in seen or len(seen) == 3:
            continue
        yield "evolve", tuple(seen), slot, time, slot
        seen.append(slot)


# Extraction --------------------------------------------------------------------------------------

NUMERIC_PRE = (
    "log_games", "win_rate", "log_champion_games", "champion_win_rate", "skill", "skill_var", "recent_win_rate",
    "session_games", "rank", "rank_known", "team_skill_gap", "team_rank_gap", "opponent_skill",
    "opponent_log_champion_games", "blue", "day",
    "opponent_range", "opponent_attack", "opponent_magic", "opponent_defense",
    "enemy_ranged", "enemy_attack", "enemy_magic", "enemy_defense", "ally_magic",
)
NUMERIC_STATE = (
    "time", "gold", "gold_gap", "xp_gap", "level", "level_gap", "cs_gap", "kills", "deaths", "assists",
    "team_gold_gap", "team_xp_gap", "team_kill_gap", "ability_power", "attack_damage", "haste", "health",
    "opponent_health", "points", "started_q", "started_w", "started_e",
)
CATEGORIES = ("champion", "role", "opponent", "region", "patch", "keystone")

_G = {}


def _start_worker(lake, profiles):
    import pyarrow.parquet as pq

    _G["files"] = {n: pq.ParquetFile(Path(lake) / f"{n}.parquet") for n in ("matches", "history", "frames", "events")}
    _G["profiles"] = profiles


def _wide(table, name):
    return table[name].combine_chunks().flatten().to_numpy(zero_copy_only=False).reshape(-1, 10)


def _smooth(wins, games, k):
    return (wins + k / 2) / (games + k)


def _timeline_groups(lake, groups):
    """Index just the ID columns once, before distributing match groups to workers."""
    import pyarrow.parquet as pq

    matches = pq.ParquetFile(lake / "matches.parquet")
    owner = {mid: g for g in groups for mid in matches.read_row_group(g, columns=["match_id"])["match_id"].to_pylist()}
    tasks = {g: (g, [], []) for g in groups}
    for slot, name in enumerate(("frames", "events"), 1):
        source = pq.ParquetFile(lake / f"{name}.parquet", read_dictionary=["match_id"])
        for i in range(source.num_row_groups):
            ids = source.read_row_group(i, columns=["match_id"])["match_id"].unique().to_pylist()
            for group in {owner[mid] for mid in ids if mid in owner}:
                tasks[group][slot].append(i)
    return tasks.values()


def _skill_events(groups):
    import pyarrow as pa
    import pyarrow.compute as pc

    columns = ["match_id", "event_type", "participant_id", "timestamp_ms", "raw_json"]
    t = _G["files"]["events"].read_row_groups(groups, columns=columns)
    t = t.filter(pc.is_in(t["event_type"], value_set=pa.array(["SKILL_LEVEL_UP", "LEVEL_UP"])))
    points, evolved, level_up = defaultdict(list), defaultdict(list), {}
    for mid, kind, pid, at, raw in zip(*(t[c].to_pylist() for c in columns)):
        key = mid, pid
        if kind == "LEVEL_UP":
            level_up[key] = min(at, level_up.get(key, at))
            continue
        event = orjson.loads(raw)
        slot = event.get("skillSlot")
        if slot in (1, 2, 3, 4):
            (evolved if event.get("levelUpType") == "EVOLVE" else points)[key].append((slot, at))
    for rows in (points, evolved):
        for values in rows.values():
            values.sort(key=lambda p: p[1])
    return points, evolved, level_up


def _pregame(match, history, i, profiles):
    """One row of NUMERIC_PRE for participant index i (0-4 blue, 5-9 red)."""
    team = range(5) if i < 5 else range(5, 10)
    enemy = range(5, 10) if i < 5 else range(5)
    role = match["roles"][i]
    o = next((j for j in enemy if match["roles"][j] == role), None)
    h, champions = history[i], match["champions"]
    ranks = [r["pregame_rank_mmr"] if r["pregame_rank_observed"] else None for r in history]

    def rank(js):
        known = [ranks[j] for j in js if ranks[j] is not None]
        return sum(known) / len(known) if known else np.nan

    def profile(j):
        return profiles.get(champions[j], (np.nan,) * 4)

    foes, friends = np.array([profile(j) for j in enemy]), np.array([profile(j) for j in team])
    op = history[o] if o is not None else None
    return [
        log(1 + h["games"]), _smooth(h["wins"], h["games"], 10), log(1 + h["champ_games"]),
        _smooth(h["champ_wins"], h["champ_games"], 4), h["skill"], h["skill_var"],
        _smooth(h["recent_wins"], h["recent_games"], 6), h["session_games"],
        ranks[i] if ranks[i] is not None else np.nan, float(ranks[i] is not None),
        np.mean([history[j]["skill"] for j in team]) - np.mean([history[j]["skill"] for j in enemy]),
        rank(team) - rank(enemy), op["skill"] if op else np.nan, log(1 + op["champ_games"]) if op else np.nan,
        float(i < 5), (match["creation_ms"] - 1794000000000) / 86_400_000,
        *(profile(o) if o is not None else (np.nan,) * 4),
        float((foes[:, 0] > 300).sum()), *foes[:, 1:].mean(axis=0), friends[:, 2].mean(),
    ], (champions[o] if o is not None else 0)


def extract(task):
    """Decision rows of one row group: numeric features, categories, labels and keys."""
    group, frame_groups, event_groups = task
    if not event_groups:
        return None
    files, profiles = _G["files"], _G["profiles"]
    matches = [m for m in files["matches"].read_row_group(group).to_pylist()
               if usable(m["match_id"], m["region"], m["patch"], m["creation_ms"])]
    if not matches:
        return None
    history = defaultdict(dict)
    for row in files["history"].read_row_group(group).to_pylist():
        history[row["match_id"]][row["player_slot"]] = row
    frames = files["frames"].read_row_groups(frame_groups, columns=[
        "match_id", "timestamp_ms", "total_gold", "xp", "level", "cs", "kills", "deaths", "assists", "champion_stats"])
    frame_rows = defaultdict(list)
    for i, mid in enumerate(frames["match_id"].to_pylist()):
        frame_rows[mid].append(i)
    times = frames["timestamp_ms"].to_numpy()
    f = {c: _wide(frames, c).astype(float) for c in ("total_gold", "xp", "level", "cs", "kills", "deaths", "assists")}
    stats = frames["champion_stats"].combine_chunks().flatten()
    s = {c: stats.field(c).to_numpy(zero_copy_only=False).astype(float).reshape(-1, 10)
         for c in ("abilityPower", "attackDamage", "abilityHaste", "healthMax")}
    points, evolved, level_up = _skill_events(event_groups)
    out = defaultdict(list)
    for m in matches:
        mid = m["match_id"]
        if m["player_ids"] != list(range(1, 11)) or len(history[mid]) != 10:
            continue
        rows = sorted(frame_rows[mid], key=lambda i: times[i])
        at = times[rows]
        for i in range(10):
            champion, role = m["champions"][i], m["roles"][i]
            mine = spent(champion, points.get((mid, i + 1), []), level_up.get((mid, i + 1)))
            found = list(decisions(champion, mine, evolved.get((mid, i + 1), ()) if champion == KHAZIX else ()))
            if not found:
                continue
            pre, opponent = _pregame(m, [history[mid][j] for j in range(10)], i, profiles)
            o = next((j for j in (range(5, 10) if i < 5 else range(5)) if m["roles"][j] == role), i)
            sign = 1 if i < 5 else -1
            final = max_order([slot for slot, _ in mine])
            for kind, given, choice, time, leaning in found:
                state = [np.nan] * len(NUMERIC_STATE)
                if kind != "start":
                    k = np.searchsorted(at, time, side="left") - 1  # strictly before the decision
                    if k < 0:
                        continue
                    r = rows[k]

                    def gap(name, r=r, sign=sign):
                        return sign * (f[name][r, :5].sum() - f[name][r, 5:].sum())

                    state = [
                        time / 60000, f["total_gold"][r, i], f["total_gold"][r, i] - f["total_gold"][r, o],
                        f["xp"][r, i] - f["xp"][r, o], f["level"][r, i], f["level"][r, i] - f["level"][r, o],
                        f["cs"][r, i] - f["cs"][r, o], f["kills"][r, i], f["deaths"][r, i], f["assists"][r, i],
                        gap("total_gold"), gap("xp"), gap("kills"),
                        s["abilityPower"][r, i], s["attackDamage"][r, i], s["abilityHaste"][r, i],
                        s["healthMax"][r, i], s["healthMax"][r, o],
                        float(sum(t < time for _, t in mine)), *(float(mine[0][0] == q) for q in (1, 2, 3)),
                    ]
                out["x"].append(pre + state)
                out["cat"].append([champion, ROLES.index(role), opponent, _code(m["region"]), int(m["patch"].split(".")[1]),
                                   (m["runes"][i] or [0])[0]])
                out["kind"].append(KINDS.index(kind))
                out["given"].append(_pack(given))
                out["choice"].append(_pack(choice if isinstance(choice, tuple) else (choice,) if choice else ()))
                out["leaning"].append(leaning or 0)
                out["finished"].append(finished_choice(kind, given, final))
                out["win"].append(m["blue_win"] == (i < 5))
                out["match"].append(_digest(mid))
                out["player"].append(_digest(m["puuids"][i]))
    if not out:
        return None
    return {
        "x": np.array(out["x"], np.float32), "cat": np.array(out["cat"], np.int32),
        **{k: np.array(out[k], np.uint64 if k in ("match", "player") else np.int32)
           for k in ("kind", "given", "choice", "leaning", "finished", "win", "match", "player")},
    }


def _code(region):
    return ("EUW1", "KR", "NA1", "SG2").index(region) if region in ("EUW1", "KR", "NA1", "SG2") else 4


def _digest(text):
    return int.from_bytes(blake2b(text.encode(), digest_size=8).digest(), "little")


def _pack(slots):
    """Slots as decimal digits, so (1, 2, 3) is 123 and () is 0."""
    return int("".join(map(str, slots)) or 0)


def _unpack(value):
    return [int(c) for c in str(value)] if value else []


# Champion data -----------------------------------------------------------------------------------


def champion_profiles(raw):
    return {int(c["key"]): (float(c["stats"]["attackrange"]), float(c["info"]["attack"]), float(c["info"]["magic"]),
                            float(c["info"]["defense"])) for c in raw["data"].values()}


def spell_features(raw):
    """What another rank buys, per ability: comparable across champions."""
    def one(spell):
        cooldown, cost, reach = (np.array(spell[k][:5], float) for k in ("cooldown", "cost", "range"))
        labels = " ".join(spell.get("leveltip", {}).get("label", [])).lower()
        return [
            1 - cooldown[-1] / cooldown[0] if cooldown[0] else 0.0, log(max(cooldown[0], 0.5)) / 3,
            (cost[-1] - cost[0]) / 50, float(reach[-1] > reach[0]), float("damage" in labels),
            float("ratio" in labels or "%" in labels), float("heal" in labels or "shield" in labels),
            float("slow" in labels or "stun" in labels or "duration" in labels),
            float("attack speed" in labels or "movement" in labels),
        ]
    return {int(c["key"]): [one(s) for s in c["spells"]] for c in raw["data"].values()}


# Expected result without the choice --------------------------------------------------------------


def prognosis(x, cat, win, match, *, folds=5, seed=0):
    """Out-of-fold log odds of winning from everything except the choice itself."""
    import lightgbm as lgb

    keys, inverse = np.unique(match, return_inverse=True)
    fold = (np.random.default_rng(seed).permutation(len(keys)) % folds)[inverse]
    z = np.empty(len(win))
    data = np.column_stack([x, cat])
    names = [*NUMERIC_PRE, *NUMERIC_STATE][: x.shape[1]] + list(CATEGORIES)
    params = {"objective": "binary", "learning_rate": 0.05, "num_leaves": 63, "min_data_in_leaf": 400, "feature_fraction": 0.7,
                  "bagging_fraction": 0.8, "bagging_freq": 1, "lambda_l2": 20, "cat_smooth": 200, "cat_l2": 50, "verbose": -1, "seed": seed}
    for f in range(folds):
        train = lgb.Dataset(data[fold != f], win[fold != f], feature_name=names, categorical_feature=list(CATEGORIES))
        z[fold == f] = lgb.train(params, train, 250).predict(data[fold == f], raw_score=True)
    return z


# One comparison ----------------------------------------------------------------------------------


def covariates(x, cat):
    """Cell design: numeric columns with gaps filled, then region, patch, keystone and opponent class."""
    x = x.astype(float)
    missing = ~np.isfinite(x)
    middle = np.zeros(x.shape[1])
    for j in np.flatnonzero(~missing.all(axis=0)):
        middle[j] = np.median(x[~missing[:, j], j])
    x = np.where(missing, middle, x)
    extra = [cat[:, 3] == r for r in range(1, 5)] + [cat[:, 4] == 24, cat[:, 4] <= 22]
    extra += [cat[:, 5] == k for k, _ in Counter(cat[:, 5].tolist()).most_common(4)[1:]]
    x = np.column_stack([x, *extra]).astype(float)
    return x[:, x.std(axis=0) > 1e-8]


def compare(rows, a, seed=0, win=None, treatment=None):
    t = (rows["choice"] == a) if treatment is None else treatment
    y = rows["win"] if win is None else win
    x = np.column_stack([rows["design"], rows["z"]])
    return estimate(x, t.astype(float), y.astype(float), rows["match"], rows["player"], rows["z"], seed=seed)


def _take(rows, keep):
    return {k: v[keep] for k, v in rows.items()}


def _contrast(task):
    """Every number for one comparison. Failures are reported, not hidden."""
    index, a, b, permutations = task
    d = _G["data"]
    out = {"a": _unpack(a), "b": _unpack(b)}
    rows = {k: d[k][index] for k in ("choice", "win", "match", "player", "z", "finished", "leaning")}
    region = d["cat"][index, 3]
    rows["design"] = covariates(d["x"][index][:, : d["width"]], d["cat"][index])
    t = rows["choice"] == a
    out["games"], out["than_games"] = int(t.sum()), int((~t).sum())
    out["players"] = [len(np.unique(rows["player"][t])), len(np.unique(rows["player"][~t]))]
    out["raw"] = float(rows["win"][t].mean() - rows["win"][~t].mean())
    try:
        e = compare(rows, a)
    except (ValueError, np.linalg.LinAlgError) as error:
        return out | {"error": str(error)}
    out |= {k: float(getattr(e, k)) for k in ("delta", "se", "n", "share", "overlap", "imbalance")}
    finished = rows["finished"] > 0
    out["agreement"] = [float((rows["finished"][finished & arm] == (a if arm is t else b)).mean()) if (finished & arm).any() else None
                        for arm in (t, ~t)]

    def part(keep):
        try:
            p = compare(_take(rows, keep), a)
            return [float(p.delta), float(p.se)]
        except (ValueError, np.linalg.LinAlgError):
            return None

    half = (rows["player"] >> np.uint64(7)) & np.uint64(1)
    out["halves"] = [part(half == 0), part(half == 1)]
    out["euw"], out["elsewhere"] = part(region == 0), part(region != 0)

    rng = np.random.default_rng(int(index[0]) + 1)
    out["shuffled"] = []
    for _ in range(permutations):
        p = compare(rows, a, treatment=rng.permutation(t))
        out["shuffled"].append(float(p.delta / p.se))
    # Invented results with a known effect, but the real players' real choices.
    out["simulated"] = []
    for shift in (0.0, 0.12):
        z = rows["z"] + shift * t
        s = compare(rows, a, win=rng.random(len(z)) < expit(z))
        h = s.propensity * (1 - s.propensity)
        truth = float(h @ (expit(rows["z"] + shift) - expit(rows["z"])) / h.sum())
        out["simulated"].append([truth, float(s.delta), float(s.se)])
    return out


# Pooling -----------------------------------------------------------------------------------------


SPREADS = (0.0005, 0.003, 0.006, 0.01, 0.016, 0.025, 0.04)
SCALE = 0.02


def pool(rows, kits, similar=True):
    """Shrink each difference towards the usual gap between a most played and a less played order,
    and towards the same or similar skills. Averages over how far true differences may spread
    instead of picking one value, so thin data keeps wide ranges. Returns means, SDs and spreads."""
    d, se = np.array([r["delta"] for r in rows]), np.array([r["se"] for r in rows])
    same, kit = _similarity(rows, kits)
    ones, noise = np.ones(len(d)), np.diag(se**2)
    fits = []
    for shared, own, alike in product(SPREADS, SPREADS, SPREADS if similar else (0.0,)):
        k = own**2 * np.eye(len(d)) + shared**2 * same + alike**2 * kit + SCALE**2  # the last term is the common gap
        c = cho_factor(k + noise, lower=True)
        solved = cho_solve(c, k)
        # Half-normal spreads with SD 2 points. The grid is even on the log scale, hence the log terms.
        prior = sum(log(v) - v**2 / (2 * SCALE**2) for v in (shared, own, alike) if v)
        weight = prior - np.log(np.diag(c[0])).sum() - 0.5 * d @ cho_solve(c, d)
        common = SCALE**2 * ones @ cho_solve(c, d)
        fits.append((weight, solved.T @ d, np.diag(k) - np.einsum("ij,ij->j", k, solved), (common, shared, own, alike)))
    w = np.array([f[0] for f in fits])
    w = np.exp(w - w.max())
    w /= w.sum()
    means, variances, spreads = (np.array([f[i] for f in fits]) for i in (1, 2, 3))
    mean = w @ means
    sd = np.sqrt(w @ variances + w @ (means - mean) ** 2)
    return mean, sd, dict(zip(("usual_gap", "champion", "own", "similar"), map(float, w @ spreads)))


def _similarity(rows, kits):
    n = len(rows)
    same, features = np.zeros((n, n)), np.zeros((n, 9))
    for i, r in enumerate(rows):
        if len(r["a"]) == len(r["b"]) == 1 and r["champion"] in kits:
            k = kits[r["champion"]]
            features[i] = np.array(k[r["a"][0] - 1]) - np.array(k[r["b"][0] - 1])
        for j, q in enumerate(rows):
            if r["champion"] == q["champion"]:
                same[i, j] = 1 if (r["a"], r["b"]) == (q["a"], q["b"]) else -1 if (r["a"], r["b"]) == (q["b"], q["a"]) else 0
    scale = features.std(axis=0)
    features = features / np.where(scale > 1e-8, scale, 1)
    return same, features @ features.T / features.shape[1]


def similarity_gain(rows, kits, seed=0):
    """Held-out log score of adding similar champions, per comparison. Whole champions are hidden."""
    champions = np.array([r["champion"] for r in rows])
    fold = {c: i % 10 for i, c in enumerate(np.random.default_rng(seed).permutation(np.unique(champions)))}
    fold = np.array([fold[c] for c in champions])
    score = np.zeros((2, len(rows)))
    for f in range(10):
        hidden = fold == f
        if not hidden.any():
            continue
        # A hidden row stays in the matrix with no information of its own.
        masked = [r | {"se": 1e3} if h else r for r, h in zip(rows, hidden)]
        for m, similar in enumerate((False, True)):
            mean, sd, _ = pool(masked, kits, similar)
            for i in np.flatnonzero(hidden):
                score[m, i] = norm.logpdf(rows[i]["delta"], mean[i], np.hypot(sd[i], rows[i]["se"]))
    gain = score[1] - score[0]
    by_champion = np.array([gain[champions == c].sum() for c in np.unique(champions)])
    return float(by_champion.sum()), float(by_champion.std(ddof=1) * np.sqrt(len(by_champion)))


# Rules -------------------------------------------------------------------------------------------


def discoveries(z, q=FDR):
    """Benjamini-Hochberg over every comparison tried."""
    p = 2 * norm.sf(np.abs(z))
    order = np.argsort(p)
    passed = np.flatnonzero(p[order] <= q * np.arange(1, len(p) + 1) / len(p))
    keep = np.zeros(len(p), bool)
    if len(passed):
        keep[order[: passed[-1] + 1]] = True
    return keep


def supported(r):
    return (r["n"] >= MIN_EFFECTIVE and r["imbalance"] <= MAX_IMBALANCE and r["overlap"] >= MIN_OVERLAP
            and abs(r["ended"][0] - r["ended"][1]) <= MAX_ENDED_GAP and all(v is None or v >= MIN_AGREEMENT for v in r["agreement"]))


def judge(rows):
    """Apply the fixed rules. Every row must already hold `mean` and `sd` from `pool`."""
    found = discoveries(np.array([r["delta"] / r["se"] for r in rows]))
    width = norm.ppf(1 - FDR * max(1, found.sum()) / len(rows) / 2)
    for r, passed in zip(rows, found):
        r["low"], r["high"] = r["mean"] - width * r["sd"], r["mean"] + width * r["sd"]
        halves = r["halves"]
        repeats = None not in halves and all(np.sign(h[0]) == np.sign(r["delta"]) for h in halves)
        clear = passed and repeats and r["low"] * r["high"] > 0 and np.sign(r["mean"]) == np.sign(r["delta"])
        even = abs(r["delta"]) + norm.ppf(0.95) * r["se"] <= EVEN
        r["discovered"], r["repeats"] = bool(passed), bool(repeats)
        r["verdict"] = "unsupported" if not supported(r) else "clear" if clear else "even" if even else "unclear"
    return rows


# Driver ------------------------------------------------------------------------------------------


def _tasks(d, permutations):
    """Most played choice against each alternative with enough games, per champion, role and earlier choice."""
    tasks, meta = [], []
    # Games that ended after the split but before rank 3, by the skill the player had begun to raise.
    ended, begun = Counter(), Counter()
    for key in zip(d["cat"][:, 0].tolist(), d["cat"][:, 1].tolist(), d["given"].tolist(), d["leaning"].tolist(), d["choice"].tolist()):
        begun[key[:4]] += 1
        ended[key[:4]] += key[4] == 0
    known = np.flatnonzero(d["choice"] > 0)
    keys = np.column_stack([d["kind"][known], d["cat"][known, 0], d["cat"][known, 1], d["given"][known]])
    cells, inverse = np.unique(keys, axis=0, return_inverse=True)
    order = np.argsort(inverse.ravel(), kind="stable")
    for cell, rows in zip(cells, np.split(known[order], np.cumsum(np.bincount(inverse.ravel()))[:-1])):
        counts = Counter(d["choice"][rows].tolist()).most_common(4)
        usual = counts[0][0]
        for other, games in counts[1:]:
            if games < MIN_ARM or games < MIN_SHARE * len(rows):
                continue
            index = rows[np.isin(d["choice"][rows], (usual, other))]
            tasks.append((index, usual, other, permutations))
            meta.append({"kind": KINDS[cell[0]], "champion": int(cell[1]), "role": ROLES[cell[2]], "given": _unpack(int(cell[3])),
                         "cell_games": len(rows),
                         "ended": [ended[key] / begun[key] if begun[key] else 0.0 for key in
                                   ((int(cell[1]), int(cell[2]), int(cell[3]), skill) for skill in (usual, other))]})
    return tasks, meta


def save_rows(lake, ddragon, output, workers, groups):
    import pyarrow.parquet as pq

    raw = json.loads((ddragon / "championFull.json").read_text())
    groups = range(groups or pq.ParquetFile(lake / "matches.parquet").metadata.num_row_groups)
    tasks = _timeline_groups(lake, groups)
    with ProcessPoolExecutor(workers, initializer=_start_worker, initargs=(str(lake), champion_profiles(raw))) as workers_:
        parts = [p for p in workers_.map(extract, tasks, chunksize=4) if p is not None]
    if not parts:
        raise ValueError("No skill decisions in selected match groups")
    d = {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}
    np.savez(output / "rows.npz", **d)
    return d


def run(lake, ddragon, output, workers, permutations, groups, reuse):
    output.mkdir(parents=True, exist_ok=True)
    kits = spell_features(json.loads((ddragon / "championFull.json").read_text()))
    if reuse and (output / "rows.npz").exists():
        d = dict(np.load(output / "rows.npz"))
    else:
        d = save_rows(lake, ddragon, output, workers, groups)
    first = d["kind"] == 0
    report = {"games": len(np.unique(d["match"][first])), "player_games": int(first.sum()),
              "rank_known": float(d["x"][first][:, NUMERIC_PRE.index("rank_known")].mean()),
              "regions": {str(k): int(v) for k, v in Counter(d["cat"][first, 3].tolist()).items()},
              "patches": {f"16.{k}": int(v) for k, v in Counter(d["cat"][first, 4].tolist()).items()}, "stages": {}}
    print(json.dumps(report), flush=True)
    everything = []
    for k, kind in enumerate(KINDS):
        keep = d["kind"] == k
        part = {n: v[keep] for n, v in d.items()}
        width = len(NUMERIC_PRE) + (0 if kind == "start" else len(NUMERIC_STATE))
        part["z"] = prognosis(part["x"][:, :width], part["cat"], part["win"], part["match"])
        part["width"] = width
        tasks, meta = _tasks(part, permutations)
        _G["data"] = part
        with ProcessPoolExecutor(workers) as pool_:  # forked, so the arrays are shared
            rows = [m | r for m, r in zip(meta, pool_.map(_contrast, tasks, chunksize=1))]
        good = [r for r in rows if "error" not in r and np.isfinite(r["se"]) and r["se"] > 0]
        y, p = part["win"], expit(part["z"])
        stage = {
            "rows": len(y), "log_loss": float(-np.mean(np.log(np.where(y == 1, p, 1 - p)))),
            "calibration": [[float(p[b].mean()), float(y[b].mean())] for b in np.array_split(np.argsort(p), 10)],
            "unresolved": float((part["choice"] == 0).mean()), "comparisons": len(rows), "failed": len(rows) - len(good),
        }
        if len(good) >= 10:
            gain, gain_se = similarity_gain(good, kits)
            # Start orders have no skill features, so there is nothing similar to borrow from.
            similar = gain > gain_se and _similarity(good, kits)[1].any()
            mean, sd, spread = pool(good, kits, similar)
            stage |= {"similar_gain": [gain, gain_se], "uses_similar": bool(similar), "spread": spread}
        else:
            mean, sd = np.array([r["delta"] for r in good]), np.array([r["se"] for r in good])
        for r, m, v in zip(good, mean, sd):
            r["mean"], r["sd"] = float(m), float(v)
        everything += good
        report["stages"][kind] = stage
        print(kind, json.dumps(stage), flush=True)
    judge(everything)
    report["checks"] = checks(everything)
    report["comparisons"] = everything
    (output / "report.json").write_text(json.dumps(report))
    (output / "skill-values.json").write_text(json.dumps(export(report), separators=(",", ":")))
    print(json.dumps(report["checks"], indent=1), flush=True)


def checks(rows):
    out = {"comparisons": len(rows), "supported": sum(map(supported, rows)), "verdicts": Counter(r["verdict"] for r in rows)}
    # An even chance of finding a 2-point gap in the typical comparison if it were the only find.
    strictest = norm.isf(FDR / len(rows) / 2)
    out["typical_range"] = float(1.96 * np.median([r["se"] for r in rows]))
    out["times_the_games_for_2_points"] = float((np.median([r["se"] for r in rows]) * strictest / 0.02) ** 2)
    draws = len(rows[0]["shuffled"])
    if draws:
        z = np.array([r["shuffled"] for r in rows])
        out["shuffled"] = {"z_sd": float(z.std()), "beyond_1.96": float((abs(z) > 1.96).mean()),
                           "false_finds_per_run": [int(discoveries(z[:, i]).sum()) for i in range(draws)]}
    for i, name in enumerate(("simulated_none", "simulated_3_points")):
        truth, d, se = np.array([r["simulated"][i] for r in rows]).T
        out[name] = {"covered_95": float((abs(d - truth) <= 1.96 * se).mean()), "bias": float((d - truth).mean()),
                     "finds": int(discoveries(d / se).sum())}

    def agree(pairs):
        both = np.array([[*a, *b] for a, b in pairs if a and b])
        if len(both) < 3:
            return {"pairs": len(both)}
        a, b, w = both[:, 0], both[:, 2], 1 / (both[:, 1] ** 2 + both[:, 3] ** 2)
        ca, cb = a - np.average(a, weights=w), b - np.average(b, weights=w)
        return {"pairs": len(both), "correlation": float((w * ca * cb).sum() / np.sqrt((w * ca**2).sum() * (w * cb**2).sum())),
                "gap_z_sd": float(((a - b) * np.sqrt(w)).std())}

    out["halves"] = agree([r["halves"] for r in rows])
    out["euw_vs_elsewhere"] = agree([(r["euw"], r["elsewhere"]) for r in rows])
    return out


def export(report):
    """What the page reads: no players, no diagnostics, numbers only where the rules allow one.
    The page rounds for display, so a range that barely leaves out zero stays valid here."""
    champions = {}
    for r in sorted(report["comparisons"], key=lambda r: (r["champion"], ROLES.index(r["role"]), KINDS.index(r["kind"]), r["given"], r["b"])):
        row = {"kind": r["kind"], "given": r["given"], "order": r["a"], "than": r["b"], "games": r["games"],
               "thanGames": r["than_games"], "verdict": r["verdict"]}
        if r["verdict"] == "clear":
            row |= {"points": round(100 * r["mean"], 4), "low": round(100 * r["low"], 4), "high": round(100 * r["high"], 4)}
        champions.setdefault(str(r["champion"]), {}).setdefault(r["role"], []).append(row)
    return {"version": 1, "queueId": 420, "games": report["games"], "patches": sorted(report["patches"]), "champions": champions}


if __name__ == "__main__":
    from rift_ml.compute import require_colab

    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--lake", type=Path, required=True)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=os.cpu_count())
    parser.add_argument("--permutations", type=int, default=10)
    parser.add_argument("--groups", type=int, help="read only the first row groups, when later games were not copied")
    parser.add_argument("--reuse", action="store_true", help="reuse rows.npz from an earlier run")
    args = parser.parse_args()
    require_colab()
    run(args.lake, args.ddragon, args.output, args.workers, args.permutations, args.groups, args.reuse)
    for name in ("report.json", "skill-values.json"):
        with open(args.output / name, "rb") as stream:
            print(name, file_digest(stream, "sha256").hexdigest())
