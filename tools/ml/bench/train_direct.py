"""Compare direct C3 fits on Colab using the same ordered purchase decisions.

Run once per implementation by selecting its package on PYTHONPATH. Time the
direct comparisons inside the actual group fit, including purchase eligibility,
and verify the complete group models. No individual purchases leave the runtime.
"""

import argparse
import hashlib
import json
import tempfile
import time
from collections import Counter, defaultdict
from pathlib import Path
from unittest.mock import patch

from rift_ml.choices import estimator, serve
from rift_ml.choices.extract import _kits, load_decisions
from rift_ml.compute import require_colab
from threadpoolctl import threadpool_limits
from train_check import sha


@threadpool_limits.wrap(limits=1, user_api="blas")
def measure(rows, kits, embeddings, *, audit_solver=False):
    pool = estimator.PatchPool(kits.changes)
    serve._init_fit_worker(kits, embeddings, pool, gates=True)
    groups = defaultdict(list)
    for r in rows:
        groups[r.patch, r.role].append(r)
    counts = Counter()
    effects = hashlib.sha256()
    steps = hashlib.sha256()
    calls = serve.direct
    solve = estimator.logistic

    def logistic(*args, **kwargs):
        counts["logisticFits"] += 1
        if not audit_solver:
            return solve(*args, **kwargs)
        try:
            fitted = solve(*args, **kwargs)
        except ValueError as exc:
            steps.update(str(exc).encode())
            raise
        for array in fitted:
            steps.update(str((array.shape, array.dtype)).encode())
            steps.update(array.tobytes())
        return fitted

    def compare(pair, a, b, kit):
        start = time.monotonic()
        answer = calls(pair, a, b, kit)
        counts["directSec"] += time.monotonic() - start
        counts["attempts"] += 1
        counts["supported"] += int(answer is not None)
        effects.update(json.dumps((pair[0].champion, a, b, answer), allow_nan=False).encode())
        return answer

    cells, arrays = {}, {}
    with patch.object(serve, "direct", compare), patch.object(estimator, "logistic", logistic):
        start = time.monotonic()
        for version, role in sorted(groups):
            own = groups[version, role]
            earlier = [r for p in pool.sources(version) for r in groups.get((p, role), ())]
            key, cell, weights = serve._fit_group_worker(((version, role, "legendary", 1), own, earlier))
            cells[key] = cell
            arrays.update(weights)
            print("Fit", key, len(own), round(time.monotonic() - start, 3), flush=True)
        elapsed = time.monotonic() - start
    assert 0 < counts["supported"] <= counts["attempts"] and 0 < counts["directSec"] <= elapsed
    with tempfile.TemporaryDirectory() as output:
        serve.ChoiceModel(cells, arrays).export(output)
        manifest = sha(Path(output) / "manifest.json")
    report = {
        **counts, "groups": len(cells), "arrays": len(arrays),
        "purchases": len(rows), "effectsSha256": effects.hexdigest(), "manifestSha256": manifest,
    }
    if audit_solver:
        # Hashing the fitted coefficients, Hessians and residuals is outside
        # the timing study. Do not mix the two types of run.
        del report["directSec"]
        report["fitsSha256"] = steps.hexdigest()
    else:
        report["groupSec"] = elapsed
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audit-solver", action="store_true")
    for key in ("decisions", "ddragon", "lake", "embeddings", "out"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    require_colab()
    if not __debug__:
        parser.error("Enable assertions for the comparison")
    kits = _kits(args.lake, args.ddragon, None)
    rows = load_decisions(args.decisions, filters=[("kind", "=", "legendary"), ("slot", "=", 1)])
    result = measure(rows, kits, args.embeddings, audit_solver=args.audit_solver)
    result["estimatorSha256"] = sha(Path(estimator.__file__))
    result["decisionsSha256"] = sha(args.decisions)
    result["embeddingsSha256"] = sha(args.embeddings)
    with args.out.open("x") as stream:
        json.dump(result, stream, sort_keys=True, indent=2, allow_nan=False)
        stream.write("\n")
    print("Verified", sha(args.out))


if __name__ == "__main__":
    main()
