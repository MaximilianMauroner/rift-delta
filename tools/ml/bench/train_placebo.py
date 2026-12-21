"""Time all 64 randomized C3 checks on the two most common first-item choices."""

import argparse
import hashlib
import json
import os
import time
from collections import Counter
from pathlib import Path

from rift_ml.compute import require_colab
from train_check import sha


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decisions", type=Path, required=True)
    parser.add_argument("--workers", type=int, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    require_colab()
    if not __debug__ or args.out.exists() or not 1 <= args.workers <= len(os.sched_getaffinity(0)):
        parser.error("Use a new report, enable assertions and choose an available worker count")
    import numpy as np
    from review_refresh import meter
    from rift_ml.choices import estimator, validation
    from rift_ml.choices.extract import load_decisions

    items = load_decisions(
        args.decisions, filters=[("kind", "=", "legendary"), ("slot", "=", 1)],
        include_history=False,
    )
    a, b = [v for v, _ in Counter(r.action for r in items).most_common(2)]
    pair = [r for r in items if r.action in (a, b)]
    data = (
        [r.controls() for r in pair],
        np.array([int(r.action == a) for r in pair]),
        [r.win for r in pair],
        [r.match for r in pair],
        [r.player for r in pair],
        np.array([r.z0 for r in pair]),
    )
    report = {
        "purchases": len(items), "sample": len(pair), "draws": 64,
        "cpus": sorted(os.sched_getaffinity(0)), "workers": args.workers,
        "decisionsSha256": sha(args.decisions),
        "estimatorSha256": sha(Path(estimator.__file__)),
        "validationSha256": sha(Path(validation.__file__)),
    }
    del pair, items
    print("Randomized check on", report["sample"], "purchases with", args.workers, "workers", flush=True)
    # The original serial implementation has no workers argument.
    kwargs = {"workers": args.workers} if args.workers > 1 else {}
    os.environ["RIFT_ML_WORKERS"] = str(args.workers)
    with meter(report):
        start = time.monotonic()
        effects = validation.random_item_placebo(*data, draws=64, seed=0, **kwargs)
        report["wallSec"] = time.monotonic() - start
    assert effects.shape == (64,) and np.isfinite(effects).all()
    report["effectsSha256"] = hashlib.sha256(effects.tobytes()).hexdigest()
    with args.out.open("x") as stream:
        json.dump(report, stream, sort_keys=True, indent=2, allow_nan=False)
        stream.write("\n")
    print("Verified", sha(args.out), report["wallSec"], report["cpuSec"], report["peakTreeRssBytes"])


if __name__ == "__main__":
    main()
