"""Parity of the native `rift-ml-serve` binary with the FastAPI sidecar on retained artifacts.

Every request goes to `create_app` through TestClient and to the Rust server over HTTP. Status
codes, key order, value types and strings must match exactly and numbers within 1e-4. The test
skips when the release binary, ONNX Runtime or the retained artifacts are missing.

Build the binary with `cargo build -p rift-ml-serve --release` in `worker/`. Set
`RIFT_ML_SERVE_BIN` to test another build. Set `RIFT_ML_EXTRA_ROOT` to use a
specific release for parity, missing-slot and remount checks. A per-route summary is written to
`.agents/artifacts/rust-ml/parity/<config>.json`.
"""

import json
import math
import os
import socket
import subprocess
import time
from collections import defaultdict
from pathlib import Path

import pyarrow.compute as pc
import pyarrow.parquet as pq
import pytest

WORKTREE = Path(__file__).resolve().parents[3]
ARTIFACTS = (
    Path(
        subprocess.check_output(
            ["git", "rev-parse", "--git-common-dir"], cwd=WORKTREE, text=True
        ).strip()
    )
    .resolve()
    .parent
    / ".agents/artifacts"
)
BINARY = Path(
    os.getenv("RIFT_ML_SERVE_BIN", WORKTREE / "worker/target/release/rift-ml-serve")
)
DDRAGON = Path(os.getenv("RIFT_DATA_DIR", ARTIFACTS.parent.parent / "data")) / "raw/ddragon"
# RIFT_ML_LAKE points the review routes at the lake a fresh RIFT_ML_EXTRA_ROOT was trained on.
LAKE = Path(os.getenv("RIFT_ML_LAKE", ARTIFACTS / "models-v2/work/soloq"))
OUTPUT = WORKTREE / ".agents/artifacts/rust-ml"
CATALOG = Path(os.getenv("RIFT_KIT_CATALOG", OUTPUT / "kit-catalog"))
SLOTS = (
    "c1_entities",
    "c2_world",
    "c3_choices",
    "c4_draft",
    "c5_ratings",
    "p1_state_space",
    "p2_rapm",
    "p3_pro_draft",
    "p4_style",
)
ATOL = 1e-4


def ort_library():
    try:
        import onnxruntime
    except ImportError:
        return None
    found = sorted((Path(onnxruntime.__file__).parent / "capi").glob("libonnxruntime.so*"))
    return found[-1] if found else None


def combined_root():
    """models-full slots with the models-v2 C3 cells, linked by slot directory, never copied."""
    root = OUTPUT / "models-root"
    root.mkdir(parents=True, exist_ok=True)
    for slot in SLOTS:
        source = ARTIFACTS / ("models-v2" if slot == "c3_choices" else "models-full") / slot
        link = root / slot
        if source.is_dir() and not link.exists():
            link.symlink_to(source, target_is_directory=True)
    return root


def linked_root(path, sources):
    path.mkdir(parents=True, exist_ok=True)
    for slot, source in sources.items():
        (path / slot).symlink_to(source.resolve(), target_is_directory=True)
    return path


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Rust:
    def __init__(self, root, lake, ddragon, catalog):
        import httpx

        port = free_port()
        env = dict(
            os.environ,
            RIFT_MODELS=str(root),
            RIFT_LAKE=str(lake),
            RIFT_DDRAGON=str(ddragon),
            RIFT_KIT_CATALOG=str(catalog),
            ORT_DYLIB_PATH=str(ort_library()),
        )
        self.process = subprocess.Popen(
            [str(BINARY), "--port", str(port)],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        self.http = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=120)
        deadline = time.time() + 120
        while time.time() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(self.process.stderr.read().decode())
            try:
                self.http.get("/api/models/health")
                return
            except httpx.TransportError:
                time.sleep(0.2)
        raise RuntimeError("rift-ml-serve did not start")

    def close(self):
        self.http.close()
        self.process.terminate()
        self.process.wait(10)


def requirements():
    if not BINARY.is_file():
        pytest.skip(f"Build {BINARY} with cargo build -p rift-ml-serve --release")
    if ort_library() is None:
        pytest.skip("onnxruntime is not installed")
    if not (LAKE / "matches.parquet").is_file() or not DDRAGON.is_dir():
        pytest.skip("Retained lake or ddragon data is missing")
    if not (CATALOG / "index.json").is_file():
        pytest.skip("Run python -m rift_ml.lake.catalog_export --out " + str(CATALOG))


def compare(a, b, path="$", stats=None):
    """Return mismatch descriptions; record the largest numeric difference in `stats`."""
    if isinstance(a, bool) or isinstance(b, bool) or a is None or b is None or isinstance(a, str):
        return [] if a == b and type(a) is type(b) else [f"{path}: {a!r} != {b!r}"]
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if type(a) is not type(b):
            return [f"{path}: type {type(a).__name__} != {type(b).__name__} ({a!r}, {b!r})"]
        diff = abs(a - b)
        if stats is not None:
            stats["max_abs_diff"] = max(stats["max_abs_diff"], diff)
        return [] if diff <= ATOL or (math.isnan(diff) and a != a and b != b) else [
            f"{path}: {a!r} != {b!r}"
        ]
    if isinstance(a, dict) and isinstance(b, dict):
        if list(a) != list(b):
            return [f"{path}: keys {list(a)} != {list(b)}"]
        return [m for k in a for m in compare(a[k], b[k], f"{path}.{k}", stats)]
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return [f"{path}: length {len(a)} != {len(b)}"]
        return [m for i, (x, y) in enumerate(zip(a, b)) for m in compare(x, y, f"{path}[{i}]", stats)]
    return [f"{path}: {a!r} != {b!r}"]


SUMMARY = defaultdict(dict)


class Pair:
    def __init__(self, name, python, rust):
        self.name, self.python, self.rust = name, python, rust
        self.mismatches = []

    def check(self, method, route, body=None, content=None, headers=None, label=None):
        kwargs = {}
        if content is not None:
            kwargs = dict(content=content, headers=headers or {"content-type": "application/json"})
        elif body is not None:
            kwargs = dict(json=body)
        expected = self.python.request(method, route, **kwargs)
        start = time.perf_counter()
        actual = self.rust.http.request(method, route, **kwargs)
        elapsed = 1000 * (time.perf_counter() - start)
        stats = SUMMARY[self.name].setdefault(
            route, dict(requests=0, status_match=0, max_abs_diff=0.0, statuses=[], rust_ms=[])
        )
        stats["requests"] += 1
        stats["rust_ms"].append(round(elapsed, 2))
        stats["statuses"].append(expected.status_code)
        problems = []
        if expected.status_code != actual.status_code:
            problems.append(f"status {expected.status_code} != {actual.status_code}")
        else:
            stats["status_match"] += 1
        try:
            left = expected.json()
        except ValueError:
            left = expected.text
        try:
            right = actual.json()
        except ValueError:
            right = actual.text
        problems += compare(left, right, stats=stats)
        if problems:
            text = f"{label or route} {json.dumps(body)[:200] if body is not None else content!r}"
            self.mismatches.append(text + "\n  " + "\n  ".join(problems[:8]))
        return left

    def assert_clean(self):
        output = OUTPUT / "parity"
        output.mkdir(parents=True, exist_ok=True)
        (output / f"{self.name}.json").write_text(json.dumps(SUMMARY[self.name], indent=1))
        mismatches, self.mismatches = self.mismatches, []
        assert not mismatches, "\n".join(mismatches)


def lake_rows():
    from rift_ml.ratings.review import MatchIndex, load_match

    # Preserve the same request sample and global as-of time without expanding
    # every participant, rune page and build into Python objects.
    matches = pq.read_table(LAKE / "matches.parquet", columns=[
        "match_id", "end_ms", "champions", "blue_win", "roles", "patch",
    ])
    oof = pq.read_table(LAKE.parent / "oof_c2.parquet", columns=["match_id"])["match_id"]
    ids = matches["match_id"]
    chosen = ids.filter(pc.is_in(ids, value_set=oof)).to_pylist()[-3:] + [ids[-10].as_py()]
    index = MatchIndex(LAKE)
    tail = matches.slice(max(0, len(matches) - 40)).to_pylist()
    return tail, [load_match(index, mid) for mid in chosen], pc.max(matches["end_ms"]).as_py() + 1


@pytest.fixture(scope="module", params=["models-full", "models-v2", "extra"])
def pair(request):
    requirements()
    from fastapi.testclient import TestClient
    from rift_ml.serve.app import create_app

    if request.param == "models-full":
        if not (ARTIFACTS / "models-full/c2_world").is_dir():
            pytest.skip("models-full is not retained")
        root = combined_root()
    elif request.param == "extra":
        # Another checkpoint set, such as a fresh Colab run with the daily role prior.
        if not os.getenv("RIFT_ML_EXTRA_ROOT"):
            pytest.skip("RIFT_ML_EXTRA_ROOT is not set")
        root = Path(os.environ["RIFT_ML_EXTRA_ROOT"])
    else:
        root = ARTIFACTS / "models-v2"
        if not (root / "c2_world").is_dir():
            pytest.skip("models-v2 is not retained")
    rust = Rust(root, LAKE, DDRAGON, CATALOG)
    try:
        with TestClient(create_app(root, LAKE, DDRAGON), raise_server_exceptions=False) as python:
            yield Pair(request.param, python, rust)
    finally:
        rust.close()


@pytest.fixture(scope="module")
def data():
    requirements()
    return lake_rows()


def test_health_and_errors(pair):
    pair.check("GET", "/api/models/health")
    pair.check("GET", "/api/nothing")
    pair.check("GET", "/api/coach/review/match")
    pair.check("POST", "/api/models/health")
    for route in (
        "/api/coach/review/match",
        "/api/coach/draft/recommend",
        "/api/coach/builds/evaluate",
        "/api/coach/profile/analyze",
        "/api/pro/draft/grade",
    ):
        pair.check("POST", route, content=b"")
        pair.check("POST", route, content=b"{\"a\": ")
        pair.check("POST", route, content=b"[1, 2]")
        pair.check("POST", route, content=b"{\"x\": 1}", headers={"content-type": "text/plain"})
        pair.check("POST", route, body={})
    pair.assert_clean()


def test_review_and_profile(pair, data):
    matches, rows, as_of = data
    for match, frames, events, _ in rows:
        mid = match["match_id"]
        duo = next(
            (
                [e["killer_id"], e["assisting_ids"][0]]
                for e in events
                if e["event_type"] == "CHAMPION_KILL" and e["killer_id"] and e["assisting_ids"]
            ),
            None,
        )
        champion = next(c for c in (98, 103, 1, 2, 3, 4, 5) if c not in match["champions"])
        pair.check("POST", "/api/coach/review/match", dict(matchId=mid))
        pair.check("POST", "/api/coach/review/match", dict(matchId=mid, duo=duo, participantId=7))
        pair.check(
            "POST",
            "/api/coach/review/match",
            dict(matchId=mid, whatIf=dict(participantId=3, championId=champion)),
        )
        pair.check(
            "POST",
            "/api/coach/review/match",
            dict(matchId=mid, scalingChampions=[champion, match["champions"][0]], frame=10),
        )
        purchase = next(
            (
                e
                for e in events
                if e["event_type"] == "ITEM_PURCHASED"
                and e["item_id"] in (1054, 1055, 1056, 1036, 1001)
                and e["item_id"] in frames[e["frame_idx"]]["items"][e["participant_id"] - 1]
            ),
            None,
        )
        if purchase:
            change = {
                "participantId": purchase["participant_id"],
                "from": purchase["item_id"],
                "itemId": 1038,
                "minute": (purchase["timestamp_ms"] // 1000) / 60,
            }
            pair.check("POST", "/api/coach/review/match", dict(matchId=mid, whatIf=change))
    mid = rows[0][0]["match_id"]
    pair.check("POST", "/api/coach/review/match", dict(matchId="EUW1_missing"))
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, participantId=11))
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, duo=[1]))
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, whatIf=dict(championId=-5)))
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, duo=None, participantId=4))
    pair.check(
        "POST", "/api/coach/review/match", dict(matchId=mid, participantId=9, whatIf=dict(championId=98))
    )
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, whatIf=dict(participantId=0, championId=98)))
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, whatIf=dict(itemId=1038, minute=3)))
    pair.check("POST", "/api/coach/review/match", dict(matchId=mid, participantId=2.0))
    pair.check("POST", "/api/coach/review/match", dict(matchId=["x"]))

    history = [
        dict(
            matchId=m["match_id"],
            teamId=100 if i % 2 else 200,
            champion=m["champions"][0 if i % 2 else 5],
            laneOpponent=m["champions"][5 if i % 2 else 0],
            win=m["blue_win"] == bool(i % 2),
            gameEndTimestamp=m["end_ms"],
            performance=50 + i % 7,
            enemyTeam=m["champions"][5:] if i % 2 else m["champions"][:5],
        )
        for i, m in enumerate(matches[-40:])
    ]
    pair.check("POST", "/api/coach/profile/analyze", dict(matches=history, asOfMs=as_of))
    pair.check("POST", "/api/coach/profile/analyze", dict(matches=history[:3], asOfMs=as_of))
    pair.check(
        "POST", "/api/coach/profile/analyze", dict(matches=history, asOfMs=history[20]["gameEndTimestamp"])
    )
    pair.check("POST", "/api/coach/profile/analyze", dict(matches=[], asOfMs=as_of))
    pair.check("POST", "/api/coach/profile/analyze", dict(asOfMs=as_of))
    pair.check("POST", "/api/coach/profile/analyze", dict(matches=[dict(champion="x")], asOfMs=as_of))
    pair.assert_clean()


def board(**changes):
    body = dict(
        userSide="blue",
        userPickSlot=1,
        userRole="TOP",
        patch="16.22",
        blue=[{} for _ in range(5)],
        red=[{} for _ in range(5)],
        pool=[dict(championId=98, games=10, wins=6)],
    )
    body["red"][1] = dict(championId=103, hover=True)
    body.update(changes)
    return body


def test_draft_and_builds(pair, data):
    matches, _, _ = data
    pair.check("POST", "/api/coach/draft/recommend", board())
    locked = board()
    locked["blue"][0] = dict(championId=98)
    pair.check("POST", "/api/coach/draft/recommend", locked)
    red = board(userSide="red", userPickSlot=3, userRole="MIDDLE", bans=[1, 2, None], pool=[])
    red["blue"][0] = dict(championId=266)
    red["blue"][2] = dict(championId=61, roleOverride="MIDDLE")
    pair.check("POST", "/api/coach/draft/recommend", red)
    history = [
        dict(
            matchId=m["match_id"],
            teamId=100,
            champion=m["champions"][0],
            win=m["blue_win"],
            gameEndTimestamp=m["end_ms"],
            enemyTeam=m["champions"][5:],
        )
        for m in matches[-30:]
    ]
    pair.check(
        "POST",
        "/api/coach/draft/recommend",
        board(personalMatches=history, asOfMs=matches[-1]["end_ms"] + 1, pool=[]),
    )
    order = [dict(side=s, slot=k) for k in range(1, 6) for s in ("red", "blue")]
    pair.check("POST", "/api/coach/draft/recommend", board(pickOrder=order, userPickSlot=2, userRole="JUNGLE"))
    pair.check("POST", "/api/coach/draft/recommend", board(patch=None))
    pair.check("POST", "/api/coach/draft/recommend", board(userPickSlot=6))
    pair.check("POST", "/api/coach/draft/recommend", board(blue=[{}] * 4))
    pair.check("POST", "/api/coach/draft/recommend", board(patch="99.99"))
    unknown = board()
    unknown["red"][0] = dict(championId=99999)
    pair.check("POST", "/api/coach/draft/recommend", unknown)

    for body in (
        dict(champion=98, role="TOP", patch="16.22"),
        dict(champion=5, role="JUNGLE", patch="16.22"),
        dict(champion=5, role="JUNGLE", patch="16.22", enemyTeam=[103, 99, 1, 45, 34], aheadEnemy=99),
        dict(championId="103", role="MIDDLE", patch="16.21", laneOpponent=61, allyTeam=[98]),
        dict(champion=22, role="BOTTOM", patch="16.23.1"),
        dict(champion=412, role="UTILITY", patch="16.23", enemyTeam=[], laneOpponent=None),
        dict(champion=98, role="TOP", patch="99.99"),
        dict(champion=98, role="TOP", patch="16.24"),
        dict(champion=98, patch="16.22"),
        dict(champion=98, role="TOP", patch=16.22),
    ):
        pair.check("POST", "/api/coach/builds/evaluate", body)
    for m in matches[-6:]:
        for p in (0, 6):
            pair.check(
                "POST",
                "/api/coach/builds/evaluate",
                dict(
                    champion=m["champions"][p],
                    role=m["roles"][p],
                    patch=m["patch"],
                    enemyTeam=m["champions"][5:] if p < 5 else m["champions"][:5],
                    laneOpponent=m["champions"][(p + 5) % 10],
                ),
            )
    pair.assert_clean()


def test_pro_grade(pair):
    route = "/api/pro/draft/grade"
    pair.check(
        "POST",
        route,
        dict(
            blueTeam=dict(name="T1"),
            redTeam=dict(name="Gen.G"),
            bans=[dict(turn=1, side="blue", champion="Jax")],
            picks=[dict(turn=2, side="red", champion="Lux")],
        ),
    )
    turns = [
        dict(turn=i + 1, side=("blue", "red")[i % 2], action="ban" if i < 6 else "pick", champion=c)
        for i, c in enumerate(["Jax", "Lux", "Azir", "Vi", "Ahri", "Rell", "Ksante", "Sejuani", "Orianna", "Kaisa"])
    ]
    pair.check("POST", route, dict(blueTeam=dict(name="T1", rating=1600), redTeam=dict(name="100 Thieves"), turns=turns))
    pair.check(
        "POST",
        route,
        dict(blueTeam=dict(name="Unknown"), redTeam={}, turns=turns, fearlessRestricted=["Azir"]),
    )
    pair.check("POST", route, dict(blueTeam=dict(name="T1"), redTeam=dict(name="Gen.G")))
    # Fearless exclusions outside the draft exercise the v0.2 pool context (coverage and burn).
    fearless = ["Kalista", "Rumble", "Corki", "Yone", "Nautilus", "Skarner", "Varus"]
    pair.check(
        "POST",
        route,
        dict(blueTeam=dict(name="T1"), redTeam=dict(name="Gen.G"), turns=turns, fearlessRestricted=fearless),
    )
    pair.check(
        "POST",
        route,
        dict(blueTeam=dict(name="Gen.G"), redTeam=dict(name="T1", rating=1550), turns=turns[:7], fearlessRestricted=fearless[:2]),
    )
    pair.check(
        "POST",
        route,
        dict(
            blueTeam=dict(name="T1", players=["unknown-a", "unknown-b"]),
            redTeam=dict(name="Hanwha Life Esports", players=[]),
            turns=turns,
            fearlessRestricted=fearless[3:],
        ),
    )
    pair.check("POST", route, dict(blueTeam=dict(name="T1"), redTeam=dict(name="Gen.G"), turns=turns, fearlessRestricted=[7, "Azir"]))
    pair.check("POST", route, dict(blueTeam=dict(name="T1"), redTeam=dict(name="Gen.G"), turns=turns + [dict(turn=11, side="red", action="ban", champion=3)]))
    pair.check("POST", route, dict(turns=[dict(turn=1, side="blue", action="swap", champion="Jax")]))
    pair.check("POST", route, dict(turns=[dict(turn=1, side="green", action="ban", champion="Jax")]))
    pair.assert_clean()


def test_slim_serving_bundle(tmp_path):
    """The serve export drops p2_rapm/parameters.npz; both servers still mount and answer."""
    requirements()
    from fastapi.testclient import TestClient
    from rift_ml.serve.app import create_app
    from rift_ml.serve.export import export

    # Both servers reject the retained v0.1 c2_world, so the bundle needs a v0.2 root.
    if not os.getenv("RIFT_ML_EXTRA_ROOT"):
        pytest.skip("RIFT_ML_EXTRA_ROOT (a full v0.2 root) is not set")
    full = Path(os.environ["RIFT_ML_EXTRA_ROOT"])
    if not (full / "p2_rapm/parameters.npz").is_file():
        pytest.skip("RIFT_ML_EXTRA_ROOT has no p2_rapm/parameters.npz")
    slim = tmp_path / "serve"
    report = export(full, slim)
    assert report["slots"]["p2_rapm"]["dropped"] == ["parameters.npz"]
    assert not (slim / "p2_rapm/parameters.npz").exists()
    size = sum(p.stat().st_size for p in slim.rglob("*") if p.is_file())
    before = sum(
        p.stat().st_size for s in SLOTS for p in (full / s).resolve().rglob("*") if p.is_file()
    )
    assert size < before - 150_000_000
    rust = Rust(slim, LAKE, DDRAGON, CATALOG)
    try:
        ready = rust.http.get("/api/models/ready")
        assert ready.status_code == 200, ready.text
        health = rust.http.get("/api/models/health").json()["slots"]
        assert all(health[s]["checkpoint"] for s in SLOTS)
        with TestClient(create_app(slim, LAKE, DDRAGON)) as python:
            slots = python.get("/api/models/health").json()["slots"]
            assert all(slots[s]["checkpoint"] for s in SLOTS)
        with TestClient(create_app(full, LAKE, DDRAGON), raise_server_exceptions=False) as python:
            pair = Pair("slim", python, rust)
            turns = [
                dict(turn=i + 1, side=("blue", "red")[i % 2], action="ban" if i < 6 else "pick", champion=c)
                for i, c in enumerate(["Jax", "Lux", "Azir", "Vi", "Ahri", "Rell", "Ksante", "Sejuani"])
            ]
            pair.check("POST", "/api/pro/draft/grade", dict(blueTeam=dict(name="T1"), redTeam=dict(name="Gen.G"), turns=turns))
            pair.check("POST", "/api/coach/draft/recommend", board())
            pair.assert_clean()
    finally:
        rust.close()


def test_c3_onnx_variant(tmp_path):
    """A c3_choices slot with one ONNX graph and no cells.json is served as raw `Onnx.predict`."""
    requirements()
    import torch
    from fastapi.testclient import TestClient
    from rift_ml.contracts.manifest import write_manifest
    from rift_ml.serve.app import create_app

    class Head(torch.nn.Module):
        def __init__(self):
            super().__init__()
            torch.manual_seed(3)
            self.linear = torch.nn.Linear(4, 3)

        def forward(self, features, item):
            return torch.softmax(self.linear(features) + item.float().unsqueeze(-1) * 0.01, -1)

    slot = tmp_path / "models/c3_choices"
    slot.mkdir(parents=True)
    torch.onnx.export(
        Head(),
        (torch.zeros(2, 4), torch.zeros(2, dtype=torch.int64)),
        slot / "choices.onnx",
        input_names=["features", "item"],
        output_names=["probabilities"],
        dynamic_axes={"features": {0: "n"}, "item": {0: "n"}, "probabilities": {0: "n"}},
        dynamo=False,
    )
    write_manifest(slot, "c3_choices")
    empty = tmp_path / "empty"
    empty.mkdir()
    rust = Rust(tmp_path / "models", empty, empty, empty)
    try:
        with TestClient(create_app(tmp_path / "models", empty, empty), raise_server_exceptions=False) as python:
            pair = Pair("c3-onnx", python, rust)
            route = "/api/coach/builds/evaluate"
            body = dict(features=[[0.5, -1.0, 2.0, 0.25], [1.0, 0.0, -0.5, 3.0]], item=[3071, 6672])
            result = pair.check("POST", route, body)
            assert set(result) == {"probabilities"} and len(result["probabilities"]) == 2
            pair.check("POST", route, dict(features=[[0.1, 0.2, 0.3, 0.4]], item=[1]))
            pair.check("POST", route, dict(features=[[0.1, 0.2]], item=[1]))
            pair.check("POST", route, dict(item=[1]))
            pair.assert_clean()
    finally:
        rust.close()


def test_degraded_data_and_missing_slots(tmp_path):
    """Missing slots answer 503 model_untrained and missing retained data 503 data_unavailable."""
    requirements()
    from fastapi.testclient import TestClient
    from rift_ml.serve.app import create_app

    source = Path(os.getenv("RIFT_ML_EXTRA_ROOT", ARTIFACTS / "models-v2"))
    slots = {s: source / s for s in ("c1_entities", "c3_choices", "c4_draft", "c5_ratings")}
    for path in slots.values():
        assert (path / "manifest.json").is_file(), path
    root = linked_root(tmp_path / "models", slots)
    empty = tmp_path / "empty"
    empty.mkdir()
    rust = Rust(root, empty, empty, empty)
    try:
        with TestClient(create_app(root, empty, empty), raise_server_exceptions=False) as python:
            pair = Pair("degraded", python, rust)
            pair.check("GET", "/api/models/health")
            pair.check("POST", "/api/coach/builds/evaluate", dict(champion=98, role="TOP", patch="16.22"))
            pair.check("POST", "/api/coach/review/match", dict(matchId="missing"))
            pair.check("POST", "/api/coach/profile/analyze", dict(matches=[], asOfMs=1))
            pair.check("POST", "/api/coach/draft/recommend", board())
            pair.check("POST", "/api/coach/draft/recommend", board(patch=None, pool=[]))
            pair.check("POST", "/api/pro/draft/grade", dict(turns=[]))
            pair.assert_clean()
    finally:
        rust.close()


def test_remount_after_checkpoint_change(tmp_path):
    """Both servers drop a tampered slot and remount it once the manifest digests match again."""
    import shutil

    requirements()
    from fastapi.testclient import TestClient
    from rift_ml.serve.app import create_app

    root = tmp_path / "models"
    root.mkdir()
    source = Path(os.getenv("RIFT_ML_EXTRA_ROOT", ARTIFACTS / "models-v2"))
    shutil.copytree(source / "c4_draft", root / "c4_draft")
    policy = root / "c4_draft/policy.json"
    saved = policy.read_bytes()
    empty = tmp_path / "empty"
    empty.mkdir()
    rust = Rust(root, empty, empty, CATALOG)
    try:
        with TestClient(create_app(root, empty, DDRAGON), raise_server_exceptions=False) as python:
            pair = Pair("remount", python, rust)
            body = board(patch=None, pool=[])
            pair.check("GET", "/api/models/health")
            pair.check("POST", "/api/coach/draft/recommend", body)
            time.sleep(0.01)
            policy.write_bytes(saved + b" ")
            pair.check("GET", "/api/models/health")
            pair.check("POST", "/api/coach/draft/recommend", body)
            (root / "c4_draft/extra.json").write_text("{}")
            policy.write_bytes(saved)
            pair.check("GET", "/api/models/health")
            (root / "c4_draft/extra.json").unlink()
            pair.check("GET", "/api/models/health")
            pair.check("POST", "/api/coach/draft/recommend", body)
            health = rust.http.get("/api/models/health").json()["slots"]["c4_draft"]
            assert health["checkpoint"] is True
            pair.assert_clean()
    finally:
        rust.close()


def test_fixed_review_index(tmp_path, monkeypatch):
    """Cold restore, OOF precedence, cached reviews and rejected changes on private copies."""
    import hashlib
    import shutil

    import pyarrow as pa

    requirements()
    if not os.getenv("RIFT_ML_EXTRA_ROOT"):
        pytest.skip("Set RIFT_ML_EXTRA_ROOT to a complete review release")
    root = Path(os.environ["RIFT_ML_EXTRA_ROOT"])
    catalog = tmp_path / "catalog"
    shutil.copytree(CATALOG, catalog)
    lake = tmp_path / "soloq"
    lake.mkdir()
    # The native lake writes aligned match groups. Copy one group only and
    # split it into smaller row groups, deliberately cutting through matches.
    source = pq.ParquetFile(LAKE / "matches.parquet")
    group = max(0, source.num_row_groups - 2)
    matches = source.read_row_group(group)
    ids = matches["match_id"].filter(matches["has_timeline"]).to_pylist()
    assert len(ids) >= 2
    for name in ("matches", "history", "frames", "events"):
        file = pq.ParquetFile(LAKE / f"{name}.parquet")
        assert file.num_row_groups == source.num_row_groups
        table = file.read_row_group(group)
        pq.write_table(table, lake / f"{name}.parquet", row_group_size=1021 if name == "events" else 97)
    oof = tmp_path / "oof_c2.parquet"
    pq.write_table(pa.table({"match_id": [ids[-1], ids[-1]], "with_history": [0.23, 0.71]}), oof)
    index = tmp_path / "index"
    monkeypatch.delenv("RIFT_REVIEW_ROOT", raising=False)
    monkeypatch.delenv("RIFT_REVIEW_INDEX", raising=False)
    env = dict(os.environ, RIFT_MODELS=str(root), RIFT_LAKE=str(lake), RIFT_KIT_CATALOG=str(catalog),
               ORT_DYLIB_PATH=str(ort_library()))
    command = [BINARY, "--prepare-review-index", index]
    proof = json.loads(subprocess.check_output(command, env=env, timeout=120))
    assert proof["matches"] == len(matches) and proof["players"] == len(matches) * 10
    assert proof["oof"] == 1
    receipt = index / (proof["receipt"] + ".json")
    original = receipt.read_bytes()
    assert hashlib.sha256(original).hexdigest() == receipt.stem
    record = json.loads(original)
    assert record["version"] == 2 and record["oof"] == hashlib.sha256(oof.read_bytes()).hexdigest()
    # The receipt covers every byte of all four tables.
    for name, table in zip(("matches", "frames", "events", "history"), record["sources"], strict=True):
        data = (lake / f"{name}.parquet").read_bytes()
        assert table["stamp"]["len"] == len(data) and table["blocks"] == [
            hashlib.sha256(data[at : at + (256 << 10)]).hexdigest() for at in range(0, len(data), 256 << 10)
        ]
    assert pq.read_table(index / "locations.parquet")["with_history"].drop_null().to_pylist() == [0.71]

    def rejected(expected, args=(), **override):
        process = subprocess.run([BINARY, *args, "--port", "0"], env={**env, "RIFT_REVIEW_INDEX": str(receipt),
                                 **override}, capture_output=True, timeout=45, check=False)
        assert process.returncode != 0 and expected in process.stderr, process.stderr

    rejected(b"choose one", RIFT_REVIEW_ROOT=str(tmp_path))
    rejected(b"choose one", args=("--prepare-review-index", str(tmp_path / "other")))
    rejected(b"requires RIFT_LAKE", RIFT_LAKE="")
    second = subprocess.run(command, env=env, capture_output=True, timeout=45, check=False)
    assert second.returncode != 0 and b"use a new directory" in second.stderr
    assert original == receipt.read_bytes()
    route = "/api/coach/review/match"
    stock = Rust(root, lake, DDRAGON, catalog)
    try:
        replies = [stock.http.post(route, json={"matchId": mid}) for mid in (ids[-1], ids[0])]
        assert all(r.status_code == 200 for r in replies)
    finally:
        stock.close()
    monkeypatch.setenv("RIFT_REVIEW_INDEX", str(receipt))
    indexed = Rust(root, lake, DDRAGON, catalog)
    try:
        assert indexed.http.get("/api/models/ready").status_code == 200
        for match, expected in zip((ids[-1], ids[0]), replies, strict=True):
            actual = indexed.http.post(route, json={"matchId": match})
            assert actual.status_code == 200 and actual.content == expected.content
        # Reject the already cached response as soon as its backing data changes.
        oof_bytes = oof.read_bytes()
        oof.write_bytes(oof_bytes + b"x")
        assert indexed.http.get("/api/models/ready").status_code == 503
        assert indexed.http.post(route, json={"matchId": ids[-1]}).status_code == 503
    finally:
        indexed.close()
    rejected(b"does not match the manifest")
    oof.write_bytes(oof_bytes)
    receipt.write_bytes(original + b" ")
    rejected(b"receipt digest mismatch")
    receipt.write_bytes(original)
    # An intact receipt in the previous format is refused, not reinterpreted.
    previous = dict(record, version=1, sources=[dict(table, sha256="0" * 64) for table in record["sources"]])
    raw = json.dumps(previous).encode()
    old_receipt = index / (hashlib.sha256(raw).hexdigest() + ".json")
    old_receipt.write_bytes(raw)
    rejected(b"incompatible review index release", RIFT_REVIEW_INDEX=str(old_receipt))
    # So is a receipt that lost the digest of one block.
    cut = dict(record, sources=[dict(table, blocks=table["blocks"][:-1]) for table in record["sources"]])
    raw = json.dumps(cut).encode()
    short = index / (hashlib.sha256(raw).hexdigest() + ".json")
    short.write_bytes(raw)
    rejected(b"incomplete review block table", RIFT_REVIEW_INDEX=str(short))
    directory = catalog / "index.json"
    old = directory.read_bytes()
    directory.write_bytes(old + b" ")
    rejected(b"incompatible review index release")
    directory.write_bytes(old)
    locations = index / "locations.parquet"
    saved = locations.read_bytes()
    locations.write_bytes(saved[:-8])
    rejected(b"does not match the manifest")
    locations.write_bytes(saved)
    (lake / "frames.parquet").touch()
    rejected(b"indexed source has changed")
    bad = matches.set_column(matches.schema.get_field_index("patch"), "patch", pa.array(["0.0"] * len(matches)))
    pq.write_table(bad, lake / "matches.parquet")
    broken = tmp_path / "unsupported"
    result = subprocess.run([BINARY, "--prepare-review-index", broken], env=env, capture_output=True, timeout=45, check=False)
    assert result.returncode != 0 and b"unsupported review patch" in result.stderr
    assert not list(broken.glob("*.json"))
