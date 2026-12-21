"""Build the patch catalog for the full lake, fitting on completed early games only."""

import argparse
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import torch

from . import catalog, collect_examples, pretrain
from ..compute import require_colab


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lake", type=Path, required=True)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=Path(".agents/artifacts/models/c1_entities"))
    parser.add_argument("--epochs", type=int, default=10)
    parser.add_argument("--before-ms", type=int)
    args = parser.parse_args()
    require_colab()
    torch.set_num_threads(2)
    matches = pq.read_table(args.lake / "matches.parquet", columns=["patch", "creation_ms"])
    if not len(matches):
        parser.error("No games in the retained lake")
    cutoff = args.before_ms
    if cutoff is None:
        starts = matches["creation_ms"].to_numpy()
        pivot = int(0.6 * len(starts))
        cutoff = np.partition(starts, pivot)[pivot]
    rows = collect_examples(args.lake, before_ms=cutoff)
    if not len(rows):
        parser.error("No completed games before the requested cutoff")
    data = catalog(args.ddragon, set(matches["patch"].unique().to_pylist()))
    pretrain(rows, data, args.epochs).export(args.output)


if __name__ == "__main__":
    main()
