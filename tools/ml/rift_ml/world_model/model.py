import torch
from torch import nn
from torch.nn import functional as F

from .features import (
    DERIVED_PLAYER,
    DERIVED_TEAM,
    FIELDS,
    HISTORY,
    IDX_LEGENDARIES,
    IDX_TOTAL_GOLD,
    IDX_TURRET0,
    INDEX,
    ROLE_COLUMNS,
)

_ROLE_START = ROLE_COLUMNS.start
_N_ROLES = ROLE_COLUMNS.stop - ROLE_COLUMNS.start
_N_PLAYER_STATS = IDX_TURRET0 - IDX_TOTAL_GOLD
_IDX_DERIVED_TEAM = INDEX[DERIVED_TEAM[0]]
_N_TEAM_EXTRA = IDX_LEGENDARIES - IDX_TURRET0
_N_LEG_AND_DP = _IDX_DERIVED_TEAM - IDX_LEGENDARIES
_N_DERIVED_TEAM = HISTORY - _IDX_DERIVED_TEAM
_N_HISTORY = len(FIELDS) - HISTORY


class Block(nn.Module):
    def __init__(self, d):
        super().__init__()
        self.norm = nn.LayerNorm(d)
        self.qkv = nn.Linear(d, 3 * d)
        self.out = nn.Linear(d, d)
        self.gate = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, 4 * d))
        self.down = nn.Linear(2 * d, d)

    def forward(self, x, mask=None, *, is_causal=False):
        b, t, d = x.shape
        q, k, v = self.qkv(self.norm(x)).view(b, t, 3, 4, d // 4).permute(2, 0, 3, 1, 4).unbind()
        if is_causal and mask is None:
            attn = F.scaled_dot_product_attention(q, k, v, is_causal=True)
        else:
            attn = F.scaled_dot_product_attention(q, k, v, attn_mask=mask)
        x = x + self.out(attn.transpose(1, 2).reshape(b, t, d))
        gate, value = self.gate(x).chunk(2, -1)
        return x + self.down(F.silu(gate) * value)


AUX = ("gold_delta_5m", "remaining_minutes")
OUTPUTS = ("win_logit", *AUX)


class World(nn.Module):
    """Causal Transformer. Output channel 0 is the win logit, the rest are auxiliary horizons."""

    def __init__(self, data, features, d=128, layers=4):
        super().__init__()
        if layers not in (4, 5, 6) or d % 4:
            raise ValueError("Expected 4–6 layers and width divisible by four")
        for key in ("champions", "items"):
            self.register_buffer(key, torch.tensor(data[key]).flatten(0, 1))
        player_width = max(32, d // 16 * 4)
        self.input = nn.Linear(features - 9 + 7 * self.items.shape[-1], player_width)
        self.side = nn.Parameter(torch.randn(2, player_width) * 0.02)
        self.players = nn.Sequential(Block(player_width), Block(player_width))
        self.pool = nn.Linear(2 * player_width, d)
        self.register_buffer("freq", torch.exp(torch.arange(0, d, 2) * (-9.21 / d)))
        self.temporal = nn.ModuleList(Block(d) for _ in range(layers))
        self.norm = nn.LayerNorm(d)
        self.head = nn.Linear(d, len(OUTPUTS))
        self._emb_cache = None

    def _typed_embeddings(self, dtype):
        cache = self._emb_cache
        if (
            cache is not None
            and cache[0] == dtype
            and cache[1].device == self.champions.device
        ):
            return cache[1], cache[2]
        c = self.champions if self.champions.dtype == dtype else self.champions.to(dtype)
        it = self.items if self.items.dtype == dtype else self.items.to(dtype)
        self._emb_cache = (dtype, c, it)
        return c, it

    def _finish_from_players(self, a, time_angle, b, t, mask=None):
        a = self.players(a)
        h = self.pool(a.reshape(b, t, 2, 5, -1).mean(3).flatten(2))
        h = h + torch.cat([time_angle.sin(), time_angle.cos()], -1)
        use_causal = mask is None and not torch.onnx.is_in_onnx_export()
        if not use_causal and mask is None:
            mask = torch.ones((t, t), device=h.device, dtype=torch.bool).tril()
        for layer in self.temporal:
            h = layer(h, mask, is_causal=use_causal)
        return self.head(self.norm(h))

    def forward(self, x, mask=None):
        b, t = x.shape[:2]
        champion = F.embedding(x[..., 2].long(), self.champions)
        items = F.embedding(x[..., 3:9].long(), self.items).flatten(-2)
        a = self.input(torch.cat([champion, items, x[..., 9:]], -1))
        a = a.reshape(b * t, 10, -1) + self.side.repeat_interleave(5, 0)
        angle = (x[:, :, 0, :1] + x[:, :, 0, 1:2]) * self.freq
        return self._finish_from_players(a, angle, b, t, mask)

    def forward_packed(self, champ, static_cont, items, player_dyn, side_dyn, times=None):
        """Mathematically identical to `forward(x)` directly from compact deduplicated tensors.

        Avoids materializing `(B, T, 10, 170)` and `(B, T, 10, 273)` per step by projecting
        static (1x per game), side (2x per frame), and factored item embeddings separately
        using the exact same `self.input` weights. `times` carries float32 (minute, in-game) columns
        when `player_dyn` is half precision, so the time encoding matches full-precision inputs.
        """
        b, t = items.shape[:2]
        d_emb = self.items.shape[-1]
        base = 7 * d_emb
        w = self.input.weight

        # Static per-game projection: (B, 10, P) using zero-copy weight slices (no torch.cat copies).
        w_champ = w[:, :d_emb]
        o_roles = base
        o_pstats = o_roles + _N_ROLES
        o_team = o_pstats + _N_PLAYER_STATS
        o_leg = o_team + _N_TEAM_EXTRA
        o_dteam = o_leg + _N_LEG_AND_DP
        o_hist = o_dteam + _N_DERIVED_TEAM
        champ_tbl, item_tbl = self._typed_embeddings(static_cont.dtype)
        champ_emb = F.embedding(champ.int(), champ_tbl)
        a_static = (
            F.linear(champ_emb, w_champ, self.input.bias)
            + F.linear(static_cont[..., :_N_ROLES], w[:, o_roles:o_pstats])
            + F.linear(static_cont[..., _N_ROLES:], w[:, o_hist:])
        )

        # Side per-frame projection: (B, T, 2, P)
        a_side = F.linear(side_dyn[..., :_N_TEAM_EXTRA], w[:, o_team:o_leg]) + F.linear(
            side_dyn[..., _N_TEAM_EXTRA:], w[:, o_dteam:o_hist]
        )

        # Player dynamic + frozen item lookup (zero embedding-backward atomics on empty slot 0).
        w_items = w[:, d_emb:base]
        items_emb = F.embedding(items.int(), item_tbl).flatten(-2)
        p_mid = 2 + _N_PLAYER_STATS
        a_player = (
            F.linear(items_emb, w_items)
            + F.linear(player_dyn[..., 2:p_mid], w[:, o_pstats:o_team])
            + F.linear(player_dyn[..., p_mid:], w[:, o_leg:o_dteam])
        )

        a = (
            a_player.view(b, t, 2, 5, -1)
            + a_side.unsqueeze(3)
            + a_static.view(b, 1, 2, 5, -1)
            + self.side.view(1, 1, 2, 1, -1)
        ).reshape(b * t, 10, -1)
        times = player_dyn[:, :, 0, :2] if times is None else times
        angle = (times[..., :1] + times[..., 1:2]) * self.freq
        return self._finish_from_players(a, angle, b, t, mask=None)
