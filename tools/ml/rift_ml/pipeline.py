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


def _filled(path):
    return path.is_file() and path.stat().st_size > 0


def require_clean(target):
    """Leftovers of an older bundle would be uploaded and used, so never build over them."""
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise FileExistsError(f"{target} is not empty. Choose a new folder for the bundle")


def _patch_files_missing(lake, ddragon):
    """(patches the lake needs, their missing or empty Data Dragon files)."""
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    from .lake.ddragon import resolve_ddragon_patch_dir

    table = pq.read_table(lake / "matches.parquet", columns=["patch"])
    patches, missing = sorted(pc.unique(table["patch"]).to_pylist()), []
    for patch in patches:
        try:
            folder = resolve_ddragon_patch_dir(ddragon, patch)
        except OSError:
            missing.append(f"{ddragon}/{patch}")
            continue
        if folder == Path(ddragon):  # Copying it would lose the version in its name.
            missing.append(f"{ddragon} (a single patch; pass the folder that holds the patches)")
            continue
        files = (folder / "championFull.json", folder / "item.json")
        missing += [str(p) for p in files if not _filled(p)]
    return patches, missing


def _structure_problem(lake):
    """Why an existing structure.parquet cannot be bundled, or None. Without one it is built."""
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    path = lake / "structure.parquet"
    if not path.exists():
        return None
    try:
        ids = pq.read_table(path, columns=["match_id", "timestamp_ms", "code"])["match_id"]
        known = pq.read_table(lake / "matches.parquet", columns=["match_id"])["match_id"]
    except (OSError, ValueError, KeyError):
        return f"{path} (unreadable; delete it to build it again)"
    if not len(ids) or not pc.all(pc.is_in(ids, value_set=known.combine_chunks())).as_py():
        return f"{path} (empty or from another lake; delete it to build it again)"
    return None


def bundle(lake, root, target, ddragon):
    """Collect every input of the runner's default plan. Fail before copying if one is missing.

    lake/bundle.json, written last, lists every file with its digest and the patches the
    matches need. The runner compares the bundle with it before it opens a session.
    """
    package = Path(__file__).parent
    require_clean(target)
    verify_manifest(root / "c1_entities", "c1_entities")
    tables = [lake / f"{t}.parquet" for t in ("matches", "history", "frames", "events")]
    needed = [*tables, root / "c1_entities/embeddings.npz"]
    missing, patches = [str(p) for p in needed if not _filled(p)], []
    if _filled(tables[0]) and (problem := _structure_problem(lake)):
        missing.append(problem)
    if not ddragon.is_dir():
        missing.append(f"{ddragon} (not a folder)")
    elif _filled(tables[0]):
        patches, files = _patch_files_missing(lake, ddragon)
        missing += files
    binaries = []
    for name in BUNDLE_BINARIES:
        try:
            path = native.binary(name)
        except FileNotFoundError:
            path = None
        if path is None or not _filled(path):
            missing.append(f"rift-{name} (build worker/ first)")
        else:
            binaries.append(path)
    if missing:
        raise FileNotFoundError("Bundle inputs missing: " + ", ".join(missing))
    shutil.copytree(
        package,
        target / "rift_ml",
        dirs_exist_ok=True,
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    shutil.copytree(root / "c1_entities", target / "c1_entities")
    shutil.copytree(ddragon, target / "ddragon")
    (target / "bin").mkdir()
    for path in binaries:
        shutil.copy(path, target / "bin")
    shutil.copy(package.parent / "colab/train_c2_world.ipynb", target)
    (target / "lake").mkdir()
    for path in tables:
        shutil.copy(path, target / "lake")
    structure_path = target / "lake/structure.parquet"
    if (lake / "structure.parquet").exists():
        shutil.copy(lake / "structure.parquet", structure_path)
    else:
        from .world_model.features import write_structure

        write_structure(lake, structure_path)
    files = {}
    for path in sorted(p for p in target.rglob("*") if p.is_file()):
        with path.open("rb") as stream:
            files[str(path.relative_to(target))] = file_digest(stream, "sha256").hexdigest()
    (target / "lake/bundle.json").write_text(
        json.dumps(
            dict(
                lake={Path(n).name: d for n, d in files.items() if n.startswith("lake/")},
                entities=verify_manifest(target / "c1_entities", "c1_entities"),
                patches=patches,
                files=files,
            ),
            indent=2,
        )
        + "\n"
    )

def evaluate_oof(lake, path):
    import numpy as np
    import pyarrow.parquet as pq

    from .contracts.metrics import ece, log_loss

    matches = pq.read_table(lake / "matches.parquet", columns=["match_id", "blue_win"])
    labels = dict(zip(matches["match_id"].to_pylist(), matches["blue_win"].to_pylist()))
    table = pq.read_table(path)
    ids = table["match_id"].to_pylist()
    y = np.array([labels[i] for i in ids])
    _, first = np.unique(ids, return_index=True)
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
    if args.colab_bundle:
        require_clean(args.colab_bundle)  # Before hours of training, not after.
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
