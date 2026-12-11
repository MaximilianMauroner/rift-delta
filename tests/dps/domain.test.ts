import { describe, expect, test } from "vitest";
import { deriveBonusHealth } from "../../src/domains/dps/health.ts";
import { deriveBonusHealthEstimate } from "../../src/domains/dps/health.ts";
import { applyInventoryEvent } from "../../scripts/dps/ingestion/inventory.ts";
import {
  findThirdItemAnchor,
  isCompletedLegendary,
  nearestFrameWithin,
  type StaticItemShape,
} from "../../src/domains/dps/observed-items.ts";
import { buildMatchArchive, compressArchive } from "../../scripts/dps/storage/archive.ts";
import { growthAtLevel } from "../../src/domains/dps/math.ts";

describe("health", () => {
  test("uses Riot's nonlinear champion growth curve", () => {
    expect(growthAtLevel(100, 1)).toBe(0);
    expect(growthAtLevel(100, 18)).toBeCloseTo(1700);
  });

  test("derives bonus health and clamps temporary-noise negatives", () => {
    expect(deriveBonusHealth(2000, 10, 600, 100)).toBeGreaterThan(0);
    expect(deriveBonusHealth(1, 18, 600, 100)).toBe(0);
  });

  test("does not invent bonus health when static champion HP is missing", () => {
    expect(deriveBonusHealthEstimate(2000, 10, undefined, undefined)).toEqual({
      value: null,
      status: "missing-static",
    });
  });
});

describe("items and inventory", () => {
  test("reconstructs purchase, sell, and undo", () => {
    let inventory: number[] = [];
    inventory = applyInventoryEvent(inventory, {
      type: "ITEM_PURCHASED",
      timestamp: 1,
      itemId: 3031,
      participantId: 1,
    });
    inventory = applyInventoryEvent(inventory, {
      type: "ITEM_PURCHASED",
      timestamp: 2,
      itemId: 1038,
      participantId: 1,
    });
    expect(inventory).toEqual([3031, 1038]);
    inventory = applyInventoryEvent(inventory, {
      type: "ITEM_SOLD",
      timestamp: 3,
      itemId: 1038,
      participantId: 1,
    });
    expect(inventory).toEqual([3031]);
    // Riot ITEM_UNDO represents the current item as beforeId and the restored item as afterId.
    inventory = applyInventoryEvent(inventory, {
      type: "ITEM_UNDO",
      timestamp: 4,
      beforeId: 3031,
      afterId: 1031,
      participantId: 1,
    });
    expect(inventory).toEqual([1031]);
  });

});

describe("snapshot anchors and archive source", () => {
  const item = (id: number, name: string): StaticItemShape => ({
    id,
    name,
    tags: ["Damage"],
    goldTotal: 3000,
    purchasable: true,
    fromIds: [1001],
    intoIds: [],
    maps: { "11": true },
  });

  test("retains event time separately from selected frame and enforces minute tolerance", () => {
    const items = new Map([3031, 3036, 6672].map((id) => [id, item(id, String(id))]));
    const events = [
      { type: "ITEM_PURCHASED" as const, timestamp: 10, participantId: 1, itemId: 3031 },
      { type: "ITEM_PURCHASED" as const, timestamp: 20, participantId: 1, itemId: 3036 },
      { type: "ITEM_PURCHASED" as const, timestamp: 30, participantId: 1, itemId: 6672 },
    ];
    const anchor = findThirdItemAnchor(
      [{ timestamp: 60000, inventory: [3031, 3036, 6672] }],
      events,
      items,
    );
    expect(anchor).toEqual({ frameTimestamp: 60000, eventTimestamp: 30, frameDistanceMs: 59970 });
    expect(nearestFrameWithin([{ timestamp: 300000 }], 1500000, 120000)).toBeNull();
    expect(nearestFrameWithin([{ timestamp: 1500000 }], 1500000, 120000)?.timestamp).toBe(1500000);
  });

  test("archive envelope is deterministic and retains original responses", () => {
    const source = buildMatchArchive(
      { metadata: { matchId: "m" }, info: { participants: [] } },
      { metadata: { matchId: "m" }, info: { frames: [] } },
    );
    const compressed = compressArchive(source);
    expect(compressed.compressedBytes).toBeGreaterThan(0);
    expect(compressed.sha256).toHaveLength(64);
    expect(JSON.parse(new TextDecoder().decode(compressed.uncompressed))).toEqual(source);
    expect(isCompletedLegendary({ ...item(3031, "IE") })).toBe(true);
  });
});
