"""Patch-specific entity vectors and empirical Bayes logit-offset transfer."""

from functools import lru_cache

import numpy as np
from scipy.optimize import nnls
from scipy.special import expit

from .estimator import logistic
from .extract import composition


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
            for kind, ids, vector in (
                ("champion", kit.champions, kit.champion_vector_std),
                ("item", kit.items, kit.item_vector_std),
            ):
                matrix = np.stack([vector(i) for i in ids])
                if embeddings:
                    table = frozen.get((patch, kind))
                    if table is not None:
                        empty = np.zeros_like(next(iter(table.values())))
                        matrix = np.column_stack(
                            (matrix, [table.get(i, empty) for i in ids])
                        )
                # A fixed projection keeps coordinates aligned across patches.
                projection = np.random.default_rng(42).normal(size=(matrix.shape[1], 6))
                reduced = matrix @ projection / np.sqrt(matrix.shape[1])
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
        )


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


def empirical_fit(x, win, z0, cells):
    """Estimate block and cell variances by matching off-diagonal residual products.

    For disjoint rows i,j the working covariance of offset residuals is
    p'i p'j sum_b tau_b^2 K_b[i,j]. Form the normal equations by traces
    so no n by n kernel or dense identity design is needed.
    """
    from scipy.sparse import csr_matrix

    p = expit(z0)
    residual = win - p
    slope = p * (1 - p)
    _, ids = np.unique(cells, return_inverse=True)
    identity = csr_matrix((slope, (np.arange(len(ids)), ids)))
    blocks = [
        slope[:, None] * b for b in (x[:, :6], x[:, 6:42], x[:, 42:]) if b.shape[1]
    ]
    diagonal = [np.sum(b * b, axis=1) for b in blocks] + [slope**2]
    blocks.append(identity)
    gram = np.empty((len(blocks), len(blocks)))
    rhs = np.empty(len(blocks))
    for i, b in enumerate(blocks):
        rhs[i] = np.sum((b.T @ residual) ** 2) - diagonal[i] @ (residual**2)
        for j, c in enumerate(blocks[: i + 1]):
            cross = b.T @ c
            gram[i, j] = gram[j, i] = (
                np.sum((cross.data if i == j == len(blocks) - 1 else cross) ** 2)
                - diagonal[i] @ diagonal[j]
            )
    # Solve the constrained quadratic in the identifiable eigenspace.
    values, vectors = np.linalg.eigh(gram)
    keep = values > 1e-10
    root = np.sqrt(values[keep])
    tau = (
        nnls(root[:, None] * vectors[:, keep].T, (vectors[:, keep].T @ rhs) / root)[0]
        if keep.any()
        else np.zeros(len(blocks))
    )
    variances = np.repeat(tau[:-1], [b.shape[1] for b in blocks[:-1]])
    selected = variances > 0
    z = np.column_stack((np.ones(len(x)), x[:, selected]))
    penalty = np.r_[0.0, 1 / variances[selected]]
    beta, hessian, errors = logistic(z, win, z0, penalty)
    weights = np.zeros(x.shape[1])
    weights[selected] = beta[1:]
    return weights, float(tau[-1]), z, hessian, errors, selected, float(beta[0])
