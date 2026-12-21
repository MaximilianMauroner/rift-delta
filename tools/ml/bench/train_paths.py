"""Time C3 path ranking on Colab or compare all path estimates on the same decisions.

Use the same driver with the reference and candidate packages on PYTHONPATH.
The timing begins after the common Parquet partition and includes reading each
role, process startup, ranking and collecting the results. Effect audits are
separate from timings and include candidates screened out by the tier rule.
"""

import argparse
import gc
import hashlib
import json
import tempfile
import time
from collections import Counter, defaultdict
from contextlib import ExitStack
from dataclasses import astuple
from pathlib import Path
from unittest.mock import patch

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from rift_ml.choices import build_paths, estimator, serve
from rift_ml.choices.extract import DECISION_FIELDS, load_decisions
from rift_ml.compute import require_colab
from threadpoolctl import threadpool_limits


def sha(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def partition(source, folder):
    """Recreate only the ordered top-level purchase columns needed by path_rank."""
    shards, writers = {}, {}
    rows = 0
    with ExitStack() as stack:
        for batch in pq.ParquetFile(source).iter_batches(batch_size=65536, columns=DECISION_FIELDS):
            batch = batch.filter(pc.equal(batch.column("kind"), "legendary"))
            rows += len(batch)
            groups = defaultdict(list)
            for i, (role, slot) in enumerate(zip(
                batch.column("role").to_pylist(), batch.column("slot").to_pylist()
            )):
                groups[role, "legendary", slot].append(i)
            for key, indexes in groups.items():
                if key not in writers:
                    shards[key] = folder / f"{len(shards)}.parquet"
                    writers[key] = stack.enter_context(
                        pq.ParquetWriter(shards[key], batch.schema, compression="zstd")
                    )
                writers[key].write_batch(batch.take(pa.array(indexes, type=pa.int32())))
    assert rows and sum(pq.ParquetFile(f).metadata.num_rows for f in shards.values()) == rows
    return shards, rows


def sequential(shards):
    """The pre-change runner consumed one role at a time in slot order."""
    for role in sorted({key[0] for key in shards}):
        builds = defaultdict(list)
        for key, file in sorted(shards.items()):
            if key[0] == role:
                for row in load_decisions(file, include_history=False):
                    builds[row.patch, row.role, row.champion].append(row)
        cells = {}
        for (version, position, champ), rows in sorted(builds.items(), key=lambda p: -len(p[1])):
            if result := serve.path_rank(rows):
                cells.setdefault(f"{version}/{position}/path/0", {})[str(champ)] = result
        yield role, len(builds), cells
        builds.clear()


def audit(stack, reference, effects, counts):
    """Capture estimates including uncertainty, support and both arm counts."""
    original = build_paths.probabilities

    def counted(*args, **kwargs):
        counts["propensityCalls"] += 1
        return original(*args, **kwargs)

    stack.enter_context(patch.object(build_paths, "probabilities", counted))
    if reference:
        independent = serve.compare_paths

        def capture(rows, path, ref):
            counts["attempts"] += 1
            result = independent(rows, path, ref)
            effects.append(digest((rows[0].match_id, path, ref, astuple(result))))
            return result

        stack.enter_context(patch.object(serve, "compare_paths", capture))
    else:
        grouped = serve.compare_alternatives

        def capture(rows, candidates, ref, *, viable, supported):
            counts["attempts"] += len(candidates)
            for path, result in grouped(rows, candidates, ref):
                if not (viable(path, result.fork) and viable(ref, result.fork)):
                    assert result.n < 40
                    counts["belowSample"] += 1
                if not supported(result.share, result.overlap, result.imbalance):
                    assert serve.tier(
                        result.delta, result.se, result.n, result.share, result.overlap, result.imbalance
                    ) == "Descriptive"
                    counts["belowBalance"] += 1
                effects.append(digest((rows[0].match_id, path, ref, astuple(result))))
                yield path, result

        stack.enter_context(patch.object(serve, "compare_alternatives", capture))


def measure(source, folder, workers, audit_effects):
    reference = not hasattr(serve, "_rank_roles")
    if workers < 1 or (reference or audit_effects) and workers != 1:
        raise ValueError("Run the reference and effect audits with one worker")
    shards, purchases = partition(source, folder)
    print("Partitioned", purchases, "purchases into", len(shards), "files", flush=True)
    effects, counts, cells = [], Counter(), {}
    with ExitStack() as stack:
        stack.enter_context(threadpool_limits(limits=1, user_api="blas"))
        if audit_effects:
            audit(stack, reference, effects, counts)
        start = time.monotonic()
        iterator = sequential(shards) if reference else serve._rank_roles(shards, workers)
        for role, groups, result in iterator:
            assert role not in counts and not cells.keys() & result.keys()
            counts[role] = groups
            cells.update(result)
            print("Ranked", role, groups, round(time.monotonic() - start, 3), flush=True)
            gc.collect()
        elapsed = time.monotonic() - start
    assert {key[0] for key in shards} <= counts.keys()
    report = {
        "implementation": "independent" if reference else "grouped",
        "sourceSha256": [sha(module.__file__) for module in (build_paths, serve)],
        "estimatorSha256": sha(estimator.__file__),
        "decisionsSha256": sha(source),
        "purchases": purchases,
        "workers": workers,
        "cellsSha256": digest(cells),
        "confidence": Counter(item["confidence"] for c in cells.values() for item in c.values()),
    }
    if audit_effects:
        assert effects
        report["effects"] = dict(
            successful=len(effects), sha256=digest(sorted(effects)),
            attempts=counts.pop("attempts"), propensityCalls=counts.pop("propensityCalls"),
        )
        if not reference:
            report["screened"] = {
                name: counts.pop(name, 0) for name in ("belowSample", "belowBalance")
            }
    else:
        report["wallSec"] = elapsed
    report["groupsByRole"] = counts
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decisions", type=Path, required=True)
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--audit-effects", action="store_true")
    parser.add_argument("--model", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    require_colab()
    if not __debug__:
        parser.error("Enable assertions for the comparison")
    with tempfile.TemporaryDirectory(prefix="c3-paths-") as tmp:
        report = measure(args.decisions, Path(tmp), args.workers, args.audit_effects)
    if args.model:
        model = serve.ChoiceModel.load(args.model)
        original = {key: value for key, value in model.cells.items() if key.endswith("/path/0")}
        assert original and digest(original) == report["cellsSha256"]
        report["verifiedAgainstManifest"] = sha(args.model / "manifest.json")
    with args.out.open("x") as stream:
        json.dump(report, stream, sort_keys=True, allow_nan=False, indent=2)
        stream.write("\n")
    print("Verified", sha(args.out), flush=True)


if __name__ == "__main__":
    main()
