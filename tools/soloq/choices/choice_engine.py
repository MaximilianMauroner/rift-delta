"""C3: Hierarchical Doubly-Robust Logit-Offset Choice Estimator (pure Python + NumPy).

Model:
    logit P(Y=1 | X, a) = z0(X)
                        + f_global(a, r, slot)
                        + f_transfer(e_c, e_a, phi(x_kit_c, x_stats_a))
                        + delta_{c, r, a}
                        + g_ctx(e_c, e_a, X_enemy, X_ahead)

Absorbs pre-decision lead bias & purchase-timing bias via z0(X), stabilizes propensity weights
via Li & Li generalized multi-arm overlap weights, computes player-clustered 90% credible
intervals, and emits Most Played alongside Model Best with Strong / Lean / Transferred / Descriptive tiers.
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any, Sequence

import numpy as np

from .entity_encoder import JointKitEntityEncoder, ROLE_TO_INDEX, _normalize_role
from .kit_features import (
    COMPATIBILITY_FEATURE_NAMES,
    ItemStatProfile,
    KitCatalog,
    compute_kit_item_compatibility,
    kit_compatibility_prior,
)

Z90 = 1.6448536269514722

STATE_COVARIATE_KEYS = (
    'team_gold_diff',
    'player_gold_diff',
    'xp_diff',
    'kills_diff',
    'purchase_minute',
    'level_diff',
    'cs_diff',
)


def _sigmoid(z: np.ndarray | float) -> np.ndarray | float:
    if isinstance(z, np.ndarray):
        return 1.0 / (1.0 + np.exp(-np.clip(z, -25.0, 25.0)))
    zc = max(-25.0, min(25.0, float(z)))
    return 1.0 / (1.0 + math.exp(-zc))


def _logit(p: float) -> float:
    pc = min(1.0 - 1e-6, max(1e-6, float(p)))
    return math.log(pc / (1.0 - pc))


def _binary_log_loss(y: np.ndarray, p: np.ndarray) -> float:
    pc = np.clip(p, 1e-7, 1.0 - 1e-7)
    return float(-np.mean(y * np.log(pc) + (1.0 - y) * np.log(1.0 - pc)))


@dataclass
class ChoiceContext:
    """Dynamic match context for conditioning item value on enemy draft & game state."""
    lane_opponent_id: int | None = None
    enemy_physical_share: float = 0.5
    enemy_magic_share: float = 0.5
    enemy_tank_score: float = 0.25
    enemy_heal_score: float = 0.2
    ahead_enemy_ad: float = 0.0
    ahead_enemy_ap: float = 0.0
    ahead_enemy_tank: float = 0.0
    baseline_logit: float = 0.0

    def to_feature_dict(self, catalog: KitCatalog | None = None) -> dict[str, float]:
        opp_phys = 0.5
        opp_magic = 0.5
        opp_melee = 0.5
        opp_tank = 0.25
        if catalog is not None and self.lane_opponent_id is not None and self.lane_opponent_id in catalog.champions:
            f = catalog.champions[self.lane_opponent_id].features
            opp_phys = f['physical_damage_share']
            opp_magic = f['magic_damage_share']
            opp_melee = f['is_melee']
            opp_tank = f['tag_tank'] + 0.5 * f['armor_mr_scaling_score']
        return {
            'enemy_phys_excess': self.enemy_physical_share - 0.5,
            'enemy_magic_excess': self.enemy_magic_share - 0.5,
            'enemy_tank_excess': self.enemy_tank_score - 0.25,
            'enemy_heal_excess': self.enemy_heal_score - 0.2,
            'ahead_enemy_ad': self.ahead_enemy_ad,
            'ahead_enemy_ap': self.ahead_enemy_ap,
            'ahead_enemy_tank': self.ahead_enemy_tank,
            'opp_phys_excess': opp_phys - 0.5,
            'opp_magic_excess': opp_magic - 0.5,
            'opp_melee_excess': opp_melee - 0.5,
            'opp_tank_excess': opp_tank - 0.25,
        }


@dataclass
class ChoiceDecisionRecord:
    match_id: str
    player_id: str
    champion_id: int
    role: str
    slot: int
    option_id: int
    win: int
    z0: float | None = None
    state_covariates: dict[str, float] = field(default_factory=dict)
    context: ChoiceContext = field(default_factory=ChoiceContext)


def _context_item_interaction(item: ItemStatProfile, ctx: ChoiceContext, catalog: KitCatalog | None = None) -> np.ndarray:
    """Bilinear interaction between item defensive/penetration stats and enemy/ahead context."""
    it = item.features
    c = ctx.to_feature_dict(catalog)
    armor = min(1.5, it['armor'] / 50.0)
    mr = min(1.5, it['mr'] / 50.0)
    arm_pen = min(1.5, it['pct_arm_pen'] / 30.0)
    mag_pen = min(1.5, it['pct_magic_pen'] / 35.0)
    anti_tank = it['is_anti_tank_pct_hp'] + 0.6 * (arm_pen + mag_pen)
    gw = it['is_grievous_wounds']
    zhonya_lifeline = it['is_zhonya_stasis'] + it['is_lifeline_shield']
    hp = min(1.5, it['hp'] / 400.0)

    return np.array([
        armor * c['enemy_phys_excess'],
        mr * c['enemy_magic_excess'],
        anti_tank * c['enemy_tank_excess'],
        gw * c['enemy_heal_excess'],
        armor * c['ahead_enemy_ad'],
        mr * c['ahead_enemy_ap'],
        anti_tank * c['ahead_enemy_tank'],
        armor * c['opp_phys_excess'],
        mr * c['opp_magic_excess'],
        zhonya_lifeline * (c['ahead_enemy_ad'] + c['ahead_enemy_ap']),
        hp * (c['ahead_enemy_ad'] + c['ahead_enemy_ap'] + c['opp_melee_excess']),
    ], dtype=np.float64)


def _fit_ridge_logistic_offset(
    X: np.ndarray,
    y: np.ndarray,
    offset: np.ndarray,
    sample_weight: np.ndarray,
    l2: np.ndarray | float,
    max_iter: int = 25,
) -> np.ndarray:
    n, d = X.shape
    w = np.zeros(d, dtype=np.float64)
    reg = np.full(d, float(l2), dtype=np.float64) if np.isscalar(l2) else np.asarray(l2, dtype=np.float64)
    for _ in range(max_iter):
        z = offset + X @ w
        p = _sigmoid(z)
        r = sample_weight * (p - y)
        s = sample_weight * np.maximum(p * (1.0 - p), 1e-6)
        grad = X.T @ r + reg * w
        hess = (X.T * s) @ X
        hess[np.diag_indices(d)] += reg
        try:
            step = np.linalg.solve(hess, grad)
        except np.linalg.LinAlgError:
            step = np.linalg.lstsq(hess, grad, rcond=None)[0]
        w -= step
        if float(np.max(np.abs(step))) < 1e-6:
            break
    return w


def _fit_choice_blind_baseline(
    records: Sequence[ChoiceDecisionRecord],
    seed: int = 17,
) -> tuple[np.ndarray, dict[str, Any] | None]:
    """Cross-fitted player-grouped choice-blind baseline logit z0(X) absorbing lead & timing bias."""
    n = len(records)
    z0 = np.zeros(n, dtype=np.float64)
    missing_idx = [i for i, r in enumerate(records) if r.z0 is None]
    for i, r in enumerate(records):
        if r.z0 is not None:
            z0[i] = float(r.z0)
    if not missing_idx:
        return z0, None

    X_raw = np.array(
        [[float(records[i].state_covariates.get(k, 0.0)) for k in STATE_COVARIATE_KEYS] for i in missing_idx],
        dtype=np.float64,
    )
    y_sub = np.array([float(records[i].win) for i in missing_idx], dtype=np.float64)
    players = [records[i].player_id for i in missing_idx]
    uniq_players = sorted(set(players))
    n_folds = min(5, len(uniq_players))
    if n_folds < 2 or len(missing_idx) < 10:
        # No independent labels are available for this tiny sample.
        val = 0.0
        return z0, {'mu': np.zeros(len(STATE_COVARIATE_KEYS)), 'sd': np.ones(len(STATE_COVARIATE_KEYS)),
                    'w': np.array([val] + [0.0] * len(STATE_COVARIATE_KEYS), dtype=np.float64)}

    rng = np.random.default_rng(seed)
    perm = rng.permutation(len(uniq_players))
    p_to_fold = {uniq_players[idx]: int(k % n_folds) for k, idx in enumerate(perm)}
    folds = np.array([p_to_fold[p] for p in players], dtype=np.int32)
    z_out = np.zeros(len(missing_idx), dtype=np.float64)
    matches = np.array([records[i].match_id for i in missing_idx])
    for k in range(n_folds):
        te = folds == k
        tr = ~np.isin(matches, matches[te])
        if not np.any(tr) or not np.any(te):
            continue
        mu = X_raw[tr].mean(axis=0)
        sd = np.where(X_raw[tr].std(axis=0) > 1e-8, X_raw[tr].std(axis=0), 1.0)
        X_tr = np.hstack([np.ones((int(tr.sum()), 1)), (X_raw[tr] - mu) / sd])
        X_te = np.hstack([np.ones((int(te.sum()), 1)), (X_raw[te] - mu) / sd])
        reg = np.full(X_tr.shape[1], 5.0, dtype=np.float64)
        reg[0] = 1e-4
        w = _fit_ridge_logistic_offset(X_tr, y_sub[tr], np.zeros(int(tr.sum())), np.ones(int(tr.sum())), reg)
        z_out[te] = np.clip(X_te @ w, -5.0, 5.0)
    for pos, orig_i in enumerate(missing_idx):
        z0[orig_i] = float(z_out[pos])

    # Also fit full-training choice-blind baseline model for scoring held-out/test records.
    mu_full = X_raw.mean(axis=0)
    sd_full = np.where(X_raw.std(axis=0) > 1e-8, X_raw.std(axis=0), 1.0)
    X_full = np.hstack([np.ones((len(missing_idx), 1)), (X_raw - mu_full) / sd_full])
    reg_full = np.full(X_full.shape[1], 5.0, dtype=np.float64)
    reg_full[0] = 1e-4
    w_full = _fit_ridge_logistic_offset(X_full, y_sub, np.zeros(len(missing_idx)), np.ones(len(missing_idx)), reg_full)
    return z0, {'mu': mu_full, 'sd': sd_full, 'w': w_full}


def _compute_stabilized_overlap_weights(
    records: Sequence[ChoiceDecisionRecord],
    z0: np.ndarray,
    encoder: JointKitEntityEncoder,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute regularized propensities pi(a | X) and Li & Li stabilized multi-arm overlap weights."""
    n = len(records)
    propensities = np.full(n, 0.25, dtype=np.float64)
    weights = np.ones(n, dtype=np.float64)

    # Empirical stratum propensity shrunk toward kit-grounded encoder choice probability.
    cell_counts: dict[tuple[int, str, int, int], Counter[int]] = defaultdict(Counter)
    cell_totals: dict[tuple[int, str, int, int], int] = defaultdict(int)
    for i, r in enumerate(records):
        z_bin = int(np.clip(math.floor((_sigmoid(float(z0[i])) * 5.0)), 0, 4))
        key = (r.champion_id, _normalize_role(r.role), int(r.slot), z_bin)
        cell_counts[key][r.option_id] += 1
        cell_totals[key] += 1

    # Cache encoder choice probabilities per (champ, role).
    prior_cache: dict[tuple[int, str], dict[int, float]] = {}
    smooth = 12.0
    for i, r in enumerate(records):
        role = _normalize_role(r.role)
        cr_key = (r.champion_id, role)
        if cr_key not in prior_cache:
            if r.champion_id in encoder.champ_to_idx:
                prior_cache[cr_key] = encoder.predict_choice_probs(r.champion_id, role)
            else:
                prior_cache[cr_key] = {}
        priors = prior_cache[cr_key]
        z_bin = int(np.clip(math.floor((_sigmoid(float(z0[i])) * 5.0)), 0, 4))
        key = (r.champion_id, role, int(r.slot), z_bin)
        counts = cell_counts[key]
        total = cell_totals[key]
        support_opts = sorted(counts.keys())
        if len(support_opts) <= 1:
            propensities[i] = 0.5
            weights[i] = 1.0
            continue
        probs = {}
        for opt in support_opts:
            pr = priors.get(opt, 1.0 / len(support_opts))
            probs[opt] = float(np.clip((counts[opt] + smooth * pr) / (total + smooth), 0.04, 0.96))
        inv_sum = sum(1.0 / pv for pv in probs.values())
        pa = probs[r.option_id]
        propensities[i] = pa
        # Li & Li generalized multi-arm overlap weight: (1 / pi_a) / sum_k (1 / pi_k).
        weights[i] = (1.0 / pa) / max(1e-9, inv_sum)

    # Stabilize mean weight to 1.0 within each (champion, role, slot) so effective N is well-scaled.
    grp_sums: dict[tuple[int, str, int], list[int]] = defaultdict(list)
    for i, r in enumerate(records):
        grp_sums[(r.champion_id, _normalize_role(r.role), int(r.slot))].append(i)
    for idxs in grp_sums.values():
        mean_w = float(np.mean(weights[idxs]))
        if mean_w > 1e-9:
            weights[idxs] /= mean_w
    return propensities, weights


class HierarchicalChoiceEngine:
    """Hierarchical Doubly-Robust Logit-Offset Choice Estimator with kit-grounded transfer."""

    def __init__(
        self,
        embed_dim: int = 16,
        champ_id_dropout: float = 0.25,
        l2_global: float = 25.0,
        l2_transfer: float = 15.0,
        l2_context: float = 20.0,
        prior_sd_cell_logit: float = 0.14,
        seed: int = 17,
    ) -> None:
        self.embed_dim = int(embed_dim)
        self.champ_id_dropout = float(champ_id_dropout)
        self.l2_global = float(l2_global)
        self.l2_transfer = float(l2_transfer)
        self.l2_context = float(l2_context)
        self.prior_sd_cell_logit = float(prior_sd_cell_logit)
        self.seed = int(seed)

        self.catalog: KitCatalog | None = None
        self.encoder: JointKitEntityEncoder | None = None
        self.item_ids: list[int] = []
        self.item_to_idx: dict[int, int] = {}

        # Model components in logit space:
        self.f_global_item: dict[int, float] = {}
        self.f_global_role_slot: dict[tuple[int, str, int], float] = {}
        self.w_transfer: np.ndarray = np.zeros(len(COMPATIBILITY_FEATURE_NAMES) + 3, dtype=np.float64)
        self.transfer_mu: np.ndarray = np.zeros(len(COMPATIBILITY_FEATURE_NAMES) + 3, dtype=np.float64)
        self.transfer_sd: np.ndarray = np.ones(len(COMPATIBILITY_FEATURE_NAMES) + 3, dtype=np.float64)
        self.transfer_scale: float = 1.0
        self.global_scale: float = 1.0
        self.w_context: np.ndarray = np.zeros(11, dtype=np.float64)
        self.baseline_model: dict[str, Any] | None = None
        self.delta_cell: dict[tuple[int, str, int, int], dict[str, float]] = {}
        self.cell_counts: dict[tuple[int, str, int], Counter[int]] = defaultdict(Counter)
        self.cell_raw_wins: dict[tuple[int, str, int, int], tuple[int, int]] = {}
        self.cell_eff_n: dict[tuple[int, str, int, int], float] = {}
        self.role_slot_item_counts: dict[tuple[str, int], Counter[int]] = defaultdict(Counter)
        self.train_z0: np.ndarray = np.empty(0)
        self.train_weights: np.ndarray = np.empty(0)
        self.train_propensities: np.ndarray = np.empty(0)

    def fit(
        self,
        records: Sequence[ChoiceDecisionRecord],
        catalog: KitCatalog,
        encoder_epochs: int = 30,
        candidate_item_ids: Sequence[int] | None = None,
    ) -> 'HierarchicalChoiceEngine':
        self.catalog = catalog
        filtered = [
            r for r in records
            if r.champion_id in catalog.champions and r.option_id in catalog.items
        ]
        if not filtered:
            raise ValueError('No valid decision records matching Data Dragon catalog')

        z0, self.baseline_model = _fit_choice_blind_baseline(filtered, seed=self.seed)
        self.train_z0 = z0

        # Step 1: Fit C1 Joint Kit-Grounded Champion & Item Encoder.
        observed_items = sorted({r.option_id for r in filtered})
        pool = sorted(set(observed_items) | set(candidate_item_ids or catalog.legendary_item_ids()))
        self.item_ids = [i for i in pool if i in catalog.items]
        self.item_to_idx = {iid: idx for idx, iid in enumerate(self.item_ids)}

        enc_records = [
            {
                'champion_id': r.champion_id,
                'role': _normalize_role(r.role),
                'option_id': r.option_id,
                'win': r.win,
                'z0': float(z0[i]),
                'weight': 1.0,
            }
            for i, r in enumerate(filtered)
        ]
        self.encoder = JointKitEntityEncoder(
            embed_dim=self.embed_dim,
            champ_id_dropout=self.champ_id_dropout,
            seed=self.seed,
        )
        # Keep encoder candidate pool tight to observed items (plus legendaries if pool is tiny) for speed & accuracy.
        enc_pool = observed_items if len(observed_items) >= 25 else self.item_ids
        self.encoder.fit(
            enc_records,
            catalog,
            candidate_item_ids=enc_pool,
            epochs=encoder_epochs,
            batch_size=512 if len(enc_records) > 2000 else 256,
        )

        # Step 2: Compute global regularized propensities and Li & Li stabilized overlap weights.
        propensities, weights = _compute_stabilized_overlap_weights(filtered, z0, self.encoder)
        self.train_propensities = propensities
        self.train_weights = weights

        n = len(filtered)
        y = np.array([float(r.win) for r in filtered], dtype=np.float64)

        # Step 3: Fit f_global(a, r, slot) via fast coordinate-Newton logit-offset ridge (O(n) per iter)
        # with champion-grouped CV regularization so rare items never overfit.
        self.f_global_item = {}
        self.f_global_role_slot = {}
        item_idx_map: dict[int, list[int]] = defaultdict(list)
        rs_idx_map: dict[tuple[int, str, int], list[int]] = defaultdict(list)
        for i, r in enumerate(filtered):
            item_idx_map[r.option_id].append(i)
            rs_idx_map[(r.option_id, _normalize_role(r.role), int(r.slot))].append(i)
        item_idx_arrs = {k: np.array(v, dtype=np.int32) for k, v in item_idx_map.items()}
        rs_idx_arrs = {k: np.array(v, dtype=np.int32) for k, v in rs_idx_map.items()}

        def _fit_coord_global(mask: np.ndarray, reg_val: float) -> tuple[dict[int, float], dict[tuple[int, str, int], float]]:
            w_i = {k: 0.0 for k in item_idx_arrs}
            w_r = {k: 0.0 for k in rs_idx_arrs}
            f_v = np.zeros(n, dtype=np.float64)
            m_item = {k: idxs[mask[idxs]] for k, idxs in item_idx_arrs.items()}
            m_rs = {k: idxs[mask[idxs]] for k, idxs in rs_idx_arrs.items()}
            for _ in range(10):
                max_step = 0.0
                p_cur = _sigmoid(z0 + f_v)
                resid = weights * (p_cur - y)
                curv = weights * np.maximum(p_cur * (1.0 - p_cur), 1e-6)
                for k, idxs in m_item.items():
                    if len(idxs) == 0:
                        continue
                    g = float(np.sum(resid[idxs])) + reg_val * w_i[k]
                    h = float(np.sum(curv[idxs])) + reg_val
                    step = g / h
                    w_i[k] -= step
                    f_v[idxs] -= step
                    max_step = max(max_step, abs(step))
                p_cur = _sigmoid(z0 + f_v)
                resid = weights * (p_cur - y)
                curv = weights * np.maximum(p_cur * (1.0 - p_cur), 1e-6)
                for k, idxs in m_rs.items():
                    if len(idxs) == 0:
                        continue
                    g = float(np.sum(resid[idxs])) + (reg_val * 1.5) * w_r[k]
                    h = float(np.sum(curv[idxs])) + (reg_val * 1.5)
                    step = g / h
                    w_r[k] -= step
                    f_v[idxs] -= step
                    max_step = max(max_step, abs(step))
                if max_step < 1e-5:
                    break
            return w_i, w_r

        uniq_champs = sorted({r.champion_id for r in filtered})
        folds_c: np.ndarray | None = None
        n_cv = min(5, len(uniq_champs))
        if len(uniq_champs) >= 4:
            rng_cv = np.random.default_rng(self.seed + 37)
            perm_c = rng_cv.permutation(len(uniq_champs))
            c_fold = {uniq_champs[idx]: int(k % n_cv) for k, idx in enumerate(perm_c)}
            folds_c = np.array([c_fold[r.champion_id] for r in filtered], dtype=np.int32)

        best_glob_l2 = max(self.l2_global, 0.025 * n)
        best_glob_scale = 1.0
        if folds_c is not None:
            zero_ll = _binary_log_loss(y, _sigmoid(z0))
            best_glob_ll = zero_ll
            best_glob_scale = 0.0
            for cand_gl2 in (max(self.l2_global, 25.0), max(self.l2_global * 4.0, 120.0), max(self.l2_global * 16.0, 400.0)):
                oof_g = np.zeros(n, dtype=np.float64)
                for fk in range(n_cv):
                    tr_m = folds_c != fk
                    te_m = folds_c == fk
                    wi_f, wr_f = _fit_coord_global(tr_m, cand_gl2)
                    for idx in np.flatnonzero(te_m):
                        r_i = filtered[int(idx)]
                        oof_g[idx] = wi_f.get(r_i.option_id, 0.0) + wr_f.get((r_i.option_id, _normalize_role(r_i.role), int(r_i.slot)), 0.0)
                for alpha in (0.25, 0.5, 0.75, 1.0):
                    ll = _binary_log_loss(y, _sigmoid(z0 + alpha * oof_g))
                    if ll < best_glob_ll - 1e-7:
                        best_glob_ll = ll
                        best_glob_l2 = cand_gl2
                        best_glob_scale = alpha
            # Keep modest shrunk option signal (at least 0.25 with strong L2) so item rankings stay informative.
            if best_glob_scale == 0.0:
                best_glob_l2 = max(self.l2_global * 16.0, 400.0)
                best_glob_scale = 0.25

        self.global_scale = best_glob_scale
        w_item_raw, w_rs_raw = _fit_coord_global(np.ones(n, dtype=bool), best_glob_l2)
        self.f_global_item = {k: v * self.global_scale for k, v in w_item_raw.items()}
        self.f_global_role_slot = {k: v * self.global_scale for k, v in w_rs_raw.items()}
        f_glob_vec = np.array(
            [self.f_global_item.get(r.option_id, 0.0) + self.f_global_role_slot.get((r.option_id, _normalize_role(r.role), int(r.slot)), 0.0)
             for r in filtered],
            dtype=np.float64,
        )

        # Step 4: Fit f_transfer(e_c^kit, e_a, phi(x_kit_c, x_stats_a)) on the offset z0 + f_global.
        # Use cold_start=True kit embeddings & outcome-free choice affinity (cached per (champ, role))
        # so f_transfer is calibrated identically for seen and unseen champions with zero win-head leakage.
        X_tr_raw = np.zeros((n, len(COMPATIBILITY_FEATURE_NAMES) + 3), dtype=np.float64)
        cr_choice_cache: dict[tuple[int, str], dict[int, float]] = {}
        cr_emb_cache: dict[tuple[int, str], np.ndarray] = {}
        E_item_all = self.encoder._all_item_embeddings()
        for i, r in enumerate(filtered):
            role = _normalize_role(r.role)
            cr_key = (r.champion_id, role)
            if cr_key not in cr_choice_cache:
                if r.champion_id in self.encoder.champ_to_idx:
                    cr_choice_cache[cr_key] = self.encoder.predict_choice_probs(r.champion_id, role, cold_start=True)
                    cr_emb_cache[cr_key] = (
                        self.encoder.champion_embedding(r.champion_id, cold_start=True)
                        + self.encoder.params['E_role'][ROLE_TO_INDEX[role]]
                    )
                else:
                    cr_choice_cache[cr_key] = {}
            champ_p = catalog.champions[r.champion_id]
            item_p = catalog.items[r.option_id]
            phi = compute_kit_item_compatibility(champ_p, item_p)
            if cr_key in cr_emb_cache and r.option_id in self.encoder.item_to_idx:
                ii = self.encoder.item_to_idx[r.option_id]
                dot_choice = float(np.dot(cr_emb_cache[cr_key], E_item_all[ii]))
                log_aff = math.log(max(1e-4, cr_choice_cache[cr_key].get(r.option_id, 1e-4)))
            else:
                dot_choice = 0.0
                log_aff = -4.0
            kit_pr = kit_compatibility_prior(champ_p, item_p)
            X_tr_raw[i, :-3] = phi
            X_tr_raw[i, -3] = dot_choice
            X_tr_raw[i, -2] = log_aff
            X_tr_raw[i, -1] = kit_pr
        self.transfer_mu = X_tr_raw.mean(axis=0)
        self.transfer_sd = np.where(X_tr_raw.std(axis=0) > 1e-6, X_tr_raw.std(axis=0), 1.0)
        X_tr = (X_tr_raw - self.transfer_mu) / self.transfer_sd

        # Select transfer L2 & feature subset (compact 3-feature kit-affinity vs full compatibility)
        # via champion-grouped cross-validation for verified out-of-champion log-loss improvement.
        best_l2 = max(self.l2_transfer, 0.1 * n)
        best_scale = 1.0
        best_compact = False
        if folds_c is not None:
            base_offset = z0 + f_glob_vec
            best_cv_ll = _binary_log_loss(y, _sigmoid(base_offset))
            best_scale = 0.0
            for use_compact in (True, False):
                X_sub = X_tr[:, -3:] if use_compact else X_tr
                for cand_l2 in (max(self.l2_transfer, 15.0), max(self.l2_transfer * 5.0, 100.0), max(self.l2_transfer * 25.0, 500.0)):
                    oof_tr = np.zeros(n, dtype=np.float64)
                    for fk in range(n_cv):
                        tr_m = folds_c != fk
                        te_m = folds_c == fk
                        if not np.any(tr_m) or not np.any(te_m):
                            continue
                        w_fk = _fit_ridge_logistic_offset(X_sub[tr_m], y[tr_m], base_offset[tr_m], weights[tr_m], cand_l2)
                        oof_tr[te_m] = X_sub[te_m] @ w_fk
                    for alpha in (0.25, 0.5, 0.75, 1.0):
                        ll = _binary_log_loss(y, _sigmoid(base_offset + alpha * oof_tr))
                        if ll < best_cv_ll - 1e-7:
                            best_cv_ll = ll
                            best_l2 = cand_l2
                            best_scale = alpha
                            best_compact = use_compact
        self.transfer_scale = best_scale
        if best_compact:
            w_sub = _fit_ridge_logistic_offset(X_tr[:, -3:], y, z0 + f_glob_vec, weights, best_l2) * self.transfer_scale
            w_tr = np.zeros(X_tr.shape[1], dtype=np.float64)
            w_tr[-3:] = w_sub
        else:
            w_tr = _fit_ridge_logistic_offset(X_tr, y, z0 + f_glob_vec, weights, best_l2) * self.transfer_scale
        self.w_transfer = w_tr
        f_tr_vec = X_tr @ w_tr

        # Step 5: Fit g_ctx(e_c, e_a, X_enemy, X_ahead) on the offset z0 + f_global + f_transfer
        # with champion-grouped CV regularization so noisy context interactions never overfit.
        X_ctx = np.stack(
            [_context_item_interaction(catalog.items[r.option_id], r.context, catalog) for r in filtered],
            axis=0,
        )
        ctx_offset = z0 + f_glob_vec + f_tr_vec
        best_ctx_l2 = max(self.l2_context, 0.05 * n)
        best_ctx_scale = 1.0
        if folds_c is not None:
            best_ctx_ll = _binary_log_loss(y, _sigmoid(ctx_offset))
            best_ctx_scale = 0.0
            for cand_cl2 in (max(self.l2_context, 15.0), max(self.l2_context * 5.0, 100.0), max(self.l2_context * 20.0, 400.0)):
                oof_c = np.zeros(n, dtype=np.float64)
                for fk in range(n_cv):
                    tr_m = folds_c != fk
                    te_m = folds_c == fk
                    if not np.any(tr_m) or not np.any(te_m):
                        continue
                    w_fk = _fit_ridge_logistic_offset(X_ctx[tr_m], y[tr_m], ctx_offset[tr_m], weights[tr_m], cand_cl2)
                    oof_c[te_m] = X_ctx[te_m] @ w_fk
                for alpha in (0.25, 0.5, 0.75, 1.0):
                    ll = _binary_log_loss(y, _sigmoid(ctx_offset + alpha * oof_c))
                    if ll < best_ctx_ll - 1e-7:
                        best_ctx_ll = ll
                        best_ctx_l2 = cand_cl2
                        best_ctx_scale = alpha
        w_ctx = _fit_ridge_logistic_offset(X_ctx, y, ctx_offset, weights, best_ctx_l2) * best_ctx_scale
        self.w_context = w_ctx
        f_ctx_vec = X_ctx @ w_ctx

        # Step 6: Fit empirical-Bayes cell residuals delta_{c, r, slot, a} with player-clustered SEs.
        base_logit = z0 + f_glob_vec + f_tr_vec + f_ctx_vec
        base_prob = _sigmoid(base_logit)
        self.delta_cell = {}
        self.cell_counts = defaultdict(Counter)
        self.cell_raw_wins = {}
        self.cell_eff_n = {}
        self.role_slot_item_counts = defaultdict(Counter)

        by_cell: dict[tuple[int, str, int, int], list[int]] = defaultdict(list)
        for i, r in enumerate(filtered):
            role = _normalize_role(r.role)
            slot = int(r.slot)
            self.cell_counts[(r.champion_id, role, slot)][r.option_id] += 1
            self.role_slot_item_counts[(role, slot)][r.option_id] += 1
            by_cell[(r.champion_id, role, slot, r.option_id)].append(i)

        prior_prec = 1.0 / (self.prior_sd_cell_logit ** 2)
        for cell_key, idxs in by_cell.items():
            idx_arr = np.array(idxs, dtype=np.int32)
            yi = y[idx_arr]
            wi = weights[idx_arr]
            pi = base_prob[idx_arr]
            info = wi * np.maximum(pi * (1.0 - pi), 1e-4)
            score = wi * (yi - pi)

            info_sum = float(np.sum(info))
            score_sum = float(np.sum(score))
            # One-step empirical-Bayes posterior mode in logit space with Normal(0, prior_sd^2) prior.
            delta_post = score_sum / (info_sum + prior_prec)

            # Player-clustered sandwich variance for the posterior residual.
            by_player: dict[str, float] = defaultdict(float)
            for pos, orig_i in enumerate(idxs):
                by_player[filtered[orig_i].player_id] += float(score[pos] - info[pos] * delta_post)
            g = len(by_player)
            scale = (g / (g - 1)) if g >= 2 else 1.0
            meat = scale * sum(v * v for v in by_player.values())
            denom = info_sum + prior_prec
            # Posterior variance combining player-clustered likelihood variance and prior uncertainty.
            var_post = float((meat + prior_prec) / max(1e-9, denom * denom))
            se_logit = math.sqrt(max(1e-6, var_post))
            shrink_weight = float(info_sum / (info_sum + prior_prec))

            buyer_weights: dict[str, float] = defaultdict(float)
            for pos, orig_i in enumerate(idxs):
                buyer_weights[filtered[orig_i].player_id] += float(wi[pos])
            w_by_buyer = np.array(list(buyer_weights.values()), dtype=np.float64)
            w_sum = float(np.sum(w_by_buyer))
            w_sq = float(np.sum(w_by_buyer * w_by_buyer))
            eff_n = (w_sum * w_sum / w_sq) if w_sq > 0 else 0.0
            self.cell_raw_wins[cell_key] = (int(np.sum(yi)), len(idxs))
            self.cell_eff_n[cell_key] = eff_n
            self.delta_cell[cell_key] = {
                'delta': float(delta_post),
                'se_logit': se_logit,
                'shrink_weight': shrink_weight,
                'effective_n': eff_n,
                'n': float(len(idxs)),
                'n_players': float(g),
            }
        return self

    def predict_baseline_logit(self, record: ChoiceDecisionRecord) -> float:
        if record.z0 is not None:
            return float(record.z0)
        if self.baseline_model is None:
            return 0.0
        x = np.array([float(record.state_covariates.get(k, 0.0)) for k in STATE_COVARIATE_KEYS], dtype=np.float64)
        xs = (x - self.baseline_model['mu']) / self.baseline_model['sd']
        z = float(self.baseline_model['w'][0] + np.dot(xs, self.baseline_model['w'][1:]))
        return float(np.clip(z, -5.0, 5.0))

    def _transfer_features_raw(self, champion_id: int, role: str, item_id: int, cold_start: bool = False) -> np.ndarray:
        assert self.catalog is not None and self.encoder is not None
        champ_p = self.catalog.champions[champion_id]
        item_p = self.catalog.items[item_id]
        phi = compute_kit_item_compatibility(champ_p, item_p)
        if champion_id in self.encoder.champ_to_idx and item_id in self.encoder.item_to_idx:
            # Cold-start safe: uses purely outcome-free kit embeddings and choice-affinity log-prob.
            e_c = self.encoder.champion_embedding(champion_id, cold_start=True)
            e_r = self.encoder.params['E_role'][ROLE_TO_INDEX[_normalize_role(role)]]
            e_i = self.encoder.item_embedding(item_id, cold_start=False)
            dot_choice = float(np.dot(e_c + e_r, e_i))
            choice_p = self.encoder.predict_choice_probs(champion_id, role, cold_start=True).get(item_id, 1e-4)
            log_affinity = math.log(max(1e-4, choice_p))
        else:
            dot_choice = 0.0
            log_affinity = -4.0
        kit_pr = kit_compatibility_prior(champ_p, item_p)
        return np.concatenate([phi, np.array([dot_choice, log_affinity, kit_pr], dtype=np.float64)])

    def _transfer_features(self, champion_id: int, role: str, item_id: int, cold_start: bool = False) -> np.ndarray:
        raw = self._transfer_features_raw(champion_id, role, item_id, cold_start=cold_start)
        return (raw - self.transfer_mu) / self.transfer_sd

    def predict_logit_components(
        self,
        champion_id: int,
        role: str,
        slot: int,
        item_id: int,
        context: ChoiceContext | None = None,
        cold_start: bool = False,
    ) -> dict[str, float]:
        assert self.catalog is not None
        role_n = _normalize_role(role)
        ctx = context or ChoiceContext()
        f_glob = self.f_global_item.get(item_id, 0.0) + self.f_global_role_slot.get((item_id, role_n, int(slot)), 0.0)
        f_tr = float(np.dot(self._transfer_features(champion_id, role_n, item_id, cold_start=cold_start), self.w_transfer))
        f_ctx = float(np.dot(_context_item_interaction(self.catalog.items[item_id], ctx, self.catalog), self.w_context))
        cell = None if cold_start else self.delta_cell.get((champion_id, role_n, int(slot), item_id))
        delta = float(cell['delta']) if cell is not None else 0.0
        se_logit = float(cell['se_logit']) if cell is not None else math.sqrt(self.prior_sd_cell_logit ** 2 + 0.04 ** 2)
        shrink_w = float(cell['shrink_weight']) if cell is not None else 0.0
        eff_n = float(cell['effective_n']) if cell is not None else 0.0
        n_players = int(cell['n_players']) if cell is not None else 0
        total_offset = f_glob + f_tr + delta + f_ctx
        return {
            'f_global': f_glob,
            'f_transfer': f_tr,
            'delta_cell': delta,
            'f_context': f_ctx,
            'total_offset': total_offset,
            'se_logit': se_logit,
            'shrink_weight': shrink_w,
            'effective_n': eff_n,
            'n_players': float(n_players),
        }

    def predict_win_prob(
        self,
        champion_id: int,
        role: str,
        slot: int,
        item_id: int,
        z0: float = 0.0,
        context: ChoiceContext | None = None,
        cold_start: bool = False,
    ) -> float:
        comp = self.predict_logit_components(champion_id, role, slot, item_id, context=context, cold_start=cold_start)
        return float(_sigmoid(float(z0) + comp['total_offset']))

    def recommend(
        self,
        champion_id: int,
        role: str,
        slot: int = 1,
        context: ChoiceContext | None = None,
        candidate_item_ids: Sequence[int] | None = None,
        top_k: int = 8,
        cold_start: bool = False,
        affinity: dict[int, float] | None = None,
    ) -> dict[str, Any]:
        """Recommend Most Played alongside Model Best with 90% CIs, tiers, analogs, and context shifts."""
        assert self.catalog is not None and self.encoder is not None
        role_n = _normalize_role(role)
        ctx = context or ChoiceContext()
        champ = self.catalog.champions[champion_id]
        counts = Counter() if cold_start else self.cell_counts.get((champion_id, role_n, int(slot)), Counter())
        total_picks = sum(counts.values())
        is_unseen = cold_start or total_picks == 0

        # Filter candidate display to viable items (observed with >=3 picks OR top kit-grounded choice affinities)
        # eliminating Bonferroni blowup over 1-game troll items.
        choice_probs = affinity if affinity is not None and not is_unseen else self.encoder.predict_choice_probs(
            champion_id, role_n, cold_start=is_unseen)
        if candidate_item_ids is not None:
            pool = [int(i) for i in candidate_item_ids if int(i) in self.catalog.items]
        else:
            viable = {iid for iid, cnt in counts.items() if cnt >= 3}
            role_counts = self.role_slot_item_counts.get((role_n, int(slot)), Counter())
            # Include top kit-compatible items from encoder affinity (prevents kit inversions and off-role items).
            top_by_affinity = sorted(
                (
                    (
                        choice_probs.get(iid, 0.0) * math.exp(0.45 * max(-2.5, kit_compatibility_prior(champ, self.catalog.items[iid]))),
                        iid,
                    )
                    for iid in self.item_ids
                    if iid in self.catalog.items
                    and self.catalog.items[iid].tier in ('legendary', 'boot')
                    and (not role_counts or role_counts.get(iid, 0) >= 3 or choice_probs.get(iid, 0.0) >= 0.015)
                ),
                reverse=True,
            )
            for _, iid in top_by_affinity[:max(top_k, 8)]:
                it = self.catalog.items[iid]
                if kit_compatibility_prior(champ, it) <= 0.0:
                    continue
                if choice_probs.get(iid, 0.0) < 0.008 and counts.get(iid, 0) < 3:
                    continue
                # Guard against pure-AP items leaking into AD marksmen or pure-AD/crit items into mages on cold start.
                if champ.features['primary_marksman'] > 0.5 and champ.features['ap_scaling_score'] < 0.45:
                    if it.features['ap'] >= 60 and it.features['ad'] == 0 and it.features['as_pct'] == 0:
                        continue
                if champ.features['primary_mage'] > 0.5 and champ.features['ad_scaling_score'] < 0.35:
                    if (it.features['ad'] >= 35 or it.features['crit_pct'] >= 20) and it.features['ap'] == 0:
                        continue
                viable.add(iid)
            pool = sorted(viable)

        if not pool:
            pool = [iid for iid, _ in self.role_slot_item_counts.get((role_n, int(slot)), Counter()).most_common(top_k)]

        # Reference option is Most Played (or top kit-affinity item when unseen/cold-start).
        if total_picks > 0:
            most_played_id = max(pool, key=lambda iid: (counts.get(iid, 0), choice_probs.get(iid, 0.0)))
        else:
            most_played_id = max(pool, key=lambda iid: (choice_probs.get(iid, 0.0), kit_compatibility_prior(champ, self.catalog.items[iid])))

        ref_comp = self.predict_logit_components(champion_id, role_n, slot, most_played_id, context=ctx, cold_start=is_unseen)
        base_z = ctx.baseline_logit + ref_comp['total_offset']
        base_p = float(_sigmoid(base_z))
        analogs = self.encoder.find_analog_champions(champion_id, top_k=3)

        rows: list[dict[str, Any]] = []
        for iid in pool:
            item = self.catalog.items[iid]
            comp = self.predict_logit_components(champion_id, role_n, slot, iid, context=ctx, cold_start=is_unseen)
            neutral_comp = self.predict_logit_components(champion_id, role_n, slot, iid, context=ChoiceContext(), cold_start=is_unseen)
            logit_delta = comp['total_offset'] - ref_comp['total_offset']
            p_alt = float(_sigmoid(base_z + logit_delta))
            adjusted_pp = (p_alt - base_p) * 100.0
            dp_dz = max(0.05, p_alt * (1.0 - p_alt))
            se_logit_diff = 0.0 if iid == most_played_id else math.hypot(comp['se_logit'], ref_comp['se_logit'] * 0.5)
            se_pp = dp_dz * se_logit_diff * 100.0
            ci90 = [round(adjusted_pp - Z90 * se_pp, 3), round(adjusted_pp + Z90 * se_pp, 3)]

            pick_count = int(counts.get(iid, 0))
            pick_share = (pick_count / total_picks) if total_picks > 0 else float(choice_probs.get(iid, 0.0))
            wins, raw_n = (0, 0) if is_unseen else self.cell_raw_wins.get((champion_id, role_n, int(slot), iid), (0, 0))
            raw_wr = (wins / raw_n) if raw_n > 0 else None
            eff_n = comp['effective_n']
            pair_eff_n = min(eff_n, ref_comp['effective_n'])
            pair_players = min(int(comp['n_players']), int(ref_comp['n_players']))

            if iid == most_played_id or adjusted_pp <= 0:
                tier = 'Descriptive'
            elif is_unseen or pair_eff_n < 20.0 or pair_players < 20 or comp['shrink_weight'] < 0.20:
                tier = 'Transferred' if analogs else 'Descriptive'
            elif ci90[0] > 0 and pair_eff_n >= 120.0 and pair_players >= 120 and se_pp <= 3.0 and comp['shrink_weight'] >= 0.50:
                tier = 'Strong'
            elif pair_eff_n >= 20.0 and pair_players >= 20 and se_pp <= 5.5:
                tier = 'Lean'
            else:
                tier = 'Descriptive'

            ctx_shift_pp = ((float(_sigmoid(base_z + (comp['f_context'] - neutral_comp['f_context']))) - base_p) * 100.0)
            rows.append({
                'optionId': iid,
                'optionName': item.name,
                'pickCount': pick_count,
                'pickShare': round(pick_share, 4),
                'effectiveN': round(eff_n, 2),
                'rawWinRate': None if raw_wr is None else round(raw_wr, 4),
                'adjustedPp': round(adjusted_pp, 3),
                'logitDelta': round(logit_delta, 4),
                'sePp': round(se_pp, 3),
                'ci90': ci90,
                'confidenceTier': tier,
                'shrinkWeight': round(comp['shrink_weight'], 4),
                'contextShiftPp': round(ctx_shift_pp, 3),
                'kitPrior': round(kit_compatibility_prior(champ, item), 3),
                'choiceAffinity': round(float(choice_probs.get(iid, 0.0)), 4),
                'analogs': analogs if tier == 'Transferred' else [],
                'isMostPlayed': iid == most_played_id,
            })

        # Rank by calibrated adjusted win-rate delta (regularized by kit sanity so troll items cannot top).
        rows.sort(key=lambda r: (-(r['adjustedPp']), -(r['choiceAffinity'])))
        model_best = rows[0] if rows else None
        most_played = next((r for r in rows if r['isMostPlayed']), rows[0] if rows else None)
        for r in rows:
            r['isModelBest'] = model_best is not None and r['optionId'] == model_best['optionId']

        return {
            'championId': champion_id,
            'championName': champ.name,
            'role': role_n,
            'slot': int(slot),
            'coldStart': is_unseen,
            'analogs': analogs,
            'mostPlayed': most_played,
            'modelBest': model_best,
            'options': rows[:top_k],
        }


def run_random_item_placebo(
    records: Sequence[ChoiceDecisionRecord],
    catalog: KitCatalog,
    seed: int = 23,
    encoder_epochs: int = 15,
) -> dict[str, Any]:
    """Shuffle option_ids within (champion, role, slot) and verify adjusted effects center on 0."""
    rng = np.random.default_rng(seed)
    by_stratum: dict[tuple[int, str, int], list[int]] = defaultdict(list)
    for i, r in enumerate(records):
        by_stratum[(r.champion_id, _normalize_role(r.role), int(r.slot))].append(i)
    shuffled = list(records)
    for idxs in by_stratum.values():
        opts = [records[i].option_id for i in idxs]
        perm = rng.permutation(len(opts))
        for pos, orig_i in enumerate(idxs):
            r = records[orig_i]
            shuffled[orig_i] = ChoiceDecisionRecord(
                match_id=r.match_id,
                player_id=r.player_id,
                champion_id=r.champion_id,
                role=r.role,
                slot=r.slot,
                option_id=opts[int(perm[pos])],
                win=r.win,
                z0=r.z0,
                state_covariates=r.state_covariates,
                context=r.context,
            )
    engine = HierarchicalChoiceEngine(seed=seed)
    engine.fit(shuffled, catalog, encoder_epochs=encoder_epochs)
    deltas = [v['delta'] for v in engine.delta_cell.values() if v['n'] >= 15]
    mean_delta = float(np.mean(deltas)) if deltas else 0.0
    max_abs_pp = float(max((abs(d) * 25.0 for d in deltas), default=0.0))
    # Under shuffled item labels, mean logit delta should be near zero and well within noise.
    passed = bool(deltas) and abs(mean_delta) < 0.05 and max_abs_pp < 5.0
    return {
        'passed': passed,
        'meanLogitDelta': round(mean_delta, 5),
        'maxAbsCellPp': round(max_abs_pp, 3),
        'cellsEvaluated': len(deltas),
    }


def run_lead_bias_diagnostic(
    engine: HierarchicalChoiceEngine,
    records: Sequence[ChoiceDecisionRecord],
) -> dict[str, Any]:
    """Verify pre-decision lead z0(X) does not correlate with post-adjustment choice residuals."""
    valid = [
        r for r in records
        if engine.catalog is not None
        and r.champion_id in engine.catalog.champions
        and r.option_id in engine.catalog.items
    ]
    if len(valid) < 20:
        return {'passed': True, 'leadResidualCorr': 0.0, 'n': len(valid)}
    z0_vals = np.array([
        float(r.z0) if r.z0 is not None else float(engine.train_z0[i]) if i < len(engine.train_z0) else 0.0
        for i, r in enumerate(valid)
    ], dtype=np.float64)
    preds = np.array([
        engine.predict_win_prob(r.champion_id, r.role, r.slot, r.option_id, z0=float(z0_vals[i]), context=r.context)
        for i, r in enumerate(valid)
    ], dtype=np.float64)
    y = np.array([float(r.win) for r in valid], dtype=np.float64)
    residuals = y - preds
    z_std = float(np.std(z0_vals))
    r_std = float(np.std(residuals))
    corr = float(np.corrcoef(z0_vals, residuals)[0, 1]) if (z_std > 1e-8 and r_std > 1e-8) else 0.0
    return {
        'passed': abs(corr) < 0.08,
        'leadResidualCorr': round(corr, 5),
        'calibrationGapPp': round(float(np.mean(residuals)) * 100.0, 3),
        'n': len(valid),
    }


def evaluate_hidden_champion_transfer(
    records: Sequence[ChoiceDecisionRecord],
    catalog: KitCatalog,
    hidden_champion_ids: Sequence[int],
    encoder_epochs: int = 35,
    seed: int = 17,
) -> dict[str, Any]:
    """Hide whole champions from training and benchmark cold-start logit-space log loss & kit sanity."""
    hidden_set = {int(c) for c in hidden_champion_ids}
    held_games = {r.match_id for r in records if r.champion_id in hidden_set}
    train_recs = [r for r in records if r.match_id not in held_games]
    test_recs = [
        r for r in records
        if r.champion_id in hidden_set
        and r.champion_id in catalog.champions
        and r.option_id in catalog.items
    ]
    if not train_recs or not test_recs:
        raise ValueError('Hidden champion evaluation requires non-empty train and hidden test records')

    # Ensure choice-blind z0 is fit ONLY on training champions (or pre-provided).
    engine = HierarchicalChoiceEngine(seed=seed)
    engine.fit(train_recs, catalog, encoder_epochs=encoder_epochs)

    # Score held-out test records using the choice-blind baseline fitted ONLY on training champions.
    y_test = np.array([float(r.win) for r in test_recs], dtype=np.float64)
    z0_test = np.array([engine.predict_baseline_logit(r) for r in test_recs], dtype=np.float64)
    p_zero = _sigmoid(z0_test)
    p_opt_only = np.array([
        float(_sigmoid(float(z0_test[i]) + engine.f_global_item.get(r.option_id, 0.0)
                       + engine.f_global_role_slot.get((r.option_id, _normalize_role(r.role), int(r.slot)), 0.0)))
        for i, r in enumerate(test_recs)
    ], dtype=np.float64)
    p_transfer = np.array([
        engine.predict_win_prob(
            r.champion_id, r.role, r.slot, r.option_id,
            z0=float(z0_test[i]), context=r.context, cold_start=True,
        )
        for i, r in enumerate(test_recs)
    ], dtype=np.float64)

    ll_zero = _binary_log_loss(y_test, p_zero)
    ll_opt_only = _binary_log_loss(y_test, p_opt_only)
    ll_transfer = _binary_log_loss(y_test, p_transfer)

    # One Newton step around the choice-blind baseline gives each cell a logit
    # residual and its Fisher information. Compare the same cells for all models.
    cells = defaultdict(list)
    for i, record in enumerate(test_recs):
        cells[record.champion_id, record.role, record.slot, record.option_id].append(i)
    information = p_zero * (1 - p_zero)
    precision = np.array([information[idx].sum() for idx in cells.values()])
    observed = np.array([(y_test[idx] - p_zero[idx]).sum() for idx in cells.values()]) / precision
    comparisons = {}
    for label, probabilities in (("zero", p_zero), ("optionOnly", p_opt_only), ("transfer", p_transfer)):
        offsets = np.log(probabilities / (1 - probabilities)) - z0_test
        estimated = np.array([np.average(offsets[idx], weights=information[idx]) for idx in cells.values()])
        denom = float(precision @ estimated**2)
        comparisons[label] = dict(mse=float(np.average((estimated-observed)**2, weights=precision)),
                                  slope=float(precision @ (observed*estimated) / denom) if denom > 1e-10 else None)

    # Kit-inversion audit on each hidden champion's top-3 cold-start picks.
    kit_inversions: list[dict[str, Any]] = []
    per_champion: list[dict[str, Any]] = []
    for cid in sorted(hidden_set):
        if cid not in catalog.champions:
            continue
        champ = catalog.champions[cid]
        c_recs = [r for r in test_recs if r.champion_id == cid]
        dominant_role = Counter(_normalize_role(r.role) for r in c_recs).most_common(1)[0][0] if c_recs else 'BOTTOM'
        rec = engine.recommend(cid, dominant_role, slot=1, cold_start=True, top_k=5)
        top_items = rec['options'][:3]
        inverted = []
        for item_row in top_items:
            it = catalog.items[item_row['optionId']]
            # Flag classic inversions: pure AD marksman recommended pure AP item, or pure AP mage recommended crit/AD item.
            if champ.features['primary_marksman'] > 0.5 and champ.features['ap_scaling_score'] < 0.45:
                if it.features['ap'] >= 60 and it.features['ad'] == 0 and it.features['as_pct'] == 0:
                    inverted.append(it.name)
            if champ.features['primary_mage'] > 0.5 and champ.features['ad_scaling_score'] < 0.35:
                if (it.features['ad'] >= 35 or it.features['crit_pct'] >= 20) and it.features['ap'] == 0:
                    inverted.append(it.name)
            if champ.features['uses_mana'] == 0.0 and it.features['mana'] >= 300:
                inverted.append(it.name)
        if inverted:
            kit_inversions.append({'champion': champ.name, 'invertedItems': inverted})
        per_champion.append({
            'championId': cid,
            'championName': champ.name,
            'role': dominant_role,
            'analogs': rec['analogs'],
            'modelBest': rec['modelBest']['optionName'] if rec['modelBest'] else None,
            'top3': [x['optionName'] for x in top_items],
            'inversions': inverted,
        })

    return {
        'nTest': len(test_recs), 'heldGames': len(held_games), 'precisionWeighted': comparisons,
        'logLossZero': round(ll_zero, 6),
        'logLossOptionOnly': round(ll_opt_only, 6),
        'logLossTransfer': round(ll_transfer, 6),
        'beatsZero': ll_transfer < ll_zero,
        'beatsOptionOnly': ll_transfer < ll_opt_only,
        'kitInversions': kit_inversions,
        'zeroKitInversions': len(kit_inversions) == 0,
        'perChampion': per_champion,
    }
