"""Replay observed C2 prefixes for individual event and gold interventions."""

import numpy as np
import orjson

from ..lake.timeline import LiveState
from ..world_model.features import INDEX, PLAYER, SCALE, encode
from ..world_model.products import (
    gold_and_objective_values,
    scaling_curves,
    simulate_counterfactual,
)
from .impact import OBJECTIVES, economic_drift


def replay(runtime, data, rows, store):
    match, frames, events, history = rows
    game = encode(match, frames, history, data)
    pred = runtime.predict({"players": game.x})
    curve = {}
    for frame, prob in zip(frames, pred["timeline"], strict=True):
        second = frame["timestamp_ms"] // 1000
        curve[second] = dict(second=second, blueProb=float(prob))

    def predict(frame):
        t = frame["frame_idx"]
        if frame is frames[t]:
            return pred["timeline"][t]
        x = game.x[: t + 2].copy()
        x[-1, :, INDEX["total_gold"]] = (
            np.array(frame["total_gold"]) / SCALE[PLAYER.index("total_gold")]
        )
        return runtime.probability(x)[-1]

    state = LiveState(store)
    boundaries = {}
    previous = None
    for event in events:
        idx = event["frame_idx"]
        raw = orjson.loads(event["raw_json"])
        if idx != previous and idx:
            anchor = frames[idx - 1]
            gold = anchor["total_gold"].copy()
            cash = anchor["current_gold"].copy()
            previous = idx

        def boundary():
            if not idx:
                return float(pred["with_history"][0])
            t = event["timestamp_ms"]
            f = dict(
                anchor, **state.snapshot(t), timestamp_ms=t, total_gold=gold, current_gold=cash
            )
            point = encode(match, [f], history, data).x[-1:]
            return float(runtime.probability(np.concatenate([game.x[: idx + 1], point]))[-1])

        credit = event["event_type"] in OBJECTIVES | {"CHAMPION_KILL"}
        if credit:
            before = boundary()
        state.apply(raw)
        pid = event["killer_id"] or event["participant_id"]
        if idx and pid:
            amount = (event["gold_delta"] or 0) + raw.get("shutdownBounty", 0)
            cash[pid - 1] += amount
            if not event["event_type"].startswith("ITEM_"):
                gold[pid - 1] += amount
        if credit:
            boundaries[f"{idx}/{event['event_idx']}"] = [before, boundary()]
    return game, dict(
        patch=match["patch"],
        timelineCurve=list(curve.values()),
        boundaries=boundaries,
        economy=list(economic_drift(frames, predict)),
        championOnlyProb=float(pred["champion_only"][0]),
        pregameWithHistoryProb=float(pred["with_history"][0]),
    )


def products(runtime, game, data, body, rows, catalog):
    match, frames, events, _ = rows
    change = body.get("whatIf") or {}
    pid = change.get("participantId", body.get("participantId", 1))
    if not 1 <= pid <= 10:
        raise ValueError("Invalid participant")
    slot = pid - 1
    picks = body.get("scalingChampions") or [match["champions"][slot]]
    scaling = scaling_curves(runtime, game, data, slot, picks)
    result = dict(
        scaling={
            key: {str(c): p.tolist() for c, p in group.items()} for key, group in scaling.items()
        },
        values=gold_and_objective_values(
            runtime, game, body.get("frame", min(16, len(frames))), slot // 5
        ),
    )
    if not change:
        return result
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
            kind="item", item=catalog.items[old].name, replacement=catalog.items[new].name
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
    sim = simulate_counterfactual(runtime, game, data, slot, start, new, item_slot)
    curve = {f["timestamp_ms"] // 1000: float(p) for f, p in zip(frames, sim["simulated"][1:])}
    result["simulation"] = dict(
        isSimulation=True,
        label="Simulation",
        change=detail,
        timelineCurve=[dict(second=t, blueProb=p) for t, p in curve.items()],
    )
    return result
