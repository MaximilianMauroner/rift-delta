import { describe, expect, test } from "vitest";
import { staticItemFromRow, type StaticItemRow } from "../../scripts/dps/data/static-items.ts";
import { replayParticipantInventory } from "../../scripts/dps/ingestion/inventory.ts";

const row: StaticItemRow = {
  item_id: "1055", name: "Doran's Blade", tags: [], gold_total: "450", gold_sell: "180",
  purchasable: true, from_ids: [], into_ids: [], maps: { "11": true },
};

describe("static item database projection", () => {
  test("carries the raw gold.sell projection into sale replay without a sell column", () => {
    const item = staticItemFromRow(row);
    expect(item.goldSell).toBe(180);
    const replay = replayParticipantInventory([{ type: "ITEM_SOLD", timestamp: 1, itemId: item.id }],
      new Map([[item.id, item]]), { initialInventory: [item.id] });
    expect(replay.transactions[0]?.goldDelta).toBe(-180);
    expect(replay.ambiguities).toEqual([]);
  });
  test.each([null, undefined, "", " ", "invalid", "Infinity", "-1"])("ignores absent or invalid sell value %s", (goldSell) => {
    expect(staticItemFromRow({ ...row, gold_sell: goldSell }).goldSell).toBeUndefined();
  });
  test.each([0, "0", 180, "180"])("preserves finite nonnegative sell value %s", (goldSell) => {
    expect(staticItemFromRow({ ...row, gold_sell: goldSell }).goldSell).toBe(Number(goldSell));
  });
});
