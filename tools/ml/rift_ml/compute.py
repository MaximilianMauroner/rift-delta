"""Prevent accidental training or full ML replays on a shared coding machine."""

from pathlib import Path


def require_colab():
    # CLI sessions launched over SSH don't inherit the notebook's environment
    # or Python installation. These files belong to the managed Colab runtime.
    if not (
        Path("/var/colab/hostname").is_file()
        and Path("/var/colab/default-container-tag").is_file()
    ):
        raise SystemExit(
            "ML training and heavy ML work require a private Google Colab runtime. "
            "Local execution is disabled, including for smoke fits and resumes."
        )
