"""Build the patch catalog for the full lake, fitting on completed early games only."""

import argparse
from pathlib import Path

import pyarrow.parquet as pq
import torch

from . import catalog, examples, pretrain


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lake", type=Path, required=True)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=Path(".agents/artifacts/models/c1_entities"))
    parser.add_argument("--epochs", type=int, default=10)
    parser.add_argument("--before-ms", type=int)
    args = parser.parse_args()
    torch.set_num_threads(2)
    matches = pq.read_table(
        args.lake / "matches.parquet", columns=["match_id", "patch", "creation_ms", "end_ms"]
    ).to_pylist()
    starts = sorted(m["creation_ms"] for m in matches)
    cutoff = args.before_ms or starts[int(0.6 * len(starts))]
    ids = {m["match_id"] for m in matches if m["end_ms"] < cutoff}
    data = catalog(args.ddragon, {m["patch"] for m in matches})
    pretrain(list(examples(args.lake, ids)), data, args.epochs).export(args.output)


if __name__ == "__main__":
    main()
