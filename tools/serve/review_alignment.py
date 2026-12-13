"""Bind forward predictions to the exact input arrays used to train the timeline."""

import hashlib
import json

import numpy as np


def fingerprint(root):
    digest = hashlib.sha256()
    for name in ("games.npz", "frames.npy", "changes.jsonl"):
        with (root / name).open("rb") as stream:
            digest.update(hashlib.file_digest(stream, "sha256").digest())
    return digest.hexdigest()


def validate_alignment(root, output):
    with np.load(output / "alignment.npz") as aligned:
        digest = fingerprint(root)
        if "corpus" not in aligned or aligned["corpus"].item() != digest:
            raise ValueError(
                "Forward forecasts require the original review features. Rebuild the forward study."
            )
    return digest


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def validate_forecasts(root, path, *, stage="adjusted.npy"):
    """Reject partial rebuilds that mix forecast stages from different studies."""
    if path.name != stage:
        raise ValueError(f"Expected {stage}, received {path.name}")
    digest = validate_alignment(root, path.parent)
    report = json.loads(path.with_name("adjusted.json").read_bytes())
    if report["corpus"] != digest:
        raise ValueError("Report and review corpus disagree")
    for name in ("oof.npy", "pregame.npy", "calibrated.npy", "adjusted.npy"):
        if report["predictions"][name] != file_hash(path.with_name(name)):
            raise ValueError(f"Stale forward forecasts: {name}")
    return report["corpus"]
