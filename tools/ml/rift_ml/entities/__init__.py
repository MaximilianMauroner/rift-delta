"""Outcome-free loadout and behavior pretraining."""

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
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
_CURVE_MINUTES = (5, 10, 15, 20, 25, 30)


def _flatten_fixed(col, shape):
    arr = col.combine_chunks() if isinstance(col, pa.ChunkedArray) else col
    for _ in shape[1:]:
        arr = arr.flatten()
    return arr.to_numpy(zero_copy_only=False).reshape(shape)


def examples(lake, match_ids=None):
    """Columnar NumPy extraction of outcome-free champion/item/behavior examples from frames.parquet."""
    matches_list = pq.read_table(lake / "matches.parquet", columns=MATCH_COLUMNS).to_pylist()
    matches = {m["match_id"]: m for m in matches_list if match_ids is None or m["match_id"] in match_ids}
    if not matches:
        return
    ids = list(matches)
    match_rows = [matches[i] for i in ids]
    id_set = pa.array(ids, pa.string())

    def emit(m_idx, blocks):
        m = match_rows[m_idx]
        if len(blocks) == 1:
            mins, items, gold, cs, dmg = blocks[0]
        else:
            mins = np.concatenate([b[0] for b in blocks])
            items = np.concatenate([b[1] for b in blocks])
            gold = np.concatenate([b[2] for b in blocks])
            cs = np.concatenate([b[3] for b in blocks])
            dmg = np.concatenate([b[4] for b in blocks])
        if len(mins) > 1 and (mins[1:] < mins[:-1]).any():
            order = np.argsort(mins, kind="mergesort")
            mins = mins[order]
            items = items[order]
            gold = gold[order]
            cs = cs[order]
            dmg = dmg[order]
        last_gold = gold[-1].astype(np.float64)
        team_gold = (
            max(1.0, float(last_gold[:5].sum())),
            max(1.0, float(last_gold[5:].sum())),
        )
        last_dmg = dmg[-1].astype(np.float64)  # (3, 10)
        dmg_sums = np.maximum(1.0, last_dmg.sum(axis=0))
        curve = np.full((len(_CURVE_MINUTES), 10), np.nan, dtype=np.float64)
        for ci, t in enumerate(_CURVE_MINUTES):
            hits = np.flatnonzero(mins == t)
            if len(hits):
                curve[ci] = cs[int(hits[0])] / (10.0 * t)
        champs = m["champions"]
        roles = m["roles"]
        patch = m["patch"]
        end_ms = m["end_ms"]
        runes = m["runes"]
        shards = m["shards"]
        spells = m["spells"]
        for s in range(10):
            col = items[:, s].ravel()
            nz = col[col != 0]
            seen_items = sorted(set(nz.tolist())) if len(nz) else []
            yield dict(
                champion=champs[s],
                patch=patch,
                end_ms=end_ms,
                role=roles[s],
                items=seen_items,
                profile=[
                    float(last_dmg[0, s] / dmg_sums[s]),
                    float(last_dmg[1, s] / dmg_sums[s]),
                    float(last_dmg[2, s] / dmg_sums[s]),
                    float(last_gold[s] / team_gold[s // 5]),
                    *curve[:, s].tolist(),
                ],
                runes=runes[s],
                shards=shards[s],
                spells=spells[s],
            )

    columns = ["match_id", "minute", "items", "total_gold", "cs", *DAMAGE]
    pf = pq.ParquetFile(lake / "frames.parquet")
    open_m = None
    open_blocks = []
    for rg in range(pf.metadata.num_row_groups):
        table = pf.read_row_group(rg, columns=columns)
        mids = table["match_id"].combine_chunks() if isinstance(table["match_id"], pa.ChunkedArray) else table["match_id"]
        idx_arr = pc.index_in(mids, value_set=id_set)
        if idx_arr.null_count == table.num_rows:
            continue
        if idx_arr.null_count:
            keep = pc.is_valid(idx_arr)
            table = table.filter(keep)
            idx_arr = pc.filter(idx_arr, keep)
        n = table.num_rows
        m_idx = idx_arr.to_numpy(zero_copy_only=False).astype(np.int64)
        mins = table["minute"].to_numpy(zero_copy_only=False).astype(np.int64)
        items = _flatten_fixed(table["items"], (n, 10, 6))
        gold = _flatten_fixed(table["total_gold"], (n, 10))
        cs = _flatten_fixed(table["cs"], (n, 10))
        dmg = np.stack([_flatten_fixed(table[k], (n, 10)) for k in DAMAGE], axis=1)  # (n, 3, 10)
        cuts = np.flatnonzero(m_idx[1:] != m_idx[:-1]) + 1
        starts = np.concatenate(([0], cuts))
        ends = np.concatenate((cuts, [n]))
        for s, e in zip(starts, ends):
            cur = int(m_idx[s])
            blk = (mins[s:e], items[s:e], gold[s:e], cs[s:e], dmg[s:e])
            if open_m is not None and open_m == cur:
                open_blocks.append(blk)
                continue
            if open_m is not None:
                yield from emit(open_m, open_blocks)
            open_m = cur
            open_blocks = [blk]
    if open_m is not None and open_blocks:
        yield from emit(open_m, open_blocks)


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


def batch_loss(model, rows, *, lookups=None, patch_map=None):
    data = model.data
    device = next(model.parameters()).device
    if patch_map is None:
        patch_map = {p: i for i, p in enumerate(data["patches"].tolist())}
    p_np = np.array([patch_map[r["patch"]] for r in rows], dtype=np.int64)
    c_raw = [r["champion"] for r in rows]
    c_np = np.searchsorted(data["champions_ids"], c_raw)
    if not np.array_equal(data["champions_ids"][c_np], c_raw):
        raise ValueError("Unknown champion")
    p = torch.from_numpy(p_np).to(device)
    c = torch.from_numpy(c_np).to(device)
    role = torch.tensor(
        [ROLES.index(r["role"]) if r["role"] in ROLES else 5 for r in rows],
        dtype=torch.long,
        device=device,
    )
    _, profile, *scores = model(p, c, role)
    target = torch.tensor([r["profile"] for r in rows], dtype=torch.float32, device=device)
    attack_range = data["champions_raw"][
        p_np, c_np, CHAMPION_KIT_FEATURE_NAMES.index("attack_range")
    ]
    target = torch.cat((target, torch.from_numpy(attack_range[:, None] / 600).to(device)), 1)
    valid = target.isfinite()
    losses = {"behavior": F.mse_loss(profile[valid], target[valid])}
    for key, logits in zip(CHOICES, scores, strict=True):
        if lookups is not None and key in lookups:
            lookup = lookups[key]
        else:
            lookup = {v: i for i, v in enumerate(data[key + "_ids"]) if v}
        pairs = [(i, lookup[v]) for i, r in enumerate(rows) for v in r[key] if v in lookup]
        if key == "items":
            pairs = [(i, j) for i, j in pairs if data["items_raw"][p_np[i], j].any()]
        if pairs:
            i, j = zip(*pairs)
            losses[key] = -logits.log_softmax(1)[list(i), list(j)].mean()
    return losses


def _pack_rows(rows, data):
    n = len(rows)
    patch_map = {p: i for i, p in enumerate(data["patches"].tolist())}
    p_np = np.fromiter((patch_map[r["patch"]] for r in rows), dtype=np.int64, count=n)
    c_raw = np.fromiter((r["champion"] for r in rows), dtype=np.int64, count=n)
    c_np = np.searchsorted(data["champions_ids"], c_raw)
    if not np.array_equal(data["champions_ids"][c_np], c_raw):
        raise ValueError("Unknown champion")
    role_map = {r: i for i, r in enumerate(ROLES)}
    role_np = np.fromiter((role_map.get(r["role"], 5) for r in rows), dtype=np.int64, count=n)
    profile = np.asarray([r["profile"] for r in rows], dtype=np.float32)
    attack_range = data["champions_raw"][
        p_np, c_np, CHAMPION_KIT_FEATURE_NAMES.index("attack_range")
    ]
    target_np = np.concatenate((profile, (attack_range[:, None] / 600).astype(np.float32)), axis=1)
    available = data["items_raw"].any(-1)
    choices_np = {}
    for key in CHOICES:
        lookup = {v: i for i, v in enumerate(data[key + "_ids"].tolist()) if v}
        lists = []
        max_k = 0
        if key == "items":
            for i, r in enumerate(rows):
                p_i = int(p_np[i])
                vals = [lookup[v] for v in r[key] if v in lookup and available[p_i, lookup[v]]]
                lists.append(vals)
                if len(vals) > max_k:
                    max_k = len(vals)
        else:
            for r in rows:
                vals = [lookup[v] for v in r[key] if v in lookup]
                lists.append(vals)
                if len(vals) > max_k:
                    max_k = len(vals)
        arr = np.full((n, max(1, max_k)), -1, dtype=np.int64)
        for i, vals in enumerate(lists):
            if vals:
                arr[i, : len(vals)] = vals
        choices_np[key] = arr
    return {
        "p": torch.from_numpy(p_np),
        "c": torch.from_numpy(c_np),
        "role": torch.from_numpy(role_np),
        "target": torch.from_numpy(target_np),
        "choices": {k: torch.from_numpy(v) for k, v in choices_np.items()},
    }


def _packed_loss(model, packed, idx=None):
    device = next(model.parameters()).device
    p = packed["p"] if idx is None else packed["p"][idx]
    c = packed["c"] if idx is None else packed["c"][idx]
    role = packed["role"] if idx is None else packed["role"][idx]
    target = packed["target"] if idx is None else packed["target"][idx]
    _, profile, *scores = model(p, c, role)
    valid = target.isfinite()
    losses = {"behavior": F.mse_loss(profile[valid], target[valid])}
    n = len(p)
    row_ids = torch.arange(n, device=device).unsqueeze(1)
    for key, logits in zip(CHOICES, scores, strict=True):
        vals = packed["choices"][key] if idx is None else packed["choices"][key][idx]
        mask = vals >= 0
        if mask.any():
            bi = row_ids.expand_as(vals)[mask]
            losses[key] = -logits.log_softmax(1)[bi, vals[mask]].mean()
    return losses


def pretrain(rows, catalog_data, epochs=10, seed=0, batch_size=512, device=None):
    if any("blue_win" in row for row in rows):
        raise ValueError("Outcome passed to C1")
    torch.manual_seed(seed)
    data = dict(catalog_data, training_end_ms=np.array(max(r["end_ms"] for r in rows)))
    for k in CHOICES[1:]:
        data[k + "_ids"] = np.array(sorted({0, *[v for r in rows for v in r[k] if v]}))
    dev = device or ("cuda" if torch.cuda.is_available() else "cpu")
    model = Backbone(data).to(dev)
    opt = torch.optim.AdamW(model.parameters(), lr=0.004)
    packed_cpu = _pack_rows(rows, data)
    packed = {
        "p": packed_cpu["p"].to(dev),
        "c": packed_cpu["c"].to(dev),
        "role": packed_cpu["role"].to(dev),
        "target": packed_cpu["target"].to(dev),
        "choices": {k: v.to(dev) for k, v in packed_cpu["choices"].items()},
    }
    n = len(rows)
    bs = min(batch_size, max(128, n))
    for _ in range(epochs):
        perm = torch.randperm(n, device=dev)
        for start in range(0, n, bs):
            losses = _packed_loss(model, packed, perm[start : start + bs])
            opt.zero_grad()
            sum(losses.values()).backward()
            opt.step()
    return model.cpu().eval()


@torch.no_grad()
def evaluate_cold_start(rows, data, epochs=10, batch_size=1024, eval_batch_size=4096):
    folds = []
    for hidden in np.array_split(data["champions_ids"][1:], 5):
        ids = set(hidden.tolist())
        train = [r for r in rows if r["champion"] not in ids]
        test = [r for r in rows if r["champion"] in ids]
        with torch.enable_grad():
            model = pretrain(train, data, epochs, batch_size=batch_size)
        if test:
            packed = _pack_rows(test, model.data)
            sums, counts = {}, {}
            n = len(test)
            for start in range(0, n, eval_batch_size):
                end = min(n, start + eval_batch_size)
                chunk = {
                    "p": packed["p"][start:end],
                    "c": packed["c"][start:end],
                    "role": packed["role"][start:end],
                    "target": packed["target"][start:end],
                    "choices": {k: v[start:end] for k, v in packed["choices"].items()},
                }
                w = end - start
                for k, v in _packed_loss(model, chunk).items():
                    sums[k] = sums.get(k, 0.0) + float(v) * w
                    counts[k] = counts.get(k, 0) + w
            losses = {k: sums[k] / counts[k] for k in sums}
        else:
            losses = {}
        folds.append({"hidden": hidden.tolist(), "n": len(test), "loss": losses})
    return folds
