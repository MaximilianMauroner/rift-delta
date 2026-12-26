"""Warm per-route latency (p50/p95/p99 ms) and peak RSS: FastAPI sidecar vs rift-ml-serve.

Both servers run as HTTP processes on the same model root, lake and patch data, one at a
time. Each request is sent `--warmup` times before `--repeat` timed calls. Results go to
`.agents/artifacts/rust-ml/bench/serve.json`.

On private Colab, run PYTHONPATH=tools/ml python tools/ml/bench/serve.py [--models models-full] [--repeat 50]
"""

import argparse
from collections import Counter
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import numpy as np
import pyarrow.parquet as pq

WORKTREE = Path(__file__).resolve().parents[3]
ROOT = (
    Path(
        subprocess.check_output(
            ["git", "rev-parse", "--git-common-dir"], text=True, cwd=WORKTREE
        ).strip()
    )
    .resolve()
    .parent
)
ARTIFACTS = ROOT / ".agents/artifacts"
DDRAGON = Path(os.getenv("RIFT_DATA_DIR", ROOT / "data")) / "raw/ddragon"
LAKE = ARTIFACTS / "models-v2/work/soloq"
RUST = WORKTREE / ".agents/artifacts/rust-ml"
BINARY = WORKTREE / "worker/target/release/rift-ml-serve"
OUT = RUST / "bench/serve.json"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def peak_rss_mb(pid):
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmHWM:"):
            return int(line.split()[1]) / 1024
    return None


def requests():
    matches = pq.read_table(LAKE / "matches.parquet").to_pylist()
    oof = set(
        pq.read_table(LAKE.parent / "oof_c2.parquet", columns=["match_id"])["match_id"].to_pylist()
    )
    match = [m for m in matches if m["match_id"] in oof][-1]
    champion = next(c for c in (98, 103, 1, 2, 3) if c not in match["champions"])
    board = dict(
        userSide="blue",
        userPickSlot=1,
        userRole="TOP",
        patch="16.22",
        blue=[{} for _ in range(5)],
        red=[{} for _ in range(5)],
        pool=[dict(championId=98, games=10, wins=6)],
    )
    board["red"][1] = dict(championId=103, hover=True)
    locked = json.loads(json.dumps(board))
    locked["blue"][0] = dict(championId=98)
    history = [
        dict(
            matchId=m["match_id"],
            teamId=100,
            champion=m["champions"][0],
            laneOpponent=m["champions"][5],
            win=m["blue_win"],
            gameEndTimestamp=m["end_ms"],
            enemyTeam=m["champions"][5:],
        )
        for m in matches[-40:]
    ]
    as_of = matches[-1]["end_ms"] + 1
    return [
        ("health", "GET", "/api/models/health", None),
        ("review/match", "POST", "/api/coach/review/match", dict(matchId=match["match_id"])),
        (
            "review/match whatIf",
            "POST",
            "/api/coach/review/match",
            dict(matchId=match["match_id"], whatIf=dict(participantId=1, championId=champion)),
        ),
        ("profile/analyze", "POST", "/api/coach/profile/analyze", dict(matches=history, asOfMs=as_of)),
        ("draft/recommend", "POST", "/api/coach/draft/recommend", board),
        ("draft/recommend postLock", "POST", "/api/coach/draft/recommend", locked),
        (
            "builds/evaluate",
            "POST",
            "/api/coach/builds/evaluate",
            dict(champion=5, role="JUNGLE", patch="16.22", enemyTeam=[103, 99, 1, 45, 34], aheadEnemy=99),
        ),
        (
            "pro/draft/grade",
            "POST",
            "/api/pro/draft/grade",
            dict(
                blueTeam=dict(name="T1"),
                redTeam=dict(name="Gen.G"),
                bans=[dict(turn=1, side="blue", champion="Jax")],
                picks=[dict(turn=2, side="red", champion="Lux")],
            ),
        ),
    ]


def run(kind, root, cases, warmup, repeat):
    port = free_port()
    env = dict(
        os.environ,
        RIFT_MODELS=str(root),
        RIFT_LAKE=str(LAKE),
        RIFT_DDRAGON=str(DDRAGON),
        RIFT_KIT_CATALOG=str(RUST / "kit-catalog"),
        PYTHONPATH=str(WORKTREE / "tools/ml"),
    )
    if kind == "rust":
        import onnxruntime

        capi = Path(onnxruntime.__file__).parent / "capi"
        env["ORT_DYLIB_PATH"] = str(sorted(capi.glob("libonnxruntime.so*"))[-1])
        command = [str(BINARY), "--port", str(port)]
    else:
        command = [sys.executable, "-m", "uvicorn", "rift_ml.serve.app:app", "--port", str(port)]
    start = time.perf_counter()
    process = subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    client = httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=300)
    try:
        while True:
            if process.poll() is not None:
                raise RuntimeError(f"{kind} server exited")
            try:
                client.get("/api/models/health")
                break
            except httpx.TransportError:
                time.sleep(0.2)
        result = dict(startup_s=round(time.perf_counter() - start, 2), routes={})
        for name, method, route, body in cases:
            first = time.perf_counter()
            response = client.request(method, route, json=body)
            cold = 1000 * (time.perf_counter() - first)
            if response.status_code != 200:
                raise RuntimeError(f"{name} cold request returned HTTP {response.status_code}")
            for _ in range(warmup - 1):
                response = client.request(method, route, json=body)
                if response.status_code != 200:
                    raise RuntimeError(f"{name} warmup returned HTTP {response.status_code}")
            times = []
            failures = Counter()
            for _ in range(repeat):
                t = time.perf_counter()
                response = client.request(method, route, json=body)
                elapsed = 1000 * (time.perf_counter() - t)
                if response.status_code == 200:
                    times.append(elapsed)
                else:
                    failures[str(response.status_code)] += 1
            summary = dict(cold_ms=round(cold, 2), samples=len(times), failures=dict(failures))
            if times:
                p50, p95, p99 = np.percentile(times, [50, 95, 99])
                summary.update(p50_ms=round(p50, 2), p95_ms=round(p95, 2), p99_ms=round(p99, 2))
            result["routes"][name] = summary
            print(kind, name, result["routes"][name], flush=True)
        result["peak_rss_mb"] = round(peak_rss_mb(process.pid), 1)
        return result
    finally:
        client.close()
        process.terminate()
        process.wait(30)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", default="models-root", help="models-root, models-v2 or a path")
    parser.add_argument("--warmup", type=int, default=3)
    parser.add_argument("--repeat", type=int, default=50)
    parser.add_argument("--only", choices=("python", "rust"))
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    root = {"models-root": RUST / "models-root", "models-v2": ARTIFACTS / "models-v2"}.get(
        args.models, Path(args.models)
    )
    cases = requests()
    report = dict(models=str(root), lake=str(LAKE), warmup=args.warmup, repeat=args.repeat)
    for kind in ("python", "rust"):
        if args.only in (None, kind):
            report[kind] = run(kind, root, cases, args.warmup, args.repeat)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    previous = json.loads(OUT.read_text()) if OUT.is_file() else {}
    previous[args.models] = report
    OUT.write_text(json.dumps(previous, indent=1))
    print(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
