"""Legal full-page actions and leave-matchup-out priors."""

from collections import defaultdict

import numpy as np
from rift_ml.lake.ddragon import validate_rune_page

from .estimator import shrink, variance_component


def page(runes, shards, **patch):
    if not validate_rune_page(runes, shards, **patch):
        raise ValueError("Illegal rune page")
    return (*runes[:4], *sorted(runes[4:]), *shards)


class CellIndex:
    """(champion, role, opponent) cells indexed by (role, champion) and (role, opponent).

    `parents` returns the same rows, in the same cell order, as a full scan of the cells.
    """

    def __init__(self, cells):
        self.keys = list(cells)
        self.values = np.array([cells[k] for k in self.keys], float).reshape(-1, 2)
        self.by_champion, self.by_opponent = defaultdict(list), defaultdict(list)
        for i, (c, r, o) in enumerate(self.keys):
            self.by_champion[r, c].append(i)
            self.by_opponent[r, o].append(i)

    def parents(self, champion, role, opponent):
        same_champion = [
            i for i in self.by_champion.get((role, champion), ()) if self.keys[i][2] != opponent
        ]
        same_opponent = [
            i for i in self.by_opponent.get((role, opponent), ()) if self.keys[i][0] != champion
        ]
        return self.values[sorted(same_champion + same_opponent)]


def matchup_prior(cells, champion, role, opponent, index=None):
    """Cells map (champion, role, opponent) to (effect, sampling variance)
    for the same page contrast. Both parent sets exclude the entire target.
    `index` is an optional CellIndex of the same cells.
    """
    if index is not None:
        parents = index.parents(champion, role, opponent)
    else:
        parents = [
            (v, s)
            for (c, r, o), (v, s) in cells.items()
            if r == role and ((c == champion) != (o == opponent))
        ]
    if not len(parents):
        return None
    effects, variances = np.array(parents).T
    tau = variance_component(effects, variances)
    w = 1 / np.maximum(variances + tau, 1e-12)
    return float(np.average(effects, weights=w)), float(tau + 1 / w.sum())


def matchup_effect(cells, champion, role, opponent, index=None):
    key = champion, role, opponent
    prior = matchup_prior(cells, *key, index=index)
    if not prior or key not in cells:
        return prior or cells.get(key)
    return shrink(*cells[key], *prior)
