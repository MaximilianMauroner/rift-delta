"""Partial pooling of matched action contrasts for later-game forecasts."""

from collections import defaultdict

import numpy as np


def action_key(values):
    return ",".join(str(int(v)) for v in values)


def fit_offsets(pairs):
    """Fit shared option offsets with one residual per champion matchup of options.

    The likelihood is the within-cell comparison, never a comparison of raw
    win rates between champions. All effects here are in percentage points.
    """
    if not pairs:
        return {}
    keys = sorted({key for a, b, _, _ in pairs for key in (a, b)})
    idx = {key: i for i, key in enumerate(keys)}
    design = np.zeros((len(pairs), len(idx)))
    for i, (a, b, _, _) in enumerate(pairs):
        design[i, idx[a]] = -1
        design[i, idx[b]] = 1
    # Unit prior variance per option and per local deviation. These two
    # components let a repeated option transfer without forcing equal effects.
    variance = np.array([v + 1 for _, _, _, v in pairs])
    target = np.array([y for _, _, y, _ in pairs])
    weighted = design.T / variance
    coef = np.linalg.solve(weighted @ design + np.eye(len(idx)), weighted @ target)
    return dict(zip(keys, coef.tolist(), strict=True))


def prediction(effect, ref, alt, offsets):
    """Keep local evidence and cluster intervals separate from predictive shrinkage."""
    location = offsets.get(action_key(alt), 0.0) - offsets.get(action_key(ref), 0.0)
    return location + (effect["estimatePp"] - location) / (1 + effect["variancePp2"])


def comparison_sets(group, train):
    """Match shard comparisons within the same six-rune configuration."""
    for label, key in (
        ("startingItems", "start"),
        ("summonerSpells", "spells"),
        ("runePage", "page"),
    ):
        yield label, group[key], None, True
    pages, counts = np.unique(group["page"][train, :6], axis=0, return_counts=True)
    if len(pages):
        same = (group["page"][:, :6] == pages[counts.argmax()]).all(axis=1)
        for i, label in enumerate(("offense", "flex", "defense")):
            yield label, group["page"][:, 6 + i], None, same
    for i in range(group["items"].shape[1]):
        yield f"slot{i + 1}", group["items"][:, i], i, True


def selection(values, p, train):
    if values.ndim == 1:
        values = values[:, None]
    valid = np.all(values > 0, axis=1) & np.isfinite(p)
    train = train & valid
    if train.sum() < 60:
        return None
    opts, counts = np.unique(values[train], axis=0, return_counts=True)
    order = np.argsort(-counts)
    if len(order) < 2 or counts[order[1]] < 10:
        return None
    a, b = opts[order[:2]]
    action = (values == b).all(axis=1)
    pair = valid & (action | (values == a).all(axis=1))
    return a, b, action, pair


def controls(group, slot):
    covars = [
        group["experience"],
        group["historyKnown"],
        group["rank"],
        group["rankKnown"],
        group["blue"],
    ]
    lead = np.zeros(len(group))
    if slot is not None:
        lead = group["lead"][:, slot]
        covars.extend((group["cash"][:, slot], group["minute"][:, slot]))
    return np.column_stack([lead, *covars])


def fit_prior(rows, train):
    """Estimate each patch and decision separately using completed fit games only."""
    from tools.soloq.choices.evidence import contrast

    groups = defaultdict(lambda: defaultdict(list))
    population = rows[train].ravel()
    keys = (
        population["champion"].astype(np.int64) * 5 + population["role"]
    ) * 256 + population["patch"]
    ids = np.argsort(keys, kind="stable")
    for idx in np.split(ids, np.flatnonzero(np.diff(keys[ids])) + 1):
        if len(idx) < 60:
            continue
        data = population[idx]
        patch = str(data["patch"][0])
        train_mask = np.ones(len(data), bool)
        for label, values, slot, mask in comparison_sets(data, train_mask):
            p = data["pregame"] if slot is None else data["prob"][:, slot]
            pair = selection(values, p, train_mask & mask)
            if pair is None:
                continue
            a, b, action, selected = pair
            selected &= mask
            group = data[selected]
            evidence = contrast(
                action[selected],
                group["win"],
                p[selected],
                controls(group, slot),
                group["player"],
                np.ones(len(group)),
                likelihood=True,
            )
            if evidence["adjustedPp"] is not None:
                groups[patch][label].append(
                    (
                        action_key(a),
                        action_key(b),
                        evidence["estimatePp"],
                        evidence["variancePp2"],
                    )
                )
    return {
        patch: {label: fit_offsets(pairs) for label, pairs in values.items()}
        for patch, values in groups.items()
    }
