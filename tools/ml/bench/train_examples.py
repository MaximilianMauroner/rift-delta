"""Compare all C1 values in the old and batched readers on a retained Colab lake."""

import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import pyarrow as pa
from rift_ml import entities
from rift_ml.compute import require_colab


def compare(reference, observed):
    if reference.schema != observed.schema or len(reference) != len(observed):
        raise ValueError("Example coverage or schema changed")
    digest = hashlib.sha256()
    for start in range(0, len(reference), 32768):
        left, right = [
            table.slice(start, 32768).combine_chunks() for table in (reference, observed)
        ]
        if not left.drop(["profile"]).equals(right.drop(["profile"])):
            raise ValueError(f"Different example IDs or choices at block {start}")
        values = [t["profile"].combine_chunks().flatten().to_numpy() for t in (left, right)]
        np.testing.assert_array_equal(*(v.view(np.uint32) for v in values))
        # A fixed layout makes the evidence independent of the source row groups.
        for batch in left.to_batches():
            digest.update(batch.serialize())
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lake", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=6)
    parser.add_argument("--reverse", action="store_true")
    args = parser.parse_args()
    require_colab()
    pa.set_cpu_count(args.threads)
    pa.set_io_thread_count(1)
    readers = {
        "reference": lambda: entities.Examples.collect(entities.examples(args.lake)),
        "batched": lambda: entities.collect_examples(args.lake),
    }
    results, elapsed = {}, {}
    for name in reversed(readers) if args.reverse else readers:
        start = time.monotonic()
        results[name] = readers[name]().table
        elapsed[name] = time.monotonic() - start
        print(name, len(results[name]), elapsed[name], flush=True)
    checked = compare(results["reference"], results["batched"])
    report = dict(
        rows=len(results["reference"]), fields=results["reference"].column_names,
        referenceSha256=checked, wallSec=elapsed, threads=args.threads, order=list(results),
    )
    with args.out.open("x") as stream:
        json.dump(report, stream, indent=2, allow_nan=False)
        stream.write("\n")
    print("Verified", checked)


if __name__ == "__main__":
    main()
