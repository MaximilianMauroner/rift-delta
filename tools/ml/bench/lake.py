"""Time the SoloQ lake build: Python soloq.build vs rift-ml-lake (wall seconds, peak tree RSS).

Both builders run on the same `--limit N` retained slice. `--full-rust` also times
the Rust binary alone on the full corpus; its output is deleted afterwards.

On private Colab, run PYTHONPATH=tools/ml python tools/ml/bench/lake.py [--limit 2000] [--workers 3] [--verify]
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

WORKTREE = Path(__file__).resolve().parents[3]
ROOT = (
    Path(subprocess.check_output(["git", "rev-parse", "--git-common-dir"], text=True, cwd=WORKTREE).strip())
    .resolve()
    .parent
)
DATA = Path(os.getenv("RIFT_DATA_DIR", ROOT / "data"))
BENCH = WORKTREE / ".agents/artifacts/rust-ml/bench"
OUT = BENCH / "lake.json"

PYTHON_RUN = """
import sys
from pathlib import Path
from rift_ml.lake.soloq import build
data, out, limit, workers = sys.argv[1:5]
print(build(Path(data), Path(out), int(limit) or None, workers=int(workers)))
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
    cpu = os.times()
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
    done = os.times()
    return dict(
        wall_s=round(time.perf_counter() - start, 2),
        cpu_s=round(done.children_user + done.children_system - cpu.children_user - cpu.children_system, 2),
        peak_tree_rss_mb=round(peak / 2**20, 1),
        stdout=out.strip().splitlines()[-1] if out.strip() else "",
    )


def output_mb(folder):
    return round(sum(p.stat().st_size for p in folder.glob("*.parquet")) / 2**20, 1)


def verify(a, b):
    import pyarrow.parquet as pq
    from rift_ml.contracts.soloq_schema import SCHEMAS

    result = {}
    for name, schema in SCHEMAS.items():
        ta, tb = pq.read_table(a / f"{name}.parquet"), pq.read_table(b / f"{name}.parquet")
        result[name] = dict(
            rows=ta.num_rows, schema=ta.schema == schema == tb.schema, equal=ta.equals(tb)
        )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=2000)
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--verify", action="store_true", help="compare the two outputs table by table")
    parser.add_argument("--skip-python", action="store_true")
    parser.add_argument("--full-rust", action="store_true", help="also time Rust alone on the full corpus")
    parser.add_argument("--keep", action="store_true", help="keep the written lakes")
    args = parser.parse_args()

    sys.path.insert(0, str(WORKTREE / "tools/ml"))
    from rift_ml.compute import require_colab

    require_colab()
    from rift_ml import native

    exe = native.binary("ml-lake")
    if exe is None:
        raise SystemExit("build rift-ml-lake first: cd worker && cargo build --release -p rift-ml-lake")
    env = dict(os.environ, PYTHONPATH=str(WORKTREE / "tools/ml"))
    report = json.loads(OUT.read_text()) if OUT.exists() else {}
    report.update(workers=args.workers, machine_cpus=os.cpu_count(), data_dir=str(DATA))
    results = report.setdefault("results", {})
    slice_dir = BENCH / f"lake-{args.limit}"
    entry = results[f"limit_{args.limit}"] = {}
    rust_out, python_out = slice_dir / "rust", slice_dir / "python"
    for folder in (rust_out, python_out):
        shutil.rmtree(folder, ignore_errors=True)
    rust_cmd = [str(exe), "--data-dir", str(DATA), "--workers", str(args.workers)]
    entry["rust"] = measure(rust_cmd + ["--out-dir", str(rust_out), "--limit", str(args.limit)])
    entry["rust"]["output_mb"] = output_mb(rust_out)
    print("rust", entry["rust"], flush=True)
    if not args.skip_python:
        cmd = [sys.executable, "-c", PYTHON_RUN, str(DATA), str(python_out), str(args.limit), str(args.workers)]
        entry["python"] = measure(cmd, dict(env, RIFT_ML_NATIVE="0"))
        entry["python"]["output_mb"] = output_mb(python_out)
        print("python", entry["python"], flush=True)
        entry["speedup"] = round(entry["python"]["wall_s"] / entry["rust"]["wall_s"], 1)
        if args.verify:
            entry["parity"] = verify(rust_out, python_out)
            print("parity", entry["parity"], flush=True)
    if not args.keep:
        shutil.rmtree(slice_dir, ignore_errors=True)
    if args.full_rust:
        full = BENCH / "lake-full"
        shutil.rmtree(full, ignore_errors=True)
        try:
            results["full_rust"] = measure(rust_cmd + ["--out-dir", str(full)])
            results["full_rust"]["output_mb"] = output_mb(full)
            print("full rust", results["full_rust"], flush=True)
        finally:
            if not args.keep:
                shutil.rmtree(full, ignore_errors=True)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(report, indent=2))
    print(OUT)


if __name__ == "__main__":
    main()
