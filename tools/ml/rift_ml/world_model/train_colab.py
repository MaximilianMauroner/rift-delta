"""Run from the repo with PYTHONPATH=tools/ml."""

import argparse
import json
from hashlib import file_digest
from pathlib import Path

import torch

from rift_ml import entities
from rift_ml.compute import require_colab
from rift_ml.contracts.manifest import holdout_receipt
from rift_ml.world_model.features import assign_roles, read_games
from rift_ml.world_model.train import fit, score, split


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lake", type=Path, required=True)
    parser.add_argument("--entities", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=Path(".agents/artifacts/models/c2_world"))
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--width", type=int, choices=(128, 160, 192), default=128)
    parser.add_argument("--layers", type=int, choices=(4, 5, 6), default=4)
    parser.add_argument("--trees", type=int, default=1000)
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=32)
    args = parser.parse_args()
    require_colab()
    torch.set_num_threads(2)
    data = entities.load(args.entities)
    bundle = args.lake / "bundle.json"
    if bundle.exists():
        spec = json.loads(bundle.read_text())
        if spec["entities"] != json.loads((args.entities / "manifest.json").read_text()):
            raise ValueError("Bundle C1 mismatch")
        # structure.parquet (features.write_structure) or events.parquet supply v0.2 structure
        # counters; bundles without either train without them.
        tables = ["matches", "history", "frames"]
        for extra in ("structure", "events"):
            if extra + ".parquet" in spec["lake"]:
                tables.append(extra)
            elif (args.lake / (extra + ".parquet")).exists():
                raise ValueError(f"Bundle lacks a {extra} digest")
        for table in tables:
            name = table + ".parquet"
            with (args.lake / name).open("rb") as stream:
                if file_digest(stream, "sha256").hexdigest() != spec["lake"][name]:
                    raise ValueError(f"Bundle digest mismatch for {name}")
    train, test = split(read_games(args.lake, data), 0.9)
    config = {
        "device": "cuda" if torch.cuda.is_available() else "cpu",
        "d": args.width,
        "layers": args.layers,
        "epochs": args.epochs,
        "trees": args.trees,
        "batch_size": args.batch_size,
    }
    if args.smoke:
        config.update(device="cpu", epochs=1, d=32, trees=20)
    runtime = fit(train, data, **config)
    for game in test:
        assign_roles(game, runtime.role_prior)
    metrics = score(runtime, test, device=config["device"])
    metadata = {
        "config": config,
        "metrics": metrics,
        "holdout": holdout_receipt([game.match["match_id"] for game in test]),
        "entities": json.loads((args.entities / "manifest.json").read_text()),
    }
    runtime.export(args.output, test[0].x, metadata)
    print(json.dumps(metadata))


if __name__ == "__main__":
    main()
