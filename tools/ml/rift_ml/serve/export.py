"""Copy verified checkpoints into a slim serving bundle.

Only model slot directories are copied, and each is verified against its manifest first.
Files no server reads are dropped and that slot's manifest is rewritten, so the bundle still
passes `verify_manifest`. Both servers load `p2_rapm` from `model.json` alone
(`serve/pro.py load_pro`, `worker/ml-serve/src/pro.rs`). `parameters.npz` holds the training
posterior (about 163 MB) and would only add cold-start hashing.

Run: ``python -m rift_ml.serve.export --models SRC --out DEST``.
"""

import argparse
import json
import shutil
from pathlib import Path

from ..contracts.manifest import MODEL_SLOTS, verify_manifest, write_manifest

UNSERVED = {"p2_rapm": ("parameters.npz",)}


def export(models, out, slots=MODEL_SLOTS):
    models, out = Path(models), Path(out)
    if out.exists() and any(out.iterdir()):
        raise FileExistsError(f"{out} is not empty")
    out.mkdir(parents=True, exist_ok=True)
    report = {}
    for slot in slots:
        source = models / slot
        if not (source / "manifest.json").is_file():
            continue
        verify_manifest(source, slot)
        target = out / slot
        # Slot directories may be symlinks into retained runs; copy real files.
        shutil.copytree(source.resolve(), target)
        dropped = [name for name in UNSERVED.get(slot, ()) if (target / name).is_file()]
        for name in dropped:
            (target / name).unlink()
        manifest = write_manifest(target, slot) if dropped else verify_manifest(target, slot)
        size = sum(p.stat().st_size for p in target.rglob("*") if p.is_file())
        report[slot] = dict(bytes=size, dropped=dropped, files=sorted(manifest["sha256"]))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--models", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    result = export(**vars(parser.parse_args()))
    print(json.dumps(result | {"totalBytes": sum(r["bytes"] for r in result.values())}, indent=2))
