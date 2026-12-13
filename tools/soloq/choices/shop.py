"""Observed shop opportunities with the same inventory, budget, minute band and lane lead."""

from collections import Counter, defaultdict
from math import hypot


def shop_visits(record, players, states, catalog):
    """Treat no purchase in the next ten seconds as waiting only at an observed fountain visit."""
    frames = record["timeline"]["info"]["frames"]
    for state, following in zip(states, frames[1:]):
        if state.minute < 2 or following["timestamp"] - state.timestamp_ms < 10000:
            continue
        events = defaultdict(list)
        for event in following.get("events", []):
            if (
                event["type"].startswith("ITEM_")
                and state.timestamp_ms < event.get("timestamp", 0) <= state.timestamp_ms + 10000
            ):
                events[event.get("participantId")].append(event)
        slots = state.blue_players + state.red_players
        for i, (p, slot) in enumerate(zip(players, slots, strict=True)):
            fountain = (400, 400) if i < 5 else (14400, 14400)
            if (
                slot.current_gold < 300
                or not (slot.x and slot.y)
                or hypot(slot.x - fountain[0], slot.y - fountain[1]) > 800
            ):
                continue
            actions = events[p["participantId"]]
            if any(ev["type"] in ("ITEM_UNDO", "ITEM_SOLD") for ev in actions):
                continue
            item = next((ev["itemId"] for ev in actions if ev["type"] == "ITEM_PURCHASED"), 0)
            if item and (
                item not in catalog.items
                or catalog.items[item].tier not in ("component", "boot", "legendary")
            ):
                continue
            lead = slot.total_gold - slots[(i + 5) % 10].total_gold
            key = (
                int(state.minute // 5),
                int(slot.current_gold // 250),
                int(lead // 500),
                tuple(sorted(slot.items)),
            )
            yield (slot.champion_id, slot.role), key, item, int(p["win"]), p["puuid"]


def summarize_visits(visits, catalog):
    strata = defaultdict(lambda: defaultdict(Counter))
    for group, key, item, win, player in visits:
        strata[group, key][item].update([(player, win)])
    result = defaultdict(list)
    for (group, key), arms in strata.items():
        minute, budget, lead, inventory = key
        for item, counts in arms.items():
            if not item or not arms.get(0) or catalog.items[item].gold_total > budget * 250:
                continue

            def summary(cells):
                return {
                    "games": sum(cells.values()),
                    "players": len({p for p, _ in cells}),
                    "wins": sum(n * won for (_, won), n in cells.items()),
                }

            result[group].append(
                {
                    "itemId": item,
                    "inventory": inventory,
                    "minuteFrom": minute * 5,
                    "goldFrom": budget * 250,
                    "leadFrom": lead * 500,
                    "buy": summary(counts),
                    "wait": summary(arms[0]),
                    "confidenceTier": "Descriptive",
                }
            )
    return dict(result)


def remaining_cost(item, bag, items):
    """Apply each owned component at most once, including nested recipe branches."""
    inventory = Counter(bag)

    def credit(part):
        details = items.get(str(part))
        if not details:
            return 0
        if inventory[part]:
            inventory[part] -= 1
            return details[1]
        return sum(credit(child) for child in details[2])

    _, price, components, _ = items[str(item)]
    return max(0, price - sum(credit(child) for child in components))


def supported_pairs(visits, items):
    """Group living fountain snapshots by observed alternatives and common budget."""
    strata = defaultdict(lambda: defaultdict(list))
    for j, v in enumerate(visits):
        item = int(v["item"])
        if item and items.get(str(item), [None])[-1] not in (
            "component",
            "boot",
            "legendary",
        ):
            continue
        key = (
            int(v["minute"]) // 5,
            int(v["cash"]) // 250,
            int(v["lead"]) // 500,
            tuple(int(x) for x in v["bag"] if x),
        )
        strata[key][item].append(j)
    for key, arms in strata.items():
        if len(arms) < 2:
            continue
        for a in sorted(arms):
            for b in sorted(arms):
                if a >= b:
                    continue
                required = max(remaining_cost(i, key[-1], items) for i in (a, b) if i)
                valid = [[j for j in arms[i] if visits[j]["cash"] >= required] for i in (a, b)]
                if all(valid):
                    yield key, a, b, valid
