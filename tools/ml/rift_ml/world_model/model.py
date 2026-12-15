import torch
from torch import nn
from torch.nn import functional as F


class Block(nn.Module):
    def __init__(self, d):
        super().__init__()
        self.norm = nn.LayerNorm(d)
        self.qkv = nn.Linear(d, 3 * d)
        self.out = nn.Linear(d, d)
        self.gate = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, 4 * d))
        self.down = nn.Linear(2 * d, d)

    def forward(self, x, mask=None):
        b, t, d = x.shape
        q, k, v = self.qkv(self.norm(x)).view(b, t, 3, 4, d // 4).permute(2, 0, 3, 1, 4).unbind()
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

    def forward(self, x, mask=None):
        b, t = x.shape[:2]
        champion = F.embedding(x[..., 2].long(), self.champions)
        items = F.embedding(x[..., 3:9].long(), self.items).flatten(-2)
        a = self.input(torch.cat([champion, items, x[..., 9:]], -1))
        a = self.players(a.reshape(b * t, 10, -1) + self.side.repeat_interleave(5, 0))
        h = self.pool(a.reshape(b, t, 2, 5, -1).mean(3).flatten(2))
        angle = (x[:, :, 0, :1] + x[:, :, 0, 1:2]) * self.freq
        h = h + torch.cat([angle.sin(), angle.cos()], -1)
        if mask is None:
            mask = torch.ones((t, t), device=x.device, dtype=torch.bool).tril()
        for layer in self.temporal:
            h = layer(h, mask)
        return self.head(self.norm(h))
