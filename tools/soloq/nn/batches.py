"""Padded batches of the match corpus and the side swap.

A batch describes each match from the side in slots 0-4; `win` says whether that side won.
`swap_sides` gives the same matches from the other side. It works on whole map units, so applying
it twice returns the batch bit for bit.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "analytics"))

import state_frames as sf  # noqa: E402

from corpus import E_ACTOR, E_ASSIST, E_HAS_POSITION, E_TARGET, E_TEAM, E_X, E_Y, MAP_MAX, P_X, P_Y, SLOTS, TEAM_SLOTS, Corpus  # noqa: E402

V5_PERMUTATION = torch.as_tensor(sf.SWAP_PERMUTATION)
V5_SIGN = torch.as_tensor(sf.SWAP_SIGN)
BLUE_X, BLUE_Y, RED_X, RED_Y = (sf.FEATURE_INDEX[name] for name in sf.CENTROID_FIELDS)


def collate(corpus: Corpus, matches: np.ndarray, device: torch.device | str = "cpu") -> dict[str, torch.Tensor]:
    """Blue-perspective batch of `matches`, padded with zeros to the longest match."""
    matches = np.asarray(matches)

    def padded(start: np.ndarray, count: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        steps = np.arange(int(count.max()))
        mask = steps[None, :] < count[:, None]
        return np.where(mask, start[:, None] + steps, 0), mask

    frame_index, frame_mask = padded(corpus.frame_start[matches], corpus.frame_count[matches])
    event_index, event_mask = padded(corpus.event_start[matches], corpus.event_count[matches])

    def rows(values: np.ndarray, index: np.ndarray, mask: np.ndarray) -> np.ndarray:
        out = values[index]
        out[~mask] = 0
        return out

    batch = {
        "champion": corpus.champion[matches], "keystone": corpus.keystone[matches], "spells": corpus.spells[matches],
        "platform": corpus.platform[matches], "patch": corpus.patch[matches],
        "has_role": corpus.has_role[matches], "win": corpus.blue_win[matches].astype(np.float32),
        "frame_mask": frame_mask, "event_mask": event_mask,
        **{name: rows(getattr(corpus, name), frame_index, frame_mask) for name in ("minute", "frame_ms", "players", "items", "team", "soul", "v5")},
        "events": rows(corpus.events, event_index, event_mask),
    }
    if corpus.history is not None:
        batch["history"] = corpus.history[matches]
    return {name: torch.from_numpy(np.ascontiguousarray(value)).to(device) for name, value in batch.items()}


def _mirror(x: torch.Tensor, y: torch.Tensor, has_position: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """Reflect across the line between the bases, (x, y) -> (MAP_MAX - y, MAP_MAX - x). Each base
    lands on the other and top stays top. A row without a position keeps (0, 0)."""
    return (MAP_MAX - y) * has_position, (MAP_MAX - x) * has_position


def _swap_v5(v5: torch.Tensor) -> torch.Tensor:
    """state_frames.swap_features on a batch: red-perspective v5 rows with mirrored team centroids."""
    out = v5[..., V5_PERMUTATION.to(v5.device)] * V5_SIGN.to(v5.device)
    for (x, y), (from_x, from_y) in (((BLUE_X, BLUE_Y), (RED_X, RED_Y)), ((RED_X, RED_Y), (BLUE_X, BLUE_Y))):
        has_position = ((v5[..., from_x] != 0) | (v5[..., from_y] != 0)).to(v5.dtype)
        out[..., x], out[..., y] = _mirror(v5[..., from_x], v5[..., from_y], has_position)
    return out


def swap_sides(batch: dict[str, torch.Tensor]) -> dict[str, torch.Tensor]:
    """The same matches seen from the other side: the teams trade slots by role, positions are
    mirrored, per-team values trade places and `win` flips."""
    out = dict(batch)
    for name in ("champion", "keystone", "spells", "has_role"):
        out[name] = batch[name].roll(TEAM_SLOTS, dims=1)
    for name in ("history", "history_mask"):
        if name in batch:
            out[name] = batch[name].roll(TEAM_SLOTS, dims=1)
    out["items"] = batch["items"].roll(TEAM_SLOTS, dims=2)
    out["team"] = batch["team"].flip(2)
    out["soul"] = -batch["soul"]
    out["v5"] = _swap_v5(batch["v5"])
    out["win"] = 1 - batch["win"]

    players = batch["players"].roll(TEAM_SLOTS, dims=2)
    players[..., P_X], players[..., P_Y] = _mirror(players[..., P_X].clone(), players[..., P_Y].clone(), players[..., -1])
    out["players"] = players

    events = batch["events"].clone()
    team = events[..., E_TEAM]
    events[..., E_TEAM] = torch.where(team >= 0, 1 - team, team)
    for column in (E_ACTOR, E_TARGET):
        slot = events[..., column]
        events[..., column] = torch.where(slot >= 0, (slot + TEAM_SLOTS) % SLOTS, slot)
    assists = events[..., E_ASSIST]
    events[..., E_ASSIST] = ((assists & 31) << TEAM_SLOTS) | (assists >> TEAM_SLOTS)
    events[..., E_X], events[..., E_Y] = _mirror(events[..., E_X].clone(), events[..., E_Y].clone(), events[..., E_HAS_POSITION])
    out["events"] = events * batch["event_mask"][..., None]
    return out
