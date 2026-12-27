import asyncio
import json
import os
import subprocess
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import pytest
import torch
from rift_ml.contracts.manifest import write_manifest
from rift_ml.draft.model import ROLES, LegacyValue, Value, fit, kit_matrix
from rift_ml.draft.recommend import RolePrior, ban_ev, policy_counts, recommend
from rift_ml.lake.ddragon import load_kit_catalog
from rift_ml.personalization.engine import clamp_pool, composition, profile
from rift_ml.ratings.impact import attribute, conversion, economic_drift
from rift_ml.ratings.performance import Ratings
from rift_ml.ratings.review import observations, read_match, replay_predictions
from rift_ml.serve.app import create_app

ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip())
    .resolve()
    .parent
)
LAKE = Path(os.getenv("RIFT_SMOKE_DIR", ROOT / ".agents/artifacts/ml-lake-smoke"))
DDRAGON = Path(os.getenv("RIFT_DATA_DIR", ROOT / "data")) / "raw/ddragon"
# Synthetic signals are strong, so they need weaker penalties than the default SoloQ path.
GRID = (1e-4, 3e-4, 1e-3)


@pytest.fixture(scope="module")
def catalog():
    return load_kit_catalog(DDRAGON)


@pytest.fixture(scope="module")
def smoke(catalog):
    torch.set_num_threads(1)
    rows = pq.read_table(LAKE / "matches.parquet").to_pylist()
    model, scores = fit(rows, kit_matrix(catalog))
    print("smoke", scores)
    return rows, model, scores


def game(i, blue, red, win=None):
    return {
        "roles": ROLES * 2,
        "champions": [int(c) for c in (*blue, *red)],
        "creation_ms": 2 * i,
        "end_ms": 2 * i + 1,
        "blue_win": win,
    }


def test_synthetic():
    """Identity-only synergy: kits are blank, so only the free residual factors can learn it."""
    torch.set_num_threads(1)
    rng = np.random.default_rng(99)
    rows = []
    for i in range(2500):
        ids = [rng.choice(np.arange(1, 7) + 6 * j, 2, replace=False) for j in range(5)]
        blue, red = np.array(ids).T
        delta = int(blue[0] % 2 == blue[1] % 2) - int(red[0] % 2 == red[1] % 2)
        rows.append(game(i, blue, red, bool(delta > 0 or (delta == 0 and rng.random() < 0.5))))
    _, scores = fit(rows, np.zeros((31, 8), np.float32), interaction_grid=GRID)
    print("synthetic", scores)
    assert scores["draft"] < min(scores["mainEffects"], scores["noInteractions"]) - 0.05
    assert scores["diagnostics"]["mix"] > 0


def test_kit_lift():
    """Balanced damage wins. No champion has a main effect; only kit composition matters."""
    torch.set_num_threads(1)
    rng = np.random.default_rng(5)
    n = 30
    kits = np.zeros((5 * n + 3, 8), np.float32)
    kits[1:, 0] = rng.choice([-1.0, 1.0], len(kits) - 1)
    # Two top laners that never appear in training, with opposite damage types.
    unseen = 5 * n + 1, 5 * n + 2
    kits[unseen, 0] = 1, -1
    rows = []
    for i in range(3000):
        pairs = np.array([rng.choice(np.arange(1, n + 1) + n * r, 2, replace=False) for r in range(5)])
        mix = kits[pairs, 0].sum(0)
        logit = 0.6 * (abs(mix[1]) - abs(mix[0]))
        rows.append(game(i, pairs[:, 0], pairs[:, 1], bool(rng.random() < 1 / (1 + np.exp(-logit)))))
    model, kit = fit(rows, kits, interaction_grid=GRID)
    blind_model, blind = fit(rows, np.zeros_like(kits), interaction_grid=GRID)
    print("kit", kit, "blind", blind)
    assert kit["draft"] < min(kit["mainEffects"], kit["noInteractions"]) - 0.01
    assert kit["draft"] < blind["draft"]
    # Allies sum to +2, so the unseen magic top laner balances the team and the physical one
    # does not. Only the kit-projected factors can tell the two apart.
    allies = [next(c for c in range(1 + n * r, 1 + n * (r + 1)) if kits[c, 0] == s) for r, s in zip(range(1, 5), (1, 1, 1, -1))]
    boards = [[top, *allies] + [0] * 5 for top in unseen]
    heavy, balanced = model.predict(boards)
    assert balanced > heavy
    assert np.ptp(blind_model.predict(boards)) == 0


def random_value(catalog, seed=3):
    rng = np.random.default_rng(seed)
    kits = kit_matrix(catalog, rng.normal(size=(1000, 16)))
    model = Value(kits)
    generator = torch.Generator().manual_seed(seed)
    with torch.no_grad():
        for p in model.parameters():
            p.copy_(torch.randn(p.shape, generator=generator) * 0.1)
    ids = np.array(sorted(catalog.champions))
    boards = rng.choice(ids, (64, 10))
    boards[rng.random(boards.shape) < 0.3] = 0
    model.policy = policy_counts(rng.choice(ids, (40, 10)))
    return model, boards


def test_antisymmetry(catalog):
    model, boards = random_value(catalog)
    assert model.layout.tolist() == [8, 19] and model.interactions
    board = torch.as_tensor(boards)
    swapped = board.roll(5, dims=1)
    assert model(board).abs().min() > 0
    # An unrevealed slot contributes nothing, so an empty board is exactly even.
    assert model.predict(np.zeros((1, 10), int))[0] == 0.5
    # Swapping sides reorders the interaction reductions. Allow PyTorch's
    # float32 relative tolerance, then check the same weights in double precision.
    for block in (model, model.main, model.interaction):
        torch.testing.assert_close(block(swapped), -block(board), rtol=1.3e-6, atol=1e-6)
    model.double()
    for block in (model, model.main, model.interaction):
        torch.testing.assert_close(block(swapped), -block(board), rtol=0, atol=1e-12)


def test_manifest_round_trip(catalog, tmp_path):
    model, boards = random_value(catalog)
    model.export(tmp_path / "v2")
    loaded = Value.load(tmp_path / "v2")
    assert type(loaded) is Value and loaded.policy == model.policy
    assert np.array_equal(loaded.predict(boards), model.predict(boards))
    assert {p.name for p in (tmp_path / "v2").iterdir()} == {"manifest.json", "policy.json", "value.npz"}
    legacy = LegacyValue(kit_matrix(catalog))
    legacy.policy = model.policy
    legacy.export(tmp_path / "v1")
    old = Value.load(tmp_path / "v1")
    assert type(old) is LegacyValue
    assert np.array_equal(old.predict(boards), legacy.eval().predict(boards))
    with np.load(tmp_path / "v2/value.npz") as data:
        state = dict(data)
    state["mix"] = state["mix"] * 2
    np.savez_compressed(tmp_path / "v2/value.npz", **state)
    with pytest.raises(ValueError, match="digest"):
        Value.load(tmp_path / "v2")


def test_values(smoke):
    rows, model, scores = smoke
    # 127 training games: shrinkage must never let interactions cost calibration log loss.
    assert scores["diagnostics"]["calibration"]["draft"] <= scores["diagnostics"]["calibration"]["noInteractions"]
    assert scores["noInteractions"] < scores["mainEffects"]
    x = rows[0]["champions"]
    assert sum(model.predict([x, x[5:] + x[:5]])) == pytest.approx(1)
    prior = RolePrior(model.policy)
    perms, w = prior.posterior([{"championId": x[0]}] + [{}] * 4)
    assert len(perms) == 120 and np.all(w > 0) and sum(w) == pytest.approx(1)
    ev = ban_ev(np.array([0.5, 0.3, 0.2]), np.array([0.2, 0.7, 0.8]))
    assert ev[0] == pytest.approx(0.5 * (0.6 * 0.7 + 0.4 * 0.8 - 0.2))


def board():
    return {
        "userSide": "blue",
        "userRole": "TOP",
        "userPickSlot": 1,
        "blue": [{} for _ in range(5)],
        "red": [{} for _ in range(5)],
        "pool": [{"championId": 98, "games": 8, "wins": 4, "recentGames": 45}],
    }


def test_rollouts(smoke):
    _, model, _ = smoke
    req = board()
    req["red"][1] = {"championId": 103, "hover": True}
    result = recommend(model, req, samples=12)
    assert result["swap"]["deltaPp"] != 0
    assert result["swap"]["recommended"] == (result["swap"]["deltaPp"] > 0)
    assert result["swap"]["isSimulatedOrder"]
    for key in ["bestOverallBan", "bestLaneBan"]:
        assert result[key]["championId"] not in (98, 103)
    assert all(r["championId"] != 103 for r in result["ranking"])


def test_locked_picks(smoke):
    _, model, _ = smoke
    req = board()
    req["blue"][0] = {"championId": 98}
    req["red"][1] = {"championId": 103}
    req["bans"] = [86]
    result = recommend(model, req, samples=12)
    assert result["ranking"] == [] and result["swap"] is None and result["bestOverallPick"] is None
    for key in ["bestOverallBan", "bestLaneBan"]:
        if result[key]:
            assert result[key]["championId"] not in (98, 103, 86)
    req["blue"][0] = {}
    open_result = recommend(model, req, samples=12)
    assert {r["championId"] for r in open_result["ranking"]}.isdisjoint({103, 86})


def test_locked_pick_simulates_locked_champion(smoke, monkeypatch):
    # A locked pick once evaluated as `True`, so every simulated board held champion 1.
    _, model, _ = smoke
    req = board()
    req["blue"][0] = dict(championId=98)
    boards = []
    predict = model.predict

    def spy(state):
        boards.append(np.asarray(state).copy())
        return predict(state)

    monkeypatch.setattr(model, "predict", spy)
    result = recommend(model, req, samples=8)
    assert result["ranking"] == [] and result["swap"] is None
    seen = np.concatenate([b.reshape(-1, 10) for b in boards])
    assert len(seen) and (seen[:, ROLES.index("TOP")] == 98).all()


def test_ranking_shrinks_sparse_picks_and_requires_role_support():
    # Minimal deterministic Value model (main effects only, no interactions) with 30 champions.
    kits = np.zeros((32, 8), np.float32)
    model = Value(kits, interactions=False)
    ids = list(range(1, 31))
    bot = ROLES.index("BOTTOM")
    counts = np.zeros((len(ids), 5), int)
    # Roles other than BOTTOM pick from champions 13..30 so they never exhaust the BOTTOM pool.
    for r in range(5):
        if r != bot:
            counts[12:, r] = 1000
    # In BOTTOM: champs 1..3 are well-supported; champ 12 is a 6-game off-role outlier (+1.5).
    counts[0, bot] = 4000  # champ 1
    counts[1, bot] = 3000  # champ 2
    counts[2, bot] = 2000  # champ 3
    counts[11, bot] = 6  # champ 12 (sparse off-role outlier)
    with torch.no_grad():
        model.table.zero_()
        model.table[1, bot] = 0.15
        model.table[2, bot] = -0.15
        model.table[3, bot] = 0.0
        model.table[12, bot] = 1.5
    model.policy = {
        "ids": ids,
        "counts": counts.tolist(),
        "replies": np.zeros((len(ids), len(ids)), int).tolist(),
    }
    model.eval()
    req = {
        "userSide": "blue",
        "userRole": "BOTTOM",
        "userPickSlot": 1,
        "blue": [{} for _ in range(5)],
        "red": [{} for _ in range(5)],
        "pool": [{"championId": 12, "games": 5, "wins": 3}],
    }
    result = recommend(model, req, samples=8)
    order = [r["championId"] for r in result["ranking"]]
    assert result["bestOverallPick"] == 1
    assert order == [1, 3, 2, 12]
    assert result["bestPoolPick"] == 12
    outlier = result["ranking"][-1]
    assert outlier["games"] == 6
    # Raw sigmoid(1.5) is ~81.8%; shrunk with 500 prior games it stays near the ~50% role mean.
    assert outlier["score"] < 52.0
    assert "sparse role sample" in outlier["reason"]

    # Tiny-corpus fallback: when no candidate meets MIN_ROLE_GAMES, ranking still works cleanly.
    tiny_counts = np.zeros((len(ids), 5), int)
    for r in range(5):
        if r != bot:
            tiny_counts[12:, r] = 10
    tiny_counts[0, bot] = 20
    tiny_counts[1, bot] = 15
    tiny_counts[2, bot] = 10
    tiny_counts[11, bot] = 1
    model.policy = {
        "ids": ids,
        "counts": tiny_counts.tolist(),
        "replies": np.zeros((len(ids), len(ids)), int).tolist(),
    }
    tiny = recommend(model, req, samples=8)
    assert tiny["ranking"] and tiny["bestOverallPick"] == tiny["ranking"][0]["championId"]
    tiny_outlier = next(r for r in tiny["ranking"] if r["championId"] == 12)
    assert tiny_outlier["score"] < 52.0
    assert "sparse role sample" not in tiny_outlier["reason"]


def test_best_pool_pick_personalizes_by_experience_wins_and_recency():
    kits = np.zeros((32, 8), np.float32)
    model = Value(kits, interactions=False)
    ids = list(range(1, 31))
    bot = ROLES.index("BOTTOM")
    counts = np.zeros((len(ids), 5), int)
    for r in range(5):
        if r != bot:
            counts[12:, r] = 1000
    counts[0, bot] = 4000  # champ 1 (strongest population pick)
    counts[1, bot] = 3000  # champ 2
    counts[2, bot] = 3000  # champ 3 (slightly weaker population pick, but player's 40g 65% WR main)
    with torch.no_grad():
        model.table.zero_()
        model.table[1, bot] = 0.15
        model.table[2, bot] = 0.0
        model.table[3, bot] = -0.05
    model.policy = {
        "ids": ids,
        "counts": counts.tolist(),
        "replies": np.zeros((len(ids), len(ids)), int).tolist(),
    }
    model.eval()
    req = {
        "userSide": "blue",
        "userRole": "BOTTOM",
        "userPickSlot": 1,
        "blue": [{} for _ in range(5)],
        "red": [{} for _ in range(5)],
        "pool": [
            {"championId": 1, "games": 2, "wins": 0, "daysSincePlayed": 90},
            {"championId": 3, "games": 40, "wins": 26, "daysSincePlayed": 1},
        ],
    }
    result = recommend(model, req, samples=8)
    assert result["bestOverallPick"] == 1
    assert result["bestPoolPick"] == 3
    assert result["sparseHistory"] is False

    # When opponent-adjusted mastery favors champ 2 over champ 3, mastery takes precedence.
    with_mastery = dict(
        req,
        pool=[
            {"championId": 2, "games": 25, "wins": 12, "daysSincePlayed": 2},
            {"championId": 3, "games": 25, "wins": 15, "daysSincePlayed": 2},
        ],
        mastery={2: 0.62, 3: 0.44},
    )
    adjusted = recommend(model, with_mastery, samples=8)
    assert adjusted["bestOverallPick"] == 1
    assert adjusted["bestPoolPick"] == 2


@pytest.fixture(scope="module")
def ratings(smoke):
    rows, _, _ = smoke
    data = []
    for match in rows[:12]:
        frames, events, history = (
            read_match(LAKE, match["match_id"], table) for table in ("frames", "events", "history")
        )
        data.extend(observations(match, frames, events, history, 0.48))
    return Ratings.fit(data[:90], data[90:], np.arange(-30, 31)), data[0]


def test_performance(ratings, tmp_path):
    model, row = ratings
    model.export(tmp_path)
    assert sum(p.stat().st_size for p in tmp_path.iterdir()) < 2_000_000
    result = Ratings.load(tmp_path).performance(dict(row, win=False))
    assert result == model.performance(dict(row, win=True))
    assert (
        result["fallbackRate"] == 0
        and len({p["evidence"] for p in result["pillars"].values()}) == 5
    )


def test_rating_replay_sample_matches_individual_lookups():
    from rift_ml.ratings.review import load_match
    from rift_ml.specialists import _stream_rating_stats

    matches = pq.read_table(LAKE / "matches.parquet", columns=["match_id", "has_timeline"])
    ids = matches.filter(matches["has_timeline"])["match_id"].to_pylist()
    wanted = [ids[-1], ids[0]]
    *_, sample = _stream_rating_stats(LAKE, wanted, replay_mids=[*wanted, ids[0], "absent"])
    assert sample == {mid: load_match(LAKE, mid) for mid in wanted}
    assert _stream_rating_stats(LAKE, wanted, replay_mids=[])[-1] == {}


def test_impact():
    events = [
        {
            "event_type": "CHAMPION_KILL",
            "killer_id": 1,
            "victim_id": 6,
            "assisting_ids": [3],
            "before": 0.4,
            "after": 0.46,
            "timestamp_ms": 30,
        },
        {
            "event_type": "TURRET_PLATE_DESTROYED",
            "killer_id": 2,
            "before": 0.46,
            "after": 0.49,
            "timestamp_ms": 31,
        },
    ]
    shared = {
        "event_type": "ELITE_MONSTER_KILL", "team_id": 200, "before": 0.49, "after": 0.43, "timestamp_ms": 70000
    }
    grid = np.linspace(-10, 10, 101)
    players, _, ledger = attribute(0.4, 0.45, [*events, shared], [], grid)
    assert players[6]["events"][0]["deltaPp"] < 0 < players[2]["events"][0]["deltaPp"]
    assert sum(ledger.values()) == pytest.approx(0.05)
    assert ledger["individual"] == pytest.approx(0.09) and ledger["shared"] == pytest.approx(-0.06)
    assert players == attribute(0.4, 0.49, events, [], grid)[0]
    frames = [
        {"timestamp_ms": i * 60000, "total_gold": [v] * 5 + [100] * 5}
        for i, v in enumerate([110, 95, 90])
    ]
    assert len(list(economic_drift(frames, lambda f: sum(f["total_gold"][:5]) / 1000))) == 20
    conv = conversion(frames, [*events, shared], [1, 3])
    assert conv["duoKills"] == 1 and conv["objectives"] == 2 and conv["followUpGold"] == -100


def test_profile(catalog):
    assert {composition(catalog, [str(cid)]) for cid in catalog.champions} >= {
        "heavy_ad",
        "heavy_ap",
    }
    rows = [
        {
            "championId": 98,
            "win": i % 2 == 0,
            "performance": 50 + i,
            "pregameProb": 0.4,
            "gameEndTimestamp": i + 1,
        }
        for i in range(5)
    ]
    report = profile(rows, 5)
    assert report["matchCount"] == 4 and 90 < report["consistency"] < 100
    assert report["observedChange"]["sePp"] > 0
    assert next(iter(clamp_pool(board()["pool"])))["recentGames"] == 8


def request(app, path, body=None):
    sent = []

    async def receive():
        return {"type": "http.request", "body": json.dumps(body).encode()}

    async def send(message):
        sent.append(message)

    asyncio.run(
        app(
            {
                "type": "http",
                "method": "GET" if body is None else "POST",
                "path": "/api/" + path,
                "query_string": b"",
                "headers": [(b"content-type", b"application/json")],
            },
            receive,
            send,
        )
    )
    return sent[0]["status"], json.loads(sent[1]["body"])


def test_closed(tmp_path):
    app = create_app(tmp_path)
    for path, slot in [
        ("coach/draft/recommend", "c4_draft"),
        ("coach/profile/analyze", "c5_ratings"),
        ("coach/review/match", "c5_ratings"),
        ("coach/builds/evaluate", "c3_choices"),
        ("pro/draft/grade", "p3_pro_draft"),
    ]:
        assert request(app, path, {}) == (503, {"code": "model_untrained", "slot": slot})


def test_serving(smoke, ratings, tmp_path):
    rows, draft, _ = smoke
    draft.export(tmp_path / "c4_draft")
    root = tmp_path / "c5_ratings"
    mid = rows[0]["match_id"]
    events = read_match(LAKE, mid, "events")
    frames = read_match(LAKE, mid, "frames")

    def predict(frame, pending):
        assert all(frame["timestamp_ms"] < e["timestamp_ms"] for e in pending)
        return (
            0.48
            + (sum(frame["total_gold"][:5]) - sum(frame["total_gold"][5:])) / 100000
            + len(pending) / 10000
        )

    replay = replay_predictions(frames, events, predict, 0.48)
    replay["patch"] = rows[0]["patch"]
    ratings[0].export(root, {mid: replay})
    app = create_app(tmp_path, LAKE, DDRAGON)
    assert request(app, "models/health")[1]["slots"]["c5_ratings"]
    personal = {"matchId": mid, "teamId": 200, "win": True, "champion": 98, "gameEndTimestamp": 1}
    status, analysis = request(app, "coach/profile/analyze", {"matches": [personal], "asOfMs": 2})
    assert status == 200 and analysis["championStrength"][0]["adjustedStrength"] == pytest.approx(
        0.98
    )
    for path, body, schema in [
        ("draft/recommend", board(), "draftRecommendationSchema"),
        ("review/match", {"matchId": mid}, "matchReviewSchema"),
    ]:
        status, result = request(app, "coach/" + path, body)
        assert status == 200, result
        subprocess.run(
            [
                "pnpm",
                "exec",
                "tsx",
                "-e",
                f"import {{ {schema} }} from './src/domains/coach/types.ts'; import fs from 'node:fs'; {schema}.parse(JSON.parse(fs.readFileSync(0,'utf8')))",
            ],
            input=json.dumps(result),
            text=True,
            check=True,
        )
    (tmp_path / "c4_draft/policy.json").write_text("{}")
    assert request(create_app(tmp_path), "coach/draft/recommend", board())[0] == 503


def test_publish(tmp_path):
    from rift_ml.serve.publish import FILES, publish

    retained = ROOT / ".agents/artifacts"
    champions = retained / "champion-windows/EUW1/16.23"
    state = retained / "game-state-v5/published/euw1-16.23"
    if not (champions / "index.json").exists() or not state.exists():
        pytest.skip("Retained v6/v5 products unavailable")
    index = json.loads((champions / "index.json").read_text())
    cid = index["tierRows"][0]["championId"]
    index["tierRows"] = [row for row in index["tierRows"] if row["championId"] == cid]
    details = {cid: json.loads((champions / f"champions/{cid}.json").read_text())}
    products = {
        key: json.loads((state / f"{name}.json").read_text()) for key, name in FILES.items()
    }
    publish(tmp_path, index, details, {state.name: products})
    assert (tmp_path / f"champions/details/{cid}.json").exists()


def test_onnx(tmp_path):
    import onnx
    from onnx import TensorProto, helper

    graph = helper.make_graph(
        [helper.make_node("Sigmoid", ["logits"], ["probability"])],
        "test",
        [helper.make_tensor_value_info("logits", TensorProto.FLOAT, [1])],
        [helper.make_tensor_value_info("probability", TensorProto.FLOAT, [1])],
    )
    root = tmp_path / "c3_choices"
    root.mkdir()
    onnx.save(
        helper.make_model(graph, opset_imports=[helper.make_opsetid("", 18)], ir_version=9),
        root / "choices.onnx",
    )
    write_manifest(root, "c3_choices")
    assert request(create_app(tmp_path), "coach/builds/evaluate", {"logits": [0]}) == (
        200,
        {"probability": [0.5]},
    )


def test_duration_is_only_an_exposure(ratings):
    from rift_ml.ratings.performance import COVARIATES, features

    model, row = ratings
    assert "duration" not in COVARIATES
    changed = dict(row, duration=2 * row["duration"])
    for booster in model.models.values():
        assert "duration" not in booster.feature_name()
        a, b = booster.predict(features([row, changed]), num_threads=1)
        assert abs(a - b) == 0.0
    assert model.performance(row) == model.performance(changed)
