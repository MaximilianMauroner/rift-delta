"""Time a complete C3 Parquet fit with a fixed worker limit on private Colab.

Use fresh processes for each worker count. Both include partitioning, path
ranking, every group fit and its checkpoint, and model export. The source
files and serialized results are checked outside the timer.
"""

import argparse
import hashlib
import json
import os
import tempfile
import time
from pathlib import Path

from train_check import sha


class Groups:
    def __init__(self, root):
        self.root = root
        self.requested = set()
        self.saved = {}

    def load(self, key):
        assert key not in self.requested
        self.requested.add(key)
        return None

    def save(self, key, model):
        assert key in self.requested and key not in self.saved
        folder = self.root / str(len(self.saved))
        model.export(folder)
        self.saved[key] = (folder, sha(folder / "manifest.json"))

    def verify(self):
        from rift_ml.contracts.manifest import verify_manifest

        assert self.requested and self.requested == self.saved.keys()
        rows = []
        for key, (folder, expected) in sorted(self.saved.items()):
            assert sha(folder / "manifest.json") == expected
            verify_manifest(folder, "c3_choices")
            rows.append((key, expected))
        return hashlib.sha256(json.dumps(rows).encode()).hexdigest()


def measure(args, work):
    import pyarrow.parquet as pq
    from review_refresh import meter
    from rift_ml.choices import build_paths, estimator, serve
    from rift_ml.choices.extract import _kits
    from rift_ml.contracts.manifest import verify_manifest

    report = {
        "cpus": sorted(os.sched_getaffinity(0)),
        "workers": args.workers,
        "decisions": pq.ParquetFile(args.decisions).metadata.num_rows,
        "matches": pq.ParquetFile(args.lake / "matches.parquet").metadata.num_rows,
        "decisionsSha256": sha(args.decisions),
        "embeddingsSha256": sha(args.embeddings),
        "sourceSha256": [sha(Path(m.__file__)) for m in (build_paths, estimator, serve)],
    }
    kits = _kits(args.lake, args.ddragon, None)
    progress = Groups(work)
    model_dir = work / "model"
    with meter(report):
        start = time.monotonic()
        model = serve.fit_choices_parquet(args.decisions, kits, args.embeddings, progress=progress)
        model.export(model_dir)
        report["wallSec"] = time.monotonic() - start
    verify_manifest(model_dir, "c3_choices")
    report.update(
        groupsSha256=progress.verify(), groups=len(progress.saved),
        manifestSha256=sha(model_dir / "manifest.json"),
        cells=len(model.cells), arrays=len(model.arrays),
    )
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("decisions", "ddragon", "lake", "embeddings", "out"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--workers", type=int, required=True)
    args = parser.parse_args()
    from rift_ml.compute import require_colab

    require_colab()
    if not __debug__ or args.out.exists() or not 1 <= args.workers <= len(os.sched_getaffinity(0)):
        parser.error("Use a new report, enable assertions and choose an available worker count")
    os.environ["RIFT_ML_WORKERS"] = str(args.workers)
    with tempfile.TemporaryDirectory(prefix="c3-workers-") as tmp:
        report = measure(args, Path(tmp))
    with args.out.open("x") as stream:
        json.dump(report, stream, sort_keys=True, indent=2, allow_nan=False)
        stream.write("\n")
    print("Verified", sha(args.out), flush=True)


if __name__ == "__main__":
    main()
