"""Forward loadout retrieval with entire hidden-champion games excluded from fitting."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.special import log_softmax

from .shared_entities import fit_entities, lookup

HIDDEN = {81: "Ezreal", 145: "Kai'Sa", 804: "Yunara"}
TARGETS = {
    "keystone": ("rune", slice(1, 2)),
    "summoners": ("spell", slice(10, 12)),
    "finalInventory": ("item", slice(12, 18)),
}


def split(starts, ends, champions):
    outer = np.quantile(starts, 0.96, method="higher")
    development = ends < outer
    cutoff = np.quantile(starts[development], 0.8, method="higher")
    hidden = np.isin(champions, list(HIDDEN)).any(axis=1)
    fit = (ends < cutoff) & ~hidden
    test = development & (starts >= cutoff)
    return fit, test, int(cutoff), int(outer)


def unit_vectors(table, ids):
    vectors = lookup(table, ids).astype(float)
    return vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12)


def token_losses(training, held, champions, champion_table, option_table):
    """Compare distributions over a uniformly chosen occupied slot for each player."""
    # Bucket zero is reserved for previously unseen options. Empty slots are not targets.
    options = np.unique(training[training > 0])
    sizes = np.maximum(1, (training > 0).sum(axis=1, keepdims=True))
    counts = np.bincount(
        np.searchsorted(options, training[training > 0]) + 1,
        weights=np.broadcast_to(1 / sizes, training.shape)[training > 0],
        minlength=1 + len(options),
    )
    baseline = log_softmax(np.log(counts + 0.5))
    ids, inverse = np.unique(champions, return_inverse=True)
    vocab = np.r_[0, options]
    cosine = unit_vectors(champion_table, ids) @ unit_vectors(option_table, vocab).T
    adjusted = log_softmax(baseline + cosine, axis=1)

    index = np.searchsorted(vocab, held).clip(max=len(options))
    index[vocab[index] != held] = 0
    present = held > 0
    n = np.maximum(1, present.sum(axis=1))
    first = -(baseline[index] * present).sum(axis=1) / n
    second = -(adjusted[inverse[:, None], index] * present).sum(axis=1) / n
    return np.column_stack([first, second, ((index == 0) & present).sum(axis=1) / n])


def summarize(losses):
    if not len(losses):
        return {"playerGames": 0}
    baseline, adjusted, unseen = losses.mean(axis=0)
    return {
        "playerGames": len(losses),
        "unseenShare": float(unseen),
        "popularity": float(baseline),
        "embedding": float(adjusted),
        "delta": float(adjusted - baseline),
    }


def evaluate(root, ddragon, limit=None):
    with np.load(root / "games.npz") as data:
        rows = np.concatenate([data["loadouts"], data["final_items"]], axis=2)
        patches = data["patch"]
        fit, test, cutoff, outer = split(data["creation"], data["end"], rows[:, :, 0])
    train = np.flatnonzero(fit)
    if limit is not None:
        if limit < 1:
            raise ValueError("Expected a positive training limit")
        train = train[-limit:]
    if not len(train) or not test.any():
        raise ValueError(
            "Insufficient games after chronological and champion exclusions"
        )

    tables = fit_entities(rows[train], patches[train], ddragon)
    covered = test & np.isin(patches, list(tables))
    if not covered.any():
        raise ValueError("No matching training patch for later games")
    result = {
        "metric": "Mean player-game token log loss in nats. Negative delta favors embedding affinity.",
        "trainGames": len(train),
        "testGames": int(test.sum()),
        "matchedPatchGames": int(covered.sum()),
        "hiddenGames": int(
            (covered & np.isin(rows[:, :, 0], list(HIDDEN)).any(axis=1)).sum()
        ),
        "trainingEndsBefore": cutoff,
        "evaluationEndsBefore": outer,
    }
    labels = rows[covered, :, 0]
    hidden = np.isin(labels, list(HIDDEN))
    groups = {"hidden": hidden, "other": ~hidden}
    groups.update({name: labels == cid for cid, name in HIDDEN.items()})
    for target, (kind, columns) in TARGETS.items():
        losses = np.zeros((*labels.shape, 3))
        for patch in np.unique(patches[covered]):
            table = tables[patch]
            source = train[patches[train] == patch]
            selected = patches[covered] == patch
            later = rows[covered][selected]
            for role in range(5):
                slots = slice(role, 10, 5)
                training = rows[source, slots, columns]
                held = later[:, slots, columns]
                losses[selected, slots] = token_losses(
                    training.reshape(-1, training.shape[-1]),
                    held.reshape(-1, held.shape[-1]),
                    later[:, slots, 0].ravel(),
                    table["champion"],
                    table[kind],
                ).reshape(-1, 2, 3)
        valid = (rows[covered, :, columns] > 0).any(axis=2)
        result[target] = {
            name: summarize(losses[mask & valid]) for name, mask in groups.items()
        }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--ddragon", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--limit",
        type=int,
        help="Use only this many most recent eligible training games",
    )
    args = parser.parse_args()
    args.out.write_text(
        json.dumps(
            evaluate(args.root, args.ddragon, args.limit), indent=2, allow_nan=False
        )
    )
