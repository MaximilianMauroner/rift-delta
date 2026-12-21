"""Fit downstream Coach heads using frozen representations and purged offsets."""

import json
from collections import Counter, defaultdict

import numpy as np
import pyarrow.parquet as pq

from . import entities
from .choices.estimator import estimate
from .choices.extract import extract
from .choices.serve import fit_choices
from .choices.validation import hidden_champion_ll, lead_balance, random_item_placebo
from .draft.model import fit, kit_matrix
from .lake.ddragon import load_kit_catalog, resolve_ddragon_patch_dir
from .ratings.impact import attribute
from .ratings.performance import COVARIATES, Ratings, features
from .ratings.review import load_match, observations
from .ratings.world import replay
from .world_model import Runtime


def choices(lake, ddragon, root, oof):
    embeddings = root / "c1_entities/embeddings.npz"
    rows, kits = extract(lake, ddragon, oof)
    print("C3 decisions", len(rows), flush=True)
    model = fit_choices(rows, kits, embeddings)
    model.export(root / "c3_choices")
    items = [r for r in rows if r.kind == "legendary" and r.slot == 1]
    actions = Counter(r.action for r in items).most_common(2)
    a, b = [v for v, _ in actions]
    pair = [r for r in items if r.action in (a, b)]
    args = (
        [r.controls() for r in pair],
        np.array([int(r.action == a) for r in pair]),
        [r.win for r in pair],
        [r.match for r in pair],
        [r.player for r in pair],
        np.array([r.z0 for r in pair]),
    )
    effect = estimate(*args)
    placebo = random_item_placebo(*args)
    counts = Counter(dict.fromkeys(("Strong", "Lean", "Transferred", "Toss-up", "Descriptive"), 0))
    for patch, role, champion in sorted({(r.patch, r.role, r.champion) for r in items}):
        decision = model.recommend(patch, champion, role, "legendary", 1)
        counts[decision["confidence"]] += 1
    return dict(
        hidden=hidden_champion_ll(items, kits, embeddings),
        itemPair=[a, b],
        placeboMean=float(placebo.mean()),
        leadGold=lead_balance([r.lead for r in pair], args[1], effect.propensity),
        coverage=dict(counts),
        directPairs={
            str(slot): sum(
                len(cell["pairs"])
                for key, group in model.cells.items()
                if key.endswith(f"/legendary/{slot}")
                for cell in group["cells"].values()
            )
            for slot in (1, 2, 3)
        },
        decisions=len(rows),
    )


def train(lake, ddragon, root, work):
    oof = work / "oof_c2.parquet"
    data = entities.load(root / "c1_entities")
    report = {"c3": choices(lake, ddragon, root, oof)}
    matches = pq.read_table(lake / "matches.parquet").to_pylist()
    report["c4"] = draft_model(matches, ddragon, root, data)
    report["c5"] = ratings(lake, ddragon, root, oof, matches, data)
    return report


def draft_model(matches, ddragon, root, data):
    patch = next(m["patch"] for m in reversed(matches) if m["end_ms"] <= data["training_end_ms"])
    catalog = load_kit_catalog(ddragon, patch)
    vectors = data["champions"][data["patches"].tolist().index(patch)]
    dense = np.zeros((max(data["champions_ids"]) + 1, vectors.shape[1]))
    dense[data["champions_ids"]] = vectors
    draft, scores = fit(matches, kit_matrix(catalog, dense))
    draft.export(root / "c4_draft")
    return scores


def ratings(lake, ddragon, root, oof, matches, data):
    table = pq.read_table(oof, columns=["match_id", "with_history"])
    offsets = dict(zip(table["match_id"].to_pylist(), table["with_history"].to_pylist()))
    eligible = [m for m in matches if m["match_id"] in offsets]
    columns = dict(
        frames="timestamp_ms total_gold kills assists",
        history="player_slot pregame_rank_mmr",
        events="event_type participant_id killer_id assisting_ids",
    )
    tables = {}
    for table, names in columns.items():
        tables[table] = grouped = defaultdict(list)
        filters = None
        if table == "events":
            filters = [
                (
                    "event_type",
                    "in",
                    [
                        "WARD_PLACED",
                        "BUILDING_KILL",
                        "TURRET_PLATE_DESTROYED",
                        "ELITE_MONSTER_KILL",
                    ],
                )
            ]
        for row in pq.read_table(
            lake / f"{table}.parquet", columns=["match_id", *names.split()], filters=filters
        ).to_pylist():
            grouped[row["match_id"]].append(row)

    def sample(group):
        result = []
        for m in group:
            mid = m["match_id"]
            result.extend(
                observations(
                    m,
                    tables["frames"][mid],
                    tables["events"][mid],
                    tables["history"][mid],
                    offsets[mid],
                )
            )
        return result

    runtime = Runtime.load(root / "c2_world")
    grid = []
    error = []
    # The last tenth was also excluded from the deployed C2 fit.
    held = eligible[-max(2, len(matches) // 10) :]
    split = len(held) // 2
    for calibrating, group in ((True, held[:split]), (False, held[split:])):
        for match in group[:12]:
            rows = load_match(lake, match["match_id"])
            folder = resolve_ddragon_patch_dir(ddragon, match["patch"])
            store = json.loads((folder / "item.json").read_bytes())["data"]
            _, pred = replay(runtime, data, rows, store)
            for event in rows[2]:
                key = f"{event['frame_idx']}/{event['event_idx']}"
                if key in pred["boundaries"]:
                    event["before"], event["after"] = pred["boundaries"][key]
            curve = pred["timelineCurve"]
            p, q = curve[0]["blueProb"], curve[-1]["blueProb"]
            players, _, ledger = attribute(p, q, rows[2], pred["economy"], range(101))
            if calibrating:
                grid.extend(
                    r["economyPp"] + sum(e["deltaPp"] for e in r["events"])
                    for r in players.values()
                )
            else:
                error.append(abs(q - p - sum(ledger.values())))
    training = [m for m in eligible if m["end_ms"] < held[0]["creation_ms"]]
    calibration = [m for m in held[:split] if m["end_ms"] < held[split]["creation_ms"]]
    model = Ratings.fit(sample(training), sample(calibration), grid)
    model.export(root / "c5_ratings")
    test = sample(held[split:])
    results = [model.performance(dict(r, win=False)) for r in test]
    flips = sum(model.performance(dict(r, win=True)) != value for r, value in zip(test, results))
    return dict(
        players=len(test),
        predictors=COVARIATES,
        durationMaxDifference=max(
            float(
                np.max(
                    np.abs(
                        booster.predict(features(test), num_threads=1)
                        - booster.predict(
                            features([dict(r, duration=r["duration"] * 2) for r in test]),
                            num_threads=1,
                        )
                    )
                )
            )
            for booster in model.models.values()
        ),
        fallbackRate=float(np.mean([r["fallbackRate"] for r in results])),
        winFlips=flips,
        conservationMaxError=max(error),
        conservationGames=len(error),
    )
