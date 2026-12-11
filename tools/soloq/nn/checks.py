"""The two properties every reported number of the timeline Transformer depends on.

train.py runs both on real matches before the first step and again on the trained model, and
stops when one fails. The unit tests run them on a synthetic batch.
"""

from __future__ import annotations

import torch

from batches import swap_sides
from corpus import E_TIME
from model import TimelineModel, neutral_probability

SYMMETRY_TOLERANCE = 1e-5
FRAME_INPUTS = ("players", "items", "team", "soul", "v5")


def replace_after(batch: dict[str, torch.Tensor], cut_ms: torch.Tensor, generator: torch.Generator) -> dict[str, torch.Tensor]:
    """Copy of `batch` in which every frame and event after `cut_ms` (one time per match) holds the
    content of a random other frame or event. Times and padding stay, so the sequence keeps its order."""
    out = dict(batch)
    for mask_name, time, names in (("frame_mask", batch["frame_ms"], FRAME_INPUTS),
                                   ("event_mask", batch["events"][..., E_TIME], ("events",))):
        mask = batch[mask_name]
        later = mask & (time > cut_ms[:, None])
        valid = mask.nonzero()
        if len(valid) == 0 or not later.any():
            continue
        source = valid[torch.randint(len(valid), (int(later.sum()),), generator=generator).to(valid.device)]
        for name in names:
            value = batch[name].clone()
            value[later] = batch[name][source[:, 0], source[:, 1]]
            if name == "events":
                value[..., E_TIME] = time
            out[name] = value
    return out


@torch.no_grad()
def leakage_gap(model: TimelineModel, batch: dict[str, torch.Tensor], seed: int = 0) -> tuple[float, float]:
    """Cut each match at its middle frame and replace everything after the cut. Returns the largest
    change of a logit at or before the cut, which must be exactly 0, and the largest change after
    it, which must not be 0 (otherwise the replacement did nothing)."""
    model.eval()
    mask, frame_ms = batch["frame_mask"], batch["frame_ms"]
    middle = (mask.sum(dim=1) - 1).clamp(min=0) // 2
    cut_ms = frame_ms.gather(1, middle[:, None])[:, 0]
    changed = replace_after(batch, cut_ms, torch.Generator().manual_seed(seed))
    difference = (model(batch) - model(changed)).abs()
    before = mask & (frame_ms <= cut_ms[:, None])
    after = mask & ~before
    return float(difference[before].max()), float(difference[after].max()) if after.any() else 0.0


@torch.no_grad()
def symmetry_gap(model: TimelineModel, batch: dict[str, torch.Tensor]) -> float:
    """Largest |V(S) + V(swap S) - 1| over the frames of the batch."""
    model.eval()
    total = neutral_probability(model, batch) + neutral_probability(model, swap_sides(batch))
    return float((total - 1.0)[batch["frame_mask"]].abs().max())


def swap_is_involution(batch: dict[str, torch.Tensor]) -> bool:
    """True when swapping sides twice returns every tensor of the batch unchanged."""
    twice = swap_sides(swap_sides(batch))
    return all(torch.equal(batch[name], twice[name]) for name in batch)


def run_checks(model: TimelineModel, batch: dict[str, torch.Tensor]) -> dict[str, float | bool]:
    """Both checks on `batch`. Raises SystemExit with the failing value."""
    leak, effect = leakage_gap(model, batch)
    result = {"leakage": leak, "changeAfterCut": effect, "symmetry": symmetry_gap(model, batch),
              "swapIsInvolution": swap_is_involution(batch)}
    if leak != 0.0 or effect == 0.0:
        raise SystemExit(f"Future leakage check failed: {result}")
    if not result["swapIsInvolution"] or not result["symmetry"] < SYMMETRY_TOLERANCE:
        raise SystemExit(f"Side symmetry check failed: {result}")
    return result
