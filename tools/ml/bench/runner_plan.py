"""Colab only: run the runner's own stage commands on a small slice and time each one.

    python tools/ml/bench/runner_plan.py slice --lake tables --out slices/s4k --groups 32
    python tools/ml/bench/runner_plan.py run --checkout . --lake slices/s4k \
        --ddragon data/raw/ddragon --root plan-s4k --out plan-s4k.json [--native bin]

`slice` takes whole row groups spread evenly over the frozen tables, so games stay in time
order, every table covers the same matches and the slice spans the real patches. `run` lays
the slice out as the runner's remote root and executes the plan of <checkout>/tools/ml/colab/
runner.py without a Colab session. It records wall time, peak memory and output digests.
With --upstream every stage reads the earlier stages' outputs from that finished root, so two
arms can be compared stage by stage although GPU fits are not bit-reproducible.
Slice timings do not predict a full-size run.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import threading
import time
from pathlib import Path

TABLES = ("matches", "history", "frames", "events")
# The runner's VM starts without any of these. Anything a stage needs must come from the plan.
AMBIENT = ("RIFT_ML_", "OMP_", "MKL_", "OPENBLAS_", "NUMEXPR_", "RAYON_")


def make_slice(args):
    import numpy as np
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    args.out.mkdir(parents=True)
    counts = {pq.ParquetFile(args.lake / f"{t}.parquet").metadata.num_row_groups for t in TABLES}
    if len(counts) != 1:
        raise SystemExit(f"Row groups are not aligned across tables: {counts}")
    total = counts.pop()
    groups = np.unique(np.linspace(0, total - 1, args.groups).astype(int)).tolist()
    ids, rows = {}, {}
    for t in TABLES:
        source = pq.ParquetFile(args.lake / f"{t}.parquet")
        seen = [set() for _ in groups]
        with pq.ParquetWriter(args.out / f"{t}.parquet", source.schema_arrow, compression="zstd") as w:
            for k, g in enumerate(groups):
                table = source.read_row_group(g)
                seen[k].update(pc.unique(table["match_id"]).to_pylist())
                w.write_table(table)
        ids[t] = seen
        rows[t] = pq.ParquetFile(args.out / f"{t}.parquet").metadata.num_rows
    for k in range(len(groups)):
        m = ids["matches"][k]
        if ids["history"][k] != m or not (ids["frames"][k] <= m and ids["events"][k] <= m):
            raise SystemExit("Row groups hold different matches across tables")
    matches = pq.read_table(args.out / "matches.parquet", columns=["creation_ms", "patch", "region"])
    if (np.diff(matches["creation_ms"].to_numpy()) < 0).any():
        raise SystemExit("Slice is not in time order")
    embargo = pc.and_(pc.equal(matches["region"], "EUW1"), pc.equal(matches["patch"], "16.24"))
    if pc.any(embargo).as_py():
        raise SystemExit("Embargoed rows must remain unseen")
    print(json.dumps({"rows": rows, "patches": len(matches["patch"].unique()), "groups": len(groups)}))


def tree_rss(pid):
    """Proportional memory of a process tree, so shared pages count once. Bytes."""
    total, queue = 0, [pid]
    while queue:
        p = queue.pop()
        try:
            for line in Path(f"/proc/{p}/smaps_rollup").read_text().splitlines():
                if line.startswith("Pss_Anon:") or line.startswith("Pss_Shmem:"):
                    total += int(line.split()[1]) * 1024
            for task in Path(f"/proc/{p}/task").iterdir():
                queue.extend(int(c) for c in (task / "children").read_text().split())
        except (OSError, ValueError):
            continue
    return total


def gpu_used():
    try:
        text = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10, check=True,
        ).stdout
        return int(text.split()[0]) * 1024**2
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return 0


def measure(body, root, env, log):
    peak = {"anonBytes": 0, "gpuBytes": 0}
    stop = threading.Event()
    began = time.perf_counter()
    with log.open("wb") as sink:
        proc = subprocess.Popen(["bash", "-c", body], cwd=root, env=env, stdout=sink, stderr=sink)

        def sample():
            while not stop.wait(0.5):
                peak["anonBytes"] = max(peak["anonBytes"], tree_rss(proc.pid))
                peak["gpuBytes"] = max(peak["gpuBytes"], gpu_used())

        thread = threading.Thread(target=sample, daemon=True)
        thread.start()
        code = proc.wait()
        seconds = time.perf_counter() - began
        stop.set()
        thread.join()
    return {"seconds": round(seconds, 3), "exit": code, **peak}


def digests(root, outputs):
    out = {}
    for name in outputs:
        path = root / name
        files = [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file())
        for f in files:
            out[str(f.relative_to(root))] = hashlib.sha256(f.read_bytes()).hexdigest()
    return out


def restore_upstream(stages, name, source, root):
    for stage in stages:
        if stage["name"] == name:
            return
        for output in stage["outputs"]:
            old, new = source / output, root / output
            if new.is_dir():
                shutil.rmtree(new)
            new.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(old, new) if old.is_dir() else shutil.copy(old, new)


def run_plan(args):
    spec = importlib.util.spec_from_file_location("runner", args.checkout / "tools/ml/colab/runner.py")
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    plan = runner.load_plan(args.plan)
    root = args.root.resolve()
    report = {"stages": {}, "digests": {}}
    if args.keep:
        report = json.loads(args.out.read_text())
    else:
        root.mkdir(parents=True)
        shutil.copytree(args.checkout / "tools/ml/rift_ml", root / "rift_ml")
        shutil.copytree(args.ddragon, root / "ddragon", symlinks=False)
        (root / "lake").mkdir()
        for path in args.lake.iterdir():
            (root / "lake" / path.name).symlink_to(path.resolve())
        if args.native:
            shutil.copytree(args.native, root / "bin")
        # Show the training code's own epoch and tree timings. Changes nothing but the log.
        (root / "sitecustomize.py").write_text(
            "import logging\nlogging.basicConfig(level=logging.INFO, "
            "format='%(asctime)s %(name)s %(message)s')\n"
        )
    env = {k: v for k, v in os.environ.items() if not k.startswith(AMBIENT)}
    env.update(kv.split("=", 1) for kv in args.env)
    env["PYTHONPATH"] = str(root)
    wanted = args.stages.split(",") if args.stages else [s["name"] for s in plan["stages"]]
    for stage in plan["stages"]:
        name = stage["name"]
        if name not in wanted:
            continue
        compose = getattr(runner, "stage_script", None)
        body = compose(plan, stage, str(root)) if compose else (
            f"export PYTHONPATH={shlex.quote(str(root))}; ( {stage['command']}\n)"
        )
        if args.upstream:
            restore_upstream(plan["stages"], name, args.upstream, root)
        result = measure(body, root, env, root / f"{name}.log")
        report["stages"][name] = result
        report["digests"].update(digests(root, stage["outputs"]))
        args.out.write_text(json.dumps(report, indent=2) + "\n")
        print(name, json.dumps(result), flush=True)
        if name == "oof" and not result["exit"]:
            from rift_ml.pipeline import evaluate_oof

            report["oof"] = evaluate_oof(root / "lake", root / stage["outputs"][0])
        if result["exit"]:
            print((root / f"{name}.log").read_text()[-3000:])
            raise SystemExit(f"{name} exited {result['exit']}")
    report["seconds"] = round(sum(s["seconds"] for s in report["stages"].values()), 3)
    args.out.write_text(json.dumps(report, indent=2) + "\n")
    print("total", report["seconds"])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="mode", required=True)
    s = sub.add_parser("slice")
    s.add_argument("--lake", type=Path, required=True)
    s.add_argument("--out", type=Path, required=True)
    s.add_argument("--groups", type=int, required=True, help="row groups of 128 matches")
    r = sub.add_parser("run")
    for name in ("checkout", "lake", "ddragon", "root", "out"):
        r.add_argument("--" + name, type=Path, required=True)
    r.add_argument("--native", type=Path, help="directory with the Rust binaries, staged as bin/")
    r.add_argument("--upstream", type=Path, help="finished root whose outputs feed every stage")
    r.add_argument("--plan", type=Path)
    r.add_argument("--stages")
    r.add_argument("--keep", action="store_true", help="reuse an existing root and its report")
    r.add_argument("--env", action="append", default=[], help="KEY=VALUE for the stage commands")
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    make_slice(args) if args.mode == "slice" else run_plan(args)


if __name__ == "__main__":
    main()
