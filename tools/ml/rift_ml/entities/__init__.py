"""Outcome-free loadout and behavior pretraining."""

import json
from collections import defaultdict
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import torch
from torch import nn
from torch.nn import functional as F

from rift_ml.contracts.manifest import verify_manifest, write_manifest
from rift_ml.contracts.soloq_schema import ROLES
from rift_ml.lake.ddragon import (
    CHAMPION_KIT_FEATURE_NAMES,
    ITEM_STAT_FEATURE_NAMES,
    extract_item_stat_features,
    load_kit_catalog,
)

MATCH_COLUMNS = ["match_id", "end_ms", "patch", "champions", "roles", "runes", "shards", "spells"]
DAMAGE = [f"{kind}_damage_to_champions" for kind in ("physical", "magic", "true")]
CHOICES = ("items", "runes", "shards", "spells")


def examples(lake, match_ids=None):
    matches = pq.read_table(lake / "matches.parquet", columns=MATCH_COLUMNS).to_pylist()
    matches = {m["match_id"]: m for m in matches if match_ids is None or m["match_id"] in match_ids}
    frames = defaultdict(list)
    columns = ["match_id", "minute", "items", "total_gold", "cs", *DAMAGE]
    for batch in pq.ParquetFile(lake / "frames.parquet").iter_batches(columns=columns):
        for f in batch.to_pylist():
            if f["match_id"] in matches:
                frames[f["match_id"]].append(f)
    for mid, timeline in frames.items():
        m = matches[mid]
        timeline.sort(key=lambda f: f["minute"])
        last = timeline[-1]
        for s, c in enumerate(m["champions"]):
            damage = np.array([last[k][s] for k in DAMAGE], float)
            team = s // 5 * 5
            share = last["total_gold"][s] / max(1, sum(last["total_gold"][team : team + 5]))
            curve = [
                next((f["cs"][s] / (10 * t) for f in timeline if f["minute"] == t), np.nan)
                for t in (5, 10, 15, 20, 25, 30)
            ]
            items = sorted({i for f in timeline for i in f["items"][s] if i})
            yield dict(
                champion=c,
                patch=m["patch"],
                end_ms=m["end_ms"],
                role=m["roles"][s],
                items=items,
                profile=[*(damage / max(1, damage.sum())), share, *curve],
                **{k: m[k][s] for k in CHOICES[1:]},
            )


def catalog(root, patches):
    data = {"patches": np.array(sorted(patches))}
    catalogs = [load_kit_catalog(root, p) for p in data["patches"]]
    for cat in catalogs:
        cat.items.update(extract_item_stat_features(root, cat.patch, summoners_rift_only=False))
    for name in ("champions", "items"):
        ids = [0, *sorted(set().union(*(getattr(c, name) for c in catalogs)))]
        data[name + "_ids"] = np.array(ids)
        raw = []
        for c in catalogs:
            table = getattr(c, name)
            zero = np.zeros_like(next(iter(table.values())).vector)
            raw.append([table[i].vector if i in table else zero for i in ids])
        data[name + "_raw"] = np.array(raw, np.float32)
    return data


class Backbone(nn.Module):
    def __init__(self, data, d=16):
        super().__init__()
        self.data = data
        self.encoders = nn.ModuleDict()
        self.residual = nn.ModuleDict()
        for key in ("champions", "items"):
            raw = torch.tensor(data[key + "_raw"])
            self.register_buffer(
                key,
                ((raw - raw.mean(1, keepdim=True)) / raw.std(1, keepdim=True).clamp_min(1e-5)).clamp(-8, 8),
            )
            self.encoders[key + "_mlp"] = nn.Sequential(
                nn.Linear(raw.shape[-1], 64), nn.SiLU(), nn.Linear(64, d)
            )
            self.residual[key + "_id"] = nn.Embedding(raw.shape[1], d, padding_idx=0)
            nn.init.zeros_(self.residual[key + "_id"].weight)
        self.register_buffer("available", torch.tensor(data["items_raw"].any(-1)))
        self.options = nn.ModuleDict(
            {k: nn.Embedding(len(data[k + "_ids"]), d, padding_idx=0) for k in CHOICES[1:]}
        )
        self.role = nn.Embedding(6, d)
        self.patch = nn.Embedding(len(data["patches"]), d)
        self.profile = nn.Linear(d, 11)

    def encode(self, key):
        x = self.encoders[key + "_mlp"](getattr(self, key))
        return x + self.residual[key + "_id"].weight

    def forward(self, patch, champion, role):
        kit = self.encoders["champions_mlp"](self.champions[patch, champion])
        if self.training:
            champion = champion.masked_fill(torch.rand_like(champion, dtype=torch.float) < 0.25, 0)
        c = kit + self.residual["champions_id"](champion)
        query = c + self.role(role) + self.patch(patch)
        items = torch.bmm(self.encode("items")[patch], query.unsqueeze(-1)).squeeze(-1)
        items = items.masked_fill(~self.available[patch], -1e9)
        choices = []
        for head in self.options.values():
            scores = query @ head.weight.T
            choices.append(torch.cat([torch.full_like(scores[:, :1], -1e9), scores[:, 1:]], 1))
        return (c, self.profile(c), items, *choices)

    @torch.no_grad()
    def arrays(self):
        data = dict(self.data)
        for key in ("champions", "items"):
            x = self.encode(key).numpy()
            x[~data[key + "_raw"].any(-1)] = 0
            data[key] = x
        for key, head in self.options.items():
            data[key] = head.weight.numpy()
        return data

    def export(self, directory):
        self.eval()
        directory = Path(directory)
        directory.mkdir(parents=True, exist_ok=True)
        args = (torch.zeros(2, dtype=torch.long),) * 3
        names = ["patch", "champion", "role"]
        torch.onnx.export(
            self,
            args,
            directory / "c1_entities.onnx",
            input_names=names,
            output_names=["embedding", "profile", *CHOICES],
            dynamic_axes={k: {0: "batch"} for k in names},
            opset_version=18,
            dynamo=False,
        )
        np.savez(directory / "embeddings.npz", **self.arrays())
        (directory / "metadata.json").write_text(
            json.dumps(
                {
                    "roles": [*ROLES, "UNKNOWN"],
                    "patches": self.data["patches"].tolist(),
                    "training_end_ms": int(self.data["training_end_ms"]),
                    "id_dropout": 0.25,
                    "inputs": "indices in embeddings.npz",
                    "champion_stats": CHAMPION_KIT_FEATURE_NAMES,
                    "item_stats": ITEM_STAT_FEATURE_NAMES,
                }
            )
        )
        write_manifest(directory, "c1_entities")
        verify_manifest(directory, "c1_entities")


def load(directory):
    verify_manifest(directory, "c1_entities")
    with np.load(Path(directory) / "embeddings.npz", allow_pickle=False) as archive:
        return dict(archive)


def analogs(data, patch, champion, k=5):
    p = data["patches"].tolist().index(patch)
    ids = data["champions_ids"]
    x = data["champions"][p]
    x = x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-8)
    scores = x @ x[ids.tolist().index(champion)]
    return [
        (int(ids[i]), float(scores[i])) for i in np.argsort(-scores) if ids[i] != champion and x[i].any()
    ][:k]


def batch_loss(model, rows):
    data = model.data
    p = torch.tensor([data["patches"].tolist().index(r["patch"]) for r in rows])
    c = torch.tensor(np.searchsorted(data["champions_ids"], [r["champion"] for r in rows]))
    if not np.array_equal(data["champions_ids"][c.numpy()], [r["champion"] for r in rows]):
        raise ValueError("Unknown champion")
    role = torch.tensor([ROLES.index(r["role"]) if r["role"] in ROLES else 5 for r in rows])
    _, profile, *scores = model(p, c, role)
    target = torch.tensor([r["profile"] for r in rows], dtype=torch.float32)
    attack_range = data["champions_raw"][
        p.numpy(), c.numpy(), CHAMPION_KIT_FEATURE_NAMES.index("attack_range")
    ]
    target = torch.cat((target, torch.tensor(attack_range[:, None] / 600)), 1)
    valid = target.isfinite()
    losses = {"behavior": F.mse_loss(profile[valid], target[valid])}
    for key, logits in zip(CHOICES, scores, strict=True):
        ids = data[key + "_ids"]
        lookup = {v: i for i, v in enumerate(ids) if v}
        pairs = [(i, lookup[v]) for i, r in enumerate(rows) for v in r[key] if v in lookup]
        if key == "items":
            pairs = [(i, j) for i, j in pairs if data["items_raw"][p[i], j].any()]
        if pairs:
            i, j = zip(*pairs)
            losses[key] = -logits.log_softmax(1)[list(i), list(j)].mean()
    return losses


def pretrain(rows, catalog_data, epochs=10, seed=0):
    if any("blue_win" in row for row in rows):
        raise ValueError("Outcome passed to C1")
    torch.manual_seed(seed)
    data = dict(catalog_data, training_end_ms=np.array(max(r["end_ms"] for r in rows)))
    for k in CHOICES[1:]:
        data[k + "_ids"] = np.array(sorted({0, *[v for r in rows for v in r[k] if v]}))
    model = Backbone(data)
    opt = torch.optim.AdamW(model.parameters(), lr=0.004)
    for _ in range(epochs):
        for indices in torch.randperm(len(rows)).split(128):
            losses = batch_loss(model, [rows[i] for i in indices])
            opt.zero_grad()
            sum(losses.values()).backward()
            opt.step()
    return model.eval()


@torch.no_grad()
def evaluate_cold_start(rows, data, epochs=10):
    folds = []
    for hidden in np.array_split(data["champions_ids"][1:], 5):
        ids = set(hidden)
        train = [r for r in rows if r["champion"] not in ids]
        test = [r for r in rows if r["champion"] in ids]
        with torch.enable_grad():
            model = pretrain(train, data, epochs)
        losses = batch_loss(model, test) if test else {}
        folds.append(
            {"hidden": hidden.tolist(), "n": len(test), "loss": {k: float(v) for k, v in losses.items()}}
        )
    return folds
