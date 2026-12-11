"""Private GPU screen. Only needs the anonymous inputs bundle, NumPy and PyTorch."""

import argparse
import copy
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn


class Model(nn.Module):
    def __init__(self, variant):
        super().__init__()
        self.width = 55 if variant == "base" else 73
        self.trend = variant == "trend"
        regular = variant in ("regular", "prior", "trend", "steady")
        self.champion = nn.Embedding(2048, 14)
        self.player = nn.Sequential(
            nn.Linear(48, 64), nn.SiLU(), nn.Dropout(0.35 if regular else 0.15), nn.Linear(64, 16)
        )
        self.frame = nn.Sequential(
            nn.Linear(self.width * 2 + 34 + (48 if self.trend else 0), 128),
            nn.SiLU(),
            nn.Dropout(0.25 if regular else 0.1),
            nn.Linear(128, 96),
            nn.SiLU(),
        )
        self.temporal = nn.GRU(96, 64, batch_first=True) if variant == "memory" else None
        self.out = nn.Sequential(
            nn.Linear(160 if self.temporal else 96, 64), nn.SiLU(), nn.Linear(64, 1, bias=False)
        )

        self.prior = nn.Linear(16, 1, bias=False) if variant in ("prior", "trend", "steady") else None

    def forward(self, x, minute, h, champ):
        b, t = minute.shape
        lineup = self.player(torch.cat([h, self.champion(champ)], -1)).reshape(b, 2, 5, -1).sum(2) / 2
        lineup = lineup[:, :, None].expand(-1, -1, t, -1)
        own = torch.cat([x[..., : self.width].transpose(1, 2), lineup], -1)
        if self.trend:
            # Changes over the last 1 and 3 observations, anchored at the first available frame.
            signals = torch.cat([x[..., 49:52], x[..., 12:14], x[..., 55:58], x[..., 62:66]], -1)
            delta = [
                signals - signals[:, (torch.arange(t, device=x.device) - lag).clamp_min(0)] for lag in (1, 3)
            ]
            own = torch.cat([own, *(d.transpose(1, 2) for d in delta)], -1)
        m = minute.float() / 20 - 1
        clock = torch.stack([m, m.square()], -1)[:, None].expand(-1, 2, -1, -1)
        state = self.frame(torch.cat([own - own.flip(1), own, clock], -1)).reshape(b * 2, t, -1)
        if self.temporal:
            memory, _ = self.temporal(state)
            state = torch.cat([state, memory], -1)
        logits = self.out(state).reshape(b, 2, t)
        logit = (logits[:, 0] - logits[:, 1]) / 2
        draft = None
        if self.prior:
            draft = self.prior(lineup[:, 0, 0] - lineup[:, 1, 0]).squeeze(-1)
            logit = logit + draft[:, None] * torch.exp(-minute.float() / 16)
        return logit, draft


class Data:
    def __init__(self, path, device):
        with np.load(path) as a:
            if (
                set(a.files) != {"x", "minute", "length", "champ", "h", "code", "y"}
                or set(a["code"]) != {0, 1, 2}
                or not np.all(a["y"][a["code"] == 2] == -1)
            ):
                raise ValueError("Unexpected development bundle")
            self.fit, self.tune, self.check = [
                torch.as_tensor(np.flatnonzero(a["code"] == i), device=device) for i in range(3)
            ]
            self.length = torch.as_tensor(a["length"], device=device)
            self.start = self.length.cumsum(0) - self.length
            self.offset = torch.arange(int(a["length"].max()), device=device)
            self.y = torch.as_tensor(a["y"], device=device, dtype=torch.float32)
            self.champ = torch.as_tensor(a["champ"], device=device, dtype=torch.long)
            self.h = torch.as_tensor(a["h"], device=device, dtype=torch.float32) / 16
            self.minute = torch.as_tensor(a["minute"], device=device)
            self.x = torch.as_tensor(a["x"], device=device, dtype=torch.float32) / 16

    def batch(self, rows):
        mask = self.offset < self.length[rows, None]
        index = self.start[rows, None] + self.offset * mask
        return (self.x[index], self.minute[index], self.h[rows], self.champ[rows]), mask


@torch.no_grad()
def predict(model, data, rows):
    model.eval()
    results = []
    for batch in rows.split(512):
        features, mask = data.batch(batch)
        results.append(model(*features)[0][mask].sigmoid())
    return torch.cat(results)


def run(data, variant, seed, digest, epochs):
    torch.manual_seed(seed)
    net = Model(variant).to(data.x.device)
    ema = copy.deepcopy(net).requires_grad_(False)
    lr, step = (0.0015, 0.012) if variant == "steady" else (0.003, 0.035)
    optimizer = torch.optim.AdamW(net.parameters(), lr=lr, weight_decay=0.03, fused=data.x.is_cuda)
    target = data.y[data.tune].repeat_interleave(data.length[data.tune])
    scores = []
    start = time.monotonic()
    for epoch in range(epochs):
        order = data.fit[torch.randperm(len(data.fit), device=data.x.device)]
        for rows in order.split(384):
            features, mask = data.batch(rows)
            logit, draft = net(*features)
            loss = F.binary_cross_entropy_with_logits(
                logit, data.y[rows, None].expand_as(logit), reduction="none"
            )
            optimizer.zero_grad(set_to_none=True)
            objective = (loss * mask).sum() / (len(rows) * 26)
            if draft is not None:
                objective = objective + 0.35 * F.binary_cross_entropy_with_logits(draft, data.y[rows])
            objective.backward()
            optimizer.step()
            with torch.no_grad():
                torch._foreach_lerp_(list(ema.parameters()), list(net.parameters()), step)
        p = predict(ema, data, data.tune)
        score = F.binary_cross_entropy(p, target).item()
        if not scores or score < min(scores):
            best = copy.deepcopy(ema)
        scores.append(score)
        print(variant, seed, epoch + 1, round(score, 7), round(time.monotonic() - start, 1), flush=True)
    name = f"{variant}-{seed}"
    torch.save(best.state_dict(), name + ".pt")
    np.savez(
        name + ".npz",
        tune=predict(best, data, data.tune).cpu().numpy(),
        check=predict(best, data, data.check).cpu().numpy(),
        digest=digest,
    )
    record = {
        "variant": variant,
        "seed": seed,
        "params": sum(p.numel() for p in net.parameters()),
        "scores": scores,
        "epoch": int(np.argmin(scores)) + 1,
        "seconds": time.monotonic() - start,
        "inputs": digest,
    }
    Path(name + ".json").write_text(json.dumps(record, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "variants", nargs="+", choices=["base", "pressure", "memory", "regular", "prior", "trend", "steady"]
    )
    parser.add_argument("--epochs", type=int, default=12)
    parser.add_argument("--seeds", type=int, nargs="+", default=[1, 2, 3])
    args = parser.parse_args()
    torch.backends.cuda.matmul.allow_tf32 = True
    print(torch.__version__, np.__version__, torch.cuda.get_device_name(), flush=True)
    path = Path("inputs.npz")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    data = Data(path, "cuda")
    for variant in args.variants:
        for seed in args.seeds:
            run(data, variant, seed, digest, args.epochs * (2 if variant == "steady" else 1))
