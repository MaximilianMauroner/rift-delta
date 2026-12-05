import type { StaticItemShape } from "../../../src/domains/dps/observed-items.ts";

export interface StaticItemRow {
  item_id: number | string;
  name: string;
  tags: string[] | null;
  gold_total: number | string;
  gold_sell?: string | number | null;
  purchasable: boolean;
  from_ids: number[] | null;
  into_ids: number[] | null;
  maps: Record<string, boolean> | null;
}

export const STATIC_ITEM_COLUMNS = `item_id, name, tags, gold_total,
  raw->'gold'->>'sell' AS gold_sell, purchasable, from_ids, into_ids, maps`;

export function staticItemFromRow(row: StaticItemRow): StaticItemShape {
  const sell = row.gold_sell;
  const parsedSell = sell === null || sell === undefined || String(sell).trim() === "" ? NaN : Number(sell);
  return {
    id: Number(row.item_id),
    name: row.name,
    tags: row.tags ?? [],
    goldTotal: Number(row.gold_total),
    goldSell: Number.isFinite(parsedSell) && parsedSell >= 0 ? parsedSell : undefined,
    purchasable: row.purchasable,
    fromIds: (row.from_ids ?? []).map(Number),
    intoIds: (row.into_ids ?? []).map(Number),
    maps: row.maps ?? {},
  };
}
