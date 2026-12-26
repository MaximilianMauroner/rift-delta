"""Replay observed C2 prefixes for individual event and gold interventions."""

import numpy as np

from ..lake.timeline import LiveState, event_json
from ..world_model.features import INDEX, PLAYER, SCALE, encode, mask_history
from ..world_model.products import counterfactual_path
from .impact import OBJECTIVES, economic_interventions


def replay(runtime, data, rows, store, form=None):
    """form: FormStream rows per slot (`features.match_form`), as `read_games` merges in training."""
    match, frames, events, history = rows
    game = encode(match, frames, history, data, runtime.role_prior, events=events, form=form)
    x = game.x
    economy = np.repeat(x[2:], 10, axis=0)
    economy[:, :, INDEX["total_gold"]] = (
        economic_interventions(frames).reshape(-1, 10) / SCALE[PLAYER.index("total_gold")]
    )
    points, prefixes = [], []
    state = LiveState(store)
    boundaries = {}
    previous = None

    def boundary(event):
        idx = event["frame_idx"]
        if not idx:
            return 0
        t = event["timestamp_ms"]
        points.append(
            dict(
                frames[idx - 1],
                **state.snapshot(t),
                timestamp_ms=t,
                total_gold=gold.copy(),
                current_gold=cash.copy(),
            )
        )
        prefixes.append(idx + 1)
        return len(x) + len(economy) + len(points)

    for event in events:
        idx = event["frame_idx"]
        raw = event_json(event)
        if idx != previous and idx:
            anchor = frames[idx - 1]
            gold = anchor["total_gold"].copy()
            cash = anchor["current_gold"].copy()
            previous = idx

        credit = event["event_type"] in OBJECTIVES | {"CHAMPION_KILL"}
        if credit:
            before = boundary(event)
        state.apply(raw)
        pid = event["killer_id"] or event["participant_id"]
        if idx and pid:
            amount = (event["gold_delta"] or 0) + raw.get("shutdownBounty", 0)
            cash[pid - 1] += amount
            if not event["event_type"].startswith("ITEM_"):
                gold[pid - 1] += amount
        if credit:
            boundaries[f"{idx}/{event['event_idx']}"] = [before, boundary(event)]
    # Row zero is pregame. The isolated champion-only branch has no prefix.
    states = np.concatenate(
        (
            mask_history(x[:1], np.zeros(10)),
            economy,
            encode(
                match, points, history, data, runtime.role_prior, events=events, form=form
            ).x[1:],
        )
    )
    lengths = [0, *np.repeat(np.arange(2, len(x)), 10), *prefixes]
    probs = runtime.branch_probabilities(x, states, lengths)
    curve = {}
    for frame, prob in zip(frames, probs[1 : len(x)], strict=True):
        second = frame["timestamp_ms"] // 1000
        curve[second] = dict(second=second, blueProb=float(prob))
    return game, dict(
        patch=match["patch"],
        timelineCurve=list(curve.values()),
        boundaries={k: [float(probs[i]), float(probs[j])] for k, (i, j) in boundaries.items()},
        economy=[
            dict(
                participant_id=i % 10 + 1,
                before=float(probs[len(x) + 1 + i]),
                after=float(probs[2 + i // 10]),
            )
            for i in range(len(economy))
        ],
        championOnlyProb=float(probs[len(x)]),
        pregameWithHistoryProb=float(probs[0]),
    )


def simulation(runtime, game, data, change, pid, rows, catalog):
    match, frames, events, _ = rows
    slot = pid - 1
    second = round(60 * change.get("minute", 0))
    detail = dict(second=second, playerId=str(pid))
    item_slot = None
    if "itemId" in change:
        purchase = next(
            (
                e
                for e in events
                if e["event_type"] == "ITEM_PURCHASED"
                and e["participant_id"] == pid
                and e["timestamp_ms"] // 1000 == second
                and e["item_id"] == change.get("from", e["item_id"])
            ),
            None,
        )
        if purchase is None:
            raise ValueError("Unknown purchase")
        old, new = purchase["item_id"], change["itemId"]
        start = purchase["frame_idx"] + 1
        item_slot = frames[start - 1]["items"][slot].index(old)
        detail.update(
            kind="item",
            item=catalog.items[old].name,
            itemId=old,
            replacement=catalog.items[new].name,
        )
    else:
        new = change["championId"]
        if new in match["champions"]:
            raise ValueError("Duplicate champion")
        start = (
            int(np.searchsorted([f["timestamp_ms"] for f in frames], second * 1000)) + 1
            if second
            else 0
        )
        detail.update(kind="champion", championId=new)
    sim = runtime.probability(counterfactual_path(game, data, slot, start, new, item_slot))
    curve = {f["timestamp_ms"] // 1000: float(p) for f, p in zip(frames, sim[1:])}
    return dict(
        isSimulation=True,
        label="Simulation",
        change=detail,
        timelineCurve=[dict(second=t, blueProb=p) for t, p in curve.items()],
    )
