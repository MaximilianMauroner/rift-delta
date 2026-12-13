"""Shared outcome-free champion, item, rune/shard, and spell embeddings.

Fits a unified 12-dimensional latent space from training-only player loadouts
using shifted PPMI correspondence analysis with patch-exact Data Dragon kit,
item passive/component-tree, and bilinear compatibility features for cold-start
kernel ridge projection and hierarchical patch adaptation.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as spla
from scipy.optimize import minimize
from scipy.special import log_softmax

from tools.soloq.choices.kit_features import (
    CHAMPION_KIT_FEATURE_NAMES,
    COMPATIBILITY_FEATURE_NAMES,
    ITEM_STAT_FEATURE_NAMES,
    ChampionKitProfile,
    ItemStatProfile,
    KitCatalog,
    extract_item_stat_features,
    load_kit_catalog,
    resolve_ddragon_patch_dir,
)

EMBED_DIM = 12
ENTITY_KINDS = ("champion", "item", "rune", "spell")

_COL_CHAMPION = 0
_SLICE_KEYSTONE = slice(1, 2)
_SLICE_PERKS = slice(1, 10)  # 6 runes + 3 stat shards
_SLICE_SPELLS = slice(10, 12)
_SLICE_ITEMS = slice(12, 18)
_NUM_ROLES = 5
_FAST_MAP_MAX_ID = 200_000
_SPPMI_BASE_SHIFT = 0.10
_CHAMP_COS_PRIOR_REG = 0.01
_CHAMP_COS_RKHS_REG = 0.02
_CHAMP_COS_LIN_WEIGHT = 0.05
_CHAMP_COS_GLOBAL_WEIGHT = 0.05
_CHAMP_COS_ANCHOR_WEIGHT = 0.01
_RIDGE_ALPHAS = (0.1, 0.3, 1.0, 3.0, 10.0, 30.0, 100.0, 300.0, 1000.0)
_KRR_ALPHAS = (0.05, 0.15, 0.5, 1.5, 5.0, 15.0, 50.0, 150.0)
_KRR_GAMMAS = (None, 0.3, 0.7, 1.5, 3.0)
_KRR_LIN_WEIGHTS = (0.0, 0.4, 1.0)
_COMPAT_DIM = len(COMPATIBILITY_FEATURE_NAMES)
_CHAMP_IDX = {name: i for i, name in enumerate(CHAMPION_KIT_FEATURE_NAMES)}
_ITEM_IDX = {name: i for i, name in enumerate(ITEM_STAT_FEATURE_NAMES)}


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
    champion_profiles: dict[int, ChampionKitProfile]
    item_profiles: dict[int, ItemStatProfile]
    champion_vectors: dict[int, np.ndarray]
    champion_extra_vectors: dict[int, np.ndarray]
    item_vectors: dict[int, np.ndarray]
    recipe_sets: dict[int, frozenset[int]]
    recipe_idf: dict[int, float]
    catalog_champion_max_id: int
    catalog_item_max_id: int


@dataclass(frozen=True)
class _CorrespondenceBasis:
    emb: np.ndarray
    proj: np.ndarray
    v_vecs: np.ndarray
    sqrt_vals: np.ndarray
    vals: np.ndarray
    d_inv_sqrt: np.ndarray
    m_v_global: np.ndarray
    med_d: float
    rms: float
    active: bool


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
        toks = np.empty((m, 18), dtype=np.int32)
        toks[:, 0] = champ_map.map_array(blk[:, _COL_CHAMPION])
        toks[:, 1:10] = rune_map.map_array(blk[:, _SLICE_PERKS])
        toks[:, 10:12] = spell_map.map_array(blk[:, _SLICE_SPELLS])
        toks[:, 12:18] = item_map.map_array(blk[:, _SLICE_ITEMS])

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
    base_shift: float = _SPPMI_BASE_SHIFT,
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


def _spectral_basis(sppmi: np.ndarray, dim: int) -> _CorrespondenceBasis:
    """Extract top-dim correspondence-analysis eigenpairs and Nystrom projector.

    Deflates the trivial Perron-Frobenius degree mode u0 = sqrt(d / sum(d)) of
    D^{-1/2} S D^{-1/2} so all ``dim`` axes capture discriminative structure,
    then scales row profiles to O(1) RMS norm.
    """
    k_vocab = sppmi.shape[0]
    emb = np.zeros((k_vocab, dim), dtype=np.float64)
    proj = np.zeros((k_vocab, dim), dtype=np.float64)
    v_pad = np.zeros((k_vocab, dim), dtype=np.float64)
    sqrt_vals = np.zeros(dim, dtype=np.float64)
    vals_pad = np.zeros(dim, dtype=np.float64)
    d_inv_sqrt = np.zeros(k_vocab, dtype=np.float64)
    m_v_global = np.zeros((k_vocab, dim), dtype=np.float64)
    if k_vocab == 0 or not np.any(sppmi):
        return _CorrespondenceBasis(
            emb=emb,
            proj=proj,
            v_vecs=v_pad,
            sqrt_vals=sqrt_vals,
            vals=vals_pad,
            d_inv_sqrt=d_inv_sqrt,
            m_v_global=m_v_global,
            med_d=1.0,
            rms=1.0,
            active=False,
        )

    deg = sppmi.sum(axis=1)
    tot = float(deg.sum())
    pos_deg = deg > 1e-12
    if tot <= 1e-12 or not np.any(pos_deg):
        return _CorrespondenceBasis(
            emb=emb,
            proj=proj,
            v_vecs=v_pad,
            sqrt_vals=sqrt_vals,
            vals=vals_pad,
            d_inv_sqrt=d_inv_sqrt,
            m_v_global=m_v_global,
            med_d=1.0,
            rms=1.0,
            active=False,
        )

    d_inv_sqrt = np.where(pos_deg, 1.0 / np.sqrt(np.maximum(deg, 1e-12)), 0.0)
    u0 = np.sqrt(np.maximum(deg, 0.0) / tot)
    norm_mat = (d_inv_sqrt[:, None] * sppmi) * d_inv_sqrt[None, :] - np.outer(u0, u0)
    norm_mat = 0.5 * (norm_mat + norm_mat.T)

    use_sparse = k_vocab > max(dim + 2, 64)
    vals: np.ndarray
    vecs: np.ndarray
    if use_sparse:
        try:
            v0 = np.cos(np.arange(1, k_vocab + 1, dtype=np.float64))
            vals, vecs = spla.eigsh(norm_mat, k=dim, which="LA", v0=v0, tol=1e-6)
        except spla.ArpackNoConvergence:
            vals, vecs = np.linalg.eigh(norm_mat)
    else:
        vals, vecs = np.linalg.eigh(norm_mat)

    order = np.argsort(vals)[::-1]
    vals = vals[order]
    vecs = vecs[:, order]
    take = min(dim, vals.size)
    vals = vals[:take]
    vecs = _canonicalize_signs(vecs[:, :take])

    pos = vals > 1e-10
    if not np.any(pos):
        return _CorrespondenceBasis(
            emb=emb,
            proj=proj,
            v_vecs=v_pad,
            sqrt_vals=sqrt_vals,
            vals=vals_pad,
            d_inv_sqrt=d_inv_sqrt,
            m_v_global=m_v_global,
            med_d=1.0,
            rms=1.0,
            active=False,
        )

    med_d = float(np.median(deg[pos_deg]))
    row_scale = np.where(
        pos_deg, ((deg + 0.1 * med_d) / max(med_d, 1e-12)) ** (-0.5), 0.0
    )
    sqrt_pos = np.sqrt(vals[pos])

    raw_emb = np.zeros((k_vocab, dim), dtype=np.float64)
    raw_emb[:, :take][:, pos] = row_scale[:, None] * (vecs[:, pos] * sqrt_pos[None, :])
    rms = float(np.sqrt(np.mean(np.sum(raw_emb[pos_deg] ** 2, axis=1))))
    rms = max(rms, 1e-12)

    emb = raw_emb / rms
    v_pad[:, :take][:, pos] = vecs[:, pos]
    vals_pad[:take][pos] = vals[pos]
    sqrt_vals[:take][pos] = sqrt_pos
    m_v_global = v_pad * vals_pad[None, :]
    proj[:, :take][:, pos] = (d_inv_sqrt[:, None] * vecs[:, pos]) / (
        sqrt_pos[None, :] * rms
    )
    return _CorrespondenceBasis(
        emb=emb,
        proj=proj,
        v_vecs=v_pad,
        sqrt_vals=sqrt_vals,
        vals=vals_pad,
        d_inv_sqrt=d_inv_sqrt,
        m_v_global=m_v_global,
        med_d=med_d,
        rms=rms,
        active=True,
    )


def _project_patch_correspondence(
    sppmi_p: np.ndarray,
    basis: _CorrespondenceBasis,
) -> np.ndarray:
    """Regularized Nystrom projection of a patch shifted-PPMI matrix into the CA basis."""
    if not basis.active or not np.any(sppmi_p):
        return np.zeros_like(basis.emb)
    deg_p = sppmi_p.sum(axis=1)
    tot_p = float(deg_p.sum())
    pos_p = deg_p > 1e-12
    if tot_p <= 1e-12 or not np.any(pos_p):
        return np.zeros_like(basis.emb)
    d_p_inv_sqrt = np.where(pos_p, 1.0 / np.sqrt(np.maximum(deg_p, 1e-12)), 0.0)
    u0_p = np.sqrt(np.maximum(deg_p, 0.0) / tot_p)
    med_d_p = float(np.median(deg_p[pos_p]))
    row_scale_p = np.where(
        pos_p, ((deg_p + 0.1 * med_d_p) / max(med_d_p, 1e-12)) ** (-0.5), 0.0
    )
    m_v = (d_p_inv_sqrt[:, None] * sppmi_p) @ (
        basis.d_inv_sqrt[:, None] * basis.v_vecs
    ) - np.outer(u0_p, u0_p @ basis.v_vecs)
    # Regularized Nystrom denominator avoids amplifying finite-sample noise along tiny eigenvalues.
    tau = max(0.05, 0.05 * float(np.max(basis.vals)))
    gain = basis.sqrt_vals / np.maximum(basis.vals + tau, 1e-12)
    delta_mv = m_v - basis.m_v_global
    return basis.emb + (row_scale_p[:, None] * (delta_mv * gain[None, :])) / basis.rms


def _fit_kit_ridge(
    x_mat: np.ndarray,
    e_mat: np.ndarray,
    weights: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Fit weighted Ridge regression with GCV alpha selection (fallback for small N)."""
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


def _build_recipe_sets(
    items: dict[int, ItemStatProfile],
) -> tuple[dict[int, frozenset[int]], dict[int, float]]:
    """Build transitive component ancestry + direct upgrade sets and IDF weights."""
    anc_cache: dict[int, frozenset[int]] = {}

    def get_anc(iid: int, stack: frozenset[int] = frozenset()) -> frozenset[int]:
        cached = anc_cache.get(iid)
        if cached is not None:
            return cached
        prof = items.get(iid)
        if prof is None:
            return frozenset({iid})
        acc = {iid}
        next_stack = stack | {iid}
        for fid in prof.build_from:
            acc.add(fid)
            if fid not in next_stack and fid in items:
                acc.update(get_anc(fid, next_stack))
        res = frozenset(acc)
        anc_cache[iid] = res
        return res

    recipe_sets: dict[int, frozenset[int]] = {}
    df: Counter[int] = Counter()
    for iid, prof in items.items():
        rset = set(get_anc(iid))
        for tid in prof.build_into:
            if tid in items:
                rset.add(tid)
        frozen = frozenset(rset)
        recipe_sets[iid] = frozen
        for tok in frozen:
            df[tok] += 1

    n_tot = float(len(recipe_sets) + 1)
    idf = {tok: float(np.log(n_tot / (1.0 + cnt))) for tok, cnt in df.items()}
    return recipe_sets, idf


def _recipe_jaccard_matrix(
    sets_a: Sequence[frozenset[int]],
    sets_b: Sequence[frozenset[int]],
    idf: dict[int, float],
) -> np.ndarray:
    """Compute IDF-weighted Jaccard similarity between two sequences of recipe sets."""
    out = np.zeros((len(sets_a), len(sets_b)), dtype=np.float64)
    if not sets_a or not sets_b:
        return out
    weights_a = [sum(idf.get(tok, 0.0) for tok in s) for s in sets_a]
    weights_b = [sum(idf.get(tok, 0.0) for tok in s) for s in sets_b]
    for ia, sa in enumerate(sets_a):
        wa = weights_a[ia]
        if wa <= 0.0:
            continue
        for ib, sb in enumerate(sets_b):
            wb = weights_b[ib]
            if wb <= 0.0:
                continue
            inter = sa & sb
            if not inter:
                continue
            wi = sum(idf.get(tok, 0.0) for tok in inter)
            denom = wa + wb - wi
            if denom > 1e-12:
                out[ia, ib] = wi / denom
    return out


def _batch_compatibility(
    champ_raw: np.ndarray,
    item_raw: np.ndarray,
) -> np.ndarray:
    """Vectorized exact match to compute_kit_item_compatibility over [C, I, 22]."""
    c_count = champ_raw.shape[0]
    i_count = item_raw.shape[0]
    if c_count == 0 or i_count == 0:
        return np.empty((c_count, i_count, _COMPAT_DIM), dtype=np.float64)

    def ccol(name: str) -> np.ndarray:
        return champ_raw[:, _CHAMP_IDX[name]][:, None]

    def icol(name: str) -> np.ndarray:
        return item_raw[:, _ITEM_IDX[name]][None, :]

    item_ap = np.minimum(1.5, icol("ap") / 80.0)
    item_ad = np.minimum(1.5, icol("ad") / 55.0)
    item_as = np.minimum(1.5, icol("as_pct") / 35.0)
    item_crit = np.minimum(1.5, icol("crit_pct") / 25.0)
    item_leth = np.minimum(1.5, icol("lethality") / 15.0)
    item_armpen = np.minimum(1.5, icol("pct_arm_pen") / 30.0)
    item_mpen = np.minimum(
        1.5, icol("flat_magic_pen") / 15.0 + icol("pct_magic_pen") / 35.0
    )
    item_hp = np.minimum(1.5, icol("hp") / 400.0)
    item_resist = np.minimum(1.5, (icol("armor") + icol("mr")) / 60.0)
    item_ah = np.minimum(1.5, icol("ability_haste") / 20.0)
    item_mana = np.minimum(1.5, icol("mana") / 500.0)
    item_mregen = np.minimum(1.5, icol("mana_regen_pct") / 100.0)
    item_hsp = np.minimum(1.5, icol("heal_shield_power_pct") / 10.0)
    item_ls = np.minimum(1.5, icol("lifesteal_pct") / 15.0)

    ap_aff = ccol("ap_scaling_score")
    ad_aff = ccol("ad_scaling_score")
    is_pure_ad_carry = np.maximum(0.0, ad_aff - ap_aff)
    is_pure_ap = np.maximum(0.0, ap_aff - ad_aff)
    support_utility = ccol("ally_shield_score") + ccol("ally_heal_score")

    phi = np.empty((c_count, i_count, _COMPAT_DIM), dtype=np.float64)
    phi[:, :, 0] = ap_aff * item_ap
    phi[:, :, 1] = ad_aff * item_ad
    phi[:, :, 2] = ccol("bonus_ad_scaling_score") * item_ad
    phi[:, :, 3] = ccol("magic_damage_share") * (item_ap + item_mpen)
    phi[:, :, 4] = ccol("physical_damage_share") * (item_ad + item_leth + item_armpen)
    phi[:, :, 5] = ccol("as_crit_scaling_score") * (
        item_crit + 0.7 * item_as + 0.5 * icol("is_crit_modifier")
    )
    phi[:, :, 6] = ccol("has_onhit_synergy") * (icol("is_onhit") + 0.7 * item_as)
    phi[:, :, 7] = ccol("uses_mana") * (item_mana + icol("is_tear_mana"))
    phi[:, :, 8] = (1.0 - ccol("uses_mana")) * (
        item_mana + icol("is_tear_mana") + 0.5 * item_mregen
    )
    phi[:, :, 9] = is_pure_ad_carry * (item_ap + item_mpen)
    phi[:, :, 10] = is_pure_ap * (item_ad + item_crit + 0.7 * item_as)
    phi[:, :, 11] = (1.0 - ccol("physical_damage_share")) * item_leth
    phi[:, :, 12] = (
        ccol("is_melee")
        * (ccol("tag_fighter") + 0.5 * ccol("tag_tank"))
        * (item_hp + item_ad + icol("is_hydra_cleave") + icol("is_melee_favored"))
    )
    phi[:, :, 13] = ccol("is_ranged") * (
        icol("is_hydra_cleave") + icol("is_melee_favored")
    )
    phi[:, :, 14] = (ccol("tag_tank") + 0.5 * ccol("hp_scaling_score")) * (
        item_hp + item_resist + icol("is_immolate_bami")
    )
    phi[:, :, 15] = (ccol("tag_support") + 0.6 * support_utility) * (
        item_hsp + item_mregen + 0.4 * item_ah + 0.4 * icol("passive_ally_heal_shield")
    )
    phi[:, :, 16] = (ccol("tag_assassin") + 0.3 * ccol("has_mobility")) * (
        item_leth + 0.5 * item_ad * (1.0 - ccol("tag_mage"))
    )
    phi[:, :, 17] = (
        ccol("has_spellblade_synergy") + 0.25 * ccol("tag_fighter")
    ) * icol("is_sheen_spellblade")
    phi[:, :, 18] = (ccol("tag_mage") + 0.3 * ccol("magic_damage_share")) * (
        item_ah + icol("is_burn_liandry") + icol("is_zhonya_stasis")
    )
    phi[:, :, 19] = ccol("primary_marksman") * (item_ls + item_crit + item_ad)
    phi[:, :, 20] = ccol("armor_mr_scaling_score") * item_resist
    phi[:, :, 21] = ccol("is_hybrid_scaler") * (
        np.minimum(item_ap, item_ad) + 0.5 * icol("is_onhit") * (item_ap + item_ad)
    )
    return phi


_RE_ONHIT_DIRECT = re.compile(
    r"<onhit>|on-hit|on hit|onhitdamage|apply on-hit|applies on-hit|triggers? on-hit"
)
_RE_ATTACK_PROC = re.compile(
    r"every (?:third|3rd|second|2nd|fourth|4th)|consecutive attack|attacks? deal|"
    r"basic attacks? (?:deal|apply|stack|grant|mark|linger|fire)|"
    r"spears? linger|linger in their target|stacking .* attack|"
    r"attacks? .* max health|hits? .* stack"
)
_RE_PASSIVE_ATK = re.compile(r"attack|on-hit|stack|mark|magic damage|true damage")
_RE_AS_BUFF = re.compile(r"<attackspeed>|attack speed")
_RE_NEXT_ATK = re.compile(
    r"next (?:basic )?attack|empowers? .* attack|after casting|triggers? on-hit|applies? on-hit"
)
_RE_Q_SHEEN = re.compile(
    r"<onhit>|on-hit|on hit|next (?:basic )?attack|empowers? .* attack"
)
_RE_CD_REFUND = re.compile(
    r"cooldown.{0,25}(?:reduced|refreshed|reset)|reduce.{0,25}cooldown|"
    r"refund.{0,20}mana|manarefund|manarestore"
)
_RE_CRIT_EXPLICIT = re.compile(
    r"critical(?:ly)? strike|crit chance|critchance|critical strike chance"
)
_RE_MS_ROAM = re.compile(r"<speed>|move speed|movespeed")
_RE_DOT_BURN = re.compile(
    r"damagepersecond|over .{1,15}seconds?|per second|burn|poison|bleed"
)
_RE_MANA_SCALE = re.compile(r"<scalemana>|maximum mana|max mana|bonus mana")
_RE_ARMOR_MR_SCALE = re.compile(r"<scalearmor>|<scalemr>")
_RE_HP_PCT = re.compile(r"max(?:imum)? health|missing health|current health")


def _extract_extra_champ_features(patch_dir: Path) -> dict[int, np.ndarray]:
    """Extract patch-exact mechanical spell/stat features directly from championFull.json."""
    champ_path = patch_dir / "championFull.json"
    if not champ_path.exists():
        return {}
    raw = json.loads(champ_path.read_text(encoding="utf8")).get("data") or {}
    out: dict[int, np.ndarray] = {}
    for entry in raw.values():
        cid = int(entry["key"])
        stats = entry.get("stats") or {}
        info = entry.get("info") or {}
        tags = tuple(entry.get("tags") or ())
        p_tag = tags[0] if tags else ""
        partype = str(entry.get("partype") or "").lower()
        spells = entry.get("spells") or []
        passive = entry.get("passive") or {}
        p_txt = (
            f"{passive.get('name', '')} {passive.get('description', '')}"
        ).lower()
        sp_txts = [
            f"{sp.get('name', '')} {sp.get('tooltip', '')} {sp.get('description', '')}".lower()
            for sp in spells
        ]
        all_txt = p_txt + " " + " ".join(sp_txts)

        atk_range = float(stats.get("attackrange", 175.0))
        is_ranged = 1.0 if atk_range >= 300.0 else 0.0
        uses_mana = 1.0 if "mana" in partype else 0.0
        info_atk = float(info.get("attack", 5.0)) / 10.0
        info_mag = float(info.get("magic", 5.0)) / 10.0
        info_def = float(info.get("defense", 5.0)) / 10.0

        active_cds: list[float] = []
        active_costs: list[float] = []
        active_ranges: list[float] = []
        n_passive_spells = 0
        n_toggle_or_ammo = 0
        n_high_maxrank = 0
        for spell, txt in zip(spells[:3], sp_txts[:3]):
            cds = [float(x) for x in (spell.get("cooldown") or []) if float(x) > 0.0]
            costs = [float(x) for x in (spell.get("cost") or []) if float(x) >= 0.0]
            rngs = [float(x) for x in (spell.get("range") or []) if float(x) > 0.0]
            maxammo = str(spell.get("maxammo", "-1"))
            is_toggle = ("<toggle>" in txt) or ("toggle" in txt)
            is_ammo = maxammo not in ("-1", "0", "1", "")
            if int(spell.get("maxrank", 5)) >= 6:
                n_high_maxrank += 1
            if not cds:
                n_passive_spells += 1
                continue
            if is_toggle or is_ammo or cds[-1] <= 1.2:
                n_toggle_or_ammo += 1
                continue
            active_cds.append(cds[-1])
            active_costs.append(costs[-1] if costs else 0.0)
            if rngs:
                active_ranges.append(min(2500.0, rngs[0]))

        min_act_cd = min(active_cds) if active_cds else 10.0
        med_act_cd = float(np.median(active_cds)) if active_cds else 10.0
        q_cd_last = 10.0
        q_cost_last = 0.0
        q_range = atk_range
        q_txt = sp_txts[0] if sp_txts else ""
        if spells:
            q_cds = [
                float(x) for x in (spells[0].get("cooldown") or []) if float(x) > 0.0
            ]
            q_costs = [
                float(x) for x in (spells[0].get("cost") or []) if float(x) >= 0.0
            ]
            q_rngs = [
                float(x) for x in (spells[0].get("range") or []) if float(x) > 0.0
            ]
            if q_cds and ("<toggle>" not in q_txt) and q_cds[-1] > 1.2:
                q_cd_last = q_cds[-1]
            if q_costs:
                q_cost_last = q_costs[-1]
            if q_rngs:
                q_range = min(2500.0, q_rngs[0])

        active_mana_rate = (
            sum(c / max(cd, 1.5) for c, cd in zip(active_costs, active_cds))
            if uses_mana
            else 0.0
        )
        q_mana_rate = (q_cost_last / max(q_cd_last, 1.5)) if uses_mana else 0.0
        long_range_frac = (
            sum(1 for r in active_ranges if r >= atk_range + 250.0)
            / max(len(active_ranges), 1)
            if active_ranges
            else 0.0
        )

        onhit_direct = len(_RE_ONHIT_DIRECT.findall(all_txt))
        attack_proc = len(_RE_ATTACK_PROC.findall(all_txt))
        passive_atk_proc = (
            1.0
            if ("attack" in p_txt and _RE_PASSIVE_ATK.search(p_txt) is not None)
            else 0.0
        )
        as_buff = len(_RE_AS_BUFF.findall(all_txt))
        next_atk_empower = len(_RE_NEXT_ATK.findall(all_txt))
        q_onhit_sheen = 1.0 if _RE_Q_SHEEN.search(q_txt) is not None else 0.0
        q_long_lowcd = 1.0 if (q_range >= 750.0 and q_cd_last <= 6.5) else 0.0
        cd_refund_reset = len(_RE_CD_REFUND.findall(all_txt))
        evolve_or_transform = (
            1.0
            if (
                "<evolve>" in all_txt
                or "evolve" in all_txt
                or "transform" in all_txt
                or n_high_maxrank > 0
            )
            else 0.0
        )

        all_abils = [p_txt] + sp_txts
        n_phys = sum(1 for t in all_abils if "<physicaldamage>" in t)
        n_mag = sum(1 for t in all_abils if "<magicdamage>" in t)
        n_true = sum(1 for t in all_abils if "<truedamage>" in t)
        n_dmg_tot = max(1, n_phys + n_mag + n_true)
        crit_explicit = len(_RE_CRIT_EXPLICIT.findall(all_txt))
        both_phys_mag = 1.0 if (n_phys >= 1 and n_mag >= 1) else 0.0
        hybrid_info = min(info_atk, info_mag)
        ap_on_marksman = (1.0 if p_tag == "Marksman" else 0.0) * (
            info_mag + 0.3 * n_mag
        )
        ap_on_non_mage = (0.0 if p_tag == "Mage" else 1.0) * (info_mag + 0.25 * n_mag)
        caster_marksman = (1.0 if p_tag == "Marksman" else 0.0) * (
            (1.0 / (1.0 + q_cd_last)) * 4.0
            + 0.5 * long_range_frac
            + 0.3 * min(2.0, float(cd_refund_reset))
            + 0.5 * q_long_lowcd
        )
        onhit_marksman = (1.0 if p_tag == "Marksman" else 0.0) * (
            min(2.0, float(onhit_direct))
            + min(2.0, float(attack_proc))
            + 0.5 * passive_atk_proc
            + 0.3 * (1.0 if n_passive_spells >= 1 else 0.0)
        )
        short_range_ranged = 1.0 if (300.0 <= atk_range <= 550.0) else 0.0
        long_range_ranged = 1.0 if atk_range >= 575.0 else 0.0
        has_ms_roam = len(_RE_MS_ROAM.findall(all_txt))
        has_dot_burn = len(_RE_DOT_BURN.findall(all_txt))
        has_mana_scale = len(_RE_MANA_SCALE.findall(all_txt))
        has_armor_mr_scale = len(_RE_ARMOR_MR_SCALE.findall(all_txt))
        has_hp_pct = len(_RE_HP_PCT.findall(all_txt))
        as_pl = float(stats.get("attackspeedperlevel", 2.5))
        mp_base = float(stats.get("mp", 0.0))
        mp_pl = float(stats.get("mpperlevel", 0.0))

        out[cid] = np.array(
            [
                1.0 / (1.0 + min_act_cd),
                1.0 / (1.0 + med_act_cd),
                1.0 / (1.0 + q_cd_last),
                min(2.0, active_mana_rate / 20.0),
                min(2.0, q_mana_rate / 12.0),
                long_range_frac,
                float(n_passive_spells),
                float(n_toggle_or_ammo),
                float(n_high_maxrank),
                min(3.0, float(onhit_direct)),
                min(3.0, float(attack_proc)),
                passive_atk_proc,
                min(3.0, float(as_buff)),
                min(3.0, float(next_atk_empower)),
                q_onhit_sheen,
                q_long_lowcd,
                min(3.0, float(cd_refund_reset)),
                evolve_or_transform,
                n_phys / 5.0,
                n_mag / 5.0,
                n_true / 5.0,
                n_mag / float(n_dmg_tot),
                n_phys / float(n_dmg_tot),
                both_phys_mag,
                hybrid_info,
                ap_on_marksman,
                ap_on_non_mage,
                caster_marksman,
                onhit_marksman,
                short_range_ranged,
                long_range_ranged,
                min(2.0, float(crit_explicit)),
                min(3.0, float(has_ms_roam)),
                min(3.0, float(has_dot_burn)),
                min(2.0, float(has_mana_scale)),
                min(3.0, float(has_armor_mr_scale)),
                min(3.0, float(has_hp_pct)),
                is_ranged * as_pl / 4.0,
                is_ranged * (mp_base + 10.0 * mp_pl) / 800.0,
                (1.0 - is_ranged) * info_mag,
                (1.0 - is_ranged) * info_def,
            ],
            dtype=np.float64,
        )
    if not out:
        return {}
    mat = np.stack(list(out.values()), axis=0)
    mu = mat.mean(axis=0)
    sd = np.where(mat.std(axis=0) > 1e-6, mat.std(axis=0), 1.0)
    return {cid: np.clip((vec - mu) / sd, -6.0, 6.0) for cid, vec in out.items()}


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
    champ_profiles = dict(catalog.champions)
    item_profiles = dict(catalog.items)
    champ_vecs = {
        cid: np.clip(catalog.champion_vector_std(cid), -8.0, 8.0)
        for cid in catalog.champions
    }
    extra_champ = _extract_extra_champ_features(patch_dir)
    champ_extra_vecs = {
        cid: (
            np.concatenate([vec, extra_champ[cid]])
            if cid in extra_champ
            else vec
        )
        for cid, vec in champ_vecs.items()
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
                item_profiles[iid] = prof
                std_vec = (prof.vector - catalog.item_mean) / catalog.item_std
                item_vecs[iid] = np.clip(std_vec, -8.0, 8.0)

    recipe_sets, recipe_idf = _build_recipe_sets(item_profiles)

    data = _PatchKitData(
        catalog=catalog,
        champion_profiles=champ_profiles,
        item_profiles=item_profiles,
        champion_vectors=champ_vecs,
        champion_extra_vectors=champ_extra_vecs,
        item_vectors=item_vecs,
        recipe_sets=recipe_sets,
        recipe_idf=recipe_idf,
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
class _CompatProjector:
    """Projects bilinear champion-item compatibility into the shared CA embedding space."""

    active: bool
    weights: np.ndarray
    bias: float
    phi_mean: np.ndarray
    phi_std: np.ndarray
    obs_champ_ids: tuple[int, ...]
    obs_item_ids: tuple[int, ...]
    proj_champs: np.ndarray
    proj_items: np.ndarray
    champ_mu: np.ndarray
    champ_sd: np.ndarray
    item_mu: np.ndarray
    item_sd: np.ndarray


def _fit_compat_projector(
    obs_champ_ids: np.ndarray,
    champ_offset: int,
    obs_item_ids: np.ndarray,
    item_offset: int,
    unique_patches: list[str],
    patch_kits: dict[str, _PatchKitData],
    patch_counts: dict[str, np.ndarray],
    sppmi_global: np.ndarray,
    basis: _CorrespondenceBasis,
) -> _CompatProjector:
    dim = basis.emb.shape[1]
    empty = _CompatProjector(
        active=False,
        weights=np.zeros(_COMPAT_DIM, dtype=np.float64),
        bias=0.0,
        phi_mean=np.zeros(_COMPAT_DIM, dtype=np.float64),
        phi_std=np.ones(_COMPAT_DIM, dtype=np.float64),
        obs_champ_ids=(),
        obs_item_ids=(),
        proj_champs=np.empty((0, dim), dtype=np.float64),
        proj_items=np.empty((0, dim), dtype=np.float64),
        champ_mu=np.zeros(dim, dtype=np.float64),
        champ_sd=np.ones(dim, dtype=np.float64),
        item_mu=np.zeros(dim, dtype=np.float64),
        item_sd=np.ones(dim, dtype=np.float64),
    )
    if not basis.active or obs_champ_ids.size < 2 or obs_item_ids.size < 2:
        return empty

    # Build count-weighted average raw kit vectors across patches for observed champions & items.
    c_raw_rows: list[np.ndarray] = []
    c_keep_ids: list[int] = []
    c_v_indices: list[int] = []
    for li, raw_cid in enumerate(obs_champ_ids):
        cid = int(raw_cid)
        v_idx = champ_offset + li
        acc = np.zeros(len(CHAMPION_KIT_FEATURE_NAMES), dtype=np.float64)
        w_tot = 0.0
        for p in unique_patches:
            prof = patch_kits[p].champion_profiles.get(cid)
            cnt = float(patch_counts[p][v_idx])
            if prof is not None and cnt > 0.0:
                acc += cnt * prof.vector
                w_tot += cnt
        if w_tot > 0.0:
            c_raw_rows.append(acc / w_tot)
            c_keep_ids.append(cid)
            c_v_indices.append(v_idx)

    i_raw_rows: list[np.ndarray] = []
    i_keep_ids: list[int] = []
    i_v_indices: list[int] = []
    for li, raw_iid in enumerate(obs_item_ids):
        iid = int(raw_iid)
        v_idx = item_offset + li
        acc = np.zeros(len(ITEM_STAT_FEATURE_NAMES), dtype=np.float64)
        w_tot = 0.0
        for p in unique_patches:
            prof = patch_kits[p].item_profiles.get(iid)
            cnt = float(patch_counts[p][v_idx])
            if prof is not None and cnt > 0.0:
                acc += cnt * prof.vector
                w_tot += cnt
        if w_tot > 0.0:
            i_raw_rows.append(acc / w_tot)
            i_keep_ids.append(iid)
            i_v_indices.append(v_idx)

    if len(c_keep_ids) < 2 or len(i_keep_ids) < 2:
        return empty

    c_raw = np.stack(c_raw_rows, axis=0)
    i_raw = np.stack(i_raw_rows, axis=0)
    phi = _batch_compatibility(c_raw, i_raw)  # (C, I, 22)
    s_ci = sppmi_global[np.ix_(c_v_indices, i_v_indices)]

    p_flat = phi.reshape(-1, _COMPAT_DIM)
    y_flat = s_ci.ravel()
    phi_mean = p_flat.mean(axis=0)
    phi_std = np.where(p_flat.std(axis=0) > 1e-6, p_flat.std(axis=0), 1.0)
    p_std = (p_flat - phi_mean) / phi_std
    y_mean = float(y_flat.mean())
    reg = max(10.0, 0.005 * float(p_std.shape[0]))
    gram = p_std.T @ p_std + reg * np.eye(_COMPAT_DIM, dtype=np.float64)
    rhs = p_std.T @ (y_flat - y_mean)
    weights = np.linalg.solve(gram, rhs)

    s_hat = np.maximum(0.0, ((phi - phi_mean) / phi_std) @ weights + y_mean)
    proj_champs = basis.proj[c_v_indices]
    proj_items = basis.proj[i_v_indices]

    e_champ_compat = s_hat @ proj_items
    e_item_compat = s_hat.T @ proj_champs
    champ_mu = e_champ_compat.mean(axis=0)
    champ_sd = np.where(e_champ_compat.std(axis=0) > 1e-6, e_champ_compat.std(axis=0), 1.0)
    item_mu = e_item_compat.mean(axis=0)
    item_sd = np.where(e_item_compat.std(axis=0) > 1e-6, e_item_compat.std(axis=0), 1.0)

    return _CompatProjector(
        active=True,
        weights=weights,
        bias=y_mean,
        phi_mean=phi_mean,
        phi_std=phi_std,
        obs_champ_ids=tuple(c_keep_ids),
        obs_item_ids=tuple(i_keep_ids),
        proj_champs=proj_champs,
        proj_items=proj_items,
        champ_mu=champ_mu,
        champ_sd=champ_sd,
        item_mu=item_mu,
        item_sd=item_sd,
    )


def _augment_patch_vectors_with_compat(
    kit: _PatchKitData,
    compat: _CompatProjector,
) -> tuple[dict[int, np.ndarray], dict[int, np.ndarray]]:
    """Append standardized bilinear compatibility Nystrom projections to kit vectors."""
    if not compat.active:
        return kit.champion_vectors, kit.item_vectors

    # Observed reference items & champions in this patch's catalog.
    ref_i_vecs = []
    ref_i_proj = []
    for idx, iid in enumerate(compat.obs_item_ids):
        prof = kit.item_profiles.get(iid)
        if prof is not None:
            ref_i_vecs.append(prof.vector)
            ref_i_proj.append(compat.proj_items[idx])

    ref_c_vecs = []
    ref_c_proj = []
    for idx, cid in enumerate(compat.obs_champ_ids):
        prof = kit.champion_profiles.get(cid)
        if prof is not None:
            ref_c_vecs.append(prof.vector)
            ref_c_proj.append(compat.proj_champs[idx])

    champ_aug = dict(kit.champion_vectors)
    if ref_i_vecs:
        ref_i_mat = np.stack(ref_i_vecs, axis=0)
        ref_i_pmat = np.stack(ref_i_proj, axis=0)
        all_cids = sorted(kit.champion_profiles.keys())
        all_c_mat = np.stack([kit.champion_profiles[cid].vector for cid in all_cids], axis=0)
        phi_c = _batch_compatibility(all_c_mat, ref_i_mat)
        s_hat_c = np.maximum(
            0.0, ((phi_c - compat.phi_mean) / compat.phi_std) @ compat.weights + compat.bias
        )
        e_c_compat = s_hat_c @ ref_i_pmat
        e_c_std = np.clip((e_c_compat - compat.champ_mu) / compat.champ_sd, -8.0, 8.0)
        for row_i, cid in enumerate(all_cids):
            if cid in champ_aug:
                champ_aug[cid] = np.concatenate([champ_aug[cid], e_c_std[row_i]])
    else:
        zeros = np.zeros(compat.champ_mu.shape, dtype=np.float64)
        for cid in list(champ_aug):
            champ_aug[cid] = np.concatenate([champ_aug[cid], zeros])

    item_aug = dict(kit.item_vectors)
    if ref_c_vecs:
        ref_c_mat = np.stack(ref_c_vecs, axis=0)
        ref_c_pmat = np.stack(ref_c_proj, axis=0)
        all_iids = sorted(kit.item_profiles.keys())
        all_i_mat = np.stack([kit.item_profiles[iid].vector for iid in all_iids], axis=0)
        phi_i = _batch_compatibility(ref_c_mat, all_i_mat)
        s_hat_i = np.maximum(
            0.0, ((phi_i - compat.phi_mean) / compat.phi_std) @ compat.weights + compat.bias
        )
        e_i_compat = s_hat_i.T @ ref_c_pmat
        e_i_std = np.clip((e_i_compat - compat.item_mu) / compat.item_sd, -8.0, 8.0)
        for row_i, iid in enumerate(all_iids):
            if iid in item_aug:
                item_aug[iid] = np.concatenate([item_aug[iid], e_i_std[row_i]])
    else:
        zeros = np.zeros(compat.item_mu.shape, dtype=np.float64)
        for iid in list(item_aug):
            item_aug[iid] = np.concatenate([item_aug[iid], zeros])

    return champ_aug, item_aug


@dataclass(frozen=True)
class _KitKernelModel:
    """Per-dimension LOO-selected ARD Kernel Ridge cold-start model with linear fallback."""

    use_kernel: bool
    dim: int
    x_mean: np.ndarray
    e_mean: np.ndarray
    # Linear fallback fields (used when N < 4 or degenerate)
    lin_coeff: np.ndarray
    # Kernel fields (used when use_kernel is True)
    f_scale: np.ndarray
    x_train_scaled: np.ndarray
    x_train_sq: np.ndarray
    med_d2: float
    train_recipe_sets: tuple[frozenset[int], ...]
    recipe_idf: dict[int, float]
    extra_weight: float
    # Per-dim selected kernel config: (gamma, lin_weight, dual_vec)
    dim_gammas: tuple[float | None, ...]
    dim_lin_weights: tuple[float, ...]
    dual_matrix: np.ndarray  # [N_train, dim]
    avg_kit: dict[int, np.ndarray]

    def predict(
        self,
        x_vec: np.ndarray,
        recipe_set: frozenset[int] | None = None,
    ) -> np.ndarray:
        if not self.use_kernel:
            return (x_vec - self.x_mean) @ self.lin_coeff + self.e_mean

        x_s = (x_vec - self.x_mean) * self.f_scale
        n_feat = max(x_s.shape[0], 1)
        k_lin = (self.x_train_scaled @ x_s) / float(n_feat)
        d2 = np.maximum(
            0.0,
            float(np.dot(x_s, x_s))
            + self.x_train_sq
            - 2.0 * (self.x_train_scaled @ x_s),
        )
        k_extra: np.ndarray | None = None
        if self.extra_weight > 0.0 and recipe_set is not None and self.train_recipe_sets:
            k_extra = _recipe_jaccard_matrix(
                [recipe_set], self.train_recipe_sets, self.recipe_idf
            )[0]

        rbf_cache: dict[float, np.ndarray] = {}
        out = self.e_mean.copy()
        for j in range(self.dim):
            gamma = self.dim_gammas[j]
            lw = self.dim_lin_weights[j]
            if gamma is None:
                k_vec = k_lin
            else:
                k_rbf = rbf_cache.get(gamma)
                if k_rbf is None:
                    k_rbf = np.exp(-d2 / (2.0 * self.med_d2 * gamma))
                    rbf_cache[gamma] = k_rbf
                k_vec = lw * k_lin + (1.0 - lw) * k_rbf
            if k_extra is not None:
                k_vec = (1.0 - self.extra_weight) * k_vec + self.extra_weight * k_extra
            out[j] += float(np.dot(k_vec, self.dual_matrix[:, j]))
        return out


def _fit_entity_kit_model(
    entity_ids: np.ndarray,
    offset: int,
    n_feat: int,
    unique_patches: list[str],
    patch_kit_vecs: dict[str, dict[int, np.ndarray]],
    patch_counts: dict[str, np.ndarray],
    emb_global: np.ndarray,
    *,
    recipe_sets_by_id: dict[int, frozenset[int]] | None = None,
    recipe_idf: dict[int, float] | None = None,
    extra_weight: float = 0.0,
) -> _KitKernelModel:
    avg_kit: dict[int, np.ndarray] = {}
    x_rows: list[np.ndarray] = []
    e_rows: list[np.ndarray] = []
    w_rows: list[float] = []
    r_rows: list[frozenset[int]] = []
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
            if recipe_sets_by_id is not None:
                r_rows.append(recipe_sets_by_id.get(eid, frozenset()))

    x_mat = (
        np.stack(x_rows, axis=0) if x_rows else np.empty((0, n_feat), dtype=np.float64)
    )
    e_mat = np.stack(e_rows, axis=0) if e_rows else np.empty((0, dim), dtype=np.float64)
    w_arr = np.asarray(w_rows, dtype=np.float64)
    n_rows = x_mat.shape[0]

    # Small-sample or zero-embedding fallback uses stable linear Ridge.
    if n_rows < 6 or not np.any(e_mat) or not np.any(w_arr > 0.0):
        coeff, x_mean, e_mean = _fit_kit_ridge(x_mat, e_mat, w_arr)
        return _KitKernelModel(
            use_kernel=False,
            dim=dim,
            x_mean=x_mean,
            e_mean=e_mean,
            lin_coeff=coeff,
            f_scale=np.ones(n_feat, dtype=np.float64),
            x_train_scaled=np.empty((0, n_feat), dtype=np.float64),
            x_train_sq=np.empty(0, dtype=np.float64),
            med_d2=1.0,
            train_recipe_sets=(),
            recipe_idf={},
            extra_weight=0.0,
            dim_gammas=tuple(None for _ in range(dim)),
            dim_lin_weights=tuple(1.0 for _ in range(dim)),
            dual_matrix=np.empty((0, dim), dtype=np.float64),
            avg_kit=avg_kit,
        )

    w_norm = w_arr * (n_rows / float(w_arr.sum()))
    sw = np.sqrt(w_norm)
    x_mean = (w_norm[:, None] * x_mat).sum(axis=0) / n_rows
    e_mean = (w_norm[:, None] * e_mat).sum(axis=0) / n_rows
    xc = x_mat - x_mean
    ec = e_mat - e_mean
    ew = sw[:, None] * ec

    # Training-only ARD feature relevance scaling from weighted correlation with target embeddings.
    x_sd = np.sqrt(np.maximum((w_norm[:, None] * (xc * xc)).sum(axis=0) / n_rows, 1e-8))
    e_sd = np.sqrt(np.maximum((w_norm[:, None] * (ec * ec)).sum(axis=0) / n_rows, 1e-8))
    cov = ((w_norm[:, None] * xc).T @ ec) / n_rows
    corr = np.abs(cov / (x_sd[:, None] * e_sd[None, :]))
    rel = np.sqrt(np.mean(corr * corr, axis=1))
    f_scale = np.maximum(rel, 0.05)
    f_scale = f_scale * np.sqrt(n_feat / max(float(np.sum(f_scale * f_scale)), 1e-12))

    xs = xc * f_scale[None, :]
    x_sq = np.sum(xs * xs, axis=1)
    d2 = np.maximum(0.0, x_sq[:, None] + x_sq[None, :] - 2.0 * (xs @ xs.T))
    pos_d2 = d2[d2 > 0.0]
    med_d2 = max(float(np.median(pos_d2)), 1.0) if pos_d2.size else 1.0
    k_lin = (xs @ xs.T) / float(max(n_feat, 1))

    use_recipe = (
        extra_weight > 0.0
        and recipe_sets_by_id is not None
        and recipe_idf is not None
        and len(r_rows) == n_rows
    )
    k_rec: np.ndarray | None = None
    if use_recipe:
        k_rec = _recipe_jaccard_matrix(r_rows, r_rows, recipe_idf)
        if not np.any(k_rec > 0.0):
            use_recipe = False
            k_rec = None
    eff_extra_w = extra_weight if use_recipe else 0.0

    best_err = np.full(dim, np.inf, dtype=np.float64)
    best_gammas: list[float | None] = [None] * dim
    best_lws: list[float] = [1.0] * dim
    dual_matrix = np.zeros((n_rows, dim), dtype=np.float64)

    for gamma in _KRR_GAMMAS:
        k_rbf = (
            np.exp(-d2 / (2.0 * med_d2 * gamma))
            if gamma is not None
            else None
        )
        for lw in _KRR_LIN_WEIGHTS:
            if gamma is None and lw == 0.0:
                continue
            k_mat = k_lin if k_rbf is None else (lw * k_lin + (1.0 - lw) * k_rbf)
            if k_rec is not None and eff_extra_w > 0.0:
                k_mat = (1.0 - eff_extra_w) * k_mat + eff_extra_w * k_rec
            kw = (sw[:, None] * k_mat) * sw[None, :]
            kw = 0.5 * (kw + kw.T)
            eigvals, v_mat = np.linalg.eigh(kw)
            eigvals = np.maximum(eigvals, 0.0)
            vte = v_mat.T @ ew
            v2 = v_mat * v_mat
            for alpha in _KRR_ALPHAS:
                filt = eigvals / (eigvals + alpha)
                hat_diag = v2 @ filt
                denom = np.maximum(1.0 - hat_diag, 1e-4)
                yhat = v_mat @ (filt[:, None] * vte)
                loo_resid = (ew - yhat) / denom[:, None]
                errs = np.mean(loo_resid * loo_resid, axis=0)
                improved = errs < best_err
                if np.any(improved):
                    inv_e = 1.0 / (eigvals + alpha)
                    dual_imp = sw[:, None] * (v_mat @ (inv_e[:, None] * vte[:, improved]))
                    dual_matrix[:, improved] = dual_imp
                    best_err[improved] = errs[improved]
                    for j in np.flatnonzero(improved):
                        best_gammas[int(j)] = gamma
                        best_lws[int(j)] = lw

    return _KitKernelModel(
        use_kernel=True,
        dim=dim,
        x_mean=x_mean,
        e_mean=e_mean,
        lin_coeff=np.empty((0, dim), dtype=np.float64),
        f_scale=f_scale,
        x_train_scaled=xs,
        x_train_sq=x_sq,
        med_d2=med_d2,
        train_recipe_sets=tuple(r_rows) if use_recipe else (),
        recipe_idf=dict(recipe_idf) if use_recipe and recipe_idf is not None else {},
        extra_weight=eff_extra_w,
        dim_gammas=tuple(best_gammas),
        dim_lin_weights=tuple(best_lws),
        dual_matrix=dual_matrix,
        avg_kit=avg_kit,
    )


@dataclass(frozen=True)
class _ChampCosineKernelModel:
    """Multi-scale RBF+Linear RKHS encoder trained on training-only cosine loadout log-loss."""

    x_mean: np.ndarray
    x_std: np.ndarray
    f_scale: np.ndarray
    x_train_scaled: np.ndarray
    x_train_sq: np.ndarray
    med_d2: float
    lin_weight: float
    proj_weights: np.ndarray  # [N_train, dim] = (evecs / sqrt_ev) @ C_opt
    bias: np.ndarray  # [dim]
    avg_kit: dict[int, np.ndarray]

    def predict(
        self,
        x_vec: np.ndarray,
        recipe_set: frozenset[int] | None = None,
    ) -> np.ndarray:
        del recipe_set
        z_s = np.clip((x_vec - self.x_mean) / self.x_std, -6.0, 6.0) * self.f_scale
        n_feat = max(z_s.shape[0], 1)
        k_lin = (self.x_train_scaled @ z_s) / float(n_feat)
        d2 = np.maximum(
            0.0,
            float(np.dot(z_s, z_s))
            + self.x_train_sq
            - 2.0 * (self.x_train_scaled @ z_s),
        )
        k_rbf = 0.5 * np.exp(-d2 / (2.0 * self.med_d2 * 0.2)) + 0.5 * np.exp(
            -d2 / (2.0 * self.med_d2 * 0.6)
        )
        k_vec = self.lin_weight * k_lin + (1.0 - self.lin_weight) * k_rbf
        return k_vec @ self.proj_weights + self.bias


def _accumulate_loadout_histograms(
    loadouts: np.ndarray,
    champ_mapper: _IdMapper,
    n_champs: int,
    opt_mapper: _IdMapper,
    opt_offset: int,
    n_opts: int,
    col_slice: slice,
    chunk_games: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Chunked exact weighted per-(role, champion, option) histograms (chunk-invariant)."""
    # Index 0 in option axis is reserved for OOV/unseen bucket (matching log-softmax vocab).
    role_hist = np.zeros((_NUM_ROLES, n_champs, 1 + n_opts), dtype=np.float64)
    role_counts = np.zeros((_NUM_ROLES, 1 + n_opts), dtype=np.float64)
    n_games = loadouts.shape[0]
    if n_games == 0 or n_champs == 0 or n_opts == 0:
        return role_hist, role_counts

    for start in range(0, n_games, chunk_games):
        blk = loadouts[start : start + chunk_games]
        for role in range(_NUM_ROLES):
            slots = slice(role, 10, _NUM_ROLES)
            c_ids = blk[:, slots, _COL_CHAMPION].ravel()
            o_ids = blk[:, slots, col_slice].reshape(-1, col_slice.stop - col_slice.start)
            present = o_ids > 0
            if not np.any(present):
                continue
            sizes = np.maximum(1, present.sum(axis=1, keepdims=True))
            w_slot = np.broadcast_to(1.0 / sizes, o_ids.shape)
            o_mapped = opt_mapper.map_array(o_ids)
            o_local = np.where(o_mapped >= 0, (o_mapped - opt_offset) + 1, 0)
            c_mapped = champ_mapper.map_array(c_ids)
            c_bcast = np.broadcast_to(c_mapped[:, None], o_ids.shape)
            m_opt = present & (o_local > 0)
            if np.any(m_opt):
                role_counts[role] += np.bincount(
                    o_local[m_opt],
                    weights=w_slot[m_opt],
                    minlength=1 + n_opts,
                )
            m_both = m_opt & (c_bcast >= 0)
            if np.any(m_both):
                np.add.at(
                    role_hist[role],
                    (c_bcast[m_both], o_local[m_both]),
                    w_slot[m_both],
                )
    return role_hist, role_counts


def _fit_champ_cosine_model(
    loadouts: np.ndarray,
    obs_ids: dict[str, np.ndarray],
    offsets: dict[str, int],
    mappers: dict[str, _IdMapper],
    unique_patches: list[str],
    patch_champ_vecs: dict[str, dict[int, np.ndarray]],
    patch_counts: dict[str, np.ndarray],
    emb_global: np.ndarray,
    chunk_games: int,
) -> _ChampCosineKernelModel | _KitKernelModel:
    """Fit a training-only kernelized cosine-log-softmax cold-start champion encoder."""
    champ_ids = obs_ids["champion"]
    champ_offset = offsets["champion"]
    dim = emb_global.shape[1]

    avg_kit: dict[int, np.ndarray] = {}
    x_rows: list[np.ndarray] = []
    e_rows: list[np.ndarray] = []
    kept_local_indices: list[int] = []
    n_feat = 0
    for local_i, raw_id in enumerate(champ_ids):
        cid = int(raw_id)
        v_idx = champ_offset + local_i
        weighted_x: np.ndarray | None = None
        w_tot = 0.0
        for p in unique_patches:
            vec = patch_champ_vecs[p].get(cid)
            cnt_p = float(patch_counts[p][v_idx])
            if vec is not None and cnt_p > 0.0:
                if weighted_x is None:
                    weighted_x = np.zeros_like(vec, dtype=np.float64)
                    n_feat = vec.shape[0]
                weighted_x += cnt_p * vec
                w_tot += cnt_p
        if weighted_x is not None and w_tot > 0.0:
            x_avg = weighted_x / w_tot
            avg_kit[cid] = x_avg
            x_rows.append(x_avg)
            e_rows.append(emb_global[v_idx])
            kept_local_indices.append(local_i)

    n_rows = len(x_rows)
    if n_feat == 0:
        for p in unique_patches:
            if patch_champ_vecs[p]:
                n_feat = next(iter(patch_champ_vecs[p].values())).shape[0]
                break
    if n_rows < 6 or n_feat == 0 or not np.any(e_rows):
        return _fit_entity_kit_model(
            champ_ids,
            champ_offset,
            max(n_feat, len(CHAMPION_KIT_FEATURE_NAMES)),
            unique_patches,
            patch_champ_vecs,
            patch_counts,
            emb_global,
        )

    x_mat = np.stack(x_rows, axis=0)
    e_mat = np.stack(e_rows, axis=0)
    kept_idx = np.asarray(kept_local_indices, dtype=np.intp)

    # Build training-only cosine-log-softmax target blocks (within-role + global).
    target_specs = (
        ("item", _SLICE_ITEMS, 1.0),
        ("rune", _SLICE_KEYSTONE, 0.35),
        ("spell", _SLICE_SPELLS, 0.25),
    )
    blocks: list[
        tuple[float, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]
    ] = []
    n_obs_champs = int(champ_ids.size)
    for kind, col_slice, weight_t in target_specs:
        opt_ids = obs_ids[kind]
        if opt_ids.size == 0:
            continue
        opt_off = offsets[kind]
        role_hist, role_counts = _accumulate_loadout_histograms(
            loadouts,
            mappers["champion"],
            n_obs_champs,
            mappers[kind],
            opt_off,
            int(opt_ids.size),
            col_slice,
            chunk_games,
        )
        # Unit-normalized option embeddings with neutral row 0 for OOV bucket.
        u_opt = np.zeros((1 + int(opt_ids.size), dim), dtype=np.float64)
        opt_emb = emb_global[opt_off : opt_off + int(opt_ids.size)]
        opt_norms = np.maximum(np.linalg.norm(opt_emb, axis=1, keepdims=True), 1e-12)
        u_opt[1:] = opt_emb / opt_norms

        # Global cross-role block (ensures cross-archetype gradient even when roles are pure).
        if _CHAMP_COS_GLOBAL_WEIGHT > 0.0:
            g_counts = role_counts.sum(axis=0)
            g_hist = role_hist.sum(axis=0)[kept_idx]
            g_tot = g_hist.sum(axis=1)
            active_g = g_tot > 0.0
            if np.any(active_g) and np.any(g_counts > 0.0):
                base_g = log_softmax(np.log(g_counts + 0.5))
                w_row_g = g_tot[active_g] / (g_tot[active_g] + 20.0)
                w_row_g /= max(float(w_row_g.sum()), 1e-12)
                p_emp_g = g_hist[active_g] / g_tot[active_g, None]
                blocks.append(
                    (
                        weight_t * _CHAMP_COS_GLOBAL_WEIGHT,
                        np.flatnonzero(active_g),
                        w_row_g,
                        base_g,
                        u_opt,
                        p_emp_g,
                    )
                )

        # Within-role blocks with equal-per-champion total weighting.
        tot_by_c = role_hist[:, kept_idx, :].sum(axis=(0, 2))
        for role in range(_NUM_ROLES):
            r_counts = role_counts[role]
            if not np.any(r_counts > 0.0):
                continue
            active_opts = r_counts > 0.0
            active_opts[0] = True
            opt_cols = np.flatnonzero(active_opts)
            r_hist = role_hist[role][kept_idx][:, opt_cols]
            r_tot = r_hist.sum(axis=1)
            active_c = r_tot > 0.0
            if not np.any(active_c):
                continue
            base_r = log_softmax(np.log(r_counts[opt_cols] + 0.5))
            c_rel = tot_by_c[active_c] / (tot_by_c[active_c] + 20.0)
            w_row_r = c_rel * (r_tot[active_c] / np.maximum(tot_by_c[active_c], 1e-12))
            w_sum = float(w_row_r.sum())
            if w_sum <= 1e-12:
                continue
            w_row_r /= w_sum
            p_emp_r = r_hist[active_c] / r_tot[active_c, None]
            blocks.append(
                (
                    weight_t * (1.0 - _CHAMP_COS_GLOBAL_WEIGHT) / float(_NUM_ROLES),
                    np.flatnonzero(active_c),
                    w_row_r,
                    base_r,
                    u_opt[opt_cols],
                    p_emp_r,
                )
            )

    if not blocks:
        return _fit_entity_kit_model(
            champ_ids,
            champ_offset,
            n_feat,
            unique_patches,
            patch_champ_vecs,
            patch_counts,
            emb_global,
        )

    # Standardize features & compute equal-variance-dimension ARD weights.
    x_mean = x_mat.mean(axis=0)
    x_std = np.where(x_mat.std(axis=0) > 1e-6, x_mat.std(axis=0), 1.0)
    z_tr = np.clip((x_mat - x_mean) / x_std, -6.0, 6.0)
    ec = e_mat - e_mat.mean(axis=0)
    e_sd = np.maximum(ec.std(axis=0), 1e-8)
    corr = np.abs((z_tr.T @ (ec / e_sd[None, :])) / float(n_rows))
    rel = np.sqrt(np.mean(corr * corr, axis=1))
    f_scale = np.maximum(rel, 0.12)
    f_scale *= np.sqrt(n_feat / max(float(np.sum(f_scale * f_scale)), 1e-12))

    zs = z_tr * f_scale[None, :]
    x_sq = np.sum(zs * zs, axis=1)
    d2 = np.maximum(0.0, x_sq[:, None] + x_sq[None, :] - 2.0 * (zs @ zs.T))
    pos_d2 = d2[d2 > 0.0]
    med_d2 = max(float(np.median(pos_d2)), 1.0) if pos_d2.size else 1.0
    k_lin = (zs @ zs.T) / float(max(n_feat, 1))
    k_rbf = 0.5 * np.exp(-d2 / (2.0 * med_d2 * 0.2)) + 0.5 * np.exp(
        -d2 / (2.0 * med_d2 * 0.6)
    )
    lw = _CHAMP_COS_LIN_WEIGHT
    k_mat = lw * k_lin + (1.0 - lw) * k_rbf
    k_mat = 0.5 * (k_mat + k_mat.T)

    evals, evecs = np.linalg.eigh(k_mat)
    keep = evals > 1e-7
    if not np.any(keep):
        return _fit_entity_kit_model(
            champ_ids,
            champ_offset,
            n_feat,
            unique_patches,
            patch_champ_vecs,
            patch_counts,
            emb_global,
        )
    evals = evals[keep]
    evecs = evecs[:, keep]
    sqrt_ev = np.sqrt(evals)
    phi_tr = evecs * sqrt_ev[None, :]
    rank = phi_tr.shape[1]

    u_init = e_mat / np.maximum(np.linalg.norm(e_mat, axis=1, keepdims=True), 1e-12)
    b0 = u_init.mean(axis=0)
    u_centered = u_init - b0[None, :]
    vtu = evecs.T @ u_centered
    v2 = evecs * evecs
    best_alpha = 0.5
    best_loo = np.inf
    for alpha in (0.05, 0.15, 0.5, 1.5, 5.0):
        filt = evals / (evals + alpha)
        hat_diag = v2 @ filt
        denom = np.maximum(1.0 - hat_diag, 1e-4)
        u_hat = evecs @ (filt[:, None] * vtu)
        resid = (u_centered - u_hat) / denom[:, None]
        err = float(np.mean(resid * resid))
        if err < best_loo:
            best_loo = err
            best_alpha = alpha
    c_krr = vtu * (sqrt_ev / (evals + best_alpha))[:, None]
    theta0 = np.concatenate([c_krr.ravel(), b0.ravel()])

    prior_reg = _CHAMP_COS_PRIOR_REG
    rkhs_reg = _CHAMP_COS_RKHS_REG
    anchor_w = _CHAMP_COS_ANCHOR_WEIGHT

    def loss_and_grad(theta: np.ndarray) -> tuple[float, np.ndarray]:
        c_mat = theta[: rank * dim].reshape(rank, dim)
        bias = theta[rank * dim :]
        e_pred = phi_tr @ c_mat + bias[None, :]
        norms = np.sqrt(np.sum(e_pred * e_pred, axis=1, keepdims=True) + 1e-8)
        u_pred = e_pred / norms
        loss = 0.0
        g_u = np.zeros_like(u_pred)
        for wb, act, w_row, base, u_opt, p_emp in blocks:
            lse = log_softmax(base[None, :] + u_pred[act] @ u_opt.T, axis=1)
            loss += wb * float(np.dot(w_row, -(p_emp * lse).sum(axis=1)))
            g_u[act] += ((np.exp(lse) - p_emp) * (wb * w_row[:, None])) @ u_opt
        if anchor_w > 0.0:
            loss += anchor_w * float(np.mean(1.0 - np.sum(u_pred * u_init, axis=1)))
            g_u -= (anchor_w / float(n_rows)) * u_init
        g_e = (g_u - u_pred * np.sum(u_pred * g_u, axis=1, keepdims=True)) / norms
        norm_err = norms[:, 0] - 1.0
        c_diff = c_mat - c_krr
        b_diff = bias - b0
        loss += (
            0.01 * float(np.mean(norm_err * norm_err))
            + 0.5 * prior_reg * float(np.sum(c_diff * c_diff))
            + 0.5 * rkhs_reg * float(np.sum(c_mat * c_mat))
            + 0.5 * prior_reg * float(np.sum(b_diff * b_diff))
        )
        g_e += (0.02 / float(n_rows)) * norm_err[:, None] * u_pred
        g_c = phi_tr.T @ g_e + prior_reg * c_diff + rkhs_reg * c_mat
        g_b = g_e.sum(axis=0) + prior_reg * b_diff
        return loss, np.concatenate([g_c.ravel(), g_b.ravel()])

    res = minimize(
        loss_and_grad,
        theta0,
        method="L-BFGS-B",
        jac=True,
        options={"maxiter": 80, "ftol": 1e-7},
    )
    c_opt = res.x[: rank * dim].reshape(rank, dim)
    b_opt = res.x[rank * dim :]
    proj_weights = (evecs / sqrt_ev[None, :]) @ c_opt

    return _ChampCosineKernelModel(
        x_mean=x_mean,
        x_std=x_std,
        f_scale=f_scale,
        x_train_scaled=zs,
        x_train_sq=x_sq,
        med_d2=med_d2,
        lin_weight=lw,
        proj_weights=proj_weights,
        bias=b_opt,
        avg_kit=avg_kit,
    )


def _build_kit_backed_table(
    entity_ids: np.ndarray,
    offset: int,
    max_id: int,
    dim: int,
    kit_vectors: dict[int, np.ndarray],
    kit_model: _KitKernelModel | _ChampCosineKernelModel,
    emb_cooc: np.ndarray,
    global_counts: np.ndarray,
    patch_counts_p: np.ndarray,
    global_p_counts: np.ndarray,
    prior_players: float,
    m0_kit: float,
    single_patch: bool,
    recipe_sets: dict[int, frozenset[int]] | None = None,
) -> np.ndarray:
    table = np.zeros((max_id + 1, dim), dtype=np.float32)
    for eid, x_vec in kit_vectors.items():
        if 0 < eid <= max_id:
            rset = recipe_sets.get(eid) if recipe_sets is not None else None
            table[eid] = kit_model.predict(x_vec, recipe_set=rset).astype(np.float32)
    for local_i, raw_id in enumerate(entity_ids):
        eid = int(raw_id)
        v_idx = offset + local_i
        n_tot = float(global_counts[v_idx])
        alpha = n_tot / (n_tot + m0_kit)
        x_patch = kit_vectors.get(eid)
        if x_patch is not None:
            rset = recipe_sets.get(eid) if recipe_sets is not None else None
            e_kit_patch = kit_model.predict(x_patch, recipe_set=rset)
            if single_patch:
                x_cooc = x_patch
            else:
                x_global = kit_model.avg_kit.get(eid, x_patch)
                n_p = float(patch_counts_p[v_idx])
                n_prior = prior_players * float(global_p_counts[v_idx])
                beta = n_p / max(n_p + n_prior, 1e-12)
                x_cooc = beta * x_patch + (1.0 - beta) * x_global
            vec = e_kit_patch + alpha * (
                emb_cooc[v_idx] - kit_model.predict(x_cooc, recipe_set=rset)
            )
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
    vocab_size = cursor

    patch_cooc: dict[str, np.ndarray] = {}
    patch_counts: dict[str, np.ndarray] = {}
    patch_players: dict[str, float] = {}
    global_cooc = np.zeros((vocab_size, vocab_size), dtype=np.float64)
    global_counts = np.zeros(vocab_size, dtype=np.float64)
    total_players = float(n_games * 10)

    for p in unique_patches:
        g_idx = patch_game_idx[p]
        c_mat, cnt = _accumulate_cooccurrence(
            arr, g_idx, mappers, vocab_size, chunk_games
        )
        patch_cooc[p] = c_mat
        patch_counts[p] = cnt
        patch_players[p] = float(g_idx.size * 10)
        global_cooc += c_mat
        global_counts += cnt

    sppmi_global = _shifted_ppmi(global_cooc, global_counts, total_players)
    basis = _spectral_basis(sppmi_global, dim)
    emb_global = basis.emb

    kit_cache: dict[Path, _PatchKitData] = {}
    patch_kits = {
        p: _load_patch_kit_data(ddragon_path, p, obs_ids["item"], kit_cache)
        for p in unique_patches
    }

    compat = _fit_compat_projector(
        obs_ids["champion"],
        offsets["champion"],
        obs_ids["item"],
        offsets["item"],
        unique_patches,
        patch_kits,
        patch_counts,
        sppmi_global,
        basis,
    )
    patch_champ_vecs: dict[str, dict[int, np.ndarray]] = {}
    patch_item_vecs: dict[str, dict[int, np.ndarray]] = {}
    for p in unique_patches:
        _, i_aug = _augment_patch_vectors_with_compat(patch_kits[p], compat)
        patch_champ_vecs[p] = patch_kits[p].champion_extra_vectors
        patch_item_vecs[p] = i_aug

    extra_compat_dim = dim if compat.active else 0
    champ_kit_model = _fit_champ_cosine_model(
        arr,
        obs_ids,
        offsets,
        mappers,
        unique_patches,
        patch_champ_vecs,
        patch_counts,
        emb_global,
        chunk_games,
    )
    # Use the latest training patch's recipe graph for training-side item kernel.
    ref_kit = patch_kits[unique_patches[-1]]
    item_kit_model = _fit_entity_kit_model(
        obs_ids["item"],
        offsets["item"],
        len(ITEM_STAT_FEATURE_NAMES) + extra_compat_dim,
        unique_patches,
        patch_item_vecs,
        patch_counts,
        emb_global,
        recipe_sets_by_id=ref_kit.recipe_sets,
        recipe_idf=ref_kit.recipe_idf,
        extra_weight=0.25,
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
            emb_cooc = _project_patch_correspondence(sppmi_p, basis)

        result[p] = {
            "champion": _build_kit_backed_table(
                obs_ids["champion"],
                offsets["champion"],
                max(obs_max["champion"], kit.catalog_champion_max_id, 0),
                dim,
                patch_champ_vecs[p],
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
                patch_item_vecs[p],
                item_kit_model,
                emb_cooc,
                global_counts,
                patch_counts[p],
                global_p_counts,
                prior_players,
                m0_kit,
                single_patch,
                recipe_sets=kit.recipe_sets,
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
