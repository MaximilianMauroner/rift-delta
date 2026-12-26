"""Draft advice for one patch, from a model trained on several patches."""

import numpy as np
import pytest
from rift_ml.draft.recommend import recommend

LATER = 9


class Kits(np.ndarray):
    def numpy(self):
        return np.asarray(self)


class Model:
    """Every champion plays every role. The one released later is by far the strongest."""

    kits = np.zeros((31, 8)).view(Kits)
    policy = {
        "ids": list(range(1, 31)),
        "counts": np.full((30, 5), 1000).tolist(),
        "replies": np.zeros((30, 30), int).tolist(),
    }

    def __init__(self):
        self.seen = set()

    def predict(self, boards):
        boards = np.asarray(boards)
        self.seen |= set(np.unique(boards).tolist())
        value = np.where(boards == LATER, 2.0, boards * 0.001)
        return 1 / (1 + np.exp(value[:, 5:].sum(1) - value[:, :5].sum(1)))


def board(**changes):
    empty = [{} for _ in range(5)]
    return dict(userSide="blue", userPickSlot=1, userRole="TOP", blue=empty, red=empty, **changes)


def test_a_champion_released_later_is_not_used_on_an_earlier_patch():
    current, earlier = set(range(1, 31)), set(range(1, 31)) - {LATER}
    result = recommend(Model(), board(), samples=8, champions=current)
    assert result["bestOverallPick"] == LATER
    assert result == recommend(Model(), board(), samples=8)

    model = Model()
    request = board(pool=[dict(championId=LATER, games=50, wins=40)])
    result = recommend(model, request, samples=8, champions=earlier)
    assert LATER not in {row["championId"] for row in result["ranking"]}
    # No simulated pick, reply or ban uses it: the answer is the same as if it were banned.
    banned = Model()
    assert result == recommend(banned, dict(request, bans=[LATER]), samples=8)
    assert model.seen == banned.seen


@pytest.mark.parametrize("pick", [{}, {"hover": True}])
@pytest.mark.parametrize("team", ["blue", "red"])
def test_a_board_with_a_champion_the_patch_lacks_is_refused(team, pick):
    request = board()
    request[team] = [{}, dict(pick, championId=LATER), {}, {}, {}]
    with pytest.raises(ValueError, match="Unknown champion"):
        recommend(Model(), request, samples=8, champions=set(range(1, 31)) - {LATER})
