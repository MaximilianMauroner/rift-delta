"""Locate optional Rust binaries built from worker/ml-*.

Set RIFT_ML_NATIVE=0 to force the Python path, or RIFT_ML_NATIVE=require to fail instead of
falling back to slow Python when a binary is missing. RIFT_ML_NATIVE_DIR overrides the binary
directory; otherwise worker/target/release is used when it exists.
"""

import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


def binary(name):
    """Return the path of rift-<name>, or None when native execution is disabled or unbuilt."""
    mode = os.getenv("RIFT_ML_NATIVE", "1")
    if mode == "0":
        return None
    folder = os.getenv("RIFT_ML_NATIVE_DIR")
    candidates = [Path(folder)] if folder else [ROOT / "worker/target/release"]
    for directory in candidates:
        path = directory / f"rift-{name}"
        if path.is_file() and os.access(path, os.X_OK):
            return path
    found = shutil.which(f"rift-{name}") if not folder else None
    if found is None and mode == "require":
        raise FileNotFoundError(
            f"rift-{name} is required but missing or not executable in "
            + ", ".join(map(str, candidates))
        )
    return Path(found) if found else None


def run(name, *args):
    path = binary(name)
    if path is None:
        raise FileNotFoundError(f"rift-{name} is not built")
    subprocess.run([str(path), *map(str, args)], check=True)
