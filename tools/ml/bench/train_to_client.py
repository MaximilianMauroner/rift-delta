"""Time a fresh retained fit through the first authenticated Chromium result.

Run on private Colab with PYTHONPATH=tools/ml. See the pipeline guide.
No provider, remote worker, published snapshot or production secrets are used.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import logging
import os
import platform
import resource
import subprocess
import time
from pathlib import Path
from unittest.mock import patch

from rift_ml.compute import require_colab

ROOT = Path(__file__).resolve().parents[3]
PRO_CLIENT = ROOT / "tests/fixtures/coach/pro-client.mjs"


def write(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data, sort_keys=True, indent=2, allow_nan=False) + "\n")
    os.replace(temp, path)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def machine():
    cpu = Path("/proc/cpuinfo").read_text().split("model name", 1)[1].splitlines()[0]
    return {
        "cpu": cpu.split(":", 1)[1].strip(),
        "cpus": sorted(os.sched_getaffinity(0)),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "system": platform.system(),
        "logicalCpus": os.cpu_count(),
        "ramBytes": os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE"),
        "threads": int(os.environ.get("RIFT_ML_THREADS", "2")),
        "workers": int(os.environ.get("RIFT_ML_WORKERS", "1")),
        "runtime": "Google Colab",
    }


def cpu_time():
    t = os.times()
    return t.user + t.system + t.children_user + t.children_system


class Clock:
    """Nonoverlapping intervals. Timed sections inside a stage are reported separately."""

    def __init__(self, args):
        self.args = args
        self.report = {
            "product": args.product,
            "hardware": machine(),
            "stages": [],
            "details": [],
            "servingSha256": digest(args.bin / "rift-ml-serve"),
        }
        self.start = self.last = time.monotonic()
        self.cpu = cpu_time()
        if args.product == "coach":
            self.continuity = args.work / ".continuity.json"
            if args.resume:
                marker = json.loads(self.continuity.read_text())
                previous = json.loads((args.work / "timings.json").read_text())
                assert (
                    "totalSec" not in previous
                    and previous["hardware"] == self.report["hardware"]
                )
                assert (
                    previous["product"] == args.product
                    and previous["servingSha256"] == self.report["servingSha256"]
                )
                assert marker["inputs"] == self.identity()
                assert marker["timings"] == digest(args.work / "timings.json")
                for name, signature in marker["artifacts"].items():
                    # Only this step writes role columns into the encoded
                    # workspace. On interruption regenerate it from the lake.
                    if (
                        name.startswith("encoded/")
                        and previous.get("roleStorage", "materialized")
                        == "materialized"
                        and not any(
                            stage["name"] == "world" for stage in previous["stages"]
                        )
                    ):
                        continue
                    assert self.signature(args.work / name) == signature, (
                        f"Changed output {name}"
                    )
                self.report = previous
                self.inputs = marker["inputs"]
                self.start = marker["start"]
                self.last = self.start + self.report["stages"][-1]["elapsedSec"]
                self.end("interruptionAndRecovery")
            else:
                self.inputs = self.identity()

    @staticmethod
    def signature(path):
        status = path.stat()
        return [
            status.st_dev,
            status.st_ino,
            status.st_size,
            status.st_mtime_ns,
            status.st_ctime_ns,
        ]

    def identity(self):
        args = self.args
        from rift_ml import native

        sources = [
            Path(__file__),
            Path(__file__).with_name("coach_fit.py"),
            Path(__file__).with_name("review_refresh.py"),
            Path(__file__).with_name("review_startup.py"),
            ROOT / "tests/fixtures/coach/review-client.mjs",
            ROOT / "tests/fixtures/coach/review-browser.mjs",
            ROOT / "scripts/railway-server.mjs",
            ROOT / "scripts/model-inference-supervisor.mjs",
            ROOT / "scripts/model-artifacts.mjs",
            *sorted((ROOT / "scripts").glob("review-*.mjs")),
            *sorted((ROOT / "tools/ml/rift_ml").rglob("*.py")),
        ]
        inputs = [
            args.retained / f"{table}.parquet"
            for table in ("matches", "frames", "events", "history")
        ]
        if args.link_tables:
            inputs.append(args.retained)
        inputs.extend([native.binary("ml-encode"), native.binary("ml-choices")])
        for directory in (args.data / "raw/ddragon", args.catalog, args.browser_dist):
            inputs.extend(sorted(p for p in directory.rglob("*") if p.is_file()))
        inputs.extend(sorted(args.companion.glob("p*/manifest.json")))
        return {
            "boot": Path("/proc/sys/kernel/random/boot_id").read_text(),
            "device": args.device,
            "compile": os.getenv("RIFT_ML_COMPILE", "1"),
            "patch": args.patch,
            "materializedRoles": args.materialized_roles,
            "linkTables": args.link_tables,
            "sources": {str(path): digest(path) for path in sources},
            "files": {str(path): self.signature(path) for path in inputs},
        }

    def done(self, name):
        return any(stage["name"] == name for stage in self.report["stages"])

    def end(self, name):
        stamp = time.monotonic()
        cpu = cpu_time()
        record = {
            "name": name,
            "wallSec": stamp - self.last,
            "elapsedSec": stamp - self.start,
            "load1": os.getloadavg()[0],
        }
        if name not in ("authenticatedChromium", "interruptionAndRecovery"):
            record["cpuSec"] = cpu - self.cpu
        self.report["stages"].append(record)
        self.last, self.cpu = stamp, cpu
        self.save()
        print(json.dumps(self.report["stages"][-1]), flush=True)

    def save(self):
        path = self.args.work / "timings.json"
        write(path, self.report)
        if self.args.product == "coach" and "totalSec" not in self.report:
            artifacts = {
                str(f.relative_to(self.args.work)): self.signature(f)
                for f in self.args.work.rglob("*")
                if f.is_file() and f not in (path, self.continuity)
            }
            write(
                self.continuity,
                {
                    "inputs": self.inputs,
                    "timings": digest(path),
                    "start": self.start,
                    "artifacts": artifacts,
                },
            )

    @contextlib.contextmanager
    def detail(self, name):
        start = time.monotonic()
        print(f"Starting {name}", flush=True)
        yield
        self.add_detail(name, start, time.monotonic())

    def add_detail(self, name, started, finished):
        record = {
            "name": name,
            "startSec": started - self.start,
            "wallSec": finished - started,
        }
        self.report["details"].append(record)
        print(json.dumps(record), flush=True)

    def measure_accepted(self, module, hook, name):
        """Record what `hook(started, finished)` reports, for work timed on another thread."""
        original = getattr(module, hook)

        def record(started, finished):
            original(started, finished)
            self.add_detail(name, started, finished)

        return patch.object(module, hook, record)

    def measure(self, module, method, name):
        original = getattr(module, method)

        def timed(*args, **kwargs):
            with self.detail(name):
                return original(*args, **kwargs)

        return patch.object(module, method, timed)


def train_pro(args, clock):
    import numpy as np
    import pyarrow.parquet as pq
    from rift_ml.lake import pro
    from rift_ml.pro import draft_and_style, publish, rapm

    clock.end("imports")
    lake = args.work / "pro"
    counts = pro.build(args.data, lake)
    for table, columns in (
        ("pro_games", ["gameid", "series_id", "creation_ms", "end_ms", "result"]),
        ("pro_series", ["series_id", "game_ids", "creation_ms", "end_ms"]),
    ):
        frozen = pq.read_table(args.retained / f"{table}.parquet", columns=columns)
        current = pq.read_table(lake / f"{table}.parquet", columns=columns)
        assert current.equals(frozen), f"Chronological cohort differs for {table}"
    clock.report["inputs"] = counts
    clock.end("rebuildAndCheckTables")
    root = args.work / "models"
    with (
        clock.measure(publish, "p1_gate", "P1 replay and selection"),
        clock.measure(rapm, "train", "P2 ratings"),
        clock.measure(draft_and_style, "train_draft", "P3 draft"),
        clock.measure(draft_and_style, "train_style", "P4 style"),
    ):
        evaluation = publish.publish(lake, root)
    write(root / "evaluation.json", evaluation)
    with np.load(root / "p1_state_space/parameters.npz", allow_pickle=False) as p1:
        assert (
            p1["gameIds"].tolist()
            == pq.read_table(lake / "pro_games.parquet", columns=["gameid"])[
                0
            ].to_pylist()
        )
        assert np.isfinite(p1["probabilities"]).all()
    clock.report["evaluation"] = {
        "games": counts["pro_games"],
        "draftGames": evaluation["draftGames"],
        "sha256": digest(root / "evaluation.json"),
    }
    clock.end("fitEvaluateAndExport")


def package(args, clock):
    from rift_ml.contracts.manifest import MODEL_SLOTS
    from rift_ml.serve.export import export

    models = args.work / "models"
    companion = args.models.with_name(args.models.name + "-companion")
    companion.mkdir()
    for slot in MODEL_SLOTS:
        if not slot.startswith(args.product[0]):
            (companion / slot).symlink_to(
                args.companion / slot, target_is_directory=True
            )
    result = export(models, args.models, pro_models=companion)
    assert not result["missing"]
    fresh = {
        slot: digest(args.models / slot / "manifest.json")
        for slot in MODEL_SLOTS
        if slot.startswith(args.product[0])
    }
    clock.report["package"] = {
        "freshManifests": fresh,
        "slots": len(result["slots"]),
        "bytes": sum(r["bytes"] for r in result["slots"].values()),
    }
    clock.end("verifyAndPackage")


def display_pro(args, clock):
    env = {
        key: os.environ[key] for key in ("PATH", "ORT_DYLIB_PATH") if key in os.environ
    }
    env.update(NODE_ENV="production", TSX_TSCONFIG_PATH=str(ROOT / "tsconfig.app.json"))
    with subprocess.Popen(
        [
            "node",
            "--import",
            "tsx",
            PRO_CLIENT,
            args.browser_dist,
            args.bin / "rift-ml-serve",
            args.models,
            args.catalog,
            args.patch,
        ],
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
    ) as proc:
        evidence = json.loads(proc.stdout.readline())
        assert evidence["turns"] == 10
        display_done(clock, evidence)
        assert proc.wait(timeout=30) == 0


def display_done(clock, evidence):
    # The browser has crossed two animation-frame callbacks and the driver has
    # verified the response and DOM. Stop before shutting down the local gateway.
    evidence.pop("frameMs")
    clock.report["browser"] = evidence
    clock.end("authenticatedChromium")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", choices=("pro", "coach"))
    for key in (
        "work",
        "retained",
        "data",
        "bin",
        "companion",
        "catalog",
        "browser-dist",
    ):
        parser.add_argument(
            "--" + key, type=lambda s: Path(s).absolute(), required=True
        )
    parser.add_argument("--patch", default="16.24")
    parser.add_argument(
        "--device", choices=("cpu", "cuda"), default="cpu",
        help="Use cuda for Coach neural training on a GPU Colab runtime",
    )
    parser.add_argument(
        "--link-tables",
        action="store_true",
        help="Read and hash an isolated, immutable four-table Coach directory in place",
    )
    parser.add_argument(
        "--materialized-roles",
        action="store_true",
        help="Reproduce the Coach reference fit that wrote roles into every frame",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Continue a partial Coach measurement on this boot",
    )
    args = parser.parse_args()
    require_colab()
    if args.device == "cuda" and args.product != "coach":
        parser.error("--device cuda is only supported for Coach")
    if not __debug__:
        parser.error("Assertions must be enabled")
    if (args.materialized_roles or args.link_tables) and args.product != "coach":
        parser.error("--link-tables and --materialized-roles only apply to Coach")
    if args.product == "coach":
        from rift_ml.serve.export import PRO_SLOTS, check_pro_rules, sources

        # Packaging comes after the paid fit, so refuse outdated Pro models before it.
        check_pro_rules(sources([args.companion], PRO_SLOTS))
    os.umask(0o077)
    if args.resume and (
        args.product != "coach" or not (args.work / ".continuity.json").is_file()
    ):
        parser.error("--resume requires the original interrupted Coach work directory")
    args.work.mkdir(exist_ok=args.resume, parents=True)
    args.models = args.work / "serving"
    args.reference = args.bin
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    clock = Clock(args)
    import pyarrow as pa

    pa.set_cpu_count(clock.report["hardware"]["threads"])
    pa.set_io_thread_count(1)
    if args.product == "pro":
        train_pro(args, clock)
        package(args, clock)
        display_pro(args, clock)
    else:
        from coach_fit import run

        run(args, clock, package, display_done)
    clock.report["totalSec"] = clock.last - clock.start
    clock.report["peakRssKiB"] = max(
        resource.getrusage(k).ru_maxrss
        for k in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN)
    )
    clock.save()
    print("Verified through Chromium", clock.report["totalSec"], flush=True)


if __name__ == "__main__":
    main()
