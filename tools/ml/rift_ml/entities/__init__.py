"""Outcome-free loadout and behavior pretraining."""

import json
from concurrent.futures import ThreadPoolExecutor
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

from .columns import Examples

MATCH_COLUMNS = ["match_id", "end_ms", "patch", "champions", "roles", "runes", "shards", "spells"]
DAMAGE = [f"{kind}_damage_to_champions" for kind in ("physical", "magic", "true")]
CHOICES = ("items", "runes", "shards", "spells")
_CURVE_MINUTES = (5, 10, 15, 20, 25, 30)


def _flatten_fixed(col, shape):
    arr = col
    if isinstance(col, pa.ChunkedArray):
        arr = col.chunk(0) if col.num_chunks == 1 else col.combine_chunks()
    for _ in shape[1:]:
        arr = arr.flatten()
    return arr.to_numpy(zero_copy_only=False).reshape(shape)


def _items_by_player(items, game, n_players):
    """Return each player's sorted set of nonzero item IDs."""
    # Most slots persist between frames. A value copied from the preceding
    # frame is already in this player's set, unless a new game has started.
    changed = np.empty_like(items, dtype=bool)
    np.not_equal(items[1:], items[:-1], out=changed[1:])
    changed[0] = True
    changed[np.flatnonzero(game[1:] != game[:-1]) + 1] = True
    changed &= items != 0
    positions = np.flatnonzero(changed)
    if not len(positions):
        return pa.ListArray.from_arrays(np.zeros(n_players + 1, np.int32), pa.array([], pa.int32()))
    ids = items.ravel()[positions].astype(np.int64)
    # Keep the original signed item order, including any unknown IDs.
    low = int(ids.min())
    width = int(ids.max()) - low + 1
    slots = positions // items.shape[2]
    owners = game[slots // 10] * 10 + slots % 10
    # Sort once to deduplicate purchases and preserve signed numeric order.
    keys = owners * width + (ids - low)
    keys.sort()
    keys = keys[np.r_[True, keys[1:] != keys[:-1]]]
    counts = np.bincount(keys // width, minlength=n_players)
    offsets = np.r_[0, counts.cumsum()].astype(np.int32)
    return pa.ListArray.from_arrays(offsets, pa.array(keys % width + low, pa.int32()))


def _example_block(matches, frames, match_index):
    """One or more complete games in timeline order. Never read a result column."""
    cuts = np.flatnonzero(match_index[1:] != match_index[:-1]) + 1
    starts = np.r_[0, cuts]
    stops = np.r_[cuts, len(frames)]
    n = len(starts)
    game = np.repeat(np.arange(n), stops - starts)
    meta = matches.take(match_index[starts])
    minute = frames["minute"].to_numpy()
    # In a tie, take the last frame for final stats and the first for CS.
    # The reference implementation uses a stable sort by minute per match.
    last = stops - 1
    if np.any((game[1:] == game[:-1]) & (minute[1:] < minute[:-1])):
        last = np.lexsort((minute, game))[last]
    profile = np.full((n, 10, 10), np.nan, np.float32)
    damage = np.stack([
        _flatten_fixed(frames[name], (len(frames), 10))[last] for name in DAMAGE
    ], axis=-1).astype(np.float64)
    profile[:, :, :3] = damage / np.maximum(1, damage.sum(-1, keepdims=True))
    gold = _flatten_fixed(frames["total_gold"], (len(frames), 10))[last]
    gold = gold.astype(np.float64).reshape(n, 2, 5)
    profile[:, :, 3] = (gold / np.maximum(1, gold.sum(-1, keepdims=True))).reshape(n, 10)
    cs = _flatten_fixed(frames["cs"], (len(frames), 10))
    for column, t in enumerate(_CURVE_MINUTES, 4):
        hits = np.flatnonzero(minute == t)
        if len(hits):
            ids, first = np.unique(game[hits], return_index=True)
            profile[ids, :, column] = cs[hits[first]] / (10.0 * t)
    player = np.repeat(np.arange(n), 10)
    items = _flatten_fixed(frames["items"], (len(frames), 10, 6))
    return Examples.columns(
        end_ms=meta["end_ms"].take(player),
        champion=pc.list_flatten(meta["champions"]),
        patch=meta["patch"].take(player),
        role=pc.list_flatten(meta["roles"]),
        profile=pa.FixedSizeListArray.from_arrays(pa.array(profile.ravel()), 10),
        items=_items_by_player(items, game, n * 10),
        **{key: pc.list_flatten(meta[key]).cast(pa.list_(pa.int32())) for key in CHOICES[1:]},
    )


def _frame_blocks(lake, matches, batch_size):
    columns = ["match_id", "minute", "items", "total_gold", "cs", *DAMAGE]
    source = pq.ParquetFile(lake / "frames.parquet")
    pending = None
    for batch in source.iter_batches(batch_size=batch_size, columns=columns):
        frames = pa.Table.from_batches([batch])
        indices = pc.index_in(frames["match_id"], value_set=matches["match_id"])
        if indices.null_count:
            keep = pc.is_valid(indices)
            frames, indices = frames.filter(keep), indices.filter(keep)
        if not len(frames):
            continue
        indices = indices.to_numpy()
        if pending is not None:
            tail, previous = pending
            frames = pa.concat_tables([tail, frames])
            indices = np.concatenate([previous, indices])
        # A match can span more than one batch or row group. Hold only the
        # final run of frames until we see a different match or end of file.
        cuts = np.flatnonzero(indices[1:] != indices[:-1])
        split = int(cuts[-1]) + 1 if len(cuts) else 0
        if split:
            yield frames.slice(0, split), indices[:split]
        pending = frames.slice(split), indices[split:]
    if pending is not None:
        yield pending


def collect_examples(lake, *, before_ms=None, batch_size=131072):
    """Build the training table without materializing a dictionary for each player."""
    # Arrow take() otherwise recombines every nested column for every block.
    matches = pq.read_table(lake / "matches.parquet", columns=MATCH_COLUMNS)
    if before_ms is not None:
        matches = matches.filter(pc.less(matches["end_ms"], int(before_ms)))
        if not len(matches):
            return Examples.concat([])
    matches = matches.combine_chunks()
    blocks = []
    # Decode the next batch while NumPy processes the previous one. Waiting
    # before submitting another block bounds both memory and queue depth.
    pending = None
    with ThreadPoolExecutor(max_workers=1) as pool:
        for frames, indices in _frame_blocks(lake, matches, batch_size):
            if pending is not None:
                blocks.append(pending.result())
            pending = pool.submit(_example_block, matches, frames, indices)
        if pending is not None:
            blocks.append(pending.result())
    return Examples.concat(blocks)


def examples(lake, match_ids=None):
    """Columnar NumPy extraction of outcome-free champion/item/behavior examples from frames.parquet."""
    table = pq.read_table(lake / "matches.parquet", columns=MATCH_COLUMNS)
    # Keep nested loadouts columnar until the corresponding frames arrive.
    matches = {mid: i for i, mid in enumerate(table["match_id"].to_pylist())
               if match_ids is None or mid in match_ids}
    if not matches:
        return
    id_set = pa.array(list(matches), pa.string())
    match_rows = table if len(matches) == len(table) else table.take(list(matches.values()))

    def emit(m_idx, blocks):
        m = match_rows.slice(m_idx, 1).to_pylist()[0]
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
        item_emb = self.encode("items")
        if torch.onnx.is_in_onnx_export():
            items = torch.bmm(item_emb[patch], query.unsqueeze(-1)).squeeze(-1)
        elif item_emb.shape[0] == 1:
            items = query @ item_emb[0].T
        else:
            p_cnt, i_cnt, d_dim = item_emb.shape
            all_scores = (query @ item_emb.reshape(p_cnt * i_cnt, d_dim).T).view(
                patch.shape[0], p_cnt, i_cnt
            )
            items = all_scores[torch.arange(patch.shape[0], device=patch.device), patch]
        neg_inf = -1e4 if items.dtype == torch.float16 else -1e9
        items = items.masked_fill(~self.available[patch], neg_inf)
        choices = []
        for head in self.options.values():
            scores = query @ head.weight.T
            c_neg = -1e4 if scores.dtype == torch.float16 else -1e9
            choices.append(torch.cat([torch.full_like(scores[:, :1], c_neg), scores[:, 1:]], 1))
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
    if isinstance(rows, Examples):
        return rows.pack(data, CHOICES)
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


def _packed_loss(model, packed, idx=None, *, check_empty=False):
    p = packed["p"] if idx is None else packed["p"][idx]
    c = packed["c"] if idx is None else packed["c"][idx]
    role = packed["role"] if idx is None else packed["role"][idx]
    target = packed["target"] if idx is None else packed["target"][idx]
    _, profile, *scores = model(p, c, role)
    valid = target.isfinite()
    # Zero-sync masked MSE (identical to F.mse_loss(profile[valid], target[valid]) when valid is nonempty).
    if check_empty:
        losses = {"behavior": F.mse_loss(profile[valid], target[valid])}
    else:
        diff = torch.where(valid, profile - target, torch.zeros_like(profile))
        losses = {"behavior": (diff * diff).sum() / valid.sum().clamp_min(1).to(profile.dtype)}
    for key, logits in zip(CHOICES, scores, strict=True):
        vals = packed["choices"][key] if idx is None else packed["choices"][key][idx]
        if check_empty and not (vals >= 0).any():
            continue
        logp = logits.log_softmax(1)
        picked = logp.gather(1, vals.clamp_min(0))
        m_f = (vals >= 0).to(picked.dtype)
        losses[key] = -(picked * m_f).sum() / m_f.sum().clamp_min(1.0)
    return losses


def _train_on_packed(data, packed, n, epochs=10, seed=0, batch_size=512, device=None):
    torch.manual_seed(seed)
    dev = device or ("cuda" if torch.cuda.is_available() else "cpu")
    use_cuda = str(dev).startswith("cuda") and torch.cuda.is_available()
    model = Backbone(data).to(dev)
    eff_bs = batch_size
    lr = 0.004
    if use_cuda and n >= 200_000 and batch_size <= 1024:
        eff_bs = 8192
        lr = 0.011
    opt = torch.optim.AdamW(model.parameters(), lr=lr, fused=use_cuda)
    use_bf16 = bool(
        use_cuda
        and torch.cuda.get_device_capability()[0] >= 8
        and torch.cuda.is_bf16_supported()
    )
    amp_dtype = torch.bfloat16 if use_bf16 else torch.float16
    use_scaler = use_cuda and not use_bf16
    scaler = torch.amp.GradScaler("cuda", enabled=use_scaler)
    bs = min(eff_bs, max(128, n))
    for _ in range(epochs):
        perm = torch.randperm(n, device=dev)
        for start in range(0, n, bs):
            opt.zero_grad(set_to_none=True)
            with torch.autocast("cuda", dtype=amp_dtype, enabled=use_cuda):
                losses = _packed_loss(model, packed, perm[start : start + bs])
                loss = sum(losses.values())
            if use_scaler:
                scaler.scale(loss).backward()
                scaler.step(opt)
                scaler.update()
            else:
                loss.backward()
                opt.step()
    return model.cpu().eval()


def pretrain(rows, catalog_data, epochs=10, seed=0, batch_size=512, device=None):
    if isinstance(rows, Examples):
        data = rows.training_data(catalog_data, CHOICES[1:])
    else:
        if any("blue_win" in row for row in rows):
            raise ValueError("Outcome passed to C1")
        data = dict(catalog_data, training_end_ms=np.array(max(r["end_ms"] for r in rows)))
        for k in CHOICES[1:]:
            data[k + "_ids"] = np.array(sorted({0, *[v for r in rows for v in r[k] if v]}))
    dev = device or ("cuda" if torch.cuda.is_available() else "cpu")
    packed_cpu = _pack_rows(rows, data)
    packed = {
        "p": packed_cpu["p"].to(dev),
        "c": packed_cpu["c"].to(dev),
        "role": packed_cpu["role"].to(dev),
        "target": packed_cpu["target"].to(dev),
        "choices": {k: v.to(dev) for k, v in packed_cpu["choices"].items()},
    }
    return _train_on_packed(data, packed, len(rows), epochs=epochs, seed=seed, batch_size=batch_size, device=dev)


@torch.no_grad()
def evaluate_cold_start(rows, data, epochs=10, batch_size=1024, eval_batch_size=4096, *, device=None):
    dev = device or ("cuda" if torch.cuda.is_available() else "cpu")
    # Pack once on GPU when all 5 folds share the same choice vocabularies (normal corpora).
    full_data = None
    full_packed = None
    full_end_ms = None
    if isinstance(rows, Examples) and len(rows) >= 10_000:
        full_data = rows.training_data(data, CHOICES[1:])
        full_end_ms = rows.table["end_ms"].to_numpy(zero_copy_only=False)
        pc_cpu = _pack_rows(rows, full_data)
        full_packed = {
            "p": pc_cpu["p"].to(dev),
            "c": pc_cpu["c"].to(dev),
            "role": pc_cpu["role"].to(dev),
            "target": pc_cpu["target"].to(dev),
            "choices": {k: v.to(dev) for k, v in pc_cpu["choices"].items()},
        }
    folds = []
    for hidden in np.array_split(data["champions_ids"][1:], 5):
        can_reuse = False
        if full_packed is not None and isinstance(rows, Examples):
            hidden_c_idx = np.searchsorted(data["champions_ids"], hidden)
            hid_t = torch.as_tensor(hidden_c_idx, dtype=torch.long, device=dev)
            is_test = torch.isin(full_packed["c"], hid_t)
            tr_idx = torch.nonzero(~is_test, as_tuple=False).squeeze(1)
            te_idx = torch.nonzero(is_test, as_tuple=False).squeeze(1)
            can_reuse = True
            for k in CHOICES[1:]:
                vocab_size = len(full_data[k + "_ids"])
                if vocab_size <= 1:
                    continue
                ch = full_packed["choices"][k][tr_idx]
                valid_ch = ch[ch > 0]
                if not bool((torch.bincount(valid_ch, minlength=vocab_size)[1:] > 0).all().item()):
                    can_reuse = False
                    break
            if can_reuse:
                is_test_cpu = is_test.cpu().numpy()
                tr_end = (
                    np.array(int(full_end_ms[~is_test_cpu].max()))
                    if (~is_test_cpu).any()
                    else np.array(None)
                )
                fold_data = dict(full_data, training_end_ms=tr_end)
        if can_reuse:
            tr_packed = {
                "p": full_packed["p"][tr_idx],
                "c": full_packed["c"][tr_idx],
                "role": full_packed["role"][tr_idx],
                "target": full_packed["target"][tr_idx],
                "choices": {k: v[tr_idx] for k, v in full_packed["choices"].items()},
            }
            with torch.enable_grad():
                model = _train_on_packed(
                    fold_data, tr_packed, int(tr_idx.numel()), epochs=epochs, batch_size=batch_size, device=dev
                )
            n = int(te_idx.numel())
            if n:
                model = model.to(dev).eval()
                sums, counts = {}, {}
                for start in range(0, n, eval_batch_size):
                    end = min(n, start + eval_batch_size)
                    sl = te_idx[start:end]
                    chunk = {
                        "p": full_packed["p"][sl],
                        "c": full_packed["c"][sl],
                        "role": full_packed["role"][sl],
                        "target": full_packed["target"][sl],
                        "choices": {k: v[sl] for k, v in full_packed["choices"].items()},
                    }
                    w = end - start
                    for k, v in _packed_loss(model, chunk, check_empty=True).items():
                        sums[k] = sums.get(k, 0.0) + float(v) * w
                        counts[k] = counts.get(k, 0) + w
                losses = {k: sums[k] / counts[k] for k in sums}
            else:
                losses = {}
            folds.append({"hidden": hidden.tolist(), "n": n, "loss": losses})
            continue
        if isinstance(rows, Examples):
            train, test = rows.partition(hidden)
        else:
            ids = set(hidden.tolist())
            train = [r for r in rows if r["champion"] not in ids]
            test = [r for r in rows if r["champion"] in ids]
        with torch.enable_grad():
            model = pretrain(train, data, epochs, batch_size=batch_size, device=dev)
        if test:
            model = model.to(dev).eval()
            packed = _pack_rows(test, model.data)
            sums, counts = {}, {}
            n = len(test)
            for start in range(0, n, eval_batch_size):
                end = min(n, start + eval_batch_size)
                chunk = {
                    "p": packed["p"][start:end].to(dev),
                    "c": packed["c"][start:end].to(dev),
                    "role": packed["role"][start:end].to(dev),
                    "target": packed["target"][start:end].to(dev),
                    "choices": {k: v[start:end].to(dev) for k, v in packed["choices"].items()},
                }
                w = end - start
                for k, v in _packed_loss(model, chunk, check_empty=True).items():
                    sums[k] = sums.get(k, 0.0) + float(v) * w
                    counts[k] = counts.get(k, 0) + w
            losses = {k: sums[k] / counts[k] for k in sums}
        else:
            losses = {}
        folds.append({"hidden": hidden.tolist(), "n": len(test), "loss": losses})
    return folds
