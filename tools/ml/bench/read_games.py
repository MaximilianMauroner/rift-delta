"""Time `read_games`: legacy Python, columnar Python and rift-ml-encode (wall, peak tree RSS).

models-v2 runs every back end. The full corpus runs only the Rust binary (legacy Python
needs about 38 minutes there). Writes .agents/artifacts/rust-ml/bench/read_games.json.

On private Colab, run PYTHONPATH=tools/ml python tools/ml/bench/read_games.py [--threads 3] [--skip-full]
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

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
CATALOG = ARTIFACTS / "models-full/c1_entities/embeddings.npz"
OUT = WORKTREE / ".agents/artifacts/rust-ml/bench/read_games.json"
LAKES = {
    "models-v2": ARTIFACTS / "models-v2/work/soloq",
    "models-full": ARTIFACTS / "models-full/work/soloq",
}

CHILD = """
import os, sys
threads = int(sys.argv[3])
os.cpu_count = lambda: threads  # legacy read_games sizes its process pool from this
os.environ["RIFT_ML_THREADS"] = str(threads)
from pathlib import Path
import numpy as np
from rift_ml.world_model import features as F, games_io
mode, lake = sys.argv[1], Path(sys.argv[2])
data = dict(np.load(sys.argv[4]))
if __name__ == "__main__":
    reader = {"legacy": F._read_games_legacy, "columnar": games_io.read_games_columnar,
              "native": games_io.read_games_native}[mode]
    games = reader(lake, data)
    print(len(games), sum(len(g.x) for g in games))
"""


def _tree_rss(pid):
    """Sum RSS (bytes) of pid and its descendants from /proc."""
    children = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat") as f:
                ppid = int(f.read().rsplit(")", 1)[1].split()[1])
        except (OSError, IndexError, ValueError):
            continue
        children.setdefault(ppid, []).append(int(entry))
    total, stack = 0, [pid]
    while stack:
        p = stack.pop()
        try:
            with open(f"/proc/{p}/statm") as f:
                total += int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
        except OSError:
            pass
        stack.extend(children.get(p, []))
    return total


def measure(args, env=None):
    start = time.perf_counter()
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    peak = 0
    done = threading.Event()

    def poll():
        nonlocal peak
        while not done.is_set():
            peak = max(peak, _tree_rss(proc.pid))
            done.wait(0.2)

    thread = threading.Thread(target=poll)
    thread.start()
    out, err = proc.communicate()
    done.set()
    thread.join()
    wall = time.perf_counter() - start
    if proc.returncode:
        raise RuntimeError(f"{args[:3]} failed: {err[-2000:]}")
    return {"wall_s": round(wall, 3), "peak_rss_mb": round(peak / 2**20, 1)}, out, err


def run_python(mode, lake, threads):
    env = dict(os.environ, PYTHONPATH=str(WORKTREE / "tools/ml"))
    stats, out, _ = measure(
        [sys.executable, "-c", CHILD, mode, str(lake), str(threads), str(CATALOG)], env
    )
    games, rows = map(int, out.split())
    return dict(stats, games=games, rows=rows)


def run_binary(lake, threads, out_dir):
    import numpy as np
    from rift_ml import native
    from rift_ml.world_model.games_io import write_native_catalog

    binary = native.binary("ml-encode")
    if binary is None:
        raise SystemExit("build rift-ml-encode first: cargo build -p rift-ml-encode --release")
    out_dir.mkdir(parents=True, exist_ok=True)
    catalog = write_native_catalog(dict(np.load(CATALOG)), out_dir / "catalog.json")
    stats, _, _ = measure(
        [str(binary), "--lake", str(lake), "--catalog", str(catalog), "--out", str(out_dir),
         "--threads", str(threads)]
    )
    header = json.loads((out_dir / "games_x.json").read_text())
    size = (out_dir / "games_x.f32").stat().st_size
    return dict(stats, games=header["n_games"], rows=header["n_rows"],
                output_gb=round(size / 1e9, 2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--skip-full", action="store_true")
    parser.add_argument("--keep-full", action="store_true", help="keep the full-corpus output")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    report = {"threads": args.threads, "measured": {}, "note": (
        "wall_s and peak_rss_mb are measured per back end in a fresh process; peak RSS sums "
        "the process tree (legacy spawns workers) and counts mapped pages of games_x.f32.")}
    v2 = report["measured"]["models-v2"] = {}
    for mode in ("legacy", "columnar", "native"):
        v2[mode if mode != "native" else "native_read_games"] = run_python(
            mode, LAKES["models-v2"], args.threads)
        print(mode, v2, flush=True)
    with tempfile.TemporaryDirectory(dir=OUT.parent.parent) as tmp:
        v2["rust_binary_only"] = run_binary(LAKES["models-v2"], args.threads, Path(tmp) / "v2")
    if not args.skip_full:
        full_dir = OUT.parent / "full-encode"
        report["measured"]["models-full"] = {
            "rust_binary_only": run_binary(LAKES["models-full"], args.threads, full_dir)
        }
        if not args.keep_full:
            shutil.rmtree(full_dir, ignore_errors=True)
        legacy = v2["legacy"]
        full_rows = report["measured"]["models-full"]["rust_binary_only"]["rows"]
        report["extrapolated"] = {
            "models-full_legacy_wall_s_linear_in_rows": round(
                legacy["wall_s"] * full_rows / legacy["rows"], 1),
            "models-full_columnar_wall_s_linear_in_rows": round(
                v2["columnar"]["wall_s"] * full_rows / v2["columnar"]["rows"], 1),
            "basis": "models-v2 measurement scaled by tensor rows; not measured",
        }
    OUT.write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
