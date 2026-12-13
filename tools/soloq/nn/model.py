"""The timeline Transformer: a 10-player block per minute frame, then a causal Transformer over time.

One match is one sequence: a draft token at 0:00, a token per minute frame and a token per event,
in time order. An event at or before a frame's timestamp comes before that frame, as in the v5
frame state. Each token attends only to itself and to earlier tokens, so the output at a frame
uses nothing that happened later. The model returns one logit per minute frame for "the side in
slots 0-4 wins"; `neutral_probability` averages both orientations into the side-neutral V.

Options: the draft token can carry the platform and patch, each frame token can read the v5 model's
input row, and auxiliary heads (auxiliary.py) can train the frame states on the next minute.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

from auxiliary import ZONES
from batches import swap_sides
from corpus import (E_ACTOR, E_ARG, E_ARG2, E_ASSIST, E_HAS_POSITION, E_ITEM, E_TARGET, E_TEAM, E_TIME, E_TYPE, E_X, E_Y,
                    EVENT_CODES, EVENT_TYPES, FIRST_ITEM_EVENT, LANES, MAP_MAX, SLOTS, TEAM_SLOTS)

# Sort rank at equal time: draft, then events, then the minute frame.
DRAFT, EVENT, FRAME = 0, 1, 2


@dataclass(frozen=True)
class ModelConfig:
    champions: int
    keystones: int
    spells: int
    items: int
    champion_stats: int
    player_width: int
    team_width: int
    soul_width: int
    # False drops champion ID, champion base stats, keystone and summoner spells. Items stay.
    champion_aware: bool = True
    width: int = 128
    heads: int = 4
    player_layers: int = 1
    temporal_layers: int = 4
    dropout: float = 0.1
    time_frequencies: int = 16
    # Vocabulary sizes of platform and patch; 0 leaves the input out.
    platforms: int = 0
    patches: int = 0
    # Width of the v5 input row per frame; 0 leaves it out.
    v5_features: int = 0
    # Zone, economy and objective heads on the frame states.
    auxiliary: bool = False
    history_features: int = 0
    history_dropout: float = 0.0
    inactive: bool = False


class SwiGLU(nn.Module):
    def __init__(self, width: int):
        super().__init__()
        hidden = 8 * width // 3
        self.gate = nn.Linear(width, 2 * hidden)
        self.out = nn.Linear(hidden, width)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        value, gate = self.gate(x).chunk(2, dim=-1)
        return self.out(F.silu(gate) * value)


class Block(nn.Module):
    """Pre-norm attention and feed-forward. `mask` is True where a query may attend to a key."""

    def __init__(self, width: int, heads: int, dropout: float):
        super().__init__()
        self.heads, self.dropout = heads, dropout
        self.attention_norm, self.feed_norm = nn.RMSNorm(width), nn.RMSNorm(width)
        self.qkv = nn.Linear(width, 3 * width)
        self.project = nn.Linear(width, width)
        self.feed = SwiGLU(width)

    def forward(self, x: torch.Tensor, mask: torch.Tensor | None = None) -> torch.Tensor:
        batch, length, width = x.shape
        q, k, v = self.qkv(self.attention_norm(x)).view(batch, length, 3, self.heads, width // self.heads).permute(2, 0, 3, 1, 4)
        attended = F.scaled_dot_product_attention(q, k, v, attn_mask=mask, dropout_p=self.dropout if self.training else 0.0)
        x = x + F.dropout(self.project(attended.transpose(1, 2).reshape(batch, length, width)), self.dropout, self.training)
        return x + F.dropout(self.feed(self.feed_norm(x)), self.dropout, self.training)


class TimelineModel(nn.Module):
    def __init__(self, config: ModelConfig, scales: dict[str, np.ndarray] | None = None, champion_stats: np.ndarray | None = None):
        super().__init__()
        self.config = config
        width = config.width
        zeros = lambda count: np.zeros(count, dtype=np.float32)
        scales = scales or {"player_mean": zeros(config.player_width), "player_std": zeros(config.player_width) + 1,
                            "team_mean": zeros(config.team_width), "team_std": zeros(config.team_width) + 1,
                            "v5_mean": zeros(config.v5_features), "v5_std": zeros(config.v5_features) + 1,
                            "history_mean": zeros(config.history_features), "history_std": zeros(config.history_features) + 1}
        if not config.v5_features:
            scales = {name: value for name, value in scales.items() if not name.startswith("v5_")}
        if not config.history_features:
            scales = {name: value for name, value in scales.items() if not name.startswith("history_")}
        for name, value in scales.items():
            self.register_buffer(name, torch.as_tensor(value, dtype=torch.float32))
        stats = np.zeros((config.champions, config.champion_stats), dtype=np.float32) if champion_stats is None else champion_stats
        self.register_buffer("champion_stats", torch.as_tensor(stats, dtype=torch.float32))
        periods = torch.logspace(math.log10(8.0), math.log10(7200.0), config.time_frequencies)
        self.register_buffer("time_rates", 2 * math.pi / periods)
        self.register_buffer("assist_bits", torch.arange(SLOTS))

        # Slot = role and side (own or enemy). Slots 0-4 are the side the logit is for.
        self.slot = nn.Parameter(torch.randn(SLOTS, width) * 0.02)
        self.has_role = nn.Linear(1, width)
        self.item = nn.Embedding(config.items, width, padding_idx=0)
        if config.champion_aware:
            self.champion = nn.Embedding(config.champions, width, padding_idx=0)
            self.champion_stats_in = nn.Linear(config.champion_stats, width)
            self.keystone = nn.Embedding(config.keystones, width, padding_idx=0)
            self.spell = nn.Embedding(config.spells, width, padding_idx=0)
            self.actor_champion = nn.Linear(width, width, bias=False)
            self.target_champion = nn.Linear(width, width, bias=False)
        if config.history_features:
            self.history_in = nn.Linear(config.history_features, width)
        self.draft = nn.Linear(SLOTS * width, width)
        if config.platforms:
            self.platform = nn.Embedding(config.platforms, width)
        if config.patches:
            self.patch = nn.Embedding(config.patches, width)

        self.player_in = nn.Linear(config.player_width, width)
        self.board_in = nn.Linear(2 * config.team_width + config.soul_width + 1, width)
        if config.v5_features:
            self.v5_in = nn.Linear(config.v5_features, width)
        self.player_blocks = nn.ModuleList(Block(width, config.heads, config.dropout) for _ in range(config.player_layers))
        self.frame_norm = nn.RMSNorm(3 * width)
        self.frame_out = nn.Linear(3 * width, width)

        self.event_code = nn.Embedding((max(EVENT_TYPES.values()) + 1) * EVENT_CODES, width)
        self.event_team = nn.Embedding(3, width)
        self.event_lane = nn.Embedding(LANES, width)
        self.event_actor = nn.Embedding(SLOTS + 1, width)
        self.event_target = nn.Embedding(SLOTS + 1, width)
        # Assist slots, position (x, y, has position) and the two kill bounties.
        self.event_numbers = nn.Linear(SLOTS + 3 + 2, width)

        self.kind = nn.Embedding(3, width)
        self.time_in = nn.Linear(2 * config.time_frequencies + 2, width)
        self.temporal_blocks = nn.ModuleList(Block(width, config.heads, config.dropout) for _ in range(config.temporal_layers))
        self.out_norm = nn.RMSNorm(width)
        self.head = nn.Linear(width, 1)
        nn.init.normal_(self.head.weight, std=0.02)
        nn.init.zeros_(self.head.bias)
        if config.auxiliary:
            self.zone_head = nn.Linear(width, SLOTS * ZONES)
            self.economy_head = nn.Linear(width, SLOTS * 2)
            self.objective_head = nn.Linear(width, 3)

    def history_dropout_mask(self, batch: dict[str, torch.Tensor]) -> torch.Tensor | None:
        if not (self.training and self.config.history_features and self.config.history_dropout):
            return None
        if "history_mask" in batch:
            return batch["history_mask"]
        history = batch["history"]
        return torch.rand(history.shape[:2], device=history.device) < self.config.history_dropout

    def slot_tokens(self, batch: dict[str, torch.Tensor]) -> torch.Tensor:
        """What is known about each slot before the game starts; [matches, 10, width]."""
        tokens = self.slot + self.has_role(batch["has_role"][..., None])
        if self.config.champion_aware:
            champion = batch["champion"]
            tokens = (tokens + self.champion(champion) + self.champion_stats_in(self.champion_stats[champion])
                      + self.keystone(batch["keystone"]) + self.spell(batch["spells"]).sum(dim=2))
        if self.config.history_features:
            history = (batch["history"] - self.history_mean) / self.history_std
            mask = self.history_dropout_mask(batch)
            if mask is not None:
                history = history.masked_fill(mask[..., None], 0)
            tokens = tokens + self.history_in(history)
        return tokens

    def frame_tokens(self, batch: dict[str, torch.Tensor], slots: torch.Tensor) -> torch.Tensor:
        """One token per minute frame from its ten players and the team state; [matches, frames, width]."""
        mask = batch["frame_mask"]
        match, _ = where = mask.nonzero(as_tuple=True)
        players = (batch["players"][where] - self.player_mean) / self.player_std
        tokens = self.player_in(players) + self.item(batch["items"][where]).sum(dim=2) + slots[match]
        team = (batch["team"][where] - self.team_mean) / self.team_std
        board = self.board_in(torch.cat([team.flatten(1), batch["soul"][where], batch["minute"][where][:, None] / 30.0], dim=1))
        if self.config.v5_features:
            board = board + self.v5_in((batch["v5"][where] - self.v5_mean) / self.v5_std)
        x = torch.cat([board[:, None], tokens], dim=1)
        for block in self.player_blocks:
            x = block(x)
        pooled = torch.cat([x[:, 0], x[:, 1:1 + TEAM_SLOTS].mean(dim=1), x[:, 1 + TEAM_SLOTS:].mean(dim=1)], dim=-1)
        frames = self.frame_out(self.frame_norm(pooled))
        out = frames.new_zeros(*mask.shape, frames.shape[-1])
        out[where] = frames
        return out

    def event_tokens(self, batch: dict[str, torch.Tensor]) -> torch.Tensor:
        events = batch["events"]
        kind = events[..., E_TYPE]
        kill = kind == EVENT_TYPES["CHAMPION_KILL"]
        coded = ~kill & (kind < FIRST_ITEM_EVENT)
        on_lane = (kind == EVENT_TYPES["BUILDING_KILL"]) | (kind == EVENT_TYPES["TURRET_PLATE_DESTROYED"])
        code = kind * EVENT_CODES + torch.where(coded, events[..., E_ARG], 0)
        lane = torch.where(on_lane, events[..., E_ARG2], 0)
        numbers = torch.cat([
            (events[..., E_ASSIST, None] >> self.assist_bits) & 1,
            events[..., [E_X, E_Y]] / MAP_MAX,
            events[..., [E_HAS_POSITION]],
            events[..., [E_ARG, E_ARG2]] * kill[..., None] / 1000.0,
        ], dim=-1).to(self.event_numbers.weight.dtype)
        actor, target = events[..., E_ACTOR] + 1, events[..., E_TARGET] + 1
        tokens = (self.event_code(code) + self.event_team(events[..., E_TEAM] + 1) + self.event_lane(lane)
                  + self.event_actor(actor) + self.event_target(target) + self.item(events[..., E_ITEM])
                  + self.event_numbers(numbers))
        if self.config.champion_aware:
            champion = F.pad(batch["champion"], (1, 0))
            tokens = (tokens + self.actor_champion(self.champion(champion.gather(1, actor)))
                      + self.target_champion(self.champion(champion.gather(1, target))))
        return tokens

    def time_features(self, time_ms: torch.Tensor) -> torch.Tensor:
        seconds = time_ms.to(torch.float32) / 1000.0
        # Padding sorts last with time 0. The clamp keeps its token finite, so a masked key adds exactly 0.
        since_previous = (seconds - torch.cat([seconds[:, :1], seconds[:, :-1]], dim=1)).clamp(min=0)
        angles = seconds[..., None] * self.time_rates
        return torch.cat([angles.sin(), angles.cos(), seconds[..., None] / 1800.0, torch.log1p(since_previous)[..., None] / 8.0], dim=-1)

    def draft_token(self, batch: dict[str, torch.Tensor], slots: torch.Tensor) -> torch.Tensor:
        token = self.draft(slots.flatten(1))
        if self.config.platforms:
            token = token + self.platform(batch["platform"])
        if self.config.patches:
            token = token + self.patch(batch["patch"])
        return token

    def forward(self, batch: dict[str, torch.Tensor], states: bool = False) -> torch.Tensor | tuple[torch.Tensor, torch.Tensor]:
        """Logit per minute frame that the side in slots 0-4 wins; [matches, frames], float32. With
        `states`, also the normalised frame states the heads read; [matches, frames, width]."""
        frame_mask, event_mask = batch["frame_mask"], batch["event_mask"]
        matches, frames = frame_mask.shape
        slots = self.slot_tokens(batch)
        tokens = torch.cat([self.draft_token(batch, slots)[:, None], self.frame_tokens(batch, slots), self.event_tokens(batch)], dim=1)
        time_ms = torch.cat([batch["frame_ms"].new_zeros(matches, 1), batch["frame_ms"], batch["events"][..., E_TIME]], dim=1)
        valid = torch.cat([frame_mask.new_ones(matches, 1), frame_mask, event_mask], dim=1)
        kind = torch.cat([time_ms.new_full((1,), DRAFT), time_ms.new_full((frames,), FRAME),
                          time_ms.new_full((event_mask.shape[1],), EVENT)]).expand(matches, -1)

        # Time order per match, padding last. `rank` finds each original token in the sorted sequence.
        key = torch.where(valid, time_ms * 4 + kind, torch.iinfo(torch.int64).max)
        if torch.onnx.is_in_onnx_export():
            # ONNX TopK has no stable flag. Break identical timestamps by original token index.
            n = key.shape[1]
            key = torch.where(valid, key, 2**40) * n + torch.arange(n, device=key.device)
            order = key.argsort(dim=1)
        else:
            order = key.argsort(dim=1, stable=True)
        rank = order.argsort(dim=1)
        x = tokens.gather(1, order[..., None].expand(-1, -1, tokens.shape[-1]))
        time_ms, valid = time_ms.gather(1, order), valid.gather(1, order)
        x = x + self.kind(kind.gather(1, order)) + self.time_in(self.time_features(time_ms).to(x.dtype))

        length = x.shape[1]
        causal = torch.ones(length, length, dtype=torch.bool, device=x.device).tril()
        mask = (causal & valid[:, None, :])[:, None]
        for block in self.temporal_blocks:
            x = block(x, mask)
        at_frames = rank[:, 1:1 + frames]
        x = self.out_norm(x).gather(1, at_frames[..., None].expand(-1, -1, x.shape[-1]))
        logits = self.head(x).squeeze(-1).float()
        return (logits, x) if states else logits


def neutral_probability(model: TimelineModel, batch: dict[str, torch.Tensor]) -> torch.Tensor:
    """V(S) = (p(S) + 1 - p(swap S)) / 2 per frame: the chance that the side in slots 0-4 wins, with
    V(S) + V(swap S) = 1. The logits are float32; the probabilities are float64 so a confident
    frame does not round to exactly 0 or 1."""
    own = torch.sigmoid(model(batch).double())
    other = torch.sigmoid(model(swap_sides(batch)).double())
    return 0.5 * (own + 1.0 - other)


def save_model(run_dir: Path, model: TimelineModel) -> None:
    torch.save({"config": asdict(model.config), "state": model.state_dict()}, run_dir / "model.pt")


def load_model(run_dir: Path, device: torch.device | str) -> TimelineModel:
    stored = torch.load(run_dir / "model.pt", map_location="cpu", weights_only=True)
    model = TimelineModel(ModelConfig(**stored["config"]))
    model.load_state_dict(stored["state"])
    return model.to(device)
