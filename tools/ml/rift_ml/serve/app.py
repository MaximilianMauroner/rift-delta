"""Run with PYTHONPATH=tools/ml uvicorn rift_ml.serve.app:app."""

import json
import logging
import os
from functools import lru_cache
from pathlib import Path

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse

from ..contracts.manifest import MODEL_SLOTS, verify_manifest
from ..draft.model import Value
from ..draft.recommend import recommend
from ..lake.ddragon import load_kit_catalog
from ..personalization.engine import personalize, profile
from ..ratings.performance import Ratings
from ..ratings.review import review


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


def load_slot(path, slot):
    files = verify_manifest(path, slot)["sha256"]
    if slot == "c4_draft":
        return Value.load(path)
    if slot == "c5_ratings":
        return Ratings.load(path)
    graphs = [path / name for name in files if name.endswith(".onnx")]
    if len(graphs) != 1:
        raise ValueError("Expected one ONNX graph")
    return Onnx(graphs[0])


def create_app(root=None, lake=None, ddragon=None, adapters=None):
    root = Path(root or os.getenv("RIFT_MODELS", ".agents/artifacts/models"))
    lake = Path(lake or os.getenv("RIFT_LAKE", ".agents/artifacts/ml-lake"))
    app = FastAPI()
    models = {}
    replays = {}
    adapters = adapters or {}
    for slot in MODEL_SLOTS:
        if not (root / slot / "manifest.json").is_file():
            continue
        try:
            model = load_slot(root / slot, slot)
            replay_path = root / slot / "replays.json"
            if slot == "c5_ratings" and replay_path.exists():
                replays = json.loads(replay_path.read_text())
                if not isinstance(replays, dict):
                    raise ValueError("Invalid replay data")
            models[slot] = model
        except Exception:
            logging.exception("Cannot load %s", slot)

    def require(slot):
        if slot not in models:
            raise HTTPException(503, dict(code="model_untrained", slot=slot))
        return models[slot]

    @app.exception_handler(HTTPException)
    async def http_error(_, exc):
        return JSONResponse(status_code=exc.status_code, content=exc.detail)

    @app.exception_handler(ValueError)
    @app.exception_handler(IndexError)
    @app.exception_handler(KeyError)
    @app.exception_handler(TypeError)
    async def bad_input(_, exc):
        return JSONResponse(status_code=422, content=dict(code="invalid_request"))

    @app.get("/api/models/health")
    def health():
        return dict(slots={s: s in models for s in MODEL_SLOTS})

    @lru_cache(maxsize=6)
    def catalog(patch=None):
        return load_kit_catalog(
            ddragon or os.getenv("RIFT_DDRAGON", "data/raw/ddragon"), patch=patch
        )

    def history(rows):
        for row in rows:
            replay = replays.get(row.get("matchId"))
            if replay and row.get("teamId") in (100, 200):
                prob = replay.get("pregameWithHistoryProb")
                if prob is None:
                    prob = replay["championOnlyProb"]
                row = dict(row, pregameProb=prob if row["teamId"] == 100 else 1 - prob)
            yield row

    @app.post("/api/coach/draft/recommend")
    def draft(body: dict):
        model = require("c4_draft")
        if any(len(body[s]) != 5 for s in ("blue", "red")) or not 1 <= body["userPickSlot"] <= 5:
            raise ValueError("Invalid board")
        request, report = personalize(
            dict(body, personalMatches=list(history(body.get("personalMatches", [])))),
            catalog(body.get("patch")) if body.get("personalMatches") else None,
        )
        return dict(recommend(model, request), personalization=report)

    def infer(slot, body):
        model = require(slot)
        if slot in adapters:
            return adapters[slot](model, body)
        return model.predict(body)

    @app.post("/api/coach/builds/evaluate")
    def builds(body: dict):
        return infer("c3_choices", body)

    @app.post("/api/pro/draft/grade")
    def grade(body: dict):
        return infer("p3_pro_draft", body)

    @app.post("/api/coach/profile/analyze")
    def analyze(body: dict):
        require("c5_ratings")
        return profile(list(history(body["matches"])), body.get("asOfMs"), catalog())

    @app.post("/api/coach/review/match")
    def match(body: dict):
        ratings = require("c5_ratings")
        mid = body["matchId"]
        replay = replays.get(mid)
        if replay is None or body.get("whatIf"):
            replay = infer("c2_world", body)
        if not replay:
            raise HTTPException(404, dict(code="match_not_found"))
        result = review(
            ratings,
            lake,
            mid,
            replay,
            catalog(replay.get("patch")),
            body.get("duo", replay.get("duo")),
        )
        if body.get("whatIf"):
            result["simulation"] = replay["simulation"]
        return result

    return app


app = create_app()
