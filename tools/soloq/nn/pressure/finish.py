"""Forecast wins at each minute. Only the loss sees the last recorded minute."""
import argparse
import copy
import hashlib
import json
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

if __package__:
    from .train import Data, predict
else:
    from train import Data, predict

LEAD_HORIZONS = (3, 6)
RESOURCE_VARIANTS = ("resources", "bootstrap", "relative", "combined")
LEAD_VARIANTS = ("swing", "joint", *RESOURCE_VARIANTS)
VARIANTS = ("baseline", "ordinal", "race", "duration", "cooldown", "spread", "modulate", *LEAD_VARIANTS)
CUTS = (0, 1, 3, 6, 10, 15, 22)
PINS = {
    "inputs": "761b670b248badf9755099ebfc6e86ad51da7345387e4335df4352b0422724de",
    "players": "682545d1e24042f47af5bcc66f0e0d29b994bf2d76ccc239d882c795df4f4dc0",
    "vision": "36b22fefb460ccc07af644abfbd4c3b431ada28490eb50f58d2a5a83540b1293",
    "roles": "395fd539b3467013e742c2faedfb8731662b8f72ab667a9b02f0a2e59eb87d6c",
}


class Games(Data):
    def __init__(self, root, device):
        files = {key: root / f"{key}.npz" for key in PINS}
        for key, path in files.items():
            with path.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != PINS[key]:
                    raise ValueError(f"Different development corpus: {key}")
        super().__init__(files["inputs"], device)

        def extra(name, key):
            with np.load(files[name]) as data:
                if data["digest"].item() != PINS["inputs"]:
                    raise ValueError("Different frame order")
                return torch.as_tensor(data[key], device=device)

        self.h = torch.cat((self.h, extra("roles", "roles").float() / 16), -1)
        self.player = torch.cat((extra("players", "player"), extra("vision", "player")), -1)

    def batch(self, rows):
        args, mask = super().batch(rows)
        index = self.start[rows, None] + self.offset * mask
        return (*args, self.player[index].float() / 16), mask


class CausalAttention(nn.Module):
    def __init__(self):
        super().__init__()
        self.qkv = nn.Sequential(nn.LayerNorm(128), nn.Linear(128, 384))
        self.project = nn.Sequential(nn.Linear(128, 128), nn.Dropout(.2))

    def forward(self, x):
        n, t, _ = x.shape
        q, k, v = self.qkv(x).view(n, t, 3, 4, 32).permute(2, 0, 3, 1, 4).unbind()
        context = F.scaled_dot_product_attention(q, k, v, is_causal=True)
        return x + self.project(context.transpose(1, 2).reshape(n, t, 128))


def changes(x, columns):
    step = torch.arange(x.size(1), device=x.device)
    value = x[..., columns]
    return torch.cat([x, *(value - value[:, (step - lag).clamp_min(0)] for lag in (1, 3))], -1)


class Finish(nn.Module):
    """Compatible with the retained finstrong weights. Each side shares the same encoder."""

    @classmethod
    def from_variant(cls, variant):
        if variant not in VARIANTS:
            raise ValueError(variant)
        targets = 2 if variant in RESOURCE_VARIANTS else int(variant in LEAD_VARIANTS)
        return cls(spread=variant == "spread", modulate=variant in ("modulate", "joint"), resources=targets,
                   relative=variant in ("relative", "combined"))

    def __init__(self, spread=False, *, modulate=False, resources=0, relative=False):
        super().__init__()
        self.spread = spread
        self.champion = nn.Embedding(2048, 14)
        self.profile = nn.Sequential(nn.Dropout(.08), nn.Linear(80, 16))
        self.relative = relative
        self.live = nn.Sequential(nn.Linear(160 if relative else 88, 64), nn.SiLU(), nn.Dropout(.1), nn.Linear(64, 32), nn.SiLU())
        self.draft = nn.Linear(16, 1, bias=False)
        self.frame = nn.Sequential(nn.Linear(372 if self.spread else 308, 192), nn.SiLU(), nn.Dropout(.12), nn.Linear(192, 128), nn.SiLU())
        self.temporal = CausalAttention()
        self.score = nn.Sequential(nn.Linear(128, 64), nn.SiLU(), nn.Linear(64, 1, bias=False))
        self.finish = nn.Linear(128, len(CUTS) + 1)
        nn.init.zeros_(self.finish.weight)
        nn.init.zeros_(self.finish.bias)
        self.modulate = nn.Linear(16, 32) if modulate else None
        self.lead = nn.Linear(128, len(LEAD_HORIZONS) * resources, bias=False) if resources else None

    def forward(self, x, minute, h, champ, player):
        b, t = minute.shape
        x = changes(x, [0, 1, 2, 3, 12, 13, 14, 15, 49, 50, 51, 55, 56, 57, 62, 63])
        player = changes(player, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 16, 23, 24])
        profile = self.profile(torch.cat([h, self.champion(champ)], -1)).reshape(b, 2, 5, 16)
        lineup = profile.sum(2) / 2
        live = torch.cat([player, profile[:, None].expand(-1, t, -1, -1, -1)], -1)
        if self.relative:
            live = torch.cat([live, player - player.mean(3, keepdim=True)], -1)
        tokens = self.live(live)
        if self.modulate is not None:
            tokens = tokens * (1 + self.modulate(profile).tanh()[:, None])
        team = tokens.sum(3) / 2
        if self.spread:
            dispersion = (tokens - tokens.mean(3, keepdim=True)).abs().mean(3)
            team = torch.cat([team, dispersion], -1)
        own = torch.cat([x, lineup[:, None].expand(-1, t, -1, -1), team], -1)
        m = minute.float() / 20 - 1
        clock = torch.stack([m, m.square()], -1)[:, :, None].expand(-1, -1, 2, -1)
        frame = self.frame(torch.cat([own - own.flip(2), own, clock], -1))
        state = self.temporal(frame.transpose(1, 2).reshape(b * 2, t, 128))
        score = self.score(state).reshape(b, 2, t)
        prior = self.draft(lineup[:, 0] - lineup[:, 1]).squeeze(-1)
        logit = (score[:, 0] - score[:, 1]) / 2 + prior[:, None] * torch.exp(-minute.float() / 16)
        output = logit, prior, self.finish(state).reshape(b, 2, t, -1).float()
        if self.lead is None:
            return output
        side = self.lead(state).reshape(b, 2, t, -1)
        return (*output, (side[:, 0] - side[:, 1]).float())


def future_minutes(minute, mask, horizons):
    clock = minute.masked_fill(~mask, torch.iinfo(minute.dtype).max)
    wanted = minute[:, :, None] + minute.new_tensor(horizons)
    index = torch.searchsorted(clock, wanted.flatten(1)).clamp_max(minute.size(1) - 1)
    observed = clock.gather(1, index).view_as(wanted) == wanted
    return index, observed, wanted


def lead_targets(x, minute, mask, winner, separate):
    """Match exact future minutes. Only the composite task substitutes terminal outcomes."""
    # The pressure export puts signed gold and XP differences in channels 49 and 50.
    lead = (x[:, :, 0, 49:51] - x[:, :, 1, 49:51]) / 2
    index, observed, wanted = future_minutes(minute, mask, LEAD_HORIZONS)
    future = lead.gather(1, index[:, :, None].expand(-1, -1, 2)).view(*wanted.shape, 2)
    change = future - lead[:, :, None]
    if separate:
        return torch.sigmoid(4 * change.flatten(2)), observed.repeat_interleave(2, dim=2)
    terminal = wanted > minute.gather(1, mask.sum(1, keepdim=True) - 1)[:, :, None]
    target = torch.where(terminal, winner[:, None, None], torch.sigmoid(4 * change.mean(-1)))
    return target, observed | terminal


def bootstrap_target(logit, minute, mask, winner):
    """Blend in the detached forecast only where the exact future minute exists."""
    index, observed, _ = future_minutes(minute, mask, (3,))
    future = logit.detach().float().gather(1, index).sigmoid()
    hard = winner[:, None]
    return torch.where(observed.squeeze(-1), torch.lerp(hard, future, .35), hard)


def objective(outputs, minute, mask, winner, variant, x=None):
    logit, prior, finish = outputs[:3]
    labels = winner[:, None].expand_as(logit)
    if variant in ("bootstrap", "combined"):
        labels = bootstrap_target(logit, minute, mask, winner)
    win = F.binary_cross_entropy_with_logits(logit, labels, reduction="none")
    last = minute.gather(1, mask.sum(1, keepdim=True) - 1)
    cuts = minute.new_tensor(CUTS)
    remaining = last - minute
    target = torch.bucketize(remaining, cuts)
    side = (1 - winner.long())[:, None, None, None]
    timing = finish.gather(1, side.expand(-1, 1, *finish.shape[2:])).squeeze(1)
    duration = F.cross_entropy(timing.transpose(1, 2), target, reduction="none")
    loss = win + .5 * duration
    if variant == "ordinal":
        # Penalize missing a finish by several intervals more than missing by one.
        cdf = timing.softmax(-1).cumsum(-1)[..., :-1]
        loss = loss + (cdf - (remaining[..., None] <= cuts).float()).square().sum(-1)
    elif variant == "race":
        # At each horizon the outcome is blue wins, red wins, or still playing.
        cdf = finish.softmax(-1).cumsum(-1)[..., :-1]
        odds = torch.stack([logit, -logit], 1).sigmoid()
        by_side = odds[..., None] * cdf
        ongoing = 1 - by_side.sum(1, keepdim=True)
        forecast = torch.cat([by_side, ongoing], 1)
        result = torch.where(remaining[:, None, :, None] <= cuts, side, 2)
        loss = loss - forecast.gather(1, result).squeeze(1).clamp_min(1e-7).log().mean(-1)
    elif variant in ("duration", "modulate", *LEAD_VARIANTS):
        loss = win + duration
        if variant in LEAD_VARIANTS:
            target, observed = lead_targets(x, minute, mask, winner, variant in RESOURCE_VARIANTS)
            swing = F.binary_cross_entropy_with_logits(outputs[3], target, reduction="none")
            loss = loss + .4 * (swing * observed).mean(-1)
    elif variant not in VARIANTS:
        raise ValueError(variant)
    return (loss * mask).sum() / (len(winner) * 26) + .35 * F.binary_cross_entropy_with_logits(prior, winner)


def run(data, variant, seed, epochs, out):
    torch.manual_seed(seed)
    device = data.x.device
    model = Finish.from_variant(variant).to(device)
    ema = copy.deepcopy(model).requires_grad_(False)
    optimizer = torch.optim.AdamW(model.parameters(), lr=.0025, weight_decay=.03, fused=data.x.is_cuda)
    y = data.y[data.tune].repeat_interleave(data.length[data.tune])
    scores = []
    for epoch in range(epochs):
        if variant in ("cooldown", "spread"):
            fraction = max(0, (epoch + 1) * 2 / epochs - 1)
            optimizer.param_groups[0]["lr"] = .0025 * (1 - .9 * fraction)
        order = data.fit[torch.randperm(len(data.fit), device=device)]
        for rows in order.split(384):
            args, mask = data.batch(rows)
            optimizer.zero_grad(set_to_none=True)
            with torch.autocast(device.type, dtype=torch.bfloat16, enabled=data.x.is_cuda):
                loss = objective(model(*args), args[1], mask, data.y[rows], variant, args[0])
            loss.backward()
            optimizer.step()
            with torch.no_grad():
                torch._foreach_lerp_(list(ema.parameters()), list(model.parameters()), .035)
        score = F.binary_cross_entropy(predict(ema, data, data.tune), y).item()
        if not scores or score < min(scores):
            best = copy.deepcopy(ema)
        scores.append(score)
        print(variant, seed, epoch + 1, score, flush=True)

    path = out / f"{variant}-{seed}"
    torch.save(best.state_dict(), path.with_suffix(".pt"))
    np.savez(path.with_suffix(".npz"), digest=PINS["inputs"],
             tune=predict(best, data, data.tune).cpu().numpy(), check=predict(best, data, data.check).cpu().numpy())
    report = dict(variant=variant, seed=seed, scores=scores, epoch=int(np.argmin(scores)) + 1, inputs=PINS)
    path.with_suffix(".json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("variants", choices=VARIANTS, nargs="+")
    parser.add_argument("--root", type=Path, default=Path("."))
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=12)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=False)
    torch.backends.cuda.matmul.allow_tf32 = True
    games = Games(args.root, "cuda")
    for variant in args.variants:
        for seed in (1, 2, 3):
            run(games, variant, seed, args.epochs, args.out)
