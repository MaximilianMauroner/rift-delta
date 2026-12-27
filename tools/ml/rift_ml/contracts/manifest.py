"""One directory per slot. Verify against a trusted manifest before loading."""

import json
from hashlib import file_digest, sha256
from pathlib import Path
from typing import Protocol

import numpy as np

MODEL_SLOTS = (
    "c1_entities",
    "c2_world",
    "c3_choices",
    "c4_draft",
    "c5_ratings",
    "p1_state_space",
    "p2_rapm",
    "p3_pro_draft",
    "p4_style",
)


class Predictor(Protocol):
    def predict(self, features: dict[str, np.ndarray]) -> dict[str, np.ndarray]: ...


class Checkpoint(Protocol):
    def export(self, directory: Path) -> None: ...


def _manifest(root, slot):
    if slot not in MODEL_SLOTS:
        raise ValueError("Unknown model slot")
    files = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("Linked checkpoint file")
        if path.is_dir() or path == root / "manifest.json":
            continue
        if path.suffix not in {".onnx", ".npz", ".json", ".lgb", ".txt"}:
            raise ValueError(f"Unsupported checkpoint {path}")
        with path.open("rb") as f:
            if f.read(1) == b"\x80":
                raise ValueError("Pickle payload")
            f.seek(0)
            files[path.relative_to(root).as_posix()] = file_digest(f, "sha256").hexdigest()
        if path.suffix == ".npz":
            with np.load(path, allow_pickle=False) as archive:
                for key in archive.files:
                    archive[key]
    if not files:
        raise ValueError("Missing checkpoint files")
    return dict(version=1, slot=slot, sha256=files)


def write_manifest(directory, slot):
    root = Path(directory)
    data = _manifest(root, slot)
    (root / "manifest.json").write_text(json.dumps(data, indent=2) + "\n")
    return data


def verify_manifest(directory, slot=None):
    root = Path(directory)
    data = json.loads((root / "manifest.json").read_text())
    if data != _manifest(root, slot or data.get("slot")):
        raise ValueError("Checkpoint digest or slot mismatch")
    return data


def holdout_receipt(match_ids):
    """Bind the ordered C2 test games to the checkpoint without publishing match IDs."""
    return dict(count=len(match_ids), sha256=sha256(json.dumps(match_ids).encode()).hexdigest())
