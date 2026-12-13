"""Shared outcome-free champion, item, rune/shard, and spell embeddings.

Fits a unified 12-dimensional latent space from training-only player loadouts
using shifted PPMI co-occurrence factorization with patch-exact Data Dragon kit
and item stat features for cold-start ridge projection and hierarchical patch
adaptation.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as spla

from tools.soloq.choices.kit_features import (
    CHAMPION_KIT_FEATURE_NAMES,
    ITEM_STAT_FEATURE_NAMES,
    KitCatalog,
    extract_item_stat_features,
    load_kit_catalog,
    resolve_ddragon_patch_dir,
)

EMBED_DIM = 12
ENTITY_KINDS = ("champion", "item", "rune", "spell")

_COL_CHAMPION = 0
_SLICE_PERKS = slice(1, 10)  # 6 runes + 3 stat shards
_SLICE_SPELLS = slice(10, 12)
_SLICE_ITEMS = slice(12, 18)
_NUM_ROLES = 5
_FAST_MAP_MAX_ID = 200_000
_RIDGE_ALPHAS = (0.1, 0.3, 1.0, 3.0, 10.0, 30.0, 100.0, 300.0, 1000.0)


@dataclass(frozen=True)
class _IdMapper:
    """Fast vectorized mapping from positive entity IDs to compact vocab indices."""

    ids: np.ndarray
    offset: int
    dense_map: np.ndarray | None

    def map_array(self, values: np.ndarray) -> np.ndarray:
        if self.ids.size == 0:
            return np.full(values.shape, -1, dtype=np.int32)
        if self.dense_map is not None:
            limit = self.dense_map.shape[0]
            valid = (values > 0) & (values < limit)
            safe = np.where(valid, values, 0)
            return np.where(valid, self.dense_map[safe], -1).astype(
                np.int32, copy=False
            )
        flat = values.ravel()
        pos = np.searchsorted(self.ids, flat)
        in_range = (flat > 0) & (pos < self.ids.size)
        safe_pos = np.where(in_range, pos, 0)
        matched = in_range & (self.ids[safe_pos] == flat)
        mapped = np.where(matched, safe_pos + self.offset, -1).astype(np.int32)
        return mapped.reshape(values.shape)


@dataclass(frozen=True)
class _PatchKitData:
    catalog: KitCatalog
    champion_vectors: dict[int, np.ndarray]
    item_vectors: dict[int, np.ndarray]
    catalog_champion_max_id: int
    catalog_item_max_id: int


def lookup(table: np.ndarray, ids: Any) -> np.ndarray:
    """Safely look up dense embeddings by integer ID, mapping OOV and <=0 to zero."""
    mat = np.asarray(table)
    arr = np.asarray(ids)
    n_rows, dim = mat.shape
    if arr.ndim == 0:
        idx = int(arr)
        if 0 < idx < n_rows:
            return np.array(mat[idx], copy=True)
        return np.zeros(dim, dtype=mat.dtype)
    if n_rows == 0:
        return np.zeros((*arr.shape, dim), dtype=mat.dtype)
    idx = np.asarray(arr, dtype=np.intp)
    in_bounds = (idx > 0) & (idx < n_rows)
    safe_idx = np.where(in_bounds, idx, 0)
    out = mat[safe_idx]
    if not np.all(in_bounds) and np.any(mat[0]):
        out = out.copy()
        out[~in_bounds] = 0
    return out


def _unique_positive_ids(arr: np.ndarray, chunk_games: int) -> np.ndarray:
    n_games = arr.shape[0]
    if n_games == 0:
        return np.empty(0, dtype=np.int64)
    max_val = int(arr.max())
    if max_val <= 0:
        return np.empty(0, dtype=np.int64)
    if max_val <= _FAST_MAP_MAX_ID:
        present = np.zeros(max_val + 1, dtype=bool)
        for start in range(0, n_games, chunk_games):
            block = arr[start : start + chunk_games]
            pos = block[block > 0]
            if pos.size:
                present[pos] = True
        present[0] = False
        return np.flatnonzero(present).astype(np.int64)
    parts = []
    for start in range(0, n_games, chunk_games):
        block = arr[start : start + chunk_games]
        pos = block[block > 0]
        if pos.size:
            parts.append(np.unique(pos))
    if not parts:
        return np.empty(0, dtype=np.int64)
    return np.unique(np.concatenate(parts)).astype(np.int64)


def _build_mapper(ids: np.ndarray, offset: int) -> _IdMapper:
    if ids.size == 0:
        return _IdMapper(ids=ids, offset=offset, dense_map=None)
    max_id = int(ids[-1])
    if max_id <= _FAST_MAP_MAX_ID:
        dense = np.full(max_id + 1, -1, dtype=np.int32)
        dense[ids] = np.arange(offset, offset + ids.size, dtype=np.int32)
        return _IdMapper(ids=ids, offset=offset, dense_map=dense)
    return _IdMapper(ids=ids, offset=offset, dense_map=None)


def _accumulate_cooccurrence(
    loadouts: np.ndarray,
    game_indices: np.ndarray,
    mappers: dict[str, _IdMapper],
    role_offset: int,
    vocab_size: int,
    chunk_games: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Chunked sparse player-by-entity co-occurrence without huge dense intermediates."""
    cooc = np.zeros((vocab_size, vocab_size), dtype=np.float64)
    counts = np.zeros(vocab_size, dtype=np.float64)
    n_sel = game_indices.size
    if n_sel == 0 or vocab_size == 0:
        return cooc, counts

    champ_map = mappers["champion"]
    rune_map = mappers["rune"]
    spell_map = mappers["spell"]
    item_map = mappers["item"]

    for start in range(0, n_sel, chunk_games):
        idx_chunk = game_indices[start : start + chunk_games]
        blk = loadouts[idx_chunk].reshape(-1, 18)
        m = blk.shape[0]
        toks = np.empty((m, 19), dtype=np.int32)
        toks[:, 0] = champ_map.map_array(blk[:, _COL_CHAMPION])
        toks[:, 1:10] = rune_map.map_array(blk[:, _SLICE_PERKS])
        toks[:, 10:12] = spell_map.map_array(blk[:, _SLICE_SPELLS])
        toks[:, 12:18] = item_map.map_array(blk[:, _SLICE_ITEMS])
        toks[:, 18] = role_offset + (np.arange(m, dtype=np.int32) % _NUM_ROLES)

        valid = toks >= 0
        row_nnz = valid.sum(axis=1, dtype=np.int32)
        indptr = np.empty(m + 1, dtype=np.int32)
        indptr[0] = 0
        np.cumsum(row_nnz, out=indptr[1:])
        indices = toks[valid]
        if indices.size == 0:
            continue
        data = np.ones(indices.size, dtype=np.float32)
        x_mat = sp.csr_matrix((data, indices, indptr), shape=(m, vocab_size))
        x_mat.sum_duplicates()
        x_mat.data[:] = 1.0
        counts += np.asarray(x_mat.sum(axis=0)).ravel().astype(np.float64)
        cooc += (x_mat.T @ x_mat).toarray().astype(np.float64)

    np.fill_diagonal(cooc, 0.0)
    return cooc, counts


def _shifted_ppmi(
    cooc: np.ndarray,
    counts: np.ndarray,
    total_players: float,
    *,
    base_shift: float = 0.5,
    count_shrink: float = 3.0,
) -> np.ndarray:
    """Compute symmetric adaptive shifted PPMI with low-count reliability shrinkage."""
    if total_players <= 0.0 or cooc.size == 0:
        return np.zeros_like(cooc, dtype=np.float64)
    p = np.clip(counts / total_players, 0.0, 1.0)
    denom = np.outer(counts, counts)
    positive = (cooc > 0.0) & (denom > 0.0)
    pmi = np.zeros_like(cooc, dtype=np.float64)
    np.divide(cooc * total_players, denom, out=pmi, where=positive)
    np.log(pmi, out=pmi, where=positive)
    # Scale shift by (1 - p_u)(1 - p_v) so ubiquitous spells/shards (e.g. Flash)
    # retain non-zero directional signal instead of clipping to an all-zero row.
    shift = base_shift * np.outer(1.0 - p, 1.0 - p)
    tau = min(count_shrink, max(0.25, 0.005 * total_players))
    shrink = cooc / (cooc + tau)
    sppmi = np.maximum(0.0, pmi - shift) * shrink
    np.fill_diagonal(sppmi, 0.0)
    return 0.5 * (sppmi + sppmi.T)


def _canonicalize_signs(vecs: np.ndarray) -> np.ndarray:
    out = vecs.copy()
    for j in range(out.shape[1]):
        col = out[:, j]
        pivot = int(np.argmax(np.abs(col)))
        if col[pivot] < 0.0:
            out[:, j] = -col
    return out


def _spectral_basis(sppmi: np.ndarray, dim: int) -> tuple[np.ndarray, np.ndarray]:
    """Extract top-dim positive eigenpairs and the corresponding Nystrom projector."""
    k_vocab = sppmi.shape[0]
    emb = np.zeros((k_vocab, dim), dtype=np.float64)
    proj = np.zeros((k_vocab, dim), dtype=np.float64)
    if k_vocab == 0 or not np.any(sppmi):
        return emb, proj

    use_sparse = k_vocab > max(dim + 2, 64)
    vals: np.ndarray
    vecs: np.ndarray
    if use_sparse:
        try:
            v0 = np.cos(np.arange(1, k_vocab + 1, dtype=np.float64))
            vals, vecs = spla.eigsh(sppmi, k=dim, which="LA", v0=v0, tol=1e-6)
        except spla.ArpackNoConvergence:
            vals, vecs = np.linalg.eigh(sppmi)
    else:
        vals, vecs = np.linalg.eigh(sppmi)

    order = np.argsort(vals)[::-1]
    vals = vals[order]
    vecs = vecs[:, order]
    take = min(dim, vals.size)
    vals = vals[:take]
    vecs = _canonicalize_signs(vecs[:, :take])

    pos = vals > 1e-10
    if np.any(pos):
        sqrt_pos = np.sqrt(vals[pos])
        emb[:, :take][:, pos] = vecs[:, pos] * sqrt_pos[None, :]
        proj[:, :take][:, pos] = vecs[:, pos] / sqrt_pos[None, :]
    return emb, proj


def _fit_kit_ridge(
    x_mat: np.ndarray,
    e_mat: np.ndarray,
    weights: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Fit weighted Ridge regression with GCV alpha selection for cold-start projection."""
    n_rows, n_feat = x_mat.shape
    dim = e_mat.shape[1]
    if n_rows == 0 or not np.any(weights > 0.0):
        return (
            np.zeros((n_feat, dim), dtype=np.float64),
            np.zeros(n_feat, dtype=np.float64),
            np.zeros(dim, dtype=np.float64),
        )

    w = np.asarray(weights, dtype=np.float64)
    w_sum = float(w.sum())
    w_norm = w * (n_rows / w_sum)
    x_mean = (w_norm[:, None] * x_mat).sum(axis=0) / n_rows
    e_mean = (w_norm[:, None] * e_mat).sum(axis=0) / n_rows
    if n_rows == 1:
        return np.zeros((n_feat, dim), dtype=np.float64), x_mean, e_mean

    sqrt_w = np.sqrt(w_norm)[:, None]
    xw = sqrt_w * (x_mat - x_mean)
    ew = sqrt_w * (e_mat - e_mean)
    if not np.any(xw):
        return np.zeros((n_feat, dim), dtype=np.float64), x_mean, e_mean

    u_mat, sv, vt = np.linalg.svd(xw, full_matrices=False)
    sv2 = sv * sv
    ute = u_mat.T @ ew
    n_eff = float((w_norm.sum() ** 2) / max(float((w_norm * w_norm).sum()), 1e-12))

    best_alpha = 10.0
    best_gcv = np.inf
    if n_eff > 2.0:
        for alpha in _RIDGE_ALPHAS:
            filt = sv2 / (sv2 + alpha)
            df = float(filt.sum())
            if df >= 0.85 * n_eff:
                continue
            pred = u_mat @ (filt[:, None] * ute)
            resid = float(np.sum((ew - pred) ** 2))
            gcv = resid / max((1.0 - df / n_eff) ** 2, 1e-6)
            if gcv < best_gcv:
                best_gcv = gcv
                best_alpha = alpha

    coeff = vt.T @ (((sv / (sv2 + best_alpha))[:, None]) * ute)
    return coeff, x_mean, e_mean


def _load_patch_kit_data(
    ddragon: Path,
    patch: str,
    observed_items: np.ndarray,
    cache: dict[Path, _PatchKitData],
) -> _PatchKitData:
    patch_dir = resolve_ddragon_patch_dir(ddragon, patch=patch)
    if patch_dir.name != patch and not patch_dir.name.startswith(patch + "."):
        raise ValueError(f"No matching Data Dragon catalog for {patch}")
    cached = cache.get(patch_dir)
    if cached is not None:
        return cached

    catalog = load_kit_catalog(patch_dir)
    champ_vecs = {
        cid: np.clip(catalog.champion_vector_std(cid), -8.0, 8.0)
        for cid in catalog.champions
    }
    item_vecs = {
        iid: np.clip(catalog.item_vector_std(iid), -8.0, 8.0) for iid in catalog.items
    }
    missing_obs_items = [
        int(iid) for iid in observed_items if int(iid) not in item_vecs
    ]
    if missing_obs_items:
        all_items = extract_item_stat_features(patch_dir, summoners_rift_only=False)
        for iid in missing_obs_items:
            prof = all_items.get(iid)
            if prof is not None:
                std_vec = (prof.vector - catalog.item_mean) / catalog.item_std
                item_vecs[iid] = np.clip(std_vec, -8.0, 8.0)

    data = _PatchKitData(
        catalog=catalog,
        champion_vectors=champ_vecs,
        item_vectors=item_vecs,
        catalog_champion_max_id=max(catalog.champions, default=0),
        catalog_item_max_id=max(catalog.items, default=0),
    )
    cache[patch_dir] = data
    return data


def _normalize_patches(patches: np.ndarray | Sequence[str], n_games: int) -> list[str]:
    if isinstance(patches, np.ndarray):
        if patches.ndim != 1 or patches.shape[0] != n_games:
            raise ValueError(
                f"patches must be 1D with length {n_games}, got shape {patches.shape}"
            )
        raw = patches.tolist()
    else:
        if len(patches) != n_games:
            raise ValueError(
                f"patches length {len(patches)} does not match loadouts games {n_games}"
            )
        raw = list(patches)
    return [
        p.decode("utf-8") if isinstance(p, (bytes, np.bytes_)) else str(p) for p in raw
    ]


@dataclass(frozen=True)
class _KitRidgeModel:
    coeff: np.ndarray
    x_mean: np.ndarray
    e_mean: np.ndarray
    avg_kit: dict[int, np.ndarray]

    def predict(self, x_vec: np.ndarray) -> np.ndarray:
        return (x_vec - self.x_mean) @ self.coeff + self.e_mean


def _fit_entity_kit_model(
    entity_ids: np.ndarray,
    offset: int,
    n_feat: int,
    unique_patches: list[str],
    patch_kit_vecs: dict[str, dict[int, np.ndarray]],
    patch_counts: dict[str, np.ndarray],
    emb_global: np.ndarray,
) -> _KitRidgeModel:
    avg_kit: dict[int, np.ndarray] = {}
    x_rows: list[np.ndarray] = []
    e_rows: list[np.ndarray] = []
    w_rows: list[float] = []
    dim = emb_global.shape[1]
    for local_i, raw_id in enumerate(entity_ids):
        eid = int(raw_id)
        v_idx = offset + local_i
        weighted_x = np.zeros(n_feat, dtype=np.float64)
        w_tot = 0.0
        for p in unique_patches:
            vec = patch_kit_vecs[p].get(eid)
            cnt_p = float(patch_counts[p][v_idx])
            if vec is not None and cnt_p > 0.0:
                weighted_x += cnt_p * vec
                w_tot += cnt_p
        if w_tot > 0.0:
            x_avg = weighted_x / w_tot
            avg_kit[eid] = x_avg
            x_rows.append(x_avg)
            e_rows.append(emb_global[v_idx])
            w_rows.append(w_tot / (w_tot + 10.0))

    x_mat = (
        np.stack(x_rows, axis=0) if x_rows else np.empty((0, n_feat), dtype=np.float64)
    )
    e_mat = np.stack(e_rows, axis=0) if e_rows else np.empty((0, dim), dtype=np.float64)
    coeff, x_mean, e_mean = _fit_kit_ridge(
        x_mat, e_mat, np.asarray(w_rows, dtype=np.float64)
    )
    return _KitRidgeModel(coeff=coeff, x_mean=x_mean, e_mean=e_mean, avg_kit=avg_kit)


def _build_kit_backed_table(
    entity_ids: np.ndarray,
    offset: int,
    max_id: int,
    dim: int,
    kit_vectors: dict[int, np.ndarray],
    kit_model: _KitRidgeModel,
    emb_cooc: np.ndarray,
    global_counts: np.ndarray,
    patch_counts_p: np.ndarray,
    global_p_counts: np.ndarray,
    prior_players: float,
    m0_kit: float,
    single_patch: bool,
) -> np.ndarray:
    table = np.zeros((max_id + 1, dim), dtype=np.float32)
    for eid, x_vec in kit_vectors.items():
        if 0 < eid <= max_id:
            table[eid] = kit_model.predict(x_vec).astype(np.float32)
    for local_i, raw_id in enumerate(entity_ids):
        eid = int(raw_id)
        v_idx = offset + local_i
        n_tot = float(global_counts[v_idx])
        alpha = n_tot / (n_tot + m0_kit)
        x_patch = kit_vectors.get(eid)
        if x_patch is not None:
            e_kit_patch = kit_model.predict(x_patch)
            if single_patch:
                x_cooc = x_patch
            else:
                x_global = kit_model.avg_kit.get(eid, x_patch)
                n_p = float(patch_counts_p[v_idx])
                n_prior = prior_players * float(global_p_counts[v_idx])
                beta = n_p / max(n_p + n_prior, 1e-12)
                x_cooc = beta * x_patch + (1.0 - beta) * x_global
            vec = e_kit_patch + alpha * (emb_cooc[v_idx] - kit_model.predict(x_cooc))
        else:
            vec = alpha * emb_cooc[v_idx]
        table[eid] = vec.astype(np.float32)
    table[0] = 0.0
    return table


def _build_plain_table(
    entity_ids: np.ndarray,
    offset: int,
    max_id: int,
    dim: int,
    emb_cooc: np.ndarray,
    global_counts: np.ndarray,
    m0_plain: float,
) -> np.ndarray:
    table = np.zeros((max_id + 1, dim), dtype=np.float32)
    for local_i, raw_id in enumerate(entity_ids):
        eid = int(raw_id)
        v_idx = offset + local_i
        n_tot = float(global_counts[v_idx])
        alpha = n_tot / (n_tot + m0_plain)
        table[eid] = (alpha * emb_cooc[v_idx]).astype(np.float32)
    table[0] = 0.0
    return table


def fit_entities(
    loadouts: np.ndarray,
    patches: np.ndarray | Sequence[str],
    ddragon: Path | str,
    *,
    dim: int = EMBED_DIM,
    chunk_games: int = 8192,
) -> dict[str, dict[str, np.ndarray]]:
    """Fit shared patch-keyed entity lookup tables from training-only loadouts.

    Args:
        loadouts: Integer array of shape ``[N, 10, 18]`` with columns
            ``championId``, 6 rune IDs, 3 shard IDs, 2 summoner spell IDs, and
            6 end-game item IDs.
        patches: Sequence or 1D array of length ``N`` with patch strings
            (for example ``'16.23'``).
        ddragon: Path to Data Dragon root (or a single patch directory).
        dim: Embedding dimensionality (default 12).
        chunk_games: Number of games processed per sparse accumulation chunk.

    Returns:
        Dict keyed by patch string. Each value is a dict with keys
        ``'champion'``, ``'item'``, ``'rune'``, ``'spell'`` mapping to dense
        ``np.float32`` arrays of shape ``[max_id + 1, dim]`` with row 0 equal
        to zero.
    """
    if dim < 1:
        raise ValueError(f"dim must be >= 1, got {dim}")
    if chunk_games < 1:
        raise ValueError(f"chunk_games must be >= 1, got {chunk_games}")

    arr = np.asarray(loadouts)
    if arr.ndim != 3 or arr.shape[1] != 10 or arr.shape[2] != 18:
        raise ValueError(f"loadouts must have shape [N, 10, 18], got {arr.shape}")
    if not np.issubdtype(arr.dtype, np.integer):
        arr = arr.astype(np.int64, copy=False)

    n_games = arr.shape[0]
    patch_list = _normalize_patches(patches, n_games)
    if n_games == 0:
        return {}

    ddragon_path = Path(ddragon)

    patch_to_indices: dict[str, list[int]] = {}
    for i, patch_str in enumerate(patch_list):
        patch_to_indices.setdefault(patch_str, []).append(i)
    unique_patches = sorted(patch_to_indices.keys())
    patch_game_idx = {
        p: np.asarray(patch_to_indices[p], dtype=np.intp) for p in unique_patches
    }

    obs_ids = {
        "champion": _unique_positive_ids(arr[:, :, _COL_CHAMPION], chunk_games),
        "item": _unique_positive_ids(arr[:, :, _SLICE_ITEMS], chunk_games),
        "rune": _unique_positive_ids(arr[:, :, _SLICE_PERKS], chunk_games),
        "spell": _unique_positive_ids(arr[:, :, _SLICE_SPELLS], chunk_games),
    }

    offsets: dict[str, int] = {}
    mappers: dict[str, _IdMapper] = {}
    cursor = 0
    for kind in ENTITY_KINDS:
        offsets[kind] = cursor
        mappers[kind] = _build_mapper(obs_ids[kind], cursor)
        cursor += int(obs_ids[kind].size)
    role_offset = cursor
    vocab_size = cursor + _NUM_ROLES

    patch_cooc: dict[str, np.ndarray] = {}
    patch_counts: dict[str, np.ndarray] = {}
    patch_players: dict[str, float] = {}
    global_cooc = np.zeros((vocab_size, vocab_size), dtype=np.float64)
    global_counts = np.zeros(vocab_size, dtype=np.float64)
    total_players = float(n_games * 10)

    for p in unique_patches:
        g_idx = patch_game_idx[p]
        c_mat, cnt = _accumulate_cooccurrence(
            arr, g_idx, mappers, role_offset, vocab_size, chunk_games
        )
        patch_cooc[p] = c_mat
        patch_counts[p] = cnt
        patch_players[p] = float(g_idx.size * 10)
        global_cooc += c_mat
        global_counts += cnt

    sppmi_global = _shifted_ppmi(global_cooc, global_counts, total_players)
    emb_global, proj_global = _spectral_basis(sppmi_global, dim)

    kit_cache: dict[Path, _PatchKitData] = {}
    patch_kits = {
        p: _load_patch_kit_data(ddragon_path, p, obs_ids["item"], kit_cache)
        for p in unique_patches
    }

    champ_kit_model = _fit_entity_kit_model(
        obs_ids["champion"],
        offsets["champion"],
        len(CHAMPION_KIT_FEATURE_NAMES),
        unique_patches,
        {p: patch_kits[p].champion_vectors for p in unique_patches},
        patch_counts,
        emb_global,
    )
    item_kit_model = _fit_entity_kit_model(
        obs_ids["item"],
        offsets["item"],
        len(ITEM_STAT_FEATURE_NAMES),
        unique_patches,
        {p: patch_kits[p].item_vectors for p in unique_patches},
        patch_counts,
        emb_global,
    )

    mean_patch_players = total_players / len(unique_patches)
    prior_players = min(2000.0, 0.2 * mean_patch_players)
    m0_kit = min(15.0, max(1.0, 0.02 * total_players))
    m0_plain = min(5.0, max(0.5, 0.01 * total_players))

    global_p_counts = global_counts / total_players
    global_p_cooc = global_cooc / total_players
    obs_max = {
        kind: int(obs_ids[kind][-1]) if obs_ids[kind].size else 0
        for kind in ENTITY_KINDS
    }

    result: dict[str, dict[str, np.ndarray]] = {}
    single_patch = len(unique_patches) == 1

    for p in unique_patches:
        kit = patch_kits[p]
        if single_patch:
            emb_cooc = emb_global
        else:
            eff_players = patch_players[p] + prior_players
            shrunk_counts = patch_counts[p] + prior_players * global_p_counts
            shrunk_cooc = patch_cooc[p] + prior_players * global_p_cooc
            sppmi_p = _shifted_ppmi(shrunk_cooc, shrunk_counts, eff_players)
            emb_cooc = sppmi_p @ proj_global

        result[p] = {
            "champion": _build_kit_backed_table(
                obs_ids["champion"],
                offsets["champion"],
                max(obs_max["champion"], kit.catalog_champion_max_id, 0),
                dim,
                kit.champion_vectors,
                champ_kit_model,
                emb_cooc,
                global_counts,
                patch_counts[p],
                global_p_counts,
                prior_players,
                m0_kit,
                single_patch,
            ),
            "item": _build_kit_backed_table(
                obs_ids["item"],
                offsets["item"],
                max(obs_max["item"], kit.catalog_item_max_id, 0),
                dim,
                kit.item_vectors,
                item_kit_model,
                emb_cooc,
                global_counts,
                patch_counts[p],
                global_p_counts,
                prior_players,
                m0_kit,
                single_patch,
            ),
            "rune": _build_plain_table(
                obs_ids["rune"],
                offsets["rune"],
                obs_max["rune"],
                dim,
                emb_cooc,
                global_counts,
                m0_plain,
            ),
            "spell": _build_plain_table(
                obs_ids["spell"],
                offsets["spell"],
                obs_max["spell"],
                dim,
                emb_cooc,
                global_counts,
                m0_plain,
            ),
        }

    return result
