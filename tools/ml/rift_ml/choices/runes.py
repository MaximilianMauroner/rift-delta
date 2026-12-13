"""Legal full-page actions and leave-matchup-out priors."""

import numpy as np
from rift_ml.lake.ddragon import validate_rune_page

from .estimator import shrink, variance_component


def page(runes, shards, **patch):
    if not validate_rune_page(runes, shards, **patch):
        raise ValueError("Illegal rune page")
    return (*runes[:4], *sorted(runes[4:]), *shards)


def matchup_prior(cells, champion, role, opponent):
    """Cells map (champion, role, opponent) to (effect, sampling variance)
    for the same page contrast. Both parent sets exclude the entire target.
    """
    parents = [
        (v, s)
        for (c, r, o), (v, s) in cells.items()
        if r == role and ((c == champion) != (o == opponent))
    ]
    if not parents:
        return None
    effects, variances = np.array(parents).T
    tau = variance_component(effects, variances)
    w = 1 / np.maximum(variances + tau, 1e-12)
    return float(np.average(effects, weights=w)), float(tau + 1 / w.sum())


def matchup_effect(cells, champion, role, opponent):
    key = champion, role, opponent
    prior = matchup_prior(cells, *key)
    if not prior or key not in cells:
        return prior or cells.get(key)
    return shrink(*cells[key], *prior)
