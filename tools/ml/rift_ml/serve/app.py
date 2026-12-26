"""Run with PYTHONPATH=tools/ml uvicorn rift_ml.serve.app:app."""

import json
import logging
import os
from functools import lru_cache
from hashlib import sha256
from pathlib import Path

import numpy as np
import onnxruntime as ort
import pyarrow.parquet as pq
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse

from .. import entities
from ..choices.serve import ChoiceModel
from ..contracts.manifest import MODEL_SLOTS, verify_manifest
from ..draft.model import Value
from ..draft.recommend import recommend
from ..lake.ddragon import UnsupportedPatch, load_kit_catalog, resolve_ddragon_patch_dir
from ..personalization.engine import personalize, profile
from ..ratings.impact import conversion
from ..ratings.performance import Ratings
from ..ratings.review import MatchIndex, load_match, review
from ..ratings.world import replay as world_replay
from ..ratings.world import simulation
from ..world_model import Runtime
from ..world_model.features import encode, has_form, match_form
from ..world_model.products import review_products
from .builds import evaluate, setup
from .pro import grade as grade_pro
from .pro import load_pro


class Onnx:
    def __init__(self, path):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        self.session = ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])

    def predict(self, features):
        types = {
            "tensor(float)": np.float32,
            "tensor(int64)": np.int64,
            "tensor(bool)": bool,
            "tensor(double)": np.float64,
            "tensor(string)": object,
        }
        inputs = {
            i.name: np.asarray(features[i.name], dtype=types[i.type])
            for i in self.session.get_inputs()
        }
        result = self.session.run(None, inputs)
        return {out.name: value.tolist() for out, value in zip(self.session.get_outputs(), result)}


def load_slot(path, slot, files):
    if slot == "c1_entities":
        return entities.load(path)
    if slot == "c2_world":
        return Runtime.load(path)
    if slot == "c3_choices" and "cells.json" in files:
        return ChoiceModel.load(path)
    if slot.startswith("p"):
        return load_pro(path, slot)
    if slot == "c4_draft":
        return Value.load(path)
    if slot == "c5_ratings":
        return Ratings.load(path)
    graphs = [path / name for name in files if name.endswith(".onnx")]
    if len(graphs) != 1:
        raise ValueError("Expected one ONNX graph")
    return Onnx(graphs[0])


def create_app(root=None, lake=None, ddragon=None):
    root = Path(root or os.getenv("RIFT_MODELS", ".agents/artifacts/models"))
    lake = Path(lake or os.getenv("RIFT_LAKE", ".agents/artifacts/ml-lake"))
    app = FastAPI()
    models = {}
    replays = {}
    ddragon = Path(ddragon or os.getenv("RIFT_DDRAGON", "data/raw/ddragon"))
    manifests = {}

    def signature(directory):
        stat = directory.stat()
        return stat.st_dev, stat.st_ino, {p.name: p.lstat().st_ctime_ns for p in directory.iterdir()}

    stamps = {}
    for slot in MODEL_SLOTS:
        if not (root / slot / "manifest.json").is_file():
            continue
        try:
            directory = (root / slot).resolve(strict=True)
            stamp = signature(directory)
            manifest = verify_manifest(directory, slot)
            model = load_slot(directory, slot, manifest["sha256"])
            if slot == "c2_world":
                metadata = json.loads((directory / "metadata.json").read_text())
                if metadata["entities"] != manifests.get("c1_entities"):
                    raise ValueError("Mismatched C1 and C2 checkpoints")
            replay_path = directory / "replays.json"
            if slot == "c5_ratings" and replay_path.exists():
                model_replays = json.loads(replay_path.read_text())
                if not isinstance(model_replays, dict):
                    raise ValueError("Invalid replay data")
            else:
                model_replays = None
            if stamp != signature(root / slot):
                raise ValueError("Checkpoint changed during startup")
            if model_replays is not None:
                replays = model_replays
            stamps[slot] = stamp
            manifests[slot] = manifest
            models[slot] = model
        except Exception:
            logging.exception("Cannot load %s", slot)

    def mounted(slot):
        if slot not in models:
            return False
        try:
            current = signature(root / slot)
            if current != stamps[slot]:
                if verify_manifest(root / slot, slot) != manifests[slot]:
                    return False
                stamps[slot] = current
            return True
        except (OSError, ValueError, TypeError):
            return False

    def require(slot):
        if not mounted(slot):
            raise HTTPException(503, dict(code="model_untrained", slot=slot))
        return models[slot]

    @app.exception_handler(HTTPException)
    async def http_error(_, exc):
        return JSONResponse(status_code=exc.status_code, content=exc.detail)

    @app.exception_handler(UnsupportedPatch)
    async def unsupported(_, exc):
        return JSONResponse(
            status_code=422,
            content=dict(ok=False, error=dict(code="unsupported_patch", patch=str(exc))),
        )

    @app.exception_handler(FileNotFoundError)
    async def unavailable(_, exc):
        return JSONResponse(
            status_code=503, content=dict(ok=False, error=dict(code="data_unavailable"))
        )

    @app.exception_handler(ValueError)
    @app.exception_handler(IndexError)
    @app.exception_handler(KeyError)
    @app.exception_handler(TypeError)
    async def bad_input(_, exc):
        return JSONResponse(status_code=422, content=dict(code="invalid_request"))

    @app.get("/api/models/health")
    def health():
        slots = {}
        for slot in MODEL_SLOTS:
            ready = mounted(slot)
            slots[slot] = dict(checkpoint=ready, sha256=manifests[slot]["sha256"] if ready else {})
        return dict(slots=slots)

    @lru_cache(maxsize=6)
    def catalog(patch=None):
        return load_kit_catalog(ddragon, patch=patch)

    @lru_cache(maxsize=6)
    def store(patch):
        return json.loads((resolve_ddragon_patch_dir(ddragon, patch) / "item.json").read_bytes())[
            "data"
        ]

    oof = lake.parent / "oof_c2.parquet"
    probabilities = {}
    if oof.is_file():
        table = pq.read_table(oof, columns=["match_id", "with_history"])
        probabilities = dict(zip(table["match_id"].to_pylist(), table["with_history"].to_pylist()))

    def history(rows):
        for row in rows:
            replay = replays.get(row.get("matchId"))
            if replay and row.get("teamId") in (100, 200):
                prob = replay.get("pregameWithHistoryProb")
                if prob is None:
                    prob = replay["championOnlyProb"]
                row = dict(row, pregameProb=prob if row["teamId"] == 100 else 1 - prob)
            elif row.get("matchId") in probabilities and row.get("teamId") in (100, 200):
                prob = probabilities[row["matchId"]]
                row = dict(row, pregameProb=prob if row["teamId"] == 100 else 1 - prob)
            yield row

    @app.post("/api/coach/draft/recommend")
    def draft(body: dict):
        model = require("c4_draft")
        if any(len(body[s]) != 5 for s in ("blue", "red")) or not 1 <= body["userPickSlot"] <= 5:
            raise ValueError("Invalid board")
        champions = catalog(body["patch"]).champions if body.get("patch") else None
        request, report = personalize(
            dict(body, personalMatches=list(history(body.get("personalMatches", [])))),
            catalog(body.get("patch")) if body.get("personalMatches") else None,
        )
        result = dict(recommend(model, request, champions=champions), personalization=report)
        side = body["userSide"].lower()
        locked = body[side][body["userPickSlot"] - 1]
        if locked.get("championId") and not locked.get("hover"):
            champion = locked["championId"]

            def picks(team):
                return [
                    p["championId"] for p in body[team] if p.get("championId") and p is not locked
                ]

            enemy = "red" if side == "blue" else "blue"
            opponents = [
                p["championId"] for p in body[enemy]
                if p.get("championId") and not p.get("hover")
                and p.get("roleOverride") == body["userRole"]
            ]
            request = dict(
                patch=body["patch"],
                role=body["userRole"],
                champion=champion,
                allyTeam=picks(side),
                enemyTeam=picks(enemy),
            )
            if len(opponents) == 1:
                request["laneOpponent"] = opponents[0]
            try:
                result["postLock"] = setup(builds(request), champion)
            except (KeyError, ValueError, IndexError) as exc:
                # No C3 cell for this champion, role or setup slot: keep the draft, postLock null.
                logging.info("postLock omitted for champion %s: %r", champion, exc)
        return result

    @app.post("/api/coach/builds/evaluate")
    def builds(body: dict):
        model = require("c3_choices")
        if isinstance(model, Onnx):
            return model.predict(body)
        return evaluate(model, require("c1_entities"), body, catalog(body["patch"]))

    @app.post("/api/pro/draft/grade")
    def grade(body: dict):
        return grade_pro(
            body,
            require("p3_pro_draft"),
            require("p1_state_space"),
            require("p2_rapm"),
            require("p4_style"),
        )

    @app.post("/api/coach/profile/analyze")
    def analyze(body: dict):
        require("c5_ratings")
        return profile(list(history(body["matches"])), body.get("asOfMs"), catalog())

    digest = sha256(json.dumps(manifests, sort_keys=True).encode()).hexdigest()
    index = None
    if "c5_ratings" in models:
        try:
            index = MatchIndex(lake)
            patches = pq.read_table(lake / "matches.parquet", columns=["patch"])["patch"].unique()
            for patch in patches.to_pylist():
                catalog(patch)
                store(patch)
            if "c1_entities" in models:
                known = set(models["c1_entities"]["patches"].tolist())
                outside = sorted(set(patches.to_pylist()) - known)
                if outside:
                    # Reviews on these patches answer 422 unsupported_patch instead of a KeyError.
                    logging.warning("Retained matches on patches outside C1: %s", outside)
        except FileNotFoundError:
            logging.warning("Retained review data incomplete")

    @lru_cache(maxsize=64)
    def retained_form(mid):
        return match_form(lake, mid)

    def form(rows):
        """FormStream rows as in training, unless history.parquet already carries them."""
        return None if has_form(rows[3]) else retained_form(rows[0]["match_id"])

    def supported(match):
        patches = models["c1_entities"]["patches"].tolist()
        if match["patch"] not in patches:
            raise UnsupportedPatch(match["patch"])

    @lru_cache(maxsize=32)
    def base_review(mid, checkpoint_digest):
        rows = load_match(index or lake, mid)
        if not rows:
            raise HTTPException(404, dict(code="match_not_found"))
        game, replay = None, replays.get(mid)
        if replay is None:
            if models["c2_world"].branches is None:
                raise HTTPException(503, dict(code="model_untrained", slot="c2_world"))
            supported(rows[0])
            game, replay = world_replay(
                models["c2_world"],
                models["c1_entities"],
                rows,
                store(rows[0]["patch"]),
                form=form(rows),
            )
        result = review(
            models["c5_ratings"],
            lake,
            mid,
            replay,
            catalog(replay.get("patch")),
            replay.get("duo"),
            rows=rows,
        )
        if game is not None:
            result["championOnly"] = [dict(second=0, blueProb=replay["championOnlyProb"])]
            result["pregameWithHistory"] = [
                dict(second=0, blueProb=replay["pregameWithHistoryProb"])
            ]
            result["timeline"] = replay["timelineCurve"]
        return rows, game, result

    @lru_cache(maxsize=64)
    def cached_products(mid, checkpoint_digest, slot, picks, frame):
        _, game, _ = base_review(mid, checkpoint_digest)
        return review_products(models["c2_world"], game, models["c1_entities"], slot, picks, frame)

    @app.post("/api/coach/review/match")
    def match(body: dict):
        require("c5_ratings")
        mid = body.get("matchId")
        change = body.get("whatIf")
        if mid not in replays or change:
            runtime, data = require("c2_world"), require("c1_entities")
        rows, game, base = base_review(mid, digest)
        result = base.copy()
        if "duo" in body:
            result["conversion"] = conversion(rows[1], rows[2], body["duo"])
        if game is not None:
            pid = body.get("participantId", 1)
            if not 1 <= pid <= 10:
                raise ValueError("Invalid participant")
            picks = tuple(body.get("scalingChampions") or [rows[0]["champions"][pid - 1]])
            frame = body.get("frame", min(16, len(rows[1])))
            result.update(cached_products(mid, digest, pid - 1, picks, frame))
        if change:
            pid = change.get("participantId", body.get("participantId", 1))
            if not 1 <= pid <= 10:
                raise ValueError("Invalid participant")
            if game is None:
                supported(rows[0])
                game = encode(
                    rows[0], rows[1], rows[3], data, runtime.role_prior, events=rows[2],
                    form=form(rows),
                )
            result["simulation"] = simulation(
                runtime, game, data, change, pid, rows, catalog(rows[0]["patch"])
            )
        return result

    return app


app = create_app()
