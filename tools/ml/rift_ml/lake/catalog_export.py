"""Export each retained Data Dragon patch's KitCatalog for native consumers.

Layout: ``<out>/index.json`` lists patch directory names in ``resolve_ddragon_patch_dir``
order. ``<out>/<patch-dir>.json`` holds one ``KitCatalog`` with every field, the
patch's ``item.json`` ``data`` store and its rune rows. Floats keep Python ``repr``
so Rust parses them without rounding.

Run: ``python -m rift_ml.lake.catalog_export --ddragon data/raw/ddragon --out DIR``.
"""

import argparse
import json
from pathlib import Path

import numpy as np

from .ddragon import load_kit_catalog, resolve_ddragon_patch_dir, rune_rows

VERSION = 1


def _plain(value):
    if isinstance(value, np.ndarray):
        return value.tolist()
    if isinstance(value, (np.floating, np.integer, np.bool_)):
        return value.item()
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value


def _profile(p):
    return {k: _plain(getattr(p, k)) for k in p.__dataclass_fields__}


def catalog_json(ddragon, patch_dir):
    catalog = load_kit_catalog(ddragon, patch=patch_dir.name)
    rows = rune_rows(patch_dir.name, ddragon)
    return dict(
        version=VERSION,
        patch=catalog.patch,
        champions={str(k): _profile(v) for k, v in catalog.champions.items()},
        items={str(k): _profile(v) for k, v in catalog.items.items()},
        champion_id_by_name=catalog.champion_id_by_name,
        champion_mean=_plain(catalog.champion_mean),
        champion_std=_plain(catalog.champion_std),
        item_mean=_plain(catalog.item_mean),
        item_std=_plain(catalog.item_std),
        rune_rows={str(k): _plain(v) for k, v in rows.items()},
        store=json.loads((patch_dir / "item.json").read_bytes())["data"],
    )


def patch_dirs(ddragon):
    latest = resolve_ddragon_patch_dir(ddragon)
    root = latest.parent if latest != Path(ddragon) else Path(ddragon)
    found = [
        p
        for p in root.iterdir()
        if p.is_dir() and (p / "championFull.json").exists() and (p / "item.json").exists()
    ]
    return sorted(found, key=lambda p: tuple(int(x) if x.isdigit() else 0 for x in p.name.split(".")))


def export(ddragon, out):
    ddragon, out = Path(ddragon), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    names = []
    for folder in patch_dirs(ddragon):
        (out / f"{folder.name}.json").write_text(json.dumps(catalog_json(ddragon, folder)))
        names.append(folder.name)
    latest = resolve_ddragon_patch_dir(ddragon)
    root = latest.parent if latest != Path(ddragon) else Path(ddragon)
    # Every subdirectory name, so consumers can tell an incomplete patch (FileNotFoundError)
    # from one outside the retained catalog (UnsupportedPatch).
    directories = sorted(p.name for p in root.iterdir() if p.is_dir())
    (out / "index.json").write_text(
        json.dumps(dict(version=VERSION, patches=names, directories=directories))
    )
    return names


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    print(export(**vars(parser.parse_args())))
