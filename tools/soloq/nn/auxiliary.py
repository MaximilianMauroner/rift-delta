"""Auxiliary targets of the timeline Transformer: the next minute of each player and the next objective.

The heads read the same causal frame states as the win head, so they shape what a frame state holds
without giving the win logit any later input. Every target comes from the batch itself, so the side
swap of a batch swaps its targets as well.

- Zone: the cell of an 8 x 8 map grid each slot stands in at the next minute frame.
- Economy: the change of total gold and of experience of each slot until the next minute frame.
- Objective: which side takes the next elite monster (dragon, voidgrub, herald, baron, Atakhan)
  within 180 s of the frame, or none. A frame counts only when its 180 s window ends before the
  last minute frame, because the batch holds no events after that frame.
"""

from __future__ import annotations

import torch
import torch.nn.functional as F

from corpus import E_TEAM, E_TIME, E_TYPE, EVENT_TYPES, MAP_MAX, P_X, P_Y, SLOTS

ZONE_GRID = 8
ZONES = ZONE_GRID * ZONE_GRID
ECONOMY_SCALE = 500.0
OBJECTIVE_WINDOW_MS = 180_000
# Objective classes: 0 = the side in slots 0-4, 1 = the other side, 2 = no elite monster in the window.
NO_OBJECTIVE = 2


def targets(batch: dict[str, torch.Tensor], gold_column: int, xp_column: int) -> dict[str, torch.Tensor]:
    """Targets per frame and their masks; a mask is True where the target is known."""
    mask, minute, players = batch["frame_mask"], batch["minute"], batch["players"]
    has_next = F.pad(mask[:, 1:] & (minute[:, 1:] == minute[:, :-1] + 1), (0, 1))
    later = players.roll(-1, dims=1)
    cell = lambda column: (later[..., column] / MAP_MAX * ZONE_GRID).long().clamp(0, ZONE_GRID - 1)
    economy = torch.stack([later[..., column] - players[..., column] for column in (gold_column, xp_column)], dim=-1)

    events, frame_ms = batch["events"], batch["frame_ms"]
    time = events[..., E_TIME][:, None, :]
    elite = batch["event_mask"] & (events[..., E_TYPE] == EVENT_TYPES["ELITE_MONSTER_KILL"]) & (events[..., E_TEAM] >= 0)
    window = elite[:, None, :] & (time > frame_ms[..., None]) & (time <= frame_ms[..., None] + OBJECTIVE_WINDOW_MS)
    # Events are in time order, so the first event in the window is the next objective.
    side = events[..., E_TEAM].gather(1, window.int().argmax(dim=2))
    last_ms = torch.where(mask, frame_ms, 0).max(dim=1).values
    return {
        "zone": cell(P_X) * ZONE_GRID + cell(P_Y), "zone_mask": has_next[..., None] & (later[..., -1] > 0),
        "economy": economy / ECONOMY_SCALE, "economy_mask": has_next,
        "objective": torch.where(window.any(dim=2), side, NO_OBJECTIVE),
        "objective_mask": mask & (frame_ms + OBJECTIVE_WINDOW_MS <= last_ms[:, None]),
    }


def losses(model: torch.nn.Module, states: torch.Tensor, batch: dict[str, torch.Tensor], gold_column: int,
           xp_column: int) -> dict[str, torch.Tensor]:
    """Mean loss of each auxiliary head over the frames where its target is known."""
    known = targets(batch, gold_column, xp_column)
    states = states.float()
    matches, frames, _ = states.shape

    def mean(loss: torch.Tensor) -> torch.Tensor:
        return loss.mean() if loss.numel() else states.new_zeros(())

    zone = model.zone_head(states).view(matches, frames, SLOTS, ZONES)
    economy = model.economy_head(states).view(matches, frames, SLOTS, 2)
    objective = model.objective_head(states)
    return {
        "zone": mean(F.cross_entropy(zone[known["zone_mask"]], known["zone"][known["zone_mask"]], reduction="none")),
        "economy": mean(F.huber_loss(economy[known["economy_mask"]], known["economy"][known["economy_mask"]], reduction="none")),
        "objective": mean(F.cross_entropy(objective[known["objective_mask"]], known["objective"][known["objective_mask"]],
                                          reduction="none")),
    }
