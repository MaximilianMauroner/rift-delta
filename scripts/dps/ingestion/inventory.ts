import type { RiotItemEvent } from "../../../src/domains/dps/observation-types.ts";
import type { StaticItemShape } from "../../../src/domains/dps/observed-items.ts";
import { DEFAULT_INVENTORY_PATCH_RULES, type InventoryPatchRules } from "./inventory-patch-rules.ts";

type StaticItems = ReadonlyMap<number, StaticItemShape>;

function sameComponents(left: StaticItemShape, right: StaticItemShape): boolean {
  const leftIds = [...left.fromIds].sort((a, b) => a - b);
  const rightIds = [...right.fromIds].sort((a, b) => a - b);
  return leftIds.length === rightIds.length && leftIds.every((id, index) => id === rightIds[index]);
}

function destroyedTransform(item: StaticItemShape, staticItems: StaticItems): number | undefined {
  if (item.fromIds.length === 0) return undefined;
  const siblings = [...staticItems.values()].filter((candidate) => candidate.id !== item.id
    && candidate.goldTotal === item.goldTotal && sameComponents(item, candidate)
    && item.intoIds.some((parentId) => candidate.intoIds.includes(parentId)
      && staticItems.get(parentId)?.fromIds.includes(item.id)
      && !staticItems.get(parentId)?.fromIds.includes(candidate.id)));
  return siblings.length === 1 ? siblings[0]!.id : undefined;
}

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

  function plans(id: number, plan: RecipePlan, parentId?: number): RecipePlan[] {
    const item = staticItems.get(id)!;
    const candidates: RecipePlan[] = [];
    const bag = [...plan.bag];
    const ownedId = bag.find((candidateId) => {
      if (candidateId === id) return true;
      const candidate = staticItems.get(candidateId);
      return parentId !== undefined && candidate?.intoIds.includes(parentId)
        && !staticItems.get(parentId)?.fromIds.includes(candidateId)
        && candidate.goldTotal === item.goldTotal
        && sameComponents(candidate, item)
        && (item.fromIds.length > 0 || !candidate.purchasable
          && candidate.tags.includes("Boots") && item.tags.includes("Boots"));
    });
    if (ownedId !== undefined) {
      removeOne(bag, ownedId);
      candidates.push({ bag, consumed: [...plan.consumed, ownedId], value: plan.value + item.goldTotal });
    }
    let expanded = [plan];
    for (const child of item.fromIds) {
      expanded = expanded.flatMap((candidate) => plans(child, candidate, id));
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
  patchRules?: InventoryPatchRules;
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
  const patchRules = options.patchRules ?? DEFAULT_INVENTORY_PATCH_RULES;
  const quest = patchRules.supportQuest;
  const freeItemIds = new Set([...(patchRules.freeItemIds ?? []), ...(options.freeItemIds ?? [])]);
  let supportQuest: "unseen" | "active" | "complete" = quest && bag.includes(quest.completedItemId) ? "complete"
    : quest && bag.includes(quest.activeItemId) ? "active" : "unseen";
  function freePurchase(itemId: number): boolean {
    const item = staticItems.get(itemId);
    return freeItemIds.has(itemId) || !!item && (!item.purchasable || item.goldTotal === 0);
  }
  function implicitRemoval(itemId: number): boolean {
    const item = staticItems.get(itemId);
    return freeItemIds.has(itemId) || !!item && (item.goldTotal === 0
      || item.tags.includes("Consumable") || item.tags.includes("Trinket")
      || !item.purchasable && item.tags.includes("Boots"));
  }
  function purchaseCost(itemId: number): number {
    if (freePurchase(itemId)) return 0;
    return (supportQuest === "complete" ? quest?.completedPurchaseCosts[itemId] : undefined)
      ?? staticItems.get(itemId)?.goldTotal ?? 0;
  }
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
    if (row.kind === "sale" || row.kind === "purchase" && (!implicitRemoval(row.itemId) || row.goldDelta !== 0)) stack.push(row);
  }
  for (let cursor = 0; cursor < ordered.length; cursor += 1) {
    const { event, index } = ordered[cursor]!;
    const before = [...bag];
    if (event.type === "ITEM_UNDO") {
      const last = stack.at(-1);
      const purchaseMatch = last?.kind === "purchase" && event.beforeId === last.itemId
        && (!event.afterId || last.consumedComponents.includes(event.afterId)) && bag.includes(last.itemId);
      const saleMatch = last?.kind === "sale" && !event.beforeId && event.afterId === last.itemId;
      if (!event.beforeId && !event.afterId) {
        ambiguity(event, index, "zero_id_undo", "ITEM_UNDO(0, 0) has no recoverable identity");
      } else if (last && (purchaseMatch || saleMatch)) {
        if (!freePurchase(last.itemId) && event.goldGain !== undefined
          && Math.abs(event.goldGain - last.goldDelta) > 0) {
          ambiguity(event, index, "undo_mismatch", `Undo gold ${event.goldGain} disagrees with transaction ${last.goldDelta}`);
          snapshot(event, index);
          continue;
        }
        stack.pop();
        if (purchaseMatch) {
          removeOne(bag, last.itemId);
          bag.push(...last.consumedComponents);
        } else bag.push(last.itemId);
        record({ kind: "undo", timestampMs: event.timestamp, eventIndexes: [index], itemId: last.itemId,
          consumedComponents: [], inventoryBefore: before,
          goldDelta: event.goldGain === undefined ? -last.goldDelta : -event.goldGain, undoOf: last.id, notes: [] });
      } else if ((event.goldGain ?? 0) === 0
        && (!event.beforeId || freePurchase(event.beforeId) && implicitRemoval(event.beforeId))
        && (!event.afterId || freePurchase(event.afterId) && implicitRemoval(event.afterId))) {
        const itemId = event.beforeId || event.afterId!;
        if (event.beforeId) removeOne(bag, event.beforeId);
        if (event.afterId) {
          // Riot reverses the IDs for a free trinket purchase undo.
          if (!event.beforeId && staticItems.get(event.afterId)?.tags.includes("Trinket")) removeOne(bag, event.afterId);
          else bag.push(event.afterId);
        }
        record({ kind: "undo", timestampMs: event.timestamp, eventIndexes: [index], itemId,
          consumedComponents: [], inventoryBefore: before, goldDelta: 0, undoOf: null, notes: [] });
      } else {
        ambiguity(event, index, "undo_mismatch", "Undo does not match the latest transaction and bag");
      }
      snapshot(event, index);
      continue;
    }
    const itemId = event.itemId ?? 0;
    const item = staticItems.get(itemId);
    if (!item) ambiguity(event, index, "unknown_item", `No static item ${itemId}`);
    if (itemId === quest?.activeItemId && supportQuest === "unseen") supportQuest = "active";
    if (event.type === "ITEM_DESTROYED" && quest && (itemId === quest.completedItemId || supportQuest === "active"
      && item?.purchasable === false && quest.completionTags.every((tag) => item.tags.includes(tag))
      && item.intoIds.length > 0)) {
      supportQuest = "complete";
    }
    if (event.type === "ITEM_DESTROYED") {
      const destroyed: number[] = [];
      let end = cursor;
      while (ordered[end]?.event.type === "ITEM_DESTROYED" && ordered[end]!.event.timestamp === event.timestamp) {
        destroyed.push(ordered[end]!.event.itemId ?? 0);
        end += 1;
      }
      const purchase = ordered[end];
      const parentId = purchase?.event.itemId ?? 0;
      const components = destroyed.filter((id) => id !== parentId);
      const recipe = purchase?.event.type === "ITEM_PURCHASED" && purchase.event.timestamp === event.timestamp
        ? computeRemainingRecipeCost(parentId, components, staticItems) : null;
      if (recipe && recipe.consumedComponents.length > 0
        && recipe.consumedComponents.length === components.length && recipe.remainingCost >= 0
        && (!destroyed.includes(parentId) || destroyed.filter((id) => id === parentId).length === 1
          && staticItems.get(parentId)?.tags.includes("Boots") && !bag.includes(parentId))) {
        const indexes: number[] = [];
        const consumed: number[] = [];
        for (let offset = cursor; offset < end; offset += 1) {
          const part = ordered[offset]!;
          const componentId = part.event.itemId ?? 0;
          if (componentId !== parentId) {
            if (removeOne(bag, componentId) || implicitRemoval(componentId)) consumed.push(componentId);
            else ambiguity(part.event, part.index, "missing_item", "Destroyed component is absent from the bag");
          }
          indexes.push(part.index);
          snapshot(part.event, part.index);
        }
        bag.push(parentId);
        record({ kind: "purchase", timestampMs: event.timestamp, eventIndexes: [...indexes, purchase!.index], itemId: parentId,
          consumedComponents: consumed, inventoryBefore: before,
          goldDelta: freePurchase(parentId) ? 0
            : purchaseCost(parentId) - consumed.reduce((sum, id) => sum + staticItems.get(id)!.goldTotal, 0),
          undoOf: null, notes: freeItemIds.has(parentId) ? ["allowlisted free grant/transform"] : [] });
        snapshot(purchase!.event, purchase!.index);
        cursor = end;
        continue;
      }
      // Bot quest completion moves boots into the quest slot without removing ownership.
      if (item?.tags.includes("Boots") && bag.includes(itemId) && ordered.some(({ event: other }) =>
        other.timestamp === event.timestamp && other.type === "ITEM_DESTROYED" && other.itemId === patchRules.bootSlotRewardItemId)) {
        snapshot(event, index);
        continue;
      }
    }
    if (event.type === "ITEM_PURCHASED") {
      bag.push(itemId);
      const free = freeItemIds.has(itemId);
      record({ kind: "purchase", timestampMs: event.timestamp, eventIndexes: [index], itemId,
        consumedComponents: [], inventoryBefore: before, goldDelta: purchaseCost(itemId),
        undoOf: null, notes: free ? ["allowlisted free grant/transform"] : [] });
    } else {
      if (!removeOne(bag, itemId) && !(event.type === "ITEM_DESTROYED" && implicitRemoval(itemId))) {
        ambiguity(event, index, "missing_item", "Removed item is absent from the bag");
        snapshot(event, index);
        continue;
      }
      const transform = event.type === "ITEM_DESTROYED" && item ? destroyedTransform(item, staticItems) : undefined;
      if (transform !== undefined) bag.push(transform);
      record({ kind: event.type === "ITEM_SOLD" ? "sale" : "destroy", timestampMs: event.timestamp,
        eventIndexes: [index], itemId, consumedComponents: [], inventoryBefore: before,
        goldDelta: event.type === "ITEM_SOLD" ? -(options.sellRefundRatio === undefined && item?.goldSell !== undefined
          ? item.goldSell : Math.round((item?.goldTotal ?? 0) * ratio)) : 0, undoOf: null, notes: [] });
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
