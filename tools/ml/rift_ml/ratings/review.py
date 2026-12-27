"""Join retained lake rows to verified C2 replay predictions by event identity."""

from collections import defaultdict

import pyarrow.compute as pc
import pyarrow.parquet as pq

from ..contracts.soloq_schema import ROLES
from .impact import OBJECTIVES, attribute, conversion, title


class MatchIndex:
    """Map match IDs to contiguous slices without retaining the event payloads."""

    def __init__(self, lake):
        self.lake = lake
        self.slices = defaultdict(list)
        for table in ("matches", "frames", "events", "history"):
            source = pq.ParquetFile(lake / f"{table}.parquet")
            for i in range(source.num_row_groups):
                ids = source.read_row_group(i, columns=["match_id"])[0].combine_chunks()
                runs = pc.run_end_encode(ids)
                start = 0
                for mid, end in zip(runs.values.to_pylist(), runs.run_ends.to_pylist()):
                    self.slices[table, mid].append((i, start, end - start))
                    start = end

    def read(self, mid, table):
        rows = []
        source = pq.ParquetFile(self.lake / f"{table}.parquet")
        for group, start, length in self.slices.get((table, mid), ()):
            rows.extend(source.read_row_group(group).slice(start, length).to_pylist())
        return rows


def read_match(lake, mid, table):
    if isinstance(lake, MatchIndex):
        return lake.read(mid, table)
    return pq.read_table(lake / f"{table}.parquet", filters=[("match_id", "=", mid)]).to_pylist()


def load_match(lake, mid):
    matches = read_match(lake, mid, "matches")
    if not matches or not matches[0]["has_timeline"]:
        return None
    frames = sorted(read_match(lake, mid, "frames"), key=lambda f: f["frame_idx"])
    events = sorted(read_match(lake, mid, "events"), key=lambda e: e["event_idx"])
    history = sorted(read_match(lake, mid, "history"), key=lambda h: h["player_slot"])
    return matches[0], frames, events, history


def observations(match, frames, events, history, pregame):
    lane = max((f for f in frames if f["timestamp_ms"] <= 600000), key=lambda f: f["timestamp_ms"])
    end = frames[-1]
    duration = match["duration_s"] / 60
    for i, role in enumerate(match["roles"]):
        j = match["roles"].index(role, 5 if i < 5 else 0)
        team = slice(0, 5) if i < 5 else slice(5, 10)
        participation = sum(
            e.get("killer_id") == i + 1 or i + 1 in (e.get("assisting_ids") or [])
            for e in events
            if e["event_type"] in OBJECTIVES
        )
        yield dict(
            champion=match["champions"][i],
            role=ROLES.index(role),
            patch=int(match["patch"].replace(".", "")),
            rank=history[i]["pregame_rank_mmr"],
            matchup=match["champions"][j],
            pregame_prob=pregame if i < 5 else 1 - pregame,
            duration=duration,
            lane_gold_diff=lane["total_gold"][i] - lane["total_gold"][j],
            gold_per_minute=end["total_gold"][i] / duration,
            kill_participation=(end["kills"][i] + end["assists"][i])
            / max(1, sum(end["kills"][team])),
            wards_per_minute=sum(
                e["event_type"] == "WARD_PLACED" and e.get("participant_id") == i + 1
                for e in events
            )
            / duration,
            objective_participation=participation,
        )


def review(model, lake, mid, replay, catalog, duo=None, rows=None):
    if rows is None:
        rows = load_match(lake, mid)
    match, frames, events, history = rows
    curve = replay["timelineCurve"]
    boundaries = replay["boundaries"]
    for e in events:
        if e["event_type"] in OBJECTIVES | {"CHAMPION_KILL"}:
            e["before"], e["after"] = boundaries[f"{e['frame_idx']}/{e['event_idx']}"]
    impact, shared, ledger = attribute(
        curve[0]["blueProb"], curve[-1]["blueProb"], events, replay["economy"], model.impact_grid
    )
    # Training scores against the full prediction, which can know ranks without earlier games.
    full = replay.get("pregameWithHistoryProb")
    pregame = full if any(h["games"] for h in history) else None
    rows = observations(
        match,
        frames,
        events,
        history,
        full if full is not None else replay["championOnlyProb"],
    )
    players = []
    for i, row in enumerate(rows):
        purchases = []
        for e in events:
            if e["event_type"] == "ITEM_PURCHASED" and e["participant_id"] == i + 1:
                item = catalog.items.get(e["item_id"])
                purchases.append(
                    dict(
                        second=e["timestamp_ms"] // 1000,
                        **({"itemId": e["item_id"]} if e["item_id"] is not None else {}),
                        item=item.name if item else f"Item #{e['item_id']}",
                    )
                )
        players.append(
            dict(
                playerId=str(i + 1),
                championId=row["champion"],
                side="Blue" if i < 5 else "Red",
                role=ROLES[row["role"]],
                missingHistory=not history[i]["games"],
                performance=model.performance(row),
                impact=impact[i + 1],
                purchases=purchases,
            )
        )
    # The last frame in a display second supplies its probability. Saved
    # curves without a matching frame still use the recorded second.
    ends = {f["timestamp_ms"] // 1000: f["timestamp_ms"] for f in frames}
    moments = []
    for prev, point in zip(curve, curve[1:]):
        lo = ends.get(prev["second"], prev["second"] * 1000)
        hi = ends.get(point["second"], point["second"] * 1000)
        relevant = [
            e
            for e in events
            if "after" in e and lo < e["timestamp_ms"] <= hi
        ]
        relevant.sort(key=lambda e: -abs(e["after"] - e["before"]))
        deaths = [
            abs(e["after"] - e["before"]) for e in relevant if e["event_type"] == "CHAMPION_KILL"
        ]
        moments.append(
            dict(
                second=point["second"],
                title=title(relevant[0]) if relevant else "State change",
                deltaPp=100 * (point["blueProb"] - prev["blueProb"]),
                deathCostPp=100 * max(deaths, default=0),
                crossMap=", ".join(title(e) for e in relevant[1:4])
                or "No other recorded objective or kill",
            )
        )
    return dict(
        matchId=mid,
        scope="C5 · C2 replay",
        timelineCurve=curve,
        players=players,
        sharedTeamImpact=shared,
        championOnlyProb=replay["championOnlyProb"],
        pregameWithHistoryProb=pregame,
        ledger=ledger,
        decisiveMoments=sorted(moments, key=lambda m: -abs(m["deltaPp"]))[:3],
        conversion=conversion(frames, events, duo),
    )


def replay_predictions(frames, events, predict, champion_only, with_history=None):
    """C2 adapter takes the latest observed frame and only its subsequent events.

    Timestamp ties follow Riot event order. The frame at the event timestamp
    already contains those events, so boundary calls use the preceding frame.
    """
    from .impact import economic_drift

    timeline = []
    boundaries = {}
    events = sorted(events, key=lambda e: (e["timestamp_ms"], e["event_idx"]))
    cursor = 0
    previous = None
    for frame in frames:
        pending = []
        while cursor < len(events) and events[cursor]["timestamp_ms"] <= frame["timestamp_ms"]:
            e = events[cursor]
            if e["event_type"] in OBJECTIVES | {"CHAMPION_KILL"}:
                before = float(predict(previous, tuple(pending)))
                after = float(predict(previous, (*pending, e)))
                boundaries[f"{e['frame_idx']}/{e['event_idx']}"] = [before, after]
            pending.append(e)
            cursor += 1
        point = dict(second=frame["timestamp_ms"] // 1000, blueProb=float(predict(frame, ())))
        if timeline and point["second"] == timeline[-1]["second"]:
            timeline[-1] = point
        else:
            timeline.append(point)
        previous = frame
    economy = list(economic_drift(frames, lambda frame: float(predict(frame, ()))))
    return dict(
        boundaries=boundaries,
        timelineCurve=timeline,
        economy=economy,
        championOnlyProb=champion_only,
        pregameWithHistoryProb=with_history,
    )
