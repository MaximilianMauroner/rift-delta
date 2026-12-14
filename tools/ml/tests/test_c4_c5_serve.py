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
from rift_ml.draft.model import ROLES, Value, fit, kit_matrix, optimizer
from rift_ml.draft.recommend import RolePrior, ban_ev, recommend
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


def test_decay_and_synthetic():
    torch.set_num_threads(1)
    rng = np.random.default_rng(99)
    kits = np.zeros((31, 8), np.float32)
    model = Value(kits)
    opt = optimizer(model)
    before = model.ids.weight[30].detach().clone()
    model(torch.arange(10)[None]).sum().backward()
    opt.step()
    torch.testing.assert_close(model.ids.weight[30], before * (1 - 0.015 * 0.05))
    rows = []
    for i in range(2500):
        ids = [rng.choice(np.arange(1, 7) + 6 * j, 2, replace=False) for j in range(5)]
        blue, red = np.array(ids).T
        delta = (blue[0] % 2 == blue[1] % 2).astype(int) - (red[0] % 2 == red[1] % 2).astype(int)
        rows.append(
            dict(
                roles=ROLES * 2,
                champions=[*blue, *red],
                creation_ms=2 * i,
                end_ms=2 * i + 1,
                blue_win=bool(delta > 0 or (delta == 0 and rng.random() < 0.5)),
            )
        )
    _, scores = fit(rows, kits)
    print("synthetic", scores)
    assert scores["draft"] < min(scores["mainEffects"], scores["noInteractions"])


def test_values(smoke):
    rows, model, scores = smoke
    assert scores["draft"] < min(scores["mainEffects"], scores["noInteractions"])
    x = rows[0]["champions"]
    assert sum(model.predict([x, x[5:] + x[:5]])) == pytest.approx(1)
    prior = RolePrior(model.policy)
    perms, w = prior.posterior([dict(championId=x[0])] + [{}] * 4)
    assert len(perms) == 120 and np.all(w > 0) and sum(w) == pytest.approx(1)
    ev = ban_ev(np.array([0.5, 0.3, 0.2]), np.array([0.2, 0.7, 0.8]))
    assert ev[0] == pytest.approx(0.5 * (0.6 * 0.7 + 0.4 * 0.8 - 0.2))


def board():
    return dict(
        userSide="blue",
        userRole="TOP",
        userPickSlot=1,
        blue=[{} for _ in range(5)],
        red=[{} for _ in range(5)],
        pool=[dict(championId=98, games=8, wins=4, recentGames=45)],
    )


def test_rollouts(smoke):
    _, model, _ = smoke
    req = board()
    req["red"][1] = dict(championId=103, hover=True)
    result = recommend(model, req, samples=12)
    assert result["swap"]["deltaPp"] != 0
    assert result["swap"]["recommended"] == (result["swap"]["deltaPp"] > 0)
    assert result["swap"]["isSimulatedOrder"]
    for key in ["bestOverallBan", "bestLaneBan"]:
        assert result[key]["championId"] not in (98, 103)
    assert all(r["championId"] != 103 for r in result["ranking"])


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


def test_impact():
    events = [
        dict(
            event_type="CHAMPION_KILL",
            killer_id=1,
            victim_id=6,
            assisting_ids=[3],
            before=0.4,
            after=0.46,
            timestamp_ms=30,
        ),
        dict(
            event_type="TURRET_PLATE_DESTROYED",
            killer_id=2,
            before=0.46,
            after=0.49,
            timestamp_ms=31,
        ),
    ]
    shared = dict(
        event_type="ELITE_MONSTER_KILL", team_id=200, before=0.49, after=0.43, timestamp_ms=70000
    )
    grid = np.linspace(-10, 10, 101)
    players, _, ledger = attribute(0.4, 0.45, [*events, shared], [], grid)
    assert players[6]["events"][0]["deltaPp"] < 0 < players[2]["events"][0]["deltaPp"]
    assert sum(ledger.values()) == pytest.approx(0.05)
    assert ledger["individual"] == pytest.approx(0.09) and ledger["shared"] == pytest.approx(-0.06)
    assert players == attribute(0.4, 0.49, events, [], grid)[0]
    frames = [
        dict(timestamp_ms=i * 60000, total_gold=[v] * 5 + [100] * 5)
        for i, v in enumerate([110, 95, 90])
    ]
    assert len(list(economic_drift(frames, lambda f: sum(f["total_gold"][:5]) / 1000))) == 20
    conv = conversion(frames, [*events, shared], [1, 3])
    assert conv["duoKills"] == 1 and conv["objectives"] == 2 and conv["followUpGold"] == -100


def test_profile(catalog):
    assert set(composition(catalog, [str(cid)]) for cid in catalog.champions) >= {
        "heavy_ad",
        "heavy_ap",
    }
    rows = [
        dict(
            championId=98,
            win=i % 2 == 0,
            performance=50 + i,
            pregameProb=0.4,
            gameEndTimestamp=i + 1,
        )
        for i in range(5)
    ]
    report = profile(rows, 5)
    assert report["matchCount"] == 4 and 90 < report["consistency"] < 100
    assert report["observedChange"]["sePp"] > 0
    assert list(clamp_pool(board()["pool"]))[0]["recentGames"] == 8


def request(app, path, body=None):
    sent = []

    async def receive():
        return dict(type="http.request", body=json.dumps(body).encode())

    async def send(message):
        sent.append(message)

    asyncio.run(
        app(
            dict(
                type="http",
                method="GET" if body is None else "POST",
                path="/api/" + path,
                query_string=b"",
                headers=[(b"content-type", b"application/json")],
            ),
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
        assert request(app, path, {}) == (503, dict(code="model_untrained", slot=slot))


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
    personal = dict(matchId=mid, teamId=200, win=True, champion=98, gameEndTimestamp=1)
    status, analysis = request(app, "coach/profile/analyze", dict(matches=[personal], asOfMs=2))
    assert status == 200 and analysis["championStrength"][0]["adjustedStrength"] == pytest.approx(
        0.98
    )
    for path, body, schema in [
        ("draft/recommend", board(), "draftRecommendationSchema"),
        ("review/match", dict(matchId=mid), "matchReviewSchema"),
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
    assert request(create_app(tmp_path), "coach/builds/evaluate", dict(logits=[0])) == (
        200,
        dict(probability=[0.5]),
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
