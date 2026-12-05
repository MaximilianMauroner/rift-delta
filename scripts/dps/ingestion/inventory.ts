import type { RiotItemEvent } from "../../../src/domains/dps/observation-types.ts";
import type { StaticItemShape } from "../../../src/domains/dps/observed-items.ts";

type StaticItems = ReadonlyMap<number, StaticItemShape>;

function removeOne(inventory: number[], itemId: number): boolean {
  const index = inventory.indexOf(itemId);
  if (index < 0) return false;
  inventory.splice(index, 1);
  return true;
}

export function applyInventoryEvent(inventory: number[], event: RiotItemEvent): number[] {
  const next = [...inventory];
  if (event.type === "ITEM_PURCHASED" && event.itemId) next.push(event.itemId);
  if ((event.type === "ITEM_SOLD" || event.type === "ITEM_DESTROYED") && event.itemId) {
    removeOne(next, event.itemId);
  }
  if (event.type === "ITEM_UNDO") {
    if (event.beforeId) removeOne(next, event.beforeId);
    if (event.afterId) next.push(event.afterId);
  }
  return next;
}

export interface RemainingRecipeCost {
  targetItemId: number;
  totalCost: number;
  ownedComponentValue: number;
  remainingCost: number;
  consumedComponents: number[];
  /** Additional bag slots required by the final combine, after components are consumed. */
  slotsNeeded: number;
  legal: boolean;
}

interface RecipePlan {
  bag: number[];
  consumed: number[];
  value: number;
}

export function computeRemainingRecipeCost(
  targetItemId: number,
  currentInventory: readonly number[],
  staticItems: StaticItems,
): RemainingRecipeCost {
  const target = staticItems.get(targetItemId);
  const invalid = {
    targetItemId,
    totalCost: target?.goldTotal ?? 0,
    ownedComponentValue: 0,
    remainingCost: target?.goldTotal ?? 0,
    consumedComponents: [],
    slotsNeeded: 1,
    legal: false,
  };
  const visiting = new Set<number>();
  const validated = new Set<number>();
  function validRecipe(id: number): boolean {
    const item = staticItems.get(id);
    if (!item || !Number.isFinite(item.goldTotal) || item.goldTotal < 0 || visiting.has(id))
      return false;
    if (validated.has(id)) return true;
    visiting.add(id);
    const valid = item.fromIds.every(validRecipe)
      && item.fromIds.reduce((sum, child) => sum + staticItems.get(child)!.goldTotal, 0) <= item.goldTotal;
    visiting.delete(id);
    if (valid) validated.add(id);
    return valid;
  }
  if (!target || !validRecipe(targetItemId)) return invalid;

  function plans(id: number, plan: RecipePlan): RecipePlan[] {
    const item = staticItems.get(id)!;
    const candidates: RecipePlan[] = [];
    const bag = [...plan.bag];
    if (removeOne(bag, id)) {
      candidates.push({ bag, consumed: [...plan.consumed, id], value: plan.value + item.goldTotal });
    }
    let expanded = [plan];
    for (const child of item.fromIds) {
      expanded = expanded.flatMap((candidate) => plans(child, candidate));
      const unique = new Map<string, RecipePlan>();
      for (const candidate of expanded) {
        const key = [...candidate.bag].sort((a, b) => a - b).join(",");
        if (!unique.has(key) || unique.get(key)!.value < candidate.value) unique.set(key, candidate);
      }
      expanded = [...unique.values()];
    }
    candidates.push(...expanded);
    return candidates;
  }
  const best = plans(targetItemId, { bag: [...currentInventory], consumed: [], value: 0 })
    .sort((a, b) => b.value - a.value || b.consumed.length - a.consumed.length)[0]!;
  const alreadyOwned = best.consumed.includes(targetItemId);
  const slotsNeeded = alreadyOwned ? 0 : Math.max(0, 1 - best.consumed.length);
  const occupiedSlots = currentInventory.filter((id) => !staticItems.get(id)?.tags.includes("Trinket")).length;
  const consumedSlots = best.consumed.filter((id) => !staticItems.get(id)?.tags.includes("Trinket")).length;
  return {
    targetItemId,
    totalCost: target.goldTotal,
    ownedComponentValue: best.value,
    remainingCost: target.goldTotal - best.value,
    consumedComponents: best.consumed,
    slotsNeeded,
    legal: (alreadyOwned || (target.purchasable && target.maps["11"] === true))
      && (alreadyOwned ? occupiedSlots : occupiedSlots - consumedSlots + 1) <= 6,
  };
}

export interface InventoryAmbiguity {
  timestampMs: number;
  eventIndex: number;
  reason: "invalid_timestamp" | "zero_id_undo" | "missing_item" | "undo_mismatch"
    | "unknown_item";
  itemId: number | null;
  detail: string;
}

export interface InventoryTransaction {
  id: number;
  kind: "purchase" | "sale" | "destroy" | "undo";
  timestampMs: number;
  eventIndexes: number[];
  itemId: number;
  consumedComponents: number[];
  inventoryBefore: number[];
  inventoryAfter: number[];
  goldDelta: number;
  undoOf: number | null;
  notes: string[];
}

export interface InventoryReplayOptions {
  initialInventory?: readonly number[];
  maxTimestampMs?: number;
  sellRefundRatio?: number;
  freeItemIds?: readonly number[];
  adjustTransaction?: (transaction: Readonly<InventoryTransaction>) => {
    goldDelta: number;
    note: string;
  } | undefined;
}

export interface InventoryReplay {
  timeline: Array<{ timestampMs: number; eventIndex: number; inventory: number[] }>;
  finalBag: number[];
  transactions: InventoryTransaction[];
  ambiguities: InventoryAmbiguity[];
  firstAmbiguousTimestampMs: number | null;
}

const ITEM_TYPES = new Set(["ITEM_PURCHASED", "ITEM_SOLD", "ITEM_DESTROYED", "ITEM_UNDO"]);

export function replayParticipantInventory(
  events: readonly RiotItemEvent[],
  staticItems: StaticItems,
  options: InventoryReplayOptions = {},
): InventoryReplay {
  const ratio = options.sellRefundRatio ?? 0.7;
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw new RangeError("Invalid sell refund ratio");
  const maxTimestampMs = options.maxTimestampMs ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(maxTimestampMs) || maxTimestampMs < 0) throw new RangeError("Invalid maximum timestamp");
  const bag = [...(options.initialInventory ?? [])];
  const timeline: InventoryReplay["timeline"] = [];
  const transactions: InventoryTransaction[] = [];
  const stack: InventoryTransaction[] = [];
  const ambiguities: InventoryAmbiguity[] = [];
  function ambiguity(event: RiotItemEvent, index: number, reason: InventoryAmbiguity["reason"], detail: string) {
    ambiguities.push({ timestampMs: event.timestamp, eventIndex: index, reason, itemId: event.itemId ?? event.beforeId ?? null, detail });
  }
  const ordered = events.map((event, index) => ({ event, index })).filter(({ event, index }) => {
    if (!Number.isFinite(event.timestamp) || event.timestamp < 0 || event.timestamp > maxTimestampMs) {
      ambiguity(event, index, "invalid_timestamp", "Timestamp is outside the replay range");
      return false;
    }
    return ITEM_TYPES.has(event.type);
  }).sort((a, b) => a.event.timestamp - b.event.timestamp || a.index - b.index);
  function snapshot(event: RiotItemEvent, index: number) {
    timeline.push({ timestampMs: event.timestamp, eventIndex: index, inventory: [...bag] });
  }
  function record(transaction: Omit<InventoryTransaction, "id" | "inventoryAfter">) {
    const row: InventoryTransaction = { ...transaction, id: transactions.length, inventoryAfter: [...bag] };
    if (row.kind !== "undo") {
      const adjustment = options.adjustTransaction?.(row);
      if (adjustment) {
        if (!Number.isFinite(adjustment.goldDelta)) throw new RangeError("Invalid transaction adjustment");
        row.goldDelta = adjustment.goldDelta;
        row.notes.push(adjustment.note);
      }
    }
    transactions.push(row);
    if (row.kind === "purchase" || row.kind === "sale") stack.push(row);
  }
  for (let cursor = 0; cursor < ordered.length; cursor += 1) {
    const { event, index } = ordered[cursor]!;
    const before = [...bag];
    if (event.type === "ITEM_UNDO") {
      if (!event.beforeId && !event.afterId) {
        ambiguity(event, index, "zero_id_undo", "ITEM_UNDO(0, 0) has no recoverable identity");
      } else {
        const last = stack.at(-1);
        const purchaseMatch = last?.kind === "purchase" && event.beforeId === last.itemId
          && (!event.afterId || last.consumedComponents.includes(event.afterId)) && bag.includes(last.itemId);
        const saleMatch = last?.kind === "sale" && !event.beforeId && event.afterId === last.itemId;
        if (!last || (!purchaseMatch && !saleMatch)) {
          ambiguity(event, index, "undo_mismatch", "Undo does not match the latest transaction and bag");
        } else {
          stack.pop();
          if (purchaseMatch) {
            removeOne(bag, last.itemId);
            bag.push(...last.consumedComponents);
          } else bag.push(last.itemId);
          record({ kind: "undo", timestampMs: event.timestamp, eventIndexes: [index], itemId: last.itemId,
            consumedComponents: [], inventoryBefore: before, goldDelta: -last.goldDelta, undoOf: last.id, notes: [] });
        }
      }
      snapshot(event, index);
      continue;
    }
    const itemId = event.itemId ?? 0;
    const item = staticItems.get(itemId);
    if (!item) ambiguity(event, index, "unknown_item", `No static item ${itemId}`);
    if (event.type === "ITEM_DESTROYED") {
      const destroyed: number[] = [];
      let end = cursor;
      while (ordered[end]?.event.type === "ITEM_DESTROYED" && ordered[end]!.event.timestamp === event.timestamp) {
        destroyed.push(ordered[end]!.event.itemId ?? 0);
        end += 1;
      }
      const purchase = ordered[end];
      const recipe = purchase?.event.type === "ITEM_PURCHASED" && purchase.event.timestamp === event.timestamp
        ? computeRemainingRecipeCost(purchase.event.itemId ?? 0, destroyed, staticItems) : null;
      if (recipe && recipe.consumedComponents.length === destroyed.length && recipe.remainingCost >= 0
        && !destroyed.includes(purchase!.event.itemId ?? 0)) {
        const indexes: number[] = [];
        const consumed: number[] = [];
        for (let offset = cursor; offset < end; offset += 1) {
          const part = ordered[offset]!;
          if (removeOne(bag, part.event.itemId ?? 0)) consumed.push(part.event.itemId!);
          else ambiguity(part.event, part.index, "missing_item", "Destroyed component is absent from the bag");
          indexes.push(part.index);
          snapshot(part.event, part.index);
        }
        const parentId = purchase!.event.itemId!;
        bag.push(parentId);
        record({ kind: "purchase", timestampMs: event.timestamp, eventIndexes: [...indexes, purchase!.index], itemId: parentId,
          consumedComponents: consumed, inventoryBefore: before,
          goldDelta: options.freeItemIds?.includes(parentId) ? 0
            : staticItems.get(parentId)!.goldTotal - consumed.reduce((sum, id) => sum + staticItems.get(id)!.goldTotal, 0),
          undoOf: null, notes: options.freeItemIds?.includes(parentId) ? ["allowlisted free grant/transform"] : [] });
        snapshot(purchase!.event, purchase!.index);
        cursor = end;
        continue;
      }
    }
    if (event.type === "ITEM_PURCHASED") {
      bag.push(itemId);
      const free = options.freeItemIds?.includes(itemId);
      record({ kind: "purchase", timestampMs: event.timestamp, eventIndexes: [index], itemId,
        consumedComponents: [], inventoryBefore: before, goldDelta: free ? 0 : (item?.goldTotal ?? 0),
        undoOf: null, notes: free ? ["allowlisted free grant/transform"] : [] });
    } else {
      if (!removeOne(bag, itemId)) {
        ambiguity(event, index, "missing_item", "Removed item is absent from the bag");
        snapshot(event, index);
        continue;
      }
      record({ kind: event.type === "ITEM_SOLD" ? "sale" : "destroy", timestampMs: event.timestamp,
        eventIndexes: [index], itemId, consumedComponents: [], inventoryBefore: before,
        goldDelta: event.type === "ITEM_SOLD" ? -Math.round((item?.goldTotal ?? 0) * ratio) : 0, undoOf: null, notes: [] });
    }
    snapshot(event, index);
  }
  const firstAmbiguousTimestampMs = ambiguities.length === 0 ? null : Math.min(...ambiguities.map((row) =>
    Number.isFinite(row.timestampMs) && row.timestampMs >= 0 ? Math.min(row.timestampMs, maxTimestampMs) : 0));
  return { timeline, finalBag: bag, transactions, ambiguities, firstAmbiguousTimestampMs };
}

export interface GoldLedgerFrame {
  timestamp: number;
  totalGold: number;
  currentGold: number;
}

export interface GoldLedgerInterval {
  intervalIndex: number;
  startMs: number;
  endMs: number;
  observedSpent: number;
  expectedSpent: number;
  residual: number;
  passed: boolean;
  notes: string[];
}

export interface GoldLedgerOptions extends InventoryReplayOptions {
  tolerance?: number;
  frameIntervalToleranceMs?: number;
}

export function checkGoldLedgerIntervals(
  participantFrames: readonly GoldLedgerFrame[],
  events: readonly RiotItemEvent[],
  staticItems: StaticItems,
  options: GoldLedgerOptions = {},
) {
  const tolerance = options.tolerance ?? 10;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new RangeError("Invalid ledger tolerance");
  const frameIntervalToleranceMs = options.frameIntervalToleranceMs ?? 5_000;
  if (!Number.isFinite(frameIntervalToleranceMs) || frameIntervalToleranceMs < 0) {
    throw new RangeError("Invalid frame interval tolerance");
  }
  const replay = replayParticipantInventory(events, staticItems, options);
  const frames = [...participantFrames].sort((a, b) => a.timestamp - b.timestamp);
  const intervals: GoldLedgerInterval[] = [];
  for (let index = 1; index < frames.length; index += 1) {
    const start = frames[index - 1]!;
    const end = frames[index]!;
    const rows = replay.transactions.filter((row) => row.timestampMs > start.timestamp && row.timestampMs <= end.timestamp);
    const observedSpent = end.totalGold - start.totalGold - (end.currentGold - start.currentGold);
    const expectedSpent = rows.reduce((sum, row) => sum + row.goldDelta, 0);
    const residual = observedSpent - expectedSpent;
    const notes = rows.flatMap((row) => row.notes);
    const validFrames = [start.timestamp, end.timestamp, start.totalGold, end.totalGold, start.currentGold, end.currentGold].every(Number.isFinite)
      && start.timestamp >= 0 && Math.abs((end.timestamp - start.timestamp) - 60_000) <= frameIntervalToleranceMs;
    if (!validFrames) notes.push("invalid or nonconsecutive minute frames");
    const ambiguous = replay.ambiguities.filter((row) => Number.isFinite(row.timestampMs)
      && row.timestampMs > start.timestamp && row.timestampMs <= end.timestamp);
    notes.push(...ambiguous.map((row) => row.reason));
    intervals.push({ intervalIndex: index - 1, startMs: start.timestamp, endMs: end.timestamp,
      observedSpent, expectedSpent, residual,
      passed: validFrames && ambiguous.length === 0 && Math.abs(residual) <= tolerance, notes });
  }
  const first = intervals.find((row) => !row.passed);
  return {
    intervals,
    // The failed interval has no trustworthy interior checkpoint. Censor at its start.
    firstDivergentTimestampMs: first ? (Number.isFinite(first.startMs) && first.startMs >= 0 ? first.startMs : 0) : null,
  };
}
