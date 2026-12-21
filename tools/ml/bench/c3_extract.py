"""Time C3 decision extraction: Python vs rift-ml-choices (wall seconds, peak tree RSS).

Python runs only on the models-v2 slice; the full corpus runs the Rust binary alone.

On private Colab, run PYTHONPATH=tools/ml python tools/ml/bench/c3_extract.py [--threads 3]
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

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
DDRAGON = ROOT / "data/raw/ddragon"
OUT = WORKTREE / ".agents/artifacts/rust-ml/bench/c3_extract.json"
DATASETS = {
    "models-v2": (ARTIFACTS / "models-v2/work/soloq", ARTIFACTS / "models-v2/work/oof_c2.parquet"),
    "models-full": (ARTIFACTS / "models-full/work/soloq", ARTIFACTS / "models-full/oof_c2.parquet"),
}

PYTHON_RUN = """
import sys
from rift_ml.choices.extract import extract_python, extract
mode, lake, ddragon, oof, threads = sys.argv[1:6]
if mode == "python":
    rows, _ = extract_python(lake, ddragon, oof, workers=int(threads))
else:
    rows, _ = extract(lake, ddragon, oof, workers=int(threads))
print(len(rows))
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
    page = os.sysconf("SC_PAGE_SIZE")
    while stack:
        p = stack.pop()
        try:
            with open(f"/proc/{p}/statm") as f:
                total += int(f.read().split()[1]) * page
        except OSError:
            pass
        stack.extend(children.get(p, []))
    return total


def measure(cmd, env=None):
    start = time.perf_counter()
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, text=True)
    peak = 0
    stop = threading.Event()

    def sample():
        nonlocal peak
        while not stop.is_set():
            peak = max(peak, _tree_rss(proc.pid))
            stop.wait(0.2)

    sampler = threading.Thread(target=sample, daemon=True)
    sampler.start()
    out, _ = proc.communicate()
    stop.set()
    sampler.join()
    if proc.returncode:
        raise subprocess.CalledProcessError(proc.returncode, cmd)
    return dict(
        wall_s=round(time.perf_counter() - start, 2),
        peak_rss_mb=round(peak / 2**20, 1),
        stdout=out.strip().splitlines()[-1:] if out.strip() else [],
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--skip-python", action="store_true")
    parser.add_argument("--skip-full", action="store_true")
    args = parser.parse_args()

    sys.path.insert(0, str(WORKTREE / "tools/ml"))
    from rift_ml.compute import require_colab

    require_colab()
    from rift_ml import native
    from rift_ml.choices.extract import _kits, export_catalog

    exe = native.binary("ml-choices")
    if exe is None:
        raise SystemExit("build rift-ml-choices first: cargo build -p rift-ml-choices --release")
    env = dict(os.environ, PYTHONPATH=str(WORKTREE / "tools/ml"))
    report = dict(threads=args.threads, machine_cpus=os.cpu_count(), results={})
    with tempfile.TemporaryDirectory(prefix="c3-bench-") as tmp:
        tmp = Path(tmp)
        for name, (lake, oof) in DATASETS.items():
            if not lake.exists() or (name == "models-full" and args.skip_full):
                continue
            catalog = export_catalog(DDRAGON, _kits(lake, DDRAGON, oof), tmp / f"catalog-{name}")
            out = tmp / f"{name}.parquet"
            entry = report["results"].setdefault(name, {})
            rust = measure(
                [str(exe), "--lake", str(lake), "--catalog", str(catalog), "--oof", str(oof),
                 "--out", str(out), "--threads", str(args.threads)]
            )
            rust["decisions"] = pq.ParquetFile(out).metadata.num_rows
            rust["output_mb"] = round(out.stat().st_size / 2**20, 1)
            entry["rust_binary"] = rust
            print(name, "rust", rust, flush=True)
            if name != "models-v2":
                continue
            run = [sys.executable, "-c", PYTHON_RUN, "", str(lake), str(DDRAGON), str(oof), str(args.threads)]
            run[3] = "native"
            entry["python_extract_native"] = measure(run, env)
            print(name, "extract() via native", entry["python_extract_native"], flush=True)
            if not args.skip_python:
                run[3] = "python"
                entry["python"] = measure(run, dict(env, RIFT_ML_NATIVE="0"))
                print(name, "python", entry["python"], flush=True)
                entry["speedup_binary_vs_python"] = round(
                    entry["python"]["wall_s"] / rust["wall_s"], 1
                )
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(report, indent=2))
    print(OUT)


if __name__ == "__main__":
    main()
