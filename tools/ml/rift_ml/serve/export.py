"""Copy verified checkpoints into a slim serving bundle.

Only model slot directories are copied, and each is verified against its manifest first.
Files no server reads are dropped and that slot's manifest is rewritten, so the bundle still
passes `verify_manifest`. Both servers load `p2_rapm` from `model.json` alone
(`serve/pro.py load_pro`, `worker/ml-serve/src/pro.rs`). `parameters.npz` holds the training
posterior (about 163 MB) and would only add cold-start hashing.

Every slot in MODEL_SLOTS must be present unless `allow_partial` is set, and c2_world must
name the bundled c1_entities checkpoint. Pro slots must carry the current Pro rules version:
older ones were trained on games that these rules read differently. Coach and Pro roots may be
separate (`--pro-models`): each slot is taken from whichever root holds it, and a slot in both
is an error. `--ddragon` with `--catalog-out` also writes the Data Dragon kit catalog
(`lake.catalog_export`).

Run: ``python -m rift_ml.serve.export --models SRC [--pro-models SRC] --out DEST
[--allow-partial] [--ddragon DIR --catalog-out DIR]``.
"""

import argparse
import json
import shutil
from pathlib import Path

from ..contracts.manifest import MODEL_SLOTS, verify_manifest, write_manifest
from ..lake import catalog_export
from ..lake.pro import RULES_VERSION

UNSERVED = {"p2_rapm": ("parameters.npz",)}
PRO_SLOTS = ("p1_state_space", "p2_rapm", "p3_pro_draft", "p4_style")


def sources(roots, slots):
    """{slot: source directory} across roots; a slot found in two roots is ambiguous."""
    found = {}
    for slot in slots:
        hits = [root / slot for root in roots if (root / slot / "manifest.json").is_file()]
        if len(hits) > 1:
            raise ValueError(f"{slot} is in more than one root: {', '.join(map(str, hits))}")
        if hits:
            found[slot] = hits[0]
    return found


def check_entities(found):
    """c2_world must have been trained on the c1_entities checkpoint it ships with."""
    if "c2_world" not in found:
        return
    if "c1_entities" not in found:
        raise ValueError("c2_world needs its c1_entities checkpoint in the bundle")
    c1 = verify_manifest(found["c1_entities"], "c1_entities")
    metadata = json.loads((found["c2_world"] / "metadata.json").read_text())
    if metadata.get("entities") != c1:
        raise ValueError("c2_world/metadata.json entities differ from c1_entities/manifest.json")


def check_pro_rules(found):
    """Pro slots must be trained under the Pro rules this code uses."""
    for slot in PRO_SLOTS:
        if slot not in found:
            continue
        rules = json.loads((found[slot] / "model.json").read_text()).get("rulesVersion")
        if rules != RULES_VERSION:
            raise ValueError(
                f"{found[slot]} was built with Pro rules {rules}, this code needs "
                f"{RULES_VERSION}. Rebuild the Pro models first."
            )


def export(
    models,
    out,
    slots=MODEL_SLOTS,
    *,
    pro_models=None,
    allow_partial=False,
    ddragon=None,
    catalog_out=None,
):
    models, out = Path(models), Path(out)
    if (ddragon is None) != (catalog_out is None):
        raise ValueError("--ddragon and --catalog-out go together")
    roots = [models] + ([Path(pro_models)] if pro_models else [])
    found = sources(roots, slots)
    missing = [slot for slot in slots if slot not in found]
    if missing and not allow_partial:
        raise FileNotFoundError(
            f"Missing model slots: {', '.join(missing)} (pass --allow-partial to export anyway)"
        )
    for slot, source in found.items():
        verify_manifest(source, slot)
    check_entities(found)
    check_pro_rules(found)
    if out.exists() and any(out.iterdir()):
        raise FileExistsError(f"{out} is not empty")
    out.mkdir(parents=True, exist_ok=True)
    report = {}
    for slot, source in found.items():
        target = out / slot
        # Slot directories may be symlinks into retained runs; copy real files.
        shutil.copytree(source.resolve(), target)
        dropped = [name for name in UNSERVED.get(slot, ()) if (target / name).is_file()]
        for name in dropped:
            (target / name).unlink()
        manifest = write_manifest(target, slot) if dropped else verify_manifest(target, slot)
        size = sum(p.stat().st_size for p in target.rglob("*") if p.is_file())
        report[slot] = dict(
            bytes=size, dropped=dropped, files=sorted(manifest["sha256"]), source=str(source)
        )
    result = dict(slots=report, missing=missing)
    if ddragon is not None:
        result["catalog"] = dict(
            out=str(catalog_out), patches=catalog_export.export(ddragon, catalog_out)
        )
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--models", type=Path, required=True)
    parser.add_argument("--pro-models", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--allow-partial", action="store_true")
    parser.add_argument("--ddragon", type=Path)
    parser.add_argument("--catalog-out", type=Path)
    result = export(**vars(parser.parse_args()))
    total = sum(r["bytes"] for r in result["slots"].values())
    print(json.dumps(result | {"totalBytes": total}, indent=2))
