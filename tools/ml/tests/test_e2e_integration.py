"""Mount locally trained models. Set RIFT_MODELS and RIFT_LAKE for another run."""

import json
import os
import shutil
import subprocess
from itertools import combinations
from pathlib import Path
from time import perf_counter

import numpy as np
import pyarrow.parquet as pq
import pytest
import torch
from fastapi.testclient import TestClient
from rift_ml.contracts.manifest import MODEL_SLOTS, verify_manifest
from rift_ml.draft.model import Value, ordered
from rift_ml.lake.ddragon import validate_rune_page
from rift_ml.ratings.review import load_match
from rift_ml.serve.app import create_app

ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True).strip())
    .resolve()
    .parent
)
MODELS = Path(os.getenv("RIFT_MODELS", ROOT / ".agents/artifacts/models-v2"))
LAKE = Path(os.getenv("RIFT_LAKE", MODELS / "work/soloq"))
DDRAGON = Path(os.getenv("RIFT_DATA_DIR", ROOT / "data")) / "raw/ddragon"


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    if not MODELS.exists():
        pytest.skip("Run rift_ml.pipeline --pro --coach first")
    root = tmp_path_factory.mktemp("models")
    for slot in MODEL_SLOTS:
        shutil.copytree(MODELS / slot, root / slot)
    with TestClient(create_app(root, LAKE, DDRAGON)) as http:
        yield http, root


def post(client, route, **body):
    response = client[0].post("/api/" + route, json=body)
    assert response.status_code == 200, response.text
    return response.json()


def test_health_and_manifest_loss(client):
    http, root = client
    health = http.get("/api/models/health").json()["slots"]
    for slot, route in zip(
        MODEL_SLOTS,
        [
            "coach/builds/evaluate",
            "coach/review/match",
            "coach/builds/evaluate",
            "coach/draft/recommend",
            "coach/review/match",
        ]
        + ["pro/draft/grade"] * 4,
        strict=True,
    ):
        assert health[slot] == dict(
            checkpoint=True, sha256=verify_manifest(root / slot, slot)["sha256"]
        )
        path = root / slot / "manifest.json"
        saved = path.read_bytes()
        try:
            path.unlink()
            assert http.post("/api/" + route, json={}).status_code == 503
            path.write_text("{}")
            assert http.post("/api/" + route, json={}).status_code == 503
        finally:
            path.write_bytes(saved)


def test_all_45_pairs(client):
    model = Value.load(client[1] / "c4_draft")
    row = next(pq.ParquetFile(LAKE / "matches.parquet").iter_batches(1)).to_pylist()[0]
    board = np.array(ordered(row))
    singles = np.diag(board)
    pairs = [singles[i] + singles[j] for i, j in combinations(range(10), 2)]

    with torch.no_grad():
        main = model(torch.tensor(singles))
        pair_logits = model(torch.tensor(np.stack(pairs)))
        full = model(torch.tensor(board[None]))[0]
    # Each main effect occurs in nine of the 45 two-champion boards.
    assert len(pair_logits) == 45
    assert abs(float(full - main.sum())) > 0
    torch.testing.assert_close(pair_logits.sum() - 8 * main.sum(), full)


def test_draft_and_builds(client):
    # C3 trains only on the held-out folds. Some patches in the input lake
    # can be entirely inside the initial training window.
    cells = json.loads((client[1] / "c3_choices/cells.json").read_bytes())
    old_patch = "16.22"
    patch = old_patch if old_patch in cells else "16.24"
    assert f"{patch}/TOP/runes/0" in cells and f"{patch}/TOP/spells/0" in cells
    board = dict(
        userSide="blue",
        userPickSlot=1,
        userRole="TOP",
        patch=patch,
        blue=[{} for _ in range(5)],
        red=[{} for _ in range(5)],
        pool=[dict(championId=98, games=10, wins=6)],
    )
    board["red"][1] = dict(championId=103, hover=True)
    draft = post(client, "coach/draft/recommend", **board)
    assert draft["ranking"] and draft["bestPoolPick"] == 98
    assert len(draft["roleInference"]) == 10
    for slot in draft["roleInference"]:
        assert sum(slot["probabilities"].values()) == pytest.approx(1)
    assert draft["bestLaneBan"] and draft["bestOverallBan"] and draft["swap"]["deltaPp"]
    board["blue"][0] = dict(championId=98)
    if old_patch not in cells:
        missing = post(client, "coach/draft/recommend", **dict(board, patch=old_patch))
        assert missing["ranking"] == [] and missing["bestOverallPick"] is None
        assert len(missing["roleInference"]) == 10 and missing["postLock"] is None
        response = client[0].post(
            "/api/coach/builds/evaluate", json=dict(champion=98, role="TOP", patch=old_patch)
        )
        assert response.status_code == 422 and response.json()["code"] == "invalid_request"
    plan = post(client, "coach/draft/recommend", **board)["postLock"]
    assert plan and plan["championId"] == 98 and len(plan["spells"]) == 2 and plan["build"]
    assert validate_rune_page(
        list(map(int, plan["primary"] + plan["secondary"])),
        list(map(int, plan["shards"])),
        patch=board["patch"],
        ddragon_root=DDRAGON,
    )
    body = dict(champion=98, role="TOP", patch=patch)
    result = post(client, "coach/builds/evaluate", **body)
    assert result["analogs"] and result["mostPlayed"] and result["modelBest"]
    assert any(r.get("includesUnfinished") for r in result["recommendations"])
    # Retain the old release's starter example. The fresh release has a
    # contextual spell change in mid and no supported starter change here.
    role, slot = ("TOP", "starters") if patch == old_patch else ("MIDDLE", "spells")
    body.update(champion=5, role=role)
    base = post(client, "coach/builds/evaluate", **body)
    enemy = [103, 99, 1, 45, 34]
    changed = post(
        client, "coach/builds/evaluate", **body, enemyTeam=enemy, aheadEnemy=99
    )
    assert base["modelBest"][slot] != changed["modelBest"][slot]
    change, = changed["decisions"][slot]["changedChoices"]
    assert change["previous"] == base["modelBest"][slot]
    assert change["current"] == changed["modelBest"][slot]
    assert change["context"]["enemy"] == enemy and change["context"]["ahead"] == 99
    if patch != old_patch:
        assert base["modelBest"]["starters"] == changed["modelBest"]["starters"]
        assert not changed["decisions"]["starters"]["changedChoices"]


def test_review_and_profile(client):
    ids = (
        pq.read_table(LAKE.parent / "oof_c2.parquet", columns=["match_id"])["match_id"]
        .unique()
        .to_pylist()
    )
    elapsed = []
    for mid in ids[-5:]:
        match, frames, events, _ = load_match(LAKE, mid)
        duo = next(
            (
                [e["killer_id"], e["assisting_ids"][0]]
                for e in events
                if e["event_type"] == "CHAMPION_KILL"
                and e["killer_id"]
                and e["assisting_ids"]
                and e["timestamp_ms"] + 60000 < frames[-1]["timestamp_ms"]
            ),
            None,
        )
        champion = next(
            c for c in (98, 103, 1, 2, 3, 4, 5, 6, 7, 8, 9) if c not in match["champions"]
        )
        start = perf_counter()
        result = post(
            client,
            "coach/review/match",
            matchId=mid,
            duo=duo,
            whatIf=dict(participantId=1, championId=champion),
        )
        elapsed.append(1000 * (perf_counter() - start))
        assert result["championOnly"] and result["pregameWithHistory"] and result["timeline"]
        assert (
            result["simulation"]["isSimulation"]
            and result["simulation"]["timelineCurve"] != result["timeline"]
        )
        assert set(result["conversion"]["bySide"]) == {"Blue", "Red"}
        if duo:
            assert result["conversion"]["duoKills"]
        assert len(result["players"]) == 10
        individual = 0
        for player in result["players"]:
            assert len({p["evidence"] for p in player["performance"]["pillars"].values()}) == 5
            impact = player["impact"]
            individual += (1 if player["side"] == "Blue" else -1) * (
                impact["economyPp"] + sum(e["deltaPp"] for e in impact["events"])
            )
        assert individual / 100 == pytest.approx(result["ledger"]["individual"])
    print("Review p95 ms", np.percentile(elapsed, 95))
    subprocess.run(
        [
            "pnpm",
            "exec",
            "tsx",
            "-e",
            "import {matchReviewSchema} from './src/domains/coach/types.ts';"
            "import fs from 'node:fs';matchReviewSchema.parse(JSON.parse(fs.readFileSync(0,'utf8')))",
        ],
        input=json.dumps(result),
        text=True,
        check=True,
    )
    purchase = next(
        e
        for e in events
        if e["event_type"] == "ITEM_PURCHASED"
        and e["item_id"] in (1054, 1055, 1056, 1036, 1001)
        and e["item_id"] in frames[e["frame_idx"]]["items"][e["participant_id"] - 1]
    )
    change = {
        "participantId": purchase["participant_id"],
        "from": purchase["item_id"],
        "itemId": 1038,
        "minute": (purchase["timestamp_ms"] // 1000) / 60,
    }
    alternate = post(client, "coach/review/match", matchId=mid, whatIf=change)
    assert alternate["simulation"]["timelineCurve"] != alternate["timeline"]
    assert alternate["simulation"]["change"]["kind"] == "item"
    report = post(
        client,
        "coach/profile/analyze",
        matches=[
            dict(
                matchId=mid,
                teamId=100,
                champion=match["champions"][0],
                win=match["blue_win"],
                gameEndTimestamp=match["end_ms"],
                enemyTeam=match["champions"][5:],
            )
        ],
        asOfMs=match["end_ms"] + 1,
    )
    assert report["championStrength"] and report["enemyCompositions"]


def test_pro(client):
    result = post(
        client,
        "pro/draft/grade",
        blueTeam=dict(name="T1"),
        redTeam=dict(name="Gen.G"),
        bans=[dict(turn=1, side="blue", champion="Jax")],
        picks=[dict(turn=2, side="red", champion="Lux")],
    )
    assert len(result["draftGrades"]) == 2
    assert result["draftGrades"][0]["deltaPp"] != 0


def test_unsupported_patch(client):
    response = client[0].post(
        "/api/coach/builds/evaluate", json=dict(champion=98, role="TOP", patch="99.99")
    )
    assert response.status_code == 422
    assert response.json() == dict(ok=False, error=dict(code="unsupported_patch", patch="99.99"))


def test_retained_direct_pairs_and_placebo(client):
    cells = json.loads((client[1] / "c3_choices/cells.json").read_text())
    assert any(
        cell["pairs"]
        for key, group in cells.items()
        if key.endswith("/legendary/1")
        for cell in group["cells"].values()
    )
    report = json.loads((MODELS / "evaluation.json").read_text())["coach"]["c3"]
    assert abs(report["placeboMean"]) < 0.01


def test_review_cache_and_inference_count(client, monkeypatch):
    import onnxruntime as ort

    calls = []
    run = ort.InferenceSession.run

    def counted(self, *args, **kwargs):
        calls.append(self)
        return run(self, *args, **kwargs)

    monkeypatch.setattr(ort.InferenceSession, "run", counted)
    match = pq.read_table(LAKE / "matches.parquet", columns=["match_id", "champions"]).to_pylist()[
        -10
    ]
    body = dict(matchId=match["match_id"])
    base = post(client, "coach/review/match", **body)
    assert 0 < len(calls) <= 3
    calls.clear()
    champion = next(c for c in range(1, 11) if c not in match["champions"])
    changed = post(client, "coach/review/match", **body, whatIf=dict(championId=champion))
    assert len(calls) == 1
    assert changed.pop("simulation")["isSimulation"]
    assert base == changed
    calls.clear()
    assert base == post(client, "coach/review/match", **body)
    assert not calls


def test_missing_retained_data(client, tmp_path):
    with TestClient(create_app(client[1], tmp_path, tmp_path)) as http:
        for route, body in [
            ("builds/evaluate", dict(champion=98, role="TOP", patch="16.22")),
            ("review/match", dict(matchId="missing")),
        ]:
            response = http.post("/api/coach/" + route, json=body)
            assert response.status_code == 503
            assert response.json()["error"]["code"] == "data_unavailable"
