"""All probabilities and values below are oriented towards the requesting side."""

from itertools import permutations, product

import numpy as np
from scipy.special import softmax

from ..contracts.soloq_schema import ROLES

ORDER = ("blue", "red", "red", "blue", "blue", "red", "red", "blue", "blue", "red")
PERMS = np.array(list(permutations(range(5))))
SHRINKAGE_GAMES = 500.0
MIN_ROLE_GAMES = 50
MIN_ROLE_SHARE_DENOM = 200  # 0.5% of observed games in the role
PERSONAL_PRIOR_GAMES = 20.0
PERSONAL_PERF_CAP_PP = 8.0
PERSONAL_COMFORT_MAX_PP = 2.0
PERSONAL_COMFORT_HALF = 10.0
PERSONAL_RECENCY_HALF_DAYS = 30.0


def policy_counts(games):
    games = np.asarray(games)
    ids = np.unique(games)
    n_ids = len(ids)
    counts = np.zeros((n_ids, 5), int)
    idx = np.searchsorted(ids, games)
    if len(idx):
        roles = np.broadcast_to(np.arange(10) % 5, idx.shape)
        np.add.at(counts, (idx.ravel(), roles.ravel()), 1)
        # Vectorized opponent co-occurrence via sparse blue/red indicator matrices.
        from scipy.sparse import csr_matrix

        n_games = len(idx)
        row_ids = np.repeat(np.arange(n_games), 5)
        ones = np.ones(n_games * 5, dtype=np.int64)
        blue = csr_matrix((ones, (row_ids, idx[:, :5].ravel())), shape=(n_games, n_ids))
        red = csr_matrix((ones, (row_ids, idx[:, 5:].ravel())), shape=(n_games, n_ids))
        cross = (blue.T @ red).toarray()
        replies = cross + cross.T
    else:
        replies = np.zeros((n_ids, n_ids), int)
    return {"ids": ids.tolist(), "counts": counts.tolist(), "replies": replies.tolist()}


class RolePrior:
    def __init__(self, policy):
        self.ids = np.array(policy["ids"])
        self.index = {int(c): i for i, c in enumerate(self.ids)}
        self.counts = np.asarray(policy["counts"])
        self.replies = np.asarray(policy["replies"])

    def posterior(self, team):
        ids = np.array([p.get("championId") or 0 for p in team])
        scores = np.zeros(120)
        for i, p in enumerate(team):
            if role := p.get("roleOverride"):
                scores[PERMS[:, i] != ROLES.index(role)] = -np.inf
            if ids[i] in self.index:
                scores += np.log(self.counts[self.index[ids[i]], PERMS[:, i]] + 0.5)
        if not np.isfinite(scores).any():
            raise ValueError("Conflicting role overrides")
        return PERMS, softmax(scores)

    def policy(self, boards, slots, banned):
        side = slots >= 5
        weights = self.counts[:, slots % 5].T + 0.1
        for j in range(5):
            opponent = boards[np.arange(len(slots)), np.where(side, j, j + 5)]
            idx = np.searchsorted(self.ids, opponent).clip(max=len(self.ids) - 1)
            weights += np.where((self.ids[idx] == opponent)[:, None], self.replies[idx], 0) * 0.2
        weights[:, np.isin(self.ids, list(banned))] = 0
        for col in boards.T:
            idx = np.searchsorted(self.ids, col).clip(max=len(self.ids) - 1)
            valid = self.ids[idx] == col
            weights[np.flatnonzero(valid), idx[valid]] = 0
        if (weights.sum(1) == 0).any():
            raise ValueError("No legal replies")
        return weights / weights.sum(1, keepdims=True)


def hover_scenarios(picks):
    hovers = [i for i, p in enumerate(picks) if p.get("hover")]
    for flags in product((False, True), repeat=len(hovers)):
        ids = np.array([p.get("championId") or 0 for p in picks])
        for i, held in zip(hovers, flags):
            if not held:
                ids[i] = 0
        yield ids, 0.5 ** len(hovers)


def ban_ev(prob, values):
    """Condition the replacement on exclusion of the banned champion."""
    return prob * np.divide(
        prob @ values - values, 1 - prob, out=np.zeros_like(values), where=prob < 1
    )


def draw(prob, u):
    return (prob.cumsum(1) < np.asarray(u).reshape(-1, 1)).sum(1)


def recommend(model, request, samples=32, seed=18, champions=None):
    """`champions` holds the ids on the requested patch. The model may know later ones."""
    prior = RolePrior(model.policy)
    side = request["userSide"].lower()
    other = "red" if side == "blue" else "blue"
    own = request["userPickSlot"] - 1
    role = ROLES.index(request["userRole"])
    picks = [dict(p) for p in request[side] + request[other]]
    picks[own]["roleOverride"] = ROLES[role]
    locked = picks[own].get("championId") and not picks[own].get("hover")
    if not locked:
        picks[own]["championId"] = None
        picks[own]["hover"] = False
    bans = set(request.get("bans", [])) - {None}
    if champions is not None:
        if any(p.get("championId") and p["championId"] not in champions for p in picks):
            raise ValueError("Unknown champion")
        bans |= {int(c) for c in prior.ids} - set(champions)
    pool_stats = {}
    for p in request.get("pool", []):
        games = max(0.0, float(p["games"]))
        wins = min(games, max(0.0, float(p.get("wins", 0))))
        days = p.get("daysSincePlayed")
        pool_stats[p["championId"]] = (games, wins, None if days is None else max(0.0, float(days)))
    pool = {c: games + 1.0 for c, (games, _, _) in pool_stats.items()}
    unavailable = bans | {p.get("championId") for p in picks}
    candidates = [
        int(c)
        for c in prior.ids
        if c not in unavailable and (prior.counts[prior.index[c], role] or c in pool)
    ]
    if locked:
        candidates = [int(picks[own]["championId"])]
    if not candidates:
        raise ValueError("No supported picks")
    if any(c and (c < 1 or c >= len(model.kits)) for c in unavailable):
        raise ValueError("Unknown champion")
    rng = np.random.default_rng(seed)
    scenarios = list(hover_scenarios(picks))
    boards = np.zeros((samples, 10), int)
    turns = np.zeros_like(boards)
    marginals = np.zeros((10, 5))
    # Stratification integrates the exact assignment posterior without a MAP collapse.
    scenario_ids = rng.choice(len(scenarios), samples, p=[p for _, p in scenarios])
    for index, (ids, mass) in enumerate(scenarios):
        rows = np.flatnonzero(scenario_ids == index)
        for offset in (0, 5):
            team = [dict(picks[j], championId=int(ids[j])) for j in range(offset, offset + 5)]
            perms, prob = prior.posterior(team)
            for j in range(5):
                marginals[offset + j] += mass * np.bincount(perms[:, j], weights=prob, minlength=5)
            if not len(rows):
                continue
            u = (rng.permutation(len(rows)) + rng.random(len(rows))) / len(rows)
            assigned = perms[np.searchsorted(prob.cumsum(), u)]
            turns[rows, offset : offset + 5] = assigned + offset
            boards[rows[:, None], assigned + offset] = ids[offset : offset + 5]
    inference = []
    for j in range(10):
        inference.append(
            {
                "side": (side if j < 5 else other),
                "slot": j % 5 + 1,
                "probabilities": dict(zip(ROLES, marginals[j].clip(0, 1).tolist())),
            }
        )

    weights = np.array([pool.get(c, 0) for c in candidates], float)
    if not weights.any():
        weights = np.array([prior.counts[prior.index[c], role] for c in candidates], float) + 0.1
    for k, c in enumerate(candidates):
        if c in request.get("mastery", {}):
            weights[k] *= max(0.01, 2 * request["mastery"][c])
    weights /= weights.sum()
    # Sequential role draws without replacement give disjoint enemy pick events.
    # Keep exact per-sample RNG draw order while batching model.predict calls.
    ev, rate = np.zeros((2, len(prior.ids))), np.zeros((2, len(prior.ids)))
    ban_jobs = []
    for i, board in enumerate(boards.copy()):
        board[role] = rng.choice(candidates, p=weights)
        for slot in turns[i, 5:]:
            if board[slot]:
                continue
            prob = prior.policy(board[None], np.array([slot]), bans)[0]
            ban_jobs.append((board.copy(), int(slot), prob))
            board[slot] = rng.choice(prior.ids, p=prob)
    if ban_jobs:
        n_ids = len(prior.ids)
        all_alts = np.empty((len(ban_jobs) * n_ids, 10), dtype=boards.dtype)
        for j, (board, slot, _prob) in enumerate(ban_jobs):
            chunk = all_alts[j * n_ids : (j + 1) * n_ids]
            chunk[:] = board
            chunk[:, slot] = prior.ids
        all_preds = model.predict(all_alts).reshape(len(ban_jobs), n_ids)
        for j, (_board, slot, prob) in enumerate(ban_jobs):
            delta = ban_ev(prob, all_preds[j])
            for group in range(1 + int(slot == role + 5)):
                ev[group] += delta / samples
                rate[group] += prob / samples

    def best(group):
        legal = [
            i
            for i, c in enumerate(prior.ids)
            if c not in pool and c not in unavailable and ev[group, i] > 0
        ]
        if not legal:
            return None
        i = max(legal, key=lambda k: ev[group, k])
        return {
            "championId": int(prior.ids[i]),
            "threat": f"Replacement gain {100 * ev[group, i]:+.3f} pp",
            "pickRate": float(min(1, rate[group, i])),
            "games": int(prior.counts[i].sum()),
            "confidence": "Low",
        }

    order = request.get("pickOrder") or [
        {"side": s, "slot": sum(t == s for t in ORDER[:i]) + 1} for i, s in enumerate(ORDER)
    ]
    sequence = [p["slot"] - 1 + 5 * int(p["side"].lower() != side) for p in order]
    if sorted(sequence) != list(range(10)):
        raise ValueError("Each slot must pick once")
    randoms = rng.random((10, samples))

    def rollout(sequence):
        n = len(candidates)
        state = np.repeat(boards, n, axis=0)
        valid = np.ones(len(state), bool)
        at_pick = np.zeros((samples, n))
        for j in sequence:
            if j == own:
                choices = np.tile(candidates, samples)
                if not locked:
                    valid = ~(state == choices[:, None]).any(1)
                    state[:, role] = choices
                    # Adapt to visible picks only, before drawing any later responses.
                    at_pick = model.predict(state).reshape(samples, n)
                continue
            slots = turns[:, j].repeat(n)
            rows = np.flatnonzero(state[np.arange(len(state)), slots] == 0)
            if len(rows):
                prob = prior.policy(state[rows], slots[rows], bans)
                state[rows, slots[rows]] = prior.ids[draw(prob, randoms[j, rows // n])]
        return model.predict(state).reshape(samples, n), valid.reshape(samples, n), at_pick

    values, valid, at_pick = rollout(sequence)

    def expected(values, valid, observed):
        # If a pick was taken, redistribute its mass across remaining legal choices.
        mass = valid * weights
        empty = mass.sum(1) == 0
        mass[empty] = valid[empty]
        if (mass.sum(1) == 0).any():
            raise ValueError("No legal remaining pick")
        mass *= np.exp(observed - observed.max(1, keepdims=True))
        return ((mass * values).sum(1) / mass.sum(1)).mean()

    swap = None
    if not locked:
        for j in sequence[sequence.index(own) + 1 :]:
            if j >= 5 or (picks[j].get("championId") and not picks[j].get("hover")):
                continue
            changed = [j if t == own else own if t == j else t for t in sequence]
            delta = float(100 * (expected(*rollout(changed)) - expected(values, valid, at_pick)))
            if swap is None or delta > swap["deltaPp"]:
                swap = {"slot": j + 1, "deltaPp": delta, "recommended": delta > 0, "isSimulatedOrder": True}
    role_total = int(prior.counts[:, role].sum())
    min_games = max(MIN_ROLE_GAMES, role_total // MIN_ROLE_SHARE_DENOM)
    ranking = []
    sim_counts = []
    active_candidates = [
        (k, c) for k, c in enumerate(candidates) if not locked and valid[:, k].any()
    ]
    if active_candidates:
        m = len(active_candidates)
        allies_board = boards.copy()
        allies_board[:, 5:] = 0
        allies_board[:, role] = 0
        allies_pred = model.predict(allies_board)
        alone_boards = np.zeros((m, 10), dtype=boards.dtype)
        alone_boards[:, role] = [c for _, c in active_candidates]
        alone_preds = model.predict(alone_boards)
        partial_all = np.repeat(boards[None, :, :], m, axis=0)
        partial_all[:, :, role] = np.array([c for _, c in active_candidates])[:, None]
        solo_all = partial_all.copy()
        solo_all[:, :, 5:] = 0
        partial_preds = model.predict(partial_all.reshape(m * samples, 10)).reshape(m, samples)
        solo_preds = model.predict(solo_all.reshape(m * samples, 10)).reshape(m, samples)
    for idx_c, (k, c) in enumerate(active_candidates):
        v = values[valid[:, k], k]
        partial = partial_all[idx_c]
        synergy = (solo_preds[idx_c] - alone_preds[idx_c] - allies_pred + 0.5).mean()
        counter = (partial_preds[idx_c] - solo_preds[idx_c]).mean()
        mix = model.kits[partial[:, :5], :2].sum(1).numpy()
        ranking.append(
            {
                "championId": c,
                "score": float(v.mean() * 100),
                "synergy": float(100 * synergy),
                "counter": float(100 * counter),
                "damageMix": float(np.mean(np.abs(mix[:, 0] - mix[:, 1]))),
                "reason": f"{len(v)} legal simulated drafts including uncertain roles and hovers",
                "blindCvarPp": float(100 * (v.mean() - np.sort(v)[: max(1, len(v) // 5)].mean())),
                "games": int(prior.counts[prior.index[c], role]),
                "confidence": "Low",
            }
        )
        sim_counts.append(len(v))
    if ranking:
        total_games = sum(row["games"] for row in ranking)
        if total_games > 0:
            role_mean = sum(row["games"] * row["score"] for row in ranking) / total_games
        else:
            role_mean = sum(row["score"] for row in ranking) / len(ranking)
        has_supported = any(row["games"] >= min_games for row in ranking)
        for row, sim_n in zip(ranking, sim_counts):
            games = row["games"]
            row["score"] = float(
                (games * row["score"] + SHRINKAGE_GAMES * role_mean) / (games + SHRINKAGE_GAMES)
            )
            if has_supported and games < min_games:
                row["reason"] = (
                    f"{sim_n} simulated drafts; sparse role sample ({games} < {min_games} games)"
                )
        ranking.sort(
            key=lambda r: (
                0 if (not has_supported or r["games"] >= min_games) else 1,
                -r["score"],
                -r["games"],
                r["championId"],
            )
        )
    mastery = request.get("mastery") or {}

    def pool_score(row):
        c = row["championId"]
        games, wins, days = pool_stats[c]
        if c in mastery:
            perf_pp = 100.0 * (float(mastery[c]) - 0.5)
        elif str(c) in mastery:
            perf_pp = 100.0 * (float(mastery[str(c)]) - 0.5)
        else:
            perf_pp = 100.0 * (wins - 0.5 * games) / (games + PERSONAL_PRIOR_GAMES)
        perf_pp = max(-PERSONAL_PERF_CAP_PP, min(PERSONAL_PERF_CAP_PP, perf_pp))
        recency = (
            1.0
            if days is None
            else 0.5 + 0.5 * (PERSONAL_RECENCY_HALF_DAYS / (PERSONAL_RECENCY_HALF_DAYS + days))
        )
        comfort_pp = PERSONAL_COMFORT_MAX_PP * (games / (games + PERSONAL_COMFORT_HALF)) * recency
        return row["score"] + perf_pp + comfort_pp

    pool_rows = [(idx, row) for idx, row in enumerate(ranking) if row["championId"] in pool_stats]
    best_pool_pick = (
        max(
            pool_rows,
            key=lambda item: (
                pool_score(item[1]),
                pool_stats[item[1]["championId"]][0],
                -item[0],
            ),
        )[1]["championId"]
        if pool_rows
        else None
    )
    return {
        "scope": "C4 · simulated responses",
        "roleInference": inference,
        "ranking": ranking,
        "swap": swap,
        "bestOverallBan": best(0),
        "bestLaneBan": best(1),
        "postLock": None,
        "bestOverallPick": ranking[0]["championId"] if ranking else None,
        "bestPoolPick": best_pool_pick,
        "sparseHistory": sum(pool.values()) - len(pool) < 10,
    }
