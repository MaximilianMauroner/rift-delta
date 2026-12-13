"""Pregame evidence from completed appearances, without current lane labels."""

import numpy as np


def reset_pick_history(row):
    """Clear mastery and inferred lane signals when simulating a different pick."""
    row[2:6] = 0
    extra = row[18:]
    if extra.size:
        # Keep player-wide specialization, breadth, main role and performance.
        extra[2] = 0
        extra[4:15] = 0
        extra[16:21] = 0
        extra[22:29] = 0


class Completed:
    """Index each appearance's strictly earlier results in its own group."""

    def __init__(self, group, start, end):
        # Compress both clocks together so sparse identifiers and long breaks
        # cannot overflow the composite sort key.
        _, keys = np.unique(group.ravel(), return_inverse=True)
        _, times = np.unique(np.r_[start, end], return_inverse=True)
        left = keys * (len(times) + 1)
        opened, closed = np.split(times, 2)
        finish = left + np.repeat(closed, 10)
        self.order = np.argsort(finish, kind="stable")
        finish = finish[self.order]
        self.left = finish.searchsorted(left)
        self.right = finish.searchsorted(left + np.repeat(opened, 10))
        self.count = (self.right - self.left).reshape(group.shape).astype(np.float32)

    def totals(self, *columns, last=None):
        left = self.left if last is None else np.maximum(self.left, self.right - last)
        sums = np.empty((len(columns), *self.count.shape), np.float32)
        prefix = np.zeros(len(left) + 1)
        for out, col in zip(sums, columns, strict=True):
            np.cumsum(col.ravel()[self.order], dtype=float, out=prefix[1:])
            out[:] = (prefix[self.right] - prefix[left]).reshape(out.shape)
        return sums

    def latest(self, values):
        result = values.ravel()[self.order[self.right - 1]].reshape(self.count.shape)
        return np.where(self.count > 0, result, 0)


def role_evidence(player, champion):
    # Only earlier appearances supply observed roles. Normalize the current
    # five picks together so a flex pick cannot occupy an already filled lane.
    roles = np.broadcast_to(np.arange(10) % 5, player.count.shape)
    indicators = [roles == i for i in range(5)]
    prior = (player.totals(*indicators) + 0.1) / (player.count + 0.5)
    picks = (champion.totals(*indicators) + 0.1).reshape(5, -1, 5)
    picks /= picks.sum(0, keepdims=True)
    for _ in range(6):
        picks /= picks.sum(2, keepdims=True)
        picks /= picks.sum(0, keepdims=True)
    return (picks.reshape(prior.shape) * prior).sum(0), prior.max(0)


def prior_evidence(ids, champions, start, end, performance, wins, ratings):
    """Return one row per player. Later outcomes never enter the current row."""
    if np.any(end <= start):
        raise ValueError("Invalid history window")
    players = Completed(ids, start, end)
    on_pick = Completed(
        ids.astype(np.int64) * (int(champions.max()) + 1) + champions, start, end
    )
    picks = Completed(champions, start, end)
    n, k = players.count, on_pick.count
    role, main = role_evidence(players, picks)
    # The increase in the sum of squared champion counts is 2k + 1.
    squares, unique = players.totals(2 * k + 1, k == 0)
    specialty = squares / (n + 1) ** 2
    new = k == 0
    confidence = n / (n + 10)
    fraction = k / (n + 1)
    last = on_pick.latest(np.broadcast_to(end[:, None], k.shape))
    hours = np.maximum(0, start[:, None] - last) / 3600000
    lane = (performance - np.roll(performance, 5, 1)).transpose(2, 0, 1)
    won = (wins[:, None] == (np.arange(10) < 5)).astype("f") - 0.5
    recent = players.totals(*lane, won, last=5) / (np.minimum(n, 5) + 3)
    on_champion = on_pick.totals(*lane) / (k + 3)
    # Separate typical win/loss margins from the player's volatility.
    residual = lane - won * np.array([110, 175, 0.08, -0.16], dtype="f")[:, None, None]
    volatility = players.totals(*residual, *(residual**2)) / (n + 5)
    magnitude = players.totals(*abs(residual)) / (n + 10)
    observed = ratings[:, :, 0] > 0
    metrics = ratings[:, :, 2:].transpose(2, 0, 1)
    matchup = players.totals(*(metrics - np.roll(metrics, 5, 2))) / (n + 10)
    typical = players.totals(*metrics) / (n + 5)
    # Remove the champion's typical stat profile as of each historical game.
    selected = metrics[[3, 4, 5, 6, 7, 8, 9, 10]]
    totals = picks.totals(*selected, observed)
    deviations = selected - totals[:-1] / (totals[-1] + 20) * observed
    adjusted = players.totals(*deviations) / (players.totals(observed)[0] + 10)
    return np.stack(
        [
            specialty,
            unique / (n + 1),
            new * specialty,
            main * confidence,
            new * main * confidence,
            role * confidence,
            role * new * confidence,
            (role < 0.1) * confidence,
            (role < 0.05) * confidence,
            (role < 0.2) * main * confidence,
            np.where(new, 0, np.log1p(hours)),
            (~new) & (hours < 1),
            (~new) & (hours < 24),
            specialty * new * confidence,
            specialty * fraction,
            specialty * confidence,
            (specialty > 0.5) * new,
            (specialty > 0.5) * fraction,
            specialty * np.log1p(k),
            specialty * np.sqrt(fraction),
            specialty * role,
            (specialty > 0.8) * confidence,
            np.sqrt(fraction) * confidence,
            np.log1p(n) * fraction,
            (role < 0.1) * k / (k + 1),
            *on_champion,
            *recent,
            *volatility,
            *magnitude,
            *matchup,
            *typical,
            *adjusted,
        ],
        axis=-1,
        dtype=np.float32,
    )


def history_slice(games, select):
    base = games["history"][select]
    if "pregame_extra" not in games:
        return base
    return np.concatenate([base, games["pregame_extra"][select]], axis=2)


def contrast(hist):
    from .raw_hybrid import difference, history_contrast

    basic = hist[:, :, :18]
    (
        games,
        wins,
        mastery,
        _,
        role,
        _,
        age,
        _,
        _,
        skill,
        gold,
        damage,
        vision,
        deaths,
        _,
        _,
        rank,
        seen,
    ) = basic.transpose(2, 0, 1)
    n = np.expm1(games)
    k = np.expm1(mastery)
    first = (mastery == 0) & (age > 0)
    off = (age > 0) & (role < 0.05)
    shrink = n / (n + 10)
    fraction = k / (n + 1)
    centered_rank = (
        rank - rank.sum(1, keepdims=True) / np.maximum(1, seen.sum(1, keepdims=True))
    ) * seen
    terms = [
        first,
        first * games,
        first * role,
        off * shrink,
        off,
        first * off,
        role * shrink,
        (mastery > 0) * games,
        fraction,
        np.sqrt(fraction),
        np.maximum(games - 2, 0),
        mastery * role,
        gold * shrink,
        damage * shrink,
        vision * shrink,
        deaths * shrink,
        wins * shrink,
        skill * shrink,
        gold * abs(gold),
        deaths * abs(deaths),
        skill * abs(skill),
        wins * abs(wins),
        centered_rank,
    ]
    return np.column_stack(
        [
            history_contrast(basic, True),
            *(difference(a.astype(np.float32, copy=False)) for a in terms),
            difference(hist[:, :, 18:]),
        ]
    )


def role_fit(champions, table):
    from tools.soloq.draft.board_value import role_log_fit

    probabilities = role_log_fit(champions, table)
    return probabilities[:, 0] - probabilities[:, 1]
