"""Issue Pro game probabilities before the series and combine them for a given format."""

import numpy as np


def _probabilities(values):
    p = np.asarray(values, dtype=float)
    if p.ndim != 1 or not ((0 <= p) & (p <= 1)).all():
        raise ValueError("Expected a vector of probabilities")
    return p


def slots(opener, later, strength):
    """Condition games 3 to 7 on reaching them under a fixed mix of series formats.

    The reach calculation treats every game as exchangeable with mean `later`.
    The separate opener forecast only affects game 1.
    """
    opener, later = _probabilities(opener), _probabilities(later)
    if opener.shape != later.shape:
        raise ValueError("Expected one opener and one later probability per series")
    result = np.repeat(later[:, None], 7, axis=1)
    result[:, 0] = opener
    if strength is None:
        return result
    if not np.isscalar(strength) or not np.isfinite(strength) or strength <= 0:
        raise ValueError("Expected a finite positive Beta strength or None")

    # For q = p(1-p), weighting the Beta prior by q**j adds j wins and j losses.
    bo3, bo5, bo7 = .70, .29, .01
    a, b = later * strength, (1 - later) * strength
    tied_1_1 = (a + 1) / (strength + 2)
    tied_2_2 = (a + 2) / (strength + 4)

    def blend(first, second, first_weight, second_weight):
        return first + (second - first) * (second_weight / (first_weight + second_weight))

    # Bo3 reaches game 3 with probability 2q. Bo5 reaches game 4 with probability 3q.
    mean_q = later * (1 - later) * (strength / (strength + 1))
    result[:, 2] = blend(later, tied_1_1, bo5 + bo7, bo3 * 2 * mean_q)
    result[:, 3] = blend(later, tied_1_1, bo7, bo5 * 3 * mean_q)

    # Game 5 requires a 2-2 tie in Bo5 (6q²) or no sweep in Bo7 (4q - 2q²).
    # Cancel the common q before averaging. Games 6 and 7 only occur in Bo7.
    q_after_split = tied_1_1 * ((b + 1) / (strength + 3))
    result[:, 4] = blend(tied_1_1, tied_2_2, 4 * bo7, (6 * bo5 - 2 * bo7) * q_after_split)
    result[:, 5] = tied_2_2
    result[:, 6] = (a + 3) / (strength + 6)
    # With a certain outcome, games 5 to 7 are unreachable. Keep the input forecast.
    certain = (later == 0) | (later == 1)
    result[certain, 4:] = later[certain, None]
    return result


def series(p, best_of):
    """Return the chance of winning a majority with independent game probabilities."""
    p = _probabilities(p)
    if len(p) != 7 or best_of not in (1, 3, 5, 7):
        raise ValueError("Expected seven game probabilities and a best of 1, 3, 5 or 7")
    target = int(best_of) // 2 + 1
    chance = np.zeros((target + 1, target + 1))
    chance[target, :] = 1
    for wins in reversed(range(target)):
        for losses in reversed(range(target)):
            game = p[wins + losses]
            chance[wins, losses] = (game * chance[wins + 1, losses]
                                    + (1 - game) * chance[wins, losses + 1])
    return float(chance[0, 0])
