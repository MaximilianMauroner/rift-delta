"""C1: Joint Kit-Grounded Champion & Item Encoder (pure NumPy mini-batch Adam).

Embeds champions and items as:
    e_c = W_kit @ x_kit_c + delta_e_c
    e_i = W_item @ x_stats_i + delta_e_i
with L2 shrinkage on residuals and champion-ID dropout (p=0.25) during multi-task training on:
  1. Choice affinity P(item | champion, role) via softmax cross-entropy (~100x higher SNR), and
  2. Logit-space win-rate delta via binary cross-entropy with choice-blind baseline offset z0(X).
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Sequence

import numpy as np

from .kit_features import (
    CHAMPION_KIT_FEATURE_NAMES,
    COMPATIBILITY_FEATURE_NAMES,
    ITEM_STAT_FEATURE_NAMES,
    KitCatalog,
    compute_kit_item_compatibility,
)

ROLES = ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
ROLE_TO_INDEX = {r: idx for idx, r in enumerate(ROLES)}


def _normalize_role(role: str) -> str:
    r = str(role or 'MIDDLE').strip().upper()
    if r == 'MID':
        return 'MIDDLE'
    if r in ('BOT', 'ADC', 'CARRY'):
        return 'BOTTOM'
    if r in ('SUP', 'SUPPORT'):
        return 'UTILITY'
    return r if r in ROLE_TO_INDEX else 'MIDDLE'


def _sigmoid(z: np.ndarray) -> np.ndarray:
    z = np.clip(z, -25.0, 25.0)
    return 1.0 / (1.0 + np.exp(-z))


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=-1, keepdims=True)
    exps = np.exp(np.clip(shifted, -40.0, 40.0))
    return exps / np.maximum(1e-12, np.sum(exps, axis=-1, keepdims=True))


class _AdamState:
    def __init__(self, params: dict[str, np.ndarray], lr: float = 0.02, beta1: float = 0.9, beta2: float = 0.999, eps: float = 1e-8) -> None:
        self.lr = lr
        self.beta1 = beta1
        self.beta2 = beta2
        self.eps = eps
        self.t = 0
        self.m = {k: np.zeros_like(v) for k, v in params.items()}
        self.v = {k: np.zeros_like(v) for k, v in params.items()}

    def step(self, params: dict[str, np.ndarray], grads: dict[str, np.ndarray]) -> None:
        self.t += 1
        bc1 = 1.0 - self.beta1 ** self.t
        bc2 = 1.0 - self.beta2 ** self.t
        for k, grad in grads.items():
            g = np.clip(grad, -10.0, 10.0)
            self.m[k] = self.beta1 * self.m[k] + (1.0 - self.beta1) * g
            self.v[k] = self.beta2 * self.v[k] + (1.0 - self.beta2) * (g * g)
            m_hat = self.m[k] / bc1
            v_hat = self.v[k] / bc2
            params[k] -= self.lr * m_hat / (np.sqrt(v_hat) + self.eps)


@dataclass
class EncoderTrainSummary:
    epochs: int
    n_samples: int
    n_champions_seen: int
    n_items: int
    final_choice_loss: float
    final_win_loss: float


class JointKitEntityEncoder:
    """Joint kit-grounded champion/item encoder with champion-ID dropout and multi-task supervision."""

    def __init__(
        self,
        embed_dim: int = 16,
        champ_id_dropout: float = 0.25,
        l2_weights: float = 1e-3,
        l2_residual: float = 5e-2,
        l2_win: float = 2e-2,
        win_task_weight: float = 1.0,
        seed: int = 17,
    ) -> None:
        self.embed_dim = int(embed_dim)
        self.champ_id_dropout = float(champ_id_dropout)
        self.l2_weights = float(l2_weights)
        self.l2_residual = float(l2_residual)
        self.l2_win = float(l2_win)
        self.win_task_weight = float(win_task_weight)
        self.seed = int(seed)

        self.catalog: KitCatalog | None = None
        self.champ_ids: list[int] = []
        self.champ_to_idx: dict[int, int] = {}
        self.seen_champ_ids: set[int] = set()
        self.item_ids: list[int] = []
        self.item_to_idx: dict[int, int] = {}

        self.X_champ: np.ndarray = np.empty((0, len(CHAMPION_KIT_FEATURE_NAMES)))
        self.X_item: np.ndarray = np.empty((0, len(ITEM_STAT_FEATURE_NAMES)))
        self.Phi_compat: np.ndarray = np.empty((0, 0, len(COMPATIBILITY_FEATURE_NAMES)))
        self.params: dict[str, np.ndarray] = {}
        self.train_summary: EncoderTrainSummary | None = None

    def _prepare_tables(self, catalog: KitCatalog, item_ids: Sequence[int]) -> None:
        self.catalog = catalog
        self.champ_ids = sorted(catalog.champions.keys())
        self.champ_to_idx = {cid: i for i, cid in enumerate(self.champ_ids)}
        self.item_ids = sorted({int(iid) for iid in item_ids if int(iid) in catalog.items})
        self.item_to_idx = {iid: i for i, iid in enumerate(self.item_ids)}

        self.X_champ = np.stack([catalog.champion_vector_std(cid) for cid in self.champ_ids], axis=0)
        self.X_item = np.stack([catalog.item_vector_std(iid) for iid in self.item_ids], axis=0)
        n_c, n_i = len(self.champ_ids), len(self.item_ids)
        self.Phi_compat = np.zeros((n_c, n_i, len(COMPATIBILITY_FEATURE_NAMES)), dtype=np.float64)
        for ci, cid in enumerate(self.champ_ids):
            c_prof = catalog.champions[cid]
            for ii, iid in enumerate(self.item_ids):
                self.Phi_compat[ci, ii] = compute_kit_item_compatibility(c_prof, catalog.items[iid])

    def _init_params(self) -> None:
        rng = np.random.default_rng(self.seed)
        d = self.embed_dim
        d_c = self.X_champ.shape[1]
        d_i = self.X_item.shape[1]
        d_k = len(COMPATIBILITY_FEATURE_NAMES)
        n_c = len(self.champ_ids)
        n_i = len(self.item_ids)
        n_r = len(ROLES)

        self.params = {
            'W_kit': rng.normal(0.0, 1.0 / math.sqrt(d_c + d), size=(d_c, d)),
            'delta_c': np.zeros((n_c, d), dtype=np.float64),
            'W_item': rng.normal(0.0, 1.0 / math.sqrt(d_i + d), size=(d_i, d)),
            'delta_i': np.zeros((n_i, d), dtype=np.float64),
            'E_role': rng.normal(0.0, 0.1, size=(n_r, d)),
            'b_item': np.zeros(n_i, dtype=np.float64),
            'b_role_item': np.zeros((n_r, n_i), dtype=np.float64),
            'w_compat_choice': np.zeros(d_k, dtype=np.float64),
            # Logit-space win-rate delta head anchored to the shared kit embeddings.
            'a_item': np.zeros(n_i, dtype=np.float64),
            'a_role_item': np.zeros((n_r, n_i), dtype=np.float64),
            'U_win': rng.normal(0.0, 0.05 / math.sqrt(d), size=(d, d)),
            'w_compat_win': np.zeros(d_k, dtype=np.float64),
        }

    def fit(
        self,
        records: Sequence[dict[str, Any]],
        catalog: KitCatalog,
        candidate_item_ids: Sequence[int] | None = None,
        epochs: int = 35,
        batch_size: int = 256,
        lr: float = 0.025,
    ) -> EncoderTrainSummary:
        """Fit joint kit-grounded embeddings on (champion, role, item, win, z0) decision records."""
        if candidate_item_ids is None:
            observed_items = sorted({int(r['option_id']) for r in records if int(r['option_id']) in catalog.items})
            pool = sorted(set(observed_items) | set(catalog.legendary_item_ids()))
        else:
            pool = sorted({int(i) for i in candidate_item_ids if int(i) in catalog.items})
        self._prepare_tables(catalog, pool)
        self._init_params()

        valid_c: list[int] = []
        valid_r: list[int] = []
        valid_i: list[int] = []
        valid_y: list[float] = []
        valid_z0: list[float] = []
        valid_w: list[float] = []
        self.seen_champ_ids = set()

        for rec in records:
            cid = int(rec['champion_id'])
            iid = int(rec['option_id'])
            if cid not in self.champ_to_idx or iid not in self.item_to_idx:
                continue
            self.seen_champ_ids.add(cid)
            valid_c.append(self.champ_to_idx[cid])
            valid_r.append(ROLE_TO_INDEX[_normalize_role(rec.get('role', 'MIDDLE'))])
            valid_i.append(self.item_to_idx[iid])
            valid_y.append(float(rec.get('win', 0)))
            valid_z0.append(float(rec.get('z0', 0.0)))
            valid_w.append(float(rec.get('weight', 1.0)))

        n = len(valid_c)
        if n == 0:
            self.train_summary = EncoderTrainSummary(0, 0, 0, len(self.item_ids), 0.0, 0.0)
            return self.train_summary

        c_arr = np.array(valid_c, dtype=np.int32)
        r_arr = np.array(valid_r, dtype=np.int32)
        i_arr = np.array(valid_i, dtype=np.int32)
        y_arr = np.array(valid_y, dtype=np.float64)
        z0_arr = np.array(valid_z0, dtype=np.float64)
        w_arr = np.array(valid_w, dtype=np.float64)
        w_arr = w_arr / max(1e-8, float(np.mean(w_arr)))

        rng = np.random.default_rng(self.seed + 101)
        adam = _AdamState(self.params, lr=lr)
        last_choice_loss = 0.0
        last_win_loss = 0.0
        n_c = len(self.champ_ids)
        p = self.params

        for _ in range(epochs):
            perm = rng.permutation(n)
            epoch_choice_loss = 0.0
            epoch_win_loss = 0.0
            batches = 0

            for start in range(0, n, batch_size):
                idx = perm[start:start + batch_size]
                bs = len(idx)
                cb = c_arr[idx]
                rb = r_arr[idx]
                ib = i_arr[idx]
                yb = y_arr[idx]
                z0b = z0_arr[idx]
                wb = w_arr[idx]

                # Champion-ID dropout: drop delta_c for p=0.25 of champions so W_kit carries full transfer signal.
                keep_mask = (rng.random(n_c) >= self.champ_id_dropout).astype(np.float64)
                keep_b = keep_mask[cb][:, None]

                X_cb = self.X_champ[cb]  # (B, D_c)
                e_c = X_cb @ p['W_kit'] + keep_b * p['delta_c'][cb]  # (B, d)
                e_r = p['E_role'][rb]  # (B, d)
                u_cr = e_c + e_r  # (B, d)
                E_item = self.X_item @ p['W_item'] + p['delta_i']  # (I, d)

                # --- Task 1: Choice Affinity Softmax Cross-Entropy ---
                # Compute compat contribution across all (champ, item) once per batch via fast matrix multiply.
                compat_all = self.Phi_compat[cb]  # (B, I, K)
                choice_logits = (
                    u_cr @ E_item.T
                    + p['b_item'][None, :]
                    + p['b_role_item'][rb]
                    + compat_all @ p['w_compat_choice']
                )  # (B, I)
                probs = _softmax(choice_logits)
                chosen_probs = np.clip(probs[np.arange(bs), ib], 1e-12, 1.0)
                choice_loss = float(-np.mean(np.log(chosen_probs)))
                epoch_choice_loss += choice_loss

                dlogits = probs.copy()
                dlogits[np.arange(bs), ib] -= 1.0
                dlogits /= bs  # (B, I)

                g_b_item = np.sum(dlogits, axis=0)
                g_b_role_item = np.zeros_like(p['b_role_item'])
                np.add.at(g_b_role_item, rb, dlogits)
                g_w_compat_choice = np.einsum('bi,bik->k', dlogits, compat_all)
                g_u_cr = dlogits @ E_item  # (B, d)
                g_E_item = dlogits.T @ u_cr  # (I, d)

                # --- Task 2: Logit-Space Win-Rate Delta Binary Cross-Entropy ---
                e_i_chosen = E_item[ib]  # (B, d)
                compat_chosen = compat_all[np.arange(bs), ib]  # (B, K)
                u_proj = u_cr @ p['U_win']  # (B, d)
                win_delta = (
                    p['a_item'][ib]
                    + p['a_role_item'][rb, ib]
                    + np.sum(u_proj * e_i_chosen, axis=1)
                    + compat_chosen @ p['w_compat_win']
                )  # (B,)
                pred_y = _sigmoid(z0b + win_delta)
                win_loss = float(-np.mean(wb * (yb * np.log(np.clip(pred_y, 1e-12, 1.0)) + (1.0 - yb) * np.log(np.clip(1.0 - pred_y, 1e-12, 1.0)))))
                epoch_win_loss += win_loss

                dwin = (self.win_task_weight / bs) * wb * (pred_y - yb)  # (B,)
                g_a_item = np.zeros_like(p['a_item'])
                np.add.at(g_a_item, ib, dwin)
                g_a_role_item = np.zeros_like(p['a_role_item'])
                np.add.at(g_a_role_item, (rb, ib), dwin)
                g_w_compat_win = compat_chosen.T @ dwin
                g_U_win = u_cr.T @ (dwin[:, None] * e_i_chosen)
                g_u_cr += (dwin[:, None] * e_i_chosen) @ p['U_win'].T
                np.add.at(g_E_item, ib, dwin[:, None] * u_proj)

                # Backprop into W_kit, delta_c, E_role, W_item, delta_i + L2 regularization.
                g_W_kit = X_cb.T @ g_u_cr + self.l2_weights * p['W_kit']
                g_delta_c = self.l2_residual * p['delta_c']
                np.add.at(g_delta_c, cb, keep_b * g_u_cr)
                g_E_role = self.l2_weights * p['E_role']
                np.add.at(g_E_role, rb, g_u_cr)
                g_W_item = self.X_item.T @ g_E_item + self.l2_weights * p['W_item']
                g_delta_i = g_E_item + self.l2_residual * p['delta_i']

                grads = {
                    'W_kit': g_W_kit,
                    'delta_c': g_delta_c,
                    'W_item': g_W_item,
                    'delta_i': g_delta_i,
                    'E_role': g_E_role,
                    'b_item': g_b_item + self.l2_weights * p['b_item'],
                    'b_role_item': g_b_role_item + self.l2_residual * p['b_role_item'],
                    'w_compat_choice': g_w_compat_choice + self.l2_weights * p['w_compat_choice'],
                    'a_item': g_a_item + self.l2_win * p['a_item'],
                    'a_role_item': g_a_role_item + self.l2_residual * p['a_role_item'],
                    'U_win': g_U_win + self.l2_residual * p['U_win'],
                    'w_compat_win': g_w_compat_win + self.l2_win * p['w_compat_win'],
                }
                adam.step(p, grads)
                batches += 1

            last_choice_loss = epoch_choice_loss / max(1, batches)
            last_win_loss = epoch_win_loss / max(1, batches)

        self.train_summary = EncoderTrainSummary(
            epochs=epochs,
            n_samples=n,
            n_champions_seen=len(self.seen_champ_ids),
            n_items=len(self.item_ids),
            final_choice_loss=last_choice_loss,
            final_win_loss=last_win_loss,
        )
        return self.train_summary

    def champion_embedding(self, champion_id: int, cold_start: bool = False) -> np.ndarray:
        ci = self.champ_to_idx[int(champion_id)]
        base = self.X_champ[ci] @ self.params['W_kit']
        if cold_start or int(champion_id) not in self.seen_champ_ids:
            return base.copy()
        return base + self.params['delta_c'][ci]

    def item_embedding(self, item_id: int, cold_start: bool = False) -> np.ndarray:
        ii = self.item_to_idx[int(item_id)]
        base = self.X_item[ii] @ self.params['W_item']
        if cold_start:
            return base.copy()
        return base + self.params['delta_i'][ii]

    def _all_item_embeddings(self) -> np.ndarray:
        return self.X_item @ self.params['W_item'] + self.params['delta_i']

    def predict_choice_logits(
        self,
        champion_id: int,
        role: str,
        item_ids: Sequence[int] | None = None,
        cold_start: bool = False,
    ) -> dict[int, float]:
        ci = self.champ_to_idx[int(champion_id)]
        ri = ROLE_TO_INDEX[_normalize_role(role)]
        u_cr = self.champion_embedding(champion_id, cold_start=cold_start) + self.params['E_role'][ri]
        E_item = self._all_item_embeddings()
        logits = (
            E_item @ u_cr
            + self.params['b_item']
            + self.params['b_role_item'][ri]
            + self.Phi_compat[ci] @ self.params['w_compat_choice']
        )
        targets = self.item_ids if item_ids is None else [int(i) for i in item_ids if int(i) in self.item_to_idx]
        return {iid: float(logits[self.item_to_idx[iid]]) for iid in targets}

    def predict_choice_probs(
        self,
        champion_id: int,
        role: str,
        item_ids: Sequence[int] | None = None,
        cold_start: bool = False,
    ) -> dict[int, float]:
        logits = self.predict_choice_logits(champion_id, role, item_ids=item_ids, cold_start=cold_start)
        if not logits:
            return {}
        keys = list(logits.keys())
        vals = np.array([logits[k] for k in keys], dtype=np.float64)
        probs = _softmax(vals)
        return {k: float(probs[idx]) for idx, k in enumerate(keys)}

    def predict_win_logit_delta(
        self,
        champion_id: int,
        role: str,
        item_ids: Sequence[int] | None = None,
        cold_start: bool = False,
    ) -> dict[int, float]:
        ci = self.champ_to_idx[int(champion_id)]
        ri = ROLE_TO_INDEX[_normalize_role(role)]
        u_cr = self.champion_embedding(champion_id, cold_start=cold_start) + self.params['E_role'][ri]
        u_proj = u_cr @ self.params['U_win']
        E_item = self._all_item_embeddings()
        deltas = (
            self.params['a_item']
            + self.params['a_role_item'][ri]
            + E_item @ u_proj
            + self.Phi_compat[ci] @ self.params['w_compat_win']
        )
        targets = self.item_ids if item_ids is None else [int(i) for i in item_ids if int(i) in self.item_to_idx]
        return {iid: float(deltas[self.item_to_idx[iid]]) for iid in targets}

    def find_analog_champions(
        self,
        champion_id: int,
        top_k: int = 3,
        seen_only: bool = True,
        exclude_self: bool = True,
    ) -> list[dict[str, Any]]:
        """Return the top-k analog champions in the kit-grounded embedding space."""
        assert self.catalog is not None
        cid = int(champion_id)
        target_emb = self.champion_embedding(cid, cold_start=(cid not in self.seen_champ_ids))
        target_kit = self.X_champ[self.champ_to_idx[cid]]
        # Combine learned choice-grounded embedding with core kit vector for crisp archetype analogs.
        target_vec = np.concatenate([target_emb, 0.35 * target_kit])
        target_norm = float(np.linalg.norm(target_vec)) + 1e-12

        scored: list[tuple[float, int]] = []
        for other_cid in self.champ_ids:
            if exclude_self and other_cid == cid:
                continue
            if seen_only and self.seen_champ_ids and other_cid not in self.seen_champ_ids:
                continue
            other_emb = self.champion_embedding(other_cid, cold_start=False)
            other_kit = self.X_champ[self.champ_to_idx[other_cid]]
            other_vec = np.concatenate([other_emb, 0.35 * other_kit])
            sim = float(np.dot(target_vec, other_vec) / (target_norm * (float(np.linalg.norm(other_vec)) + 1e-12)))
            scored.append((sim, other_cid))
        scored.sort(key=lambda pair: -pair[0])
        result: list[dict[str, Any]] = []
        for sim, other_cid in scored[:top_k]:
            prof = self.catalog.champions[other_cid]
            result.append({
                'championId': other_cid,
                'name': prof.name,
                'tags': list(prof.tags),
                'similarity': round(sim, 4),
            })
        return result
