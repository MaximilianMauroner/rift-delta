"""Patch-specific entity vectors and empirical Bayes logit-offset transfer."""

from dataclasses import dataclass
from functools import lru_cache
from itertools import pairwise

import numpy as np
from scipy.optimize import nnls
from scipy.special import expit

from .estimator import logistic
from .extract import composition


def _champion_archetype(profile) -> np.ndarray:
    """Six orthogonal, domain-grounded archetype axes for cross-champion pooling."""
    f = profile.features
    return np.array(
        [
            f.get("physical_damage_share", 0.0)
            + 0.5 * f.get("primary_marksman", 0.0)
            + 0.5 * f.get("as_crit_scaling_score", 0.0)
            - f.get("magic_damage_share", 0.0),
            f.get("magic_damage_share", 0.0)
            + 0.5 * f.get("primary_mage", 0.0)
            + 0.5 * f.get("ap_scaling_score", 0.0)
            - f.get("physical_damage_share", 0.0),
            f.get("primary_tank", 0.0)
            + 0.5 * f.get("tag_tank", 0.0)
            + 0.5 * f.get("armor_mr_scaling_score", 0.0)
            + 0.5 * f.get("hp_scaling_score", 0.0),
            f.get("primary_fighter", 0.0)
            + f.get("primary_assassin", 0.0)
            + 0.5 * f.get("is_melee", 0.0)
            - 0.5 * f.get("is_ranged", 0.0),
            f.get("primary_support", 0.0)
            + 0.5 * f.get("ally_heal_score", 0.0)
            + 0.5 * f.get("ally_shield_score", 0.0)
            + 0.5 * f.get("ally_buff_score", 0.0),
            f.get("is_ranged", 0.0)
            - f.get("is_melee", 0.0)
            + 0.5 * f.get("has_cc", 0.0)
            + 0.5 * f.get("has_mobility", 0.0),
        ],
        dtype=float,
    )


def _item_profile(profile) -> np.ndarray:
    """Six orthogonal stat-budget axes aligned with champion archetypes and enemy damage profiles."""
    f = profile.features
    armor = float(f.get("armor", 0.0))
    mr = float(f.get("mr", 0.0))
    return np.array(
        [
            f.get("share_ad", 0.0)
            + f.get("share_crit", 0.0)
            + f.get("share_as", 0.0)
            + f.get("share_leth_armpen", 0.0),
            f.get("share_ap", 0.0)
            + f.get("share_mpen", 0.0)
            + 0.5 * f.get("share_mana_mregen", 0.0),
            armor / 50.0 + (0.5 * f.get("share_resist", 0.0) if armor >= mr and armor > 0 else 0.0),
            mr / 50.0 + f.get("tenacity_pct", 0.0) / 30.0,
            f.get("share_hp", 0.0) + f.get("share_vamp", 0.0) + 0.5 * f.get("share_ah", 0.0),
            f.get("share_hsp", 0.0)
            + f.get("share_ms", 0.0)
            + 0.5 * f.get("share_mana_mregen", 0.0),
        ],
        dtype=float,
    )


class Entities:
    def __init__(self, kits, embeddings=None):
        self.kits = kits
        frozen = {}
        if embeddings:
            with np.load(embeddings, allow_pickle=False) as data:
                for kind in ("champions", "items"):
                    for patch, table in zip(data["patches"], data[kind], strict=True):
                        frozen[patch, kind[:-1]] = dict(
                            zip(data[kind + "_ids"], table, strict=True)
                        )
        self.vectors = {}
        for patch, kit in kits.items():
            for kind, catalog, extractor in (
                ("champion", kit.champions, _champion_archetype),
                ("item", kit.items, _item_profile),
            ):
                ids = list(catalog)
                raw = np.stack([extractor(catalog[i]) for i in ids])
                sd = raw.std(axis=0)
                reduced = (raw - raw.mean(axis=0)) / np.where(sd > 1e-8, sd, 1.0)
                if embeddings:
                    table = frozen.get((patch, kind))
                    if table is not None:
                        empty = np.zeros_like(next(iter(table.values())))
                        emb = np.stack([table.get(i, empty) for i in ids])
                        projection = np.random.default_rng(42).normal(size=(emb.shape[1], 6))
                        reduced = reduced + 0.25 * (emb @ projection / np.sqrt(max(1, emb.shape[1])))
                self.vectors[patch, kind] = dict(zip(ids, reduced))

    def champion(self, patch, champion):
        return self.vectors[patch, "champion"][champion]

    def action(self, patch, kind, action):
        if kind in ("spells", "runes"):
            return sum(token(i, v) for i, v in enumerate(action)) / np.sqrt(len(action))
        if not action:
            return np.zeros(6)
        return np.mean([self.vectors[patch, "item"][i] for i in action], axis=0)

    def context(self, row):
        kits = self.kits[row.patch]
        return (
            *row.enemy,
            *row.ally,
            *composition(kits, [row.ahead]),
            *composition(kits, [row.opponent]),
            *fed_state(kits, row.ahead, row.ahead_gold, row.ahead == row.opponent),
        )


COMPOSITION_WIDTH = 12
FED_WIDTH = 3
CONTEXT_WIDTH = COMPOSITION_WIDTH + FED_WIDTH


def fed_state(kits, ahead, gold, lane):
    """How fed the leading enemy is, whether it is the lane opponent, and
    whether its lead is magic or physical damage. Gold is in thousands."""
    if not ahead or not gold:
        return 0.0, 0.0, 0.0
    magic, physical, _ = composition(kits, [ahead])
    lead = max(float(gold), 0.0) / 1000
    return lead, lead * bool(lane), lead * (magic - physical)


def champion_class(kit, champion):
    """Pure marksmen and mages, the classes checked for kit inversions."""
    profile = kit.champions.get(champion)
    if profile is None or profile.features.get("is_hybrid_scaler", 0):
        return ""
    f = profile.features
    if f.get("primary_marksman") and f.get("physical_damage_share", 0) > f.get("magic_damage_share", 0):
        return "marksman"
    if f.get("primary_mage") and f.get("magic_damage_share", 0) > f.get("physical_damage_share", 0):
        return "mage"
    return ""


def item_alignment(kit, action):
    """'ap' or 'ad' when at least half of the option's stat budget is one side."""
    ap = ad = 0.0
    for item in action or ():
        profile = kit.items.get(item)
        if profile is None:
            continue
        f = profile.features
        ap += f.get("share_ap", 0) + f.get("share_mpen", 0)
        ad += sum(f.get(k, 0) for k in ("share_ad", "share_crit", "share_as", "share_leth_armpen"))
    n = max(1, len(action or ()))
    if ap / n >= 0.5 and ap > ad:
        return "ap"
    if ad / n >= 0.5 and ad > ap:
        return "ad"
    return ""


INVERTED = {"marksman": "ap", "mage": "ad"}
ALIGNED = {"marksman": "ad", "mage": "ap"}


@lru_cache(maxsize=1024)
def token(position, value):
    return np.random.default_rng([position, value]).normal(size=6)


def features(champions, actions, context=None):
    """The first two blocks are the only predictors in hidden-champion tests."""
    blocks = [
        actions,
        (champions[:, :, None] * actions[:, None, :]).reshape(len(actions), -1),
    ]
    if context is not None:
        blocks.append(
            (context[:, :, None] * actions[:, None, :]).reshape(len(actions), -1)
        )
    return np.column_stack(blocks)


def decision_controls(rows):
    """Nuisance main effects cancel when contrasting actions at the same opportunity."""
    return np.array(
        [
            [
                r.z0,
                r.ts / 60000,
                r.available_gold,
                r.inventory_gold,
                r.lead,
                r.component_gold,
                r.kills,
                r.plates,
                r.monsters,
                r.skill,
            ]
            for r in rows
        ],
        dtype=float,
    )


@dataclass
class TransferFit:
    weights: np.ndarray
    tau: float
    z: np.ndarray
    hessian: np.ndarray
    errors: np.ndarray
    selected: np.ndarray
    intercept: float
    nuisance_mean: np.ndarray
    nuisance_sd: np.ndarray
    nuisance_beta: np.ndarray
    block_tau: np.ndarray

    def nuisance(self, controls):
        if controls is None or not len(self.nuisance_beta):
            return 0.0
        return ((controls - self.nuisance_mean) / self.nuisance_sd) @ self.nuisance_beta

    def predict(self, x, z0, controls=None):
        """Held-out logit: offset, intercept, nuisance and shrunken action terms."""
        return z0 + self.intercept + self.nuisance(controls) + x @ self.weights

    def tuple(self):
        return (
            self.weights,
            self.tau,
            self.z,
            self.hessian,
            self.errors,
            self.selected,
            self.intercept,
        )


def fit_transfer(x, win, z0, cells, controls=None, weight=None, splits=(6, 42)):
    """Estimate block and cell variances by matching off-diagonal residual products.

    For disjoint rows i,j the working covariance of offset residuals is
    p'i p'j sum_b tau_b^2 K_b[i,j]. Form the normal equations by traces
    so no n by n kernel or dense identity design is needed. Case weights w
    enter each pair product as w_i w_j and the final penalized fit as weights.
    """
    from scipy.sparse import csr_matrix, diags

    win = np.asarray(win, float)
    w = np.ones(len(x)) if weight is None else np.asarray(weight, float)
    baseline = z0
    nuisance = np.empty((len(x), 0))
    n_mean = n_sd = np.empty(0)
    if controls is not None:
        n_mean, n_sd = controls.mean(0), np.maximum(controls.std(0), 1e-8)
        nuisance = (controls - n_mean) / n_sd
        design = np.column_stack((np.ones(len(x)), nuisance))
        baseline = z0 + design @ logistic(design, win, z0, weight=w)[0]
    p = expit(baseline)
    residual = win - p
    slope = p * (1 - p)
    _, ids = np.unique(cells, return_inverse=True)
    identity = csr_matrix((slope, (np.arange(len(ids)), ids)))
    edges = [0, *(e for e in splits if e < x.shape[1]), x.shape[1]]
    blocks = [slope[:, None] * x[:, a:b] for a, b in pairwise(edges) if b > a]
    diagonal = [np.sum(b * b, axis=1) for b in blocks] + [slope**2]
    blocks.append(identity)
    scaled = [b * w[:, None] for b in blocks[:-1]] + [diags(w) @ identity]
    wr = w * residual
    gram = np.empty((len(blocks), len(blocks)))
    rhs = np.empty(len(blocks))
    for i, b in enumerate(blocks):
        rhs[i] = np.sum(np.asarray(b.T @ wr) ** 2) - (w * w * diagonal[i]) @ (residual**2)
        for j, c in enumerate(scaled[: i + 1]):
            cross = b.T @ c
            if i == j == len(blocks) - 1:
                cross = cross.data
            gram[i, j] = gram[j, i] = np.sum(np.asarray(cross) ** 2) - (
                w * diagonal[i]
            ) @ (w * diagonal[j])
    # Solve the constrained quadratic in the identifiable eigenspace.
    values, vectors = np.linalg.eigh(gram)
    # Relative cutoff: the Gram scale grows with rows, so an absolute floor keeps noise at large N.
    keep = values > values.max() * 1e-10 if len(values) and values.max() > 0 else values > 1e-10
    root = np.sqrt(values[keep])
    tau = (
        nnls(root[:, None] * vectors[:, keep].T, (vectors[:, keep].T @ rhs) / root)[0]
        if keep.any()
        else np.zeros(len(blocks))
    )
    variances = np.repeat(tau[:-1], [b.shape[1] for b in blocks[:-1]])
    selected = variances > 0
    z = np.column_stack((np.ones(len(x)), x[:, selected], nuisance))
    penalty = np.r_[0.0, 1 / variances[selected], np.ones(nuisance.shape[1])]
    beta, hessian, errors = logistic(z, win, z0, penalty, weight=w)
    weights = np.zeros(x.shape[1])
    k = selected.sum()
    weights[selected] = beta[1 : 1 + k]
    return TransferFit(
        weights,
        float(tau[-1]),
        z,
        hessian,
        errors,
        selected,
        float(beta[0]),
        n_mean,
        n_sd,
        beta[1 + k :],
        tau[:-1],
    )


def nuisance_design(rows, champions, context, controls=True):
    """Main effects that the action blocks must not absorb: decision-time
    controls, the champion kit vector and the context. Action vectors are not
    centered, so without these terms champion x action and context x action
    would also carry champion and composition strength."""
    blocks = [decision_controls(rows)] if controls else []
    blocks += [np.asarray(champions, float), np.asarray(context, float)]
    return np.column_stack(blocks)


def empirical_fit(x, win, z0, cells, controls=None, weight=None, splits=(6, 42)):
    return fit_transfer(x, win, z0, cells, controls, weight, splits).tuple()
