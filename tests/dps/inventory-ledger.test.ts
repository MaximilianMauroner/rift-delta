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
