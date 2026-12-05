import { describe, expect, test } from "vitest";
import {
  applyInventoryEvent,
  checkGoldLedgerIntervals,
  computeRemainingRecipeCost,
  replayParticipantInventory,
} from "../../scripts/dps/ingestion/inventory.ts";
import type { RiotItemEvent } from "../../src/domains/dps/observation-types.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";

function item(id: number, goldTotal: number, fromIds: number[] = []): StaticItemShape {
  return { id, name: `Item ${id}`, goldTotal, fromIds, intoIds: [], tags: [], purchasable: true, maps: { "11": true } };
}
const items = new Map([
  item(1, 350), item(2, 400), item(3, 1000, [1, 1]), item(4, 2000, [3, 2]),
  item(5, 1800, [1, 2]), item(6, 2500, [3, 1]), item(7, 100),
].map((row) => [row.id, row]));
function event(type: string, timestamp: number, itemId?: number): RiotItemEvent {
  return { type, timestamp, itemId };
}
const undo = (timestamp: number, beforeId: number, afterId = 0): RiotItemEvent => ({ type: "ITEM_UNDO", timestamp, beforeId, afterId });

const combine = [event("ITEM_PURCHASED", 10, 1), event("ITEM_PURCHASED", 20, 1),
  event("ITEM_DESTROYED", 30, 1), event("ITEM_DESTROYED", 30, 1), event("ITEM_PURCHASED", 30, 3)];

describe("transactional inventory replay", () => {
  test("preserves the stateless legacy entry point", () => {
    expect(applyInventoryEvent([1], event("ITEM_PURCHASED", 1, 2))).toEqual([1, 2]);
    expect(applyInventoryEvent([1, 1], event("ITEM_SOLD", 2, 1))).toEqual([1]);
    expect(applyInventoryEvent([2], undo(3, 2, 1))).toEqual([1]);
  });
  test("records purchases and duplicate-component combines as exact transactions", () => {
    const result = replayParticipantInventory(combine, items);
    expect(result.finalBag).toEqual([3]);
    expect(result.ambiguities).toEqual([]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([350, 350, 300]);
    expect(result.transactions[2]).toMatchObject({ eventIndexes: [2, 3, 4], consumedComponents: [1, 1], inventoryBefore: [1, 1], inventoryAfter: [3] });
    expect(result.timeline).toHaveLength(5);
  });
  test("replays multi-tier combines and unwinds each transaction", () => {
    const result = replayParticipantInventory([...combine, event("ITEM_PURCHASED", 40, 2),
      event("ITEM_DESTROYED", 50, 3), event("ITEM_DESTROYED", 50, 2), event("ITEM_PURCHASED", 50, 4),
      undo(60, 4), undo(70, 2), undo(80, 3)], items);
    expect(result.finalBag).toEqual([1, 1]);
    expect(result.ambiguities).toEqual([]);
    expect(result.transactions.filter((row) => row.kind === "undo").map((row) => row.goldDelta)).toEqual([-600, -400, -300]);
  });
  test("combines directly from recursive leaves and restores them on undo", () => {
    const result = replayParticipantInventory([event("ITEM_DESTROYED", 1, 1), event("ITEM_DESTROYED", 1, 1),
      event("ITEM_DESTROYED", 1, 2), event("ITEM_PURCHASED", 1, 4), undo(2, 4)], items, { initialInventory: [1, 1, 2] });
    expect(result.finalBag).toEqual([1, 1, 2]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([900, -900]);
  });
  test("undoes a sale and reverses the actual refund", () => {
    const result = replayParticipantInventory([event("ITEM_PURCHASED", 1, 1), event("ITEM_SOLD", 2, 1), undo(3, 0, 1)], items);
    expect(result.finalBag).toEqual([1]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([350, -245, 245]);
    expect(result.ambiguities).toEqual([]);
  });
  test("flags the patch 26.15 zero-ID undo without fabricating inventory", () => {
    const result = replayParticipantInventory([event("ITEM_PURCHASED", 1, 1), undo(2, 0, 0)], items);
    expect(result.finalBag).toEqual([1]);
    expect(result.ambiguities).toMatchObject([{ timestampMs: 2, reason: "zero_id_undo", eventIndex: 1 }]);
    expect(result.firstAmbiguousTimestampMs).toBe(2);
  });
  test.each(["ITEM_SOLD", "ITEM_DESTROYED"])("flags missing-item %s", (type) => {
    const result = replayParticipantInventory([event(type, 10, 1)], items);
    expect(result.ambiguities).toMatchObject([{ timestampMs: 10, reason: "missing_item" }]);
  });
  test("does not undo a mismatched purchase even when that item is in the bag", () => {
    const result = replayParticipantInventory([event("ITEM_PURCHASED", 1, 1), event("ITEM_PURCHASED", 2, 2), undo(3, 1)], items);
    expect(result.finalBag).toEqual([1, 2]);
    expect(result.ambiguities[0]?.reason).toBe("undo_mismatch");
  });
  test("flags a stack match whose item has since been destroyed", () => {
    const result = replayParticipantInventory([event("ITEM_PURCHASED", 1, 1), event("ITEM_DESTROYED", 2, 1), undo(3, 1)], items);
    expect(result.finalBag).toEqual([]);
    expect(result.ambiguities[0]?.reason).toBe("undo_mismatch");
  });
  test("never restores a phantom component after a malformed combine", () => {
    const result = replayParticipantInventory([event("ITEM_DESTROYED", 1, 1), event("ITEM_DESTROYED", 1, 1),
      event("ITEM_PURCHASED", 1, 3), undo(2, 3)], items, { initialInventory: [1] });
    expect(result.finalBag).toEqual([1]);
    expect(result.ambiguities[0]?.reason).toBe("missing_item");
    expect(result.transactions[0]?.consumedComponents).toEqual([1]);
  });
  test("a missing sale cannot create an undoable transaction", () => {
    const result = replayParticipantInventory([event("ITEM_SOLD", 1, 1), undo(2, 0, 1)], items);
    expect(result.finalBag).toEqual([]);
    expect(result.ambiguities.map((row) => row.reason)).toEqual(["missing_item", "undo_mismatch"]);
  });
  test("sorts timestamps without changing raw order at equal timestamps", () => {
    const result = replayParticipantInventory([event("ITEM_SOLD", 20, 1), event("ITEM_PURCHASED", 10, 2),
      event("ITEM_PURCHASED", 20, 1)], items);
    expect(result.timeline.map((row) => row.eventIndex)).toEqual([1, 0, 2]);
    expect(result.ambiguities[0]).toMatchObject({ reason: "missing_item", timestampMs: 20 });
    expect(result.finalBag).toEqual([2, 1]);
  });
  test.each([NaN, Infinity, -1, 101])("records invalid timestamp %s and censors conservatively", (timestamp) => {
    const result = replayParticipantInventory([event("ITEM_PURCHASED", timestamp, 1)], items, { maxTimestampMs: 100 });
    expect(result.ambiguities[0]?.reason).toBe("invalid_timestamp");
    expect(result.ambiguities[0]?.timestampMs).toBe(timestamp);
    expect(result.finalBag).toEqual([]);
    expect(result.firstAmbiguousTimestampMs).not.toBeNull();
  });
});

describe("remaining recipe cost", () => {
  test("consumes duplicate components and multi-tier subtrees once", () => {
    expect(computeRemainingRecipeCost(4, [1, 1, 2], items)).toMatchObject({ totalCost: 2000, ownedComponentValue: 1100, remainingCost: 900, consumedComponents: [1, 1, 2], slotsNeeded: 0, legal: true });
    expect(computeRemainingRecipeCost(4, [3, 1], items)).toMatchObject({ ownedComponentValue: 1000, remainingCost: 1000, consumedComponents: [3] });
    expect(computeRemainingRecipeCost(3, [1], items).remainingCost).toBe(650);
  });
  test("allocates components globally rather than greedily consuming a shared leaf", () => {
    expect(computeRemainingRecipeCost(6, [3, 1], items)).toMatchObject({ consumedComponents: [3, 1], remainingCost: 1150 });
    // One sword must go to the direct branch when the other branch can use the completed parent.
    expect(computeRemainingRecipeCost(6, [1, 3], items).ownedComponentValue).toBe(1350);
  });
  test("values shared components separately for each fork and ignores unrelated items", () => {
    const inventory = [1, 2, 7];
    expect(computeRemainingRecipeCost(4, inventory, items).remainingCost).toBe(1250);
    expect(computeRemainingRecipeCost(5, inventory, items).remainingCost).toBe(1050);
    expect(computeRemainingRecipeCost(5, [3, 7], items).ownedComponentValue).toBe(0);
    expect(inventory).toEqual([1, 2, 7]);
  });
  test("checks final slots after consuming components and excludes trinket slots", () => {
    expect(computeRemainingRecipeCost(4, [7, 7, 7, 7, 7, 7], items)).toMatchObject({ slotsNeeded: 1, legal: false });
    expect(computeRemainingRecipeCost(4, [1, 7, 7, 7, 7, 7], items)).toMatchObject({ slotsNeeded: 0, legal: true });
    const withTrinket = new Map(items).set(8, { ...item(8, 0), tags: ["Trinket"] });
    expect(computeRemainingRecipeCost(4, [7, 7, 7, 7, 7, 8], withTrinket).legal).toBe(true);
    expect(computeRemainingRecipeCost(4, [4], items)).toMatchObject({ remainingCost: 0, slotsNeeded: 0 });
  });
  test("rejects unknown, cyclic, negative-cost and nonpurchasable recipes", () => {
    expect(computeRemainingRecipeCost(99, [], items).legal).toBe(false);
    expect(computeRemainingRecipeCost(4, [], new Map(items).set(3, item(3, 1000, [4]))).legal).toBe(false);
    expect(computeRemainingRecipeCost(4, [], new Map(items).set(4, item(4, 1, [3]))).legal).toBe(false);
    expect(computeRemainingRecipeCost(4, [], new Map(items).set(4, { ...item(4, 2000), purchasable: false })).legal).toBe(false);
  });
});

describe("minute gold conservation", () => {
  const frames = [
    { timestamp: 0, totalGold: 500, currentGold: 500 },
    { timestamp: 60_000, totalGold: 2000, currentGold: 1000 },
    { timestamp: 120_000, totalGold: 2300, currentGold: 2000 },
    { timestamp: 180_000, totalGold: 2500, currentGold: 1500 },
  ];
  const events = [...combine, event("ITEM_SOLD", 90_000, 3), undo(150_000, 0, 3)];
  test("conserves purchase, combine, sale, and sale undo across intervals", () => {
    const result = checkGoldLedgerIntervals(frames, events, items, { tolerance: 0 });
    expect(result.intervals.map((row) => row.expectedSpent)).toEqual([1000, -700, 700]);
    expect(result.intervals.every((row) => row.passed)).toBe(true);
    expect(result.firstDivergentTimestampMs).toBeNull();
  });
  test("conserves a combine undo refund across minute boundaries", () => {
    const result = checkGoldLedgerIntervals([
      { timestamp: 0, totalGold: 2000, currentGold: 2000 },
      { timestamp: 60_000, totalGold: 2000, currentGold: 1000 },
      { timestamp: 120_000, totalGold: 2000, currentGold: 1300 },
    ], [...combine, undo(90_000, 3)], items, { tolerance: 0 });
    expect(result.intervals.map((row) => row.expectedSpent)).toEqual([1000, -300]);
    expect(result.firstDivergentTimestampMs).toBeNull();
  });
  test("localizes divergence and preserves the earlier valid interval", () => {
    const result = checkGoldLedgerIntervals(frames.map((frame, index) => index === 2 ? { ...frame, currentGold: 1950 } : frame), events, items);
    expect(result.intervals.map((row) => row.passed)).toEqual([true, false, false]);
    expect(result.intervals[1]?.residual).toBe(50);
    expect(result.firstDivergentTimestampMs).toBe(60_000);
  });
  test("assigns boundary events to the interval ending there exactly once", () => {
    const result = checkGoldLedgerIntervals([{ timestamp: 0, totalGold: 500, currentGold: 500 },
      { timestamp: 60_000, totalGold: 500, currentGold: 150 }, { timestamp: 120_000, totalGold: 500, currentGold: 150 }],
    [event("ITEM_PURCHASED", 60_000, 1)], items, { tolerance: 0 });
    expect(result.intervals.map((row) => row.expectedSpent)).toEqual([350, 0]);
    expect(result.firstDivergentTimestampMs).toBeNull();
  });
  test("allows explicit free grants and transform adjustments and reverses adjusted costs", () => {
    const result = checkGoldLedgerIntervals([{ timestamp: 0, totalGold: 500, currentGold: 500 },
      { timestamp: 60_000, totalGold: 500, currentGold: 500 }],
    [event("ITEM_PURCHASED", 10, 1), event("ITEM_PURCHASED", 20, 2), undo(30, 2)], items,
    { freeItemIds: [1], adjustTransaction: (transaction) => transaction.itemId === 2 ? { goldDelta: 0, note: "quest transform" } : undefined });
    expect(result.intervals[0]).toMatchObject({ expectedSpent: 0, passed: true });
    expect(result.intervals[0]?.notes).toEqual(["allowlisted free grant/transform", "quest transform"]);
    expect(replayParticipantInventory([event("ITEM_PURCHASED", 10, 1), undo(20, 1)], items,
      { freeItemIds: [1], adjustTransaction: () => ({ goldDelta: 100, note: "explicit price" }) })
      .transactions.map((row) => row.goldDelta)).toEqual([100, -100]);
  });
  test("does not backdate a later non-finite timestamp into earlier intervals", () => {
    const result = checkGoldLedgerIntervals(frames, [...events, event("ITEM_PURCHASED", Number.NaN, 7)], items, { tolerance: 0 });
    expect(result.intervals.every((row) => row.passed)).toBe(true);
    expect(result.firstDivergentTimestampMs).toBeNull();
  });
  test("uses configurable refunds and tolerance but fails ambiguous replays and missing minute frames", () => {
    expect(replayParticipantInventory([event("ITEM_SOLD", 1, 1)], items, { initialInventory: [1], sellRefundRatio: 0.5 }).transactions[0]?.goldDelta).toBe(-175);
    const clean = [{ timestamp: 0, totalGold: 0, currentGold: 0 }, { timestamp: 60_000, totalGold: 8, currentGold: 0 }];
    expect(checkGoldLedgerIntervals(clean, [], items).intervals[0]?.passed).toBe(true);
    expect(checkGoldLedgerIntervals([clean[0]!, { ...clean[1]!, timestamp: 60_016 }], [], items).intervals[0]?.passed).toBe(true);
    expect(checkGoldLedgerIntervals(clean, [undo(30_000, 0)], items).intervals[0]?.passed).toBe(false);
    expect(checkGoldLedgerIntervals([clean[0]!, { ...clean[1]!, timestamp: 120_000 }], [], items).intervals[0]?.passed).toBe(false);
  });
});

describe("Timeline-V5 engine items", () => {
  const liveItems = new Map([
    { ...item(1203, 0), purchasable: false, tags: ["Lane"] },
    { ...item(1207, 0), purchasable: false, tags: ["Lane"] },
    { ...item(1208, 0), purchasable: false, tags: ["Lane"] },
    { ...item(2001, 60), purchasable: false },
    { ...item(2002, 60), purchasable: false },
    { ...item(2010, 50), purchasable: false, goldSell: 5 },
    { ...item(2151, 50), purchasable: false, tags: ["Consumable"] },
    { ...item(3340, 0), tags: ["Trinket", "Vision"] },
    { ...item(3513, 0), purchasable: false, tags: ["Trinket"] },
    { ...item(3865, 400), tags: ["GoldPer", "Vision"], goldSell: 160 },
    { ...item(3866, 400), purchasable: false, tags: ["GoldPer", "Vision"] },
    { ...item(3867, 400), purchasable: false, tags: ["GoldPer", "Vision"], intoIds: [3870] },
    { ...item(3870, 400, [3867]), purchasable: false, tags: ["GoldPer", "Vision"] },
    { ...item(2055, 75), tags: ["Consumable", "Vision"], goldSell: 30 },
    { ...item(2139, 500), tags: ["Consumable"] },
    { ...item(1001, 300), tags: ["Boots"], intoIds: [3020] },
    { ...item(2422, 300), purchasable: false, tags: ["Boots"], intoIds: [3020] },
    { ...item(3020, 1100, [1001]), tags: ["Boots"], intoIds: [3175] },
    { ...item(3175, 1100, [3020]), tags: ["Boots"] },
    item(1101, 450),
    { ...item(1055, 450), goldSell: 180 },
    { ...item(2031, 150), goldSell: 60, tags: ["Consumable"] },
    item(1052, 400), item(1029, 300), item(1058, 1200),
    { ...item(2420, 1600, [1052, 1029, 1052]), intoIds: [3157] },
    { ...item(2421, 1600, [1052, 1029, 1052]), purchasable: true, intoIds: [3157] },
    item(3157, 3250, [1058, 2420]),
  ].map((row) => [row.id, row]));

  test("accepts unreported quest, rune, trinket and consumable grants without charging their nominal value", () => {
    const result = replayParticipantInventory([
      ...[1203, 2001, 2002, 2010, 2151, 3340, 3513, 3866, 3867, 2139]
        .map((id, index) => event("ITEM_DESTROYED", index + 1, id)),
      event("ITEM_PURCHASED", 20, 2151), event("ITEM_DESTROYED", 21, 2151),
      event("ITEM_PURCHASED", 22, 3870),
    ], liveItems);
    expect(result.ambiguities).toEqual([]);
    expect(result.finalBag).toEqual([3870]);
    expect(result.transactions.every((row) => row.goldDelta === 0)).toBe(true);
    expect(result.firstAmbiguousTimestampMs).toBeNull();
  });

  test("undoes a free trinket without blocking the next paid purchase undo", () => {
    const events = [event("ITEM_PURCHASED", 10, 1101), event("ITEM_PURCHASED", 20, 3340),
      { ...undo(30, 0, 3340), goldGain: 0 }, { ...undo(40, 1101), goldGain: 450 }];
    const result = replayParticipantInventory(events, liveItems);
    expect(result.ambiguities).toEqual([]);
    expect(result.finalBag).toEqual([]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([450, 0, 0, -450]);
    expect(result.transactions.at(-1)?.undoOf).toBe(0);
    expect(checkGoldLedgerIntervals([
      { timestamp: 0, totalGold: 500, currentGold: 500 },
      { timestamp: 60_000, totalGold: 500, currentGold: 500 },
    ], events, liveItems, { tolerance: 0 }).firstDivergentTimestampMs).toBeNull();
  });

  test("keeps zero-ID, absent combat items and mismatched combat undos ambiguous", () => {
    const result = replayParticipantInventory([
      event("ITEM_DESTROYED", 10, 1055), event("ITEM_PURCHASED", 20, 1101),
      event("ITEM_PURCHASED", 30, 3340), undo(40, 1055), undo(50, 0),
      event("ITEM_SOLD", 60, 2010),
    ], liveItems);
    expect(result.ambiguities.map((row) => row.reason)).toEqual([
      "missing_item", "undo_mismatch", "zero_id_undo", "missing_item",
    ]);
    expect(result.firstAmbiguousTimestampMs).toBe(10);
    expect(result.finalBag).toEqual([1101, 3340]);
  });

  test("handles quest-slot ward destroys and same-timestamp ward stacks at the quest price", () => {
    const events = [event("ITEM_DESTROYED", 10, 2055), event("ITEM_DESTROYED", 10, 1203),
      event("ITEM_PURCHASED", 10, 2055), event("ITEM_DESTROYED", 20, 2055),
      event("ITEM_DESTROYED", 30, 3867), event("ITEM_PURCHASED", 40, 2055),
      event("ITEM_PURCHASED", 40, 2055), event("ITEM_DESTROYED", 50, 2055),
      event("ITEM_DESTROYED", 50, 1208), event("ITEM_PURCHASED", 50, 2055)];
    const result = replayParticipantInventory(events, liveItems);
    expect(result.ambiguities).toEqual([]);
    expect(result.finalBag).toEqual([2055, 2055]);
    expect(result.transactions.filter((row) => row.kind === "purchase").map((row) => row.goldDelta))
      .toEqual([75, 40, 40, 40]);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 3867),
      event("ITEM_PURCHASED", 20, 2055)], liveItems).transactions.at(-1)?.goldDelta).toBe(75);
    expect(checkGoldLedgerIntervals([
      { timestamp: 0, totalGold: 500, currentGold: 500 },
      { timestamp: 60_000, totalGold: 500, currentGold: 305 },
    ], events, liveItems, { tolerance: 0 }).intervals[0]?.passed).toBe(true);
  });

  test("uses rune footwear as the owned boot component and restores it on undo", () => {
    expect(computeRemainingRecipeCost(3020, [2422], liveItems)).toMatchObject({
      remainingCost: 800, consumedComponents: [2422], legal: true,
    });
    const result = replayParticipantInventory([event("ITEM_DESTROYED", 10, 2422),
      event("ITEM_PURCHASED", 10, 3020), { ...undo(20, 3020), goldGain: 800 }], liveItems);
    expect(result.ambiguities).toEqual([]);
    expect(result.finalBag).toEqual([2422]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([800, -800]);
  });

  test("handles the extra boot destroy in a combine and bot quest slot migration", () => {
    const result = replayParticipantInventory([
      event("ITEM_PURCHASED", 10, 1001), event("ITEM_DESTROYED", 20, 1001),
      event("ITEM_DESTROYED", 20, 1207), event("ITEM_DESTROYED", 30, 1001),
      event("ITEM_DESTROYED", 30, 3020), event("ITEM_PURCHASED", 30, 3020),
    ], liveItems);
    expect(result.ambiguities).toEqual([]);
    expect(result.finalBag).toEqual([3020]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([300, 0, 800]);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 1001),
      event("ITEM_DESTROYED", 10, 1207)], liveItems).ambiguities[0]?.reason).toBe("missing_item");
    const combat = replayParticipantInventory([event("ITEM_DESTROYED", 10, 1058),
      event("ITEM_DESTROYED", 10, 2420), event("ITEM_DESTROYED", 10, 3157),
      event("ITEM_PURCHASED", 10, 3157)], liveItems, { initialInventory: [1058, 2420] });
    expect(combat.ambiguities.some((row) => row.itemId === 3157 && row.reason === "missing_item")).toBe(true);
  });

  test("retains the value of a shattered Armguard for a later combine", () => {
    const events = [event("ITEM_PURCHASED", 10, 2420), event("ITEM_DESTROYED", 20, 2420),
      event("ITEM_PURCHASED", 30, 1058), event("ITEM_DESTROYED", 40, 2421),
      event("ITEM_DESTROYED", 40, 1058), event("ITEM_PURCHASED", 40, 3157), undo(50, 3157)];
    const result = replayParticipantInventory(events, liveItems);
    expect(result.ambiguities).toEqual([]);
    expect(result.finalBag).toEqual([2421, 1058]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([1600, 0, 1200, 450, -450]);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 2421)], liveItems)
      .ambiguities[0]?.reason).toBe("missing_item");
  });

  test("flags absent support starters and nonpurchasable combat items without crediting a combine", () => {
    const combatItems = new Map(liveItems).set(9001, { ...item(9001, 1000, [1052]), purchasable: false, intoIds: [9002] })
      .set(9002, item(9002, 2000, [9001]));
    for (const itemId of [3865, 9001]) {
      expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, itemId)], combatItems).ambiguities)
        .toMatchObject([{ reason: "missing_item", itemId }]);
    }
    const result = replayParticipantInventory([event("ITEM_DESTROYED", 10, 9001),
      event("ITEM_PURCHASED", 10, 9002), undo(20, 9002)], combatItems);
    expect(result.ambiguities).toMatchObject([{ reason: "missing_item", itemId: 9001 }]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([2000, -2000]);
    expect(result.transactions[0]?.consumedComponents).toEqual([]);
    expect(result.finalBag).toEqual([]);
    expect(replayParticipantInventory([event("ITEM_PURCHASED", 10, 9001)], combatItems)
      .transactions[0]?.goldDelta).toBe(0);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 9001)], combatItems,
      { freeItemIds: [9001] }).ambiguities).toEqual([]);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 3865)], combatItems,
      { initialInventory: [3865] }).ambiguities).toEqual([]);
  });

  test("requires ownership when undoing a nonpurchasable combat item", () => {
    const combatItems = new Map(items).set(9001, { ...item(9001, 1000), purchasable: false });
    const missing = replayParticipantInventory([undo(10, 0, 9001)], combatItems);
    expect(missing.ambiguities).toMatchObject([{ reason: "undo_mismatch" }]);
    expect(missing.finalBag).toEqual([]);
    const owned = replayParticipantInventory([event("ITEM_PURCHASED", 10, 9001),
      { ...undo(20, 9001), goldGain: 0 }], combatItems);
    expect(owned.ambiguities).toEqual([]);
    expect(owned.finalBag).toEqual([]);
  });

  test("retains the undo stack after a gold mismatch and rejects a wrong sale refund", () => {
    const purchase = replayParticipantInventory([event("ITEM_PURCHASED", 10, 1101),
      { ...undo(20, 1101), goldGain: 400 }, { ...undo(30, 1101), goldGain: 450 }], liveItems);
    expect(purchase.transactions.map((row) => row.goldDelta)).toEqual([450, -450]);
    expect(purchase.finalBag).toEqual([]);
    expect(purchase.ambiguities).toMatchObject([{ reason: "undo_mismatch", timestampMs: 20 }]);
    const sale = replayParticipantInventory([event("ITEM_SOLD", 10, 1055),
      { ...undo(20, 0, 1055), goldGain: -175 }], liveItems, { initialInventory: [1055] });
    expect(sale.ambiguities).toMatchObject([{ reason: "undo_mismatch" }]);
    expect(sale.finalBag).toEqual([]);
    expect(sale.transactions.map((row) => row.goldDelta)).toEqual([-180]);
  });

  test("does not substitute unrelated empty-recipe combat items", () => {
    const unrelated = new Map(items).set(1, { ...items.get(1)!, intoIds: [5] })
      .set(8, { ...item(8, 350), intoIds: [5] });
    expect(computeRemainingRecipeCost(5, [8], unrelated)).toMatchObject({
      remainingCost: 1800, ownedComponentValue: 0, consumedComponents: [],
    });
  });

  test("resolves transforms from recipe metadata rather than item identity", () => {
    const catalog = new Map([
      item(1, 350), { ...item(91, 1000, [1, 1]), intoIds: [93] },
      { ...item(92, 1000, [1, 1]), intoIds: [93] }, item(93, 2000, [91]),
    ].map((row) => [row.id, row]));
    const transformed = replayParticipantInventory([event("ITEM_DESTROYED", 10, 91)], catalog, { initialInventory: [91] });
    expect(transformed.finalBag).toEqual([92]);
    expect(transformed.ambiguities).toEqual([]);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 92)], catalog,
      { initialInventory: [92] }).finalBag).toEqual([]);
    const ambiguous = new Map(catalog).set(94, { ...item(94, 1000, [1, 1]), intoIds: [93] });
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 91)], ambiguous,
      { initialInventory: [91] }).finalBag).toEqual([]);
  });

  test("can disable or replace the patch-specific quest and grant rules", () => {
    const events = [event("ITEM_DESTROYED", 10, 1208), event("ITEM_PURCHASED", 20, 2055)];
    expect(replayParticipantInventory(events, liveItems, { patchRules: {} }).transactions.at(-1)?.goldDelta).toBe(75);
    expect(replayParticipantInventory(events, liveItems, { patchRules: { supportQuest: {
      activeItemId: 1203, completedItemId: 1208, completionTags: ["GoldPer", "Vision"],
      completedPurchaseCosts: { 2055: 25 },
    } } }).transactions.at(-1)?.goldDelta).toBe(25);
    expect(replayParticipantInventory([event("ITEM_DESTROYED", 10, 2010)], liveItems,
      { patchRules: {} }).ambiguities).toMatchObject([{ reason: "missing_item" }]);
  });

  test("uses Data Dragon sale values and signed Riot undo refunds, with legacy overrides", () => {
    const events = [event("ITEM_SOLD", 10, 1055), { ...undo(20, 0, 1055), goldGain: -180 },
      event("ITEM_SOLD", 30, 1055), event("ITEM_SOLD", 40, 2031), event("ITEM_SOLD", 50, 2055),
      event("ITEM_SOLD", 60, 3865)];
    const result = replayParticipantInventory(events, liveItems, { initialInventory: [1055, 2031, 2055, 3865] });
    expect(result.ambiguities).toEqual([]);
    expect(result.transactions.map((row) => row.goldDelta)).toEqual([-180, 180, -180, -60, -30, -160]);
    expect(checkGoldLedgerIntervals([
      { timestamp: 0, totalGold: 500, currentGold: 500 },
      { timestamp: 60_000, totalGold: 500, currentGold: 930 },
    ], events, liveItems, { initialInventory: [1055, 2031, 2055, 3865], tolerance: 0 })
      .intervals[0]?.passed).toBe(true);
    expect(replayParticipantInventory([event("ITEM_SOLD", 10, 1055)], liveItems,
      { initialInventory: [1055], sellRefundRatio: 0.5 }).transactions[0]?.goldDelta).toBe(-225);
    expect(replayParticipantInventory([event("ITEM_SOLD", 10, 2010),
      { ...undo(20, 0, 2010), goldGain: -5 }], liveItems, { initialInventory: [2010] })
      .transactions.map((row) => row.goldDelta)).toEqual([-5, 5]);
    expect(replayParticipantInventory([event("ITEM_SOLD", 10, 2010), undo(20, 0, 2010)], liveItems,
      { initialInventory: [2010] }).transactions.map((row) => row.goldDelta)).toEqual([-5, 5]);
    const mismatch = replayParticipantInventory([event("ITEM_PURCHASED", 10, 1101),
      { ...undo(20, 1101), goldGain: 400 }], liveItems);
    expect(mismatch.ambiguities).toMatchObject([{ reason: "undo_mismatch", timestampMs: 20 }]);
    expect(mismatch.finalBag).toEqual([1101]);
    expect(mismatch.transactions.map((row) => row.goldDelta)).toEqual([450]);
  });
});
