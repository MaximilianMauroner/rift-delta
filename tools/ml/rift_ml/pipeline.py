"""Train Coach and Pro checkpoints on Colab from retained data."""

import argparse
import json
import os
import shutil
from hashlib import file_digest
from pathlib import Path

from . import native
from .contracts.manifest import MODEL_SLOTS, verify_manifest
from .compute import require_colab

# The binaries the runner's stages call. rift-ml-lake and rift-ml-serve are not used there.
BUNDLE_BINARIES = ("ml-encode", "ml-choices")


def bundle(lake, root, target, ddragon):
    """Collect every input of the runner's default plan. Fail before copying if one is missing."""
    package = Path(__file__).parent
    verify_manifest(root / "c1_entities", "c1_entities")
    tables = [lake / f"{t}.parquet" for t in ("matches", "history", "frames", "events")]
    missing = [str(p) for p in tables if not p.is_file()]
    if not (ddragon.is_dir() and any(ddragon.iterdir())):
        missing.append(str(ddragon))
    binaries = {name: native.binary(name) for name in BUNDLE_BINARIES}
    missing += [f"rift-{name} (build worker/ first)" for name, path in binaries.items() if not path]
    if missing:
        raise FileNotFoundError("Bundle inputs missing: " + ", ".join(missing))
    target.mkdir(parents=True, exist_ok=True)
    shutil.copytree(
        package,
        target / "rift_ml",
        dirs_exist_ok=True,
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    shutil.copytree(root / "c1_entities", target / "c1_entities", dirs_exist_ok=True)
    shutil.copytree(ddragon, target / "ddragon", dirs_exist_ok=True)
    (target / "bin").mkdir(exist_ok=True)
    for path in binaries.values():
        shutil.copy(path, target / "bin")
    shutil.copy(package.parent / "colab/train_c2_world.ipynb", target)
    (target / "lake").mkdir(exist_ok=True)
    hashes = {}
    for path in tables:
        shutil.copy(path, target / "lake")
        with path.open("rb") as stream:
            hashes[path.name] = file_digest(stream, "sha256").hexdigest()
    structure_path = target / "lake/structure.parquet"
    if (lake / "structure.parquet").exists():
        shutil.copy(lake / "structure.parquet", structure_path)
    else:
        from .world_model.features import write_structure

        write_structure(lake, structure_path)
    with structure_path.open("rb") as stream:
        hashes[structure_path.name] = file_digest(stream, "sha256").hexdigest()
    (target / "lake/bundle.json").write_text(
        json.dumps(
            dict(lake=hashes, entities=verify_manifest(target / "c1_entities", "c1_entities")),
            indent=2,
        )
    )


def evaluate_oof(lake, path):
    import numpy as np
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    from .contracts.metrics import ece, log_loss

    matches = pq.read_table(lake / "matches.parquet", columns=["match_id", "blue_win"])
    games = matches["match_id"].combine_chunks()
    if len(pc.unique(games)) != len(games):
        raise ValueError("Duplicate match IDs in the lake")
    table = pq.read_table(path)
    # Codes number the matches by first appearance.
    ids = table["match_id"].combine_chunks().dictionary_encode()
    at = pc.index_in(ids.dictionary, value_set=games)
    if ids.null_count or at.null_count:
        raise KeyError("Predictions for a match that is not in the lake")
    codes = ids.indices.to_numpy()
    y = matches["blue_win"].to_numpy()[at.to_numpy()][codes]
    first = np.flatnonzero(np.diff(np.maximum.accumulate(codes), prepend=-1))
    # Keep the summation order, and so the exact scores, of a sort by match ID.
    first = first[pc.sort_indices(ids.dictionary).to_numpy()]
    with path.open("rb") as stream:
        result = dict(
            sha256=file_digest(stream, "sha256").hexdigest(), folds=len(table["fold"].unique())
        )
    for key in ("champion_only", "with_history", "probability"):
        index = slice(None) if key == "probability" else first
        p = table[key].to_numpy()[index]
        result[key] = dict(n=len(p), logLoss=log_loss(y[index], p), ece=ece(y[index], p))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("data-dir", "work-dir", "models-dir"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--pro", action="store_true")
    parser.add_argument("--coach", action="store_true")
    parser.add_argument("--device", choices=("cpu", "cuda"), help="Coach training device")
    parser.add_argument("--soloq-limit", type=int)
    parser.add_argument("--colab-bundle", type=Path)
    parser.add_argument("--reuse-lake", action="store_true")
    args = parser.parse_args()
    if not (args.pro or args.coach or args.colab_bundle):
        parser.error("Choose --pro, --coach or --colab-bundle")
    # Even a bundle-only invocation can scan the entire event table and
    # materialize the structure sidecar for training.
    require_colab()
    if args.device and not args.coach:
        parser.error("--device requires --coach")
    if args.device == "cuda":
        import torch

        if not torch.cuda.is_available():
            parser.error("--device cuda requires a GPU Colab runtime")
        # Use the same packed frame and decision storage as the measured fit.
        os.environ.setdefault("RIFT_ML_MMAP_DIR", str(args.work_dir))
    work, root = args.work_dir, args.models_dir
    root.mkdir(exist_ok=True, parents=True)
    path = root / "evaluation.json"
    report = json.loads(path.read_text()) if path.exists() else {}
    if args.pro:
        from .lake import pro
        from .pro.publish import publish

        lake = work / "pro"
        report["pro"] = pro.build(args.data_dir, lake) | publish(lake, root)
    lake = work / "soloq"
    if args.coach:
        import pyarrow.parquet as pq

        from .coach_train import train_world
        from .lake import soloq

        from .specialists import train

        if not args.reuse_lake:
            soloq.build(args.data_dir, lake, args.soloq_limit)
        counts = {p.stem: pq.ParquetFile(p).metadata.num_rows for p in lake.glob("*.parquet")}
        ddragon = args.data_dir / "raw/ddragon"
        report["coach"] = counts | train_world(lake, ddragon, root, work, device=args.device)
        report["coach"].update(train(lake, ddragon, root, work))
    if args.colab_bundle:
        bundle(lake, root, args.colab_bundle, args.data_dir / "raw/ddragon")
    if "coach" in report and (work / "oof_c2.parquet").exists():
        report["coach"]["oof"] = evaluate_oof(lake, work / "oof_c2.parquet")
    report["sha256"] = {
        slot: verify_manifest(root / slot, slot)["sha256"]
        for slot in MODEL_SLOTS
        if (root / slot).exists()
    }
    path.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(path.read_text())


if __name__ == "__main__":
    main()
