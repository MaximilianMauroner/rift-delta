import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import {
  checkGoldLedgerIntervals,
  computeRemainingRecipeCost,
  replayParticipantInventory,
  type GoldLedgerOptions,
  type RemainingRecipeCost,
} from "../../scripts/dps/ingestion/inventory.ts";
import { isCompletedLegendary, type StaticItemShape } from "../../src/domains/dps/observed-items.ts";
import type { RiotItemEvent, RiotTimeline } from "../../src/domains/dps/observation-types.ts";

type StaticItems = ReadonlyMap<number, StaticItemShape>;

export interface AuditMatch {
  metadata: { matchId: string };
  info: {
    participants: Array<{
      participantId: number;
      championId: number;
      teamPosition?: string;
      individualPosition?: string;
      win?: boolean;
    }>;
  };
}

export interface ForkConfig {
  championId: number;
  itemA: number;
  itemB: number;
  role?: string;
  shopWindowMs?: number;
  maxGoldFrameAgeMs?: number;
  ledger?: GoldLedgerOptions;
}

export type Affordability = "both_affordable" | "only_A_affordable" | "only_B_affordable" | "neither_affordable";
export type Choice = "chose_A" | "chose_B" | "waited" | "chose_other";
export type Completion = Exclude<Choice, "waited"> | "game_ended_before_completion";

export interface PreDecisionState {
  participantId: number;
  championId: number;
  role: string;
  timestampMs: number;
  goldAnchorTimestampMs: number | null;
  currentGold: number | null;
  inventory: number[];
  recipeA: RemainingRecipeCost;
  recipeB: RemainingRecipeCost;
  divergingComponents: number[];
  affordability: Affordability;
  eligible: boolean;
  exclusionReasons: string[];
  firstInventoryAmbiguityMs: number | null;
  firstLedgerDivergenceMs: number | null;
}

export interface ShopVisit {
  startMs: number;
  endMs: number;
  events: RiotItemEvent[];
}

const SHOP_EVENTS = new Set(["ITEM_PURCHASED", "ITEM_SOLD", "ITEM_DESTROYED", "ITEM_UNDO"]);

function participantEvents(timeline: RiotTimeline, participantId: number): RiotItemEvent[] {
  return timeline.info.frames.flatMap((frame) => frame.events)
    .filter((event) => event.participantId === participantId)
    .sort((a, b) => a.timestamp - b.timestamp);
}

export function detectShopVisits(events: readonly RiotItemEvent[], windowMs = 15_000): ShopVisit[] {
  if (!Number.isFinite(windowMs) || windowMs < 0) throw new RangeError("Invalid shop window");
  const visits: ShopVisit[] = [];
  const purchaseTimes = new Set(events.filter((event) => event.type === "ITEM_PURCHASED").map((event) => event.timestamp));
  for (const event of [...events].filter((event) => SHOP_EVENTS.has(event.type)
    && (event.type !== "ITEM_DESTROYED" || purchaseTimes.has(event.timestamp))
    && Number.isFinite(event.timestamp) && event.timestamp >= 0).sort((a, b) => a.timestamp - b.timestamp)) {
    const last = visits.at(-1);
    // Bound a visit by its first event so a long chain cannot absorb later visits.
    if (last && event.timestamp - last.startMs <= windowMs) {
      last.endMs = event.timestamp;
      last.events.push(event);
    } else visits.push({ startMs: event.timestamp, endMs: event.timestamp, events: [event] });
  }
  return visits;
}

function difference(left: readonly number[], right: readonly number[]): number[] {
  const available = [...right];
  return left.filter((id) => {
    const index = available.indexOf(id);
    if (index < 0) return true;
    available.splice(index, 1);
    return false;
  });
}

function validateFork(config: ForkConfig, items: StaticItems) {
  if (config.itemA === config.itemB || !items.has(config.itemA) || !items.has(config.itemB))
    throw new Error("Select two distinct known fork items");
  if (!Number.isFinite(config.maxGoldFrameAgeMs ?? 60_000) || (config.maxGoldFrameAgeMs ?? 60_000) < 0)
    throw new RangeError("Invalid gold frame age");
}

export function extractDecisionOpportunities(
  match: AuditMatch,
  timeline: RiotTimeline,
  staticItems: StaticItems,
  forkConfig: ForkConfig,
): PreDecisionState[] {
  validateFork(forkConfig, staticItems);
  if (match.metadata.matchId !== timeline.metadata.matchId) throw new Error("Match/timeline identity mismatch");
  const states: PreDecisionState[] = [];
  for (const participant of match.info.participants) {
    const role = participant.teamPosition || participant.individualPosition || "UNKNOWN";
    if (participant.championId !== forkConfig.championId || (forkConfig.role && role !== forkConfig.role)) continue;
    const events = participantEvents(timeline, participant.participantId);
    const visits = detectShopVisits(events, forkConfig.shopWindowMs);
    for (const visit of visits) {
      const prefixEvents = timeline.info.frames.flatMap((frame) => {
        const containerPreVisit = Number.isFinite(frame.timestamp) && frame.timestamp <= visit.startMs;
        return frame.events.filter((event) => event.participantId === participant.participantId
          && (Number.isFinite(event.timestamp) ? event.timestamp < visit.startMs : containerPreVisit));
      });
      const replay = replayParticipantInventory(prefixEvents, staticItems, forkConfig.ledger);
      const frames = timeline.info.frames.filter((frame) => frame.timestamp < visit.startMs
        && frame.participantFrames[String(participant.participantId)])
        .sort((a, b) => a.timestamp - b.timestamp);
      const ledger = checkGoldLedgerIntervals(frames.map((frame) => ({
        timestamp: frame.timestamp,
        totalGold: frame.participantFrames[String(participant.participantId)]!.totalGold,
        currentGold: frame.participantFrames[String(participant.participantId)]!.currentGold,
      })), prefixEvents, staticItems, forkConfig.ledger);
      const anchor = frames.at(-1);
      const currentGold = anchor ? anchor.participantFrames[String(participant.participantId)]!.currentGold
        - replay.transactions.filter((transaction) => transaction.timestampMs > anchor.timestamp)
          .reduce((sum, transaction) => sum + transaction.goldDelta, 0) : null;
      const recipeA = computeRemainingRecipeCost(forkConfig.itemA, replay.finalBag, staticItems);
      const recipeB = computeRemainingRecipeCost(forkConfig.itemB, replay.finalBag, staticItems);
      const divergingComponents = [
        ...difference(recipeA.consumedComponents, recipeB.consumedComponents),
        ...difference(recipeB.consumedComponents, recipeA.consumedComponents),
      ];
      const affordableA = currentGold !== null && currentGold >= recipeA.remainingCost;
      const affordableB = currentGold !== null && currentGold >= recipeB.remainingCost;
      const affordability: Affordability = affordableA && affordableB ? "both_affordable"
        : affordableA ? "only_A_affordable" : affordableB ? "only_B_affordable" : "neither_affordable";
      const legendaryCount = replay.finalBag.filter((id) => {
        const item = staticItems.get(id);
        return item && isCompletedLegendary(item);
      }).length;
      const exclusionReasons: string[] = [];
      if (legendaryCount !== 1 || replay.finalBag.includes(forkConfig.itemA) || replay.finalBag.includes(forkConfig.itemB))
        exclusionReasons.push("not_second_item_fork");
      if (!anchor || visit.startMs - anchor.timestamp > (forkConfig.maxGoldFrameAgeMs ?? 60_000)
        || currentGold === null || !Number.isFinite(currentGold) || currentGold < 0) exclusionReasons.push("missing_or_stale_gold_anchor");
      if (!recipeA.legal || !recipeB.legal) exclusionReasons.push("illegal_recipe_or_slots");
      if (divergingComponents.length > 0) exclusionReasons.push("diverging_unshared_components");
      if (affordability === "neither_affordable") exclusionReasons.push("neither_affordable");
      if (replay.firstAmbiguousTimestampMs !== null) exclusionReasons.push("inventory_ambiguity");
      if (ledger.firstDivergentTimestampMs !== null) exclusionReasons.push("gold_ledger_divergence");
      states.push({ participantId: participant.participantId, championId: participant.championId, role,
        timestampMs: visit.startMs, goldAnchorTimestampMs: anchor?.timestamp ?? null,
        currentGold, inventory: replay.finalBag, recipeA, recipeB, divergingComponents,
        affordability, eligible: exclusionReasons.length === 0, exclusionReasons,
        firstInventoryAmbiguityMs: replay.firstAmbiguousTimestampMs,
        firstLedgerDivergenceMs: ledger.firstDivergentTimestampMs });
    }
  }
  return states;
}

export interface AuditedOpportunity {
  preDecision: PreDecisionState;
  arm: "A" | "B" | "other" | "unassigned";
  classification: Affordability | "ambiguous_shop_or_undo";
  outcome: Choice;
  completionOutcome: Completion;
  diedBeforeCompletion: boolean;
  matchOutcome: "win" | "loss" | "unknown";
  ambiguityReasons: string[];
}

function armForChoice(choice: Choice): AuditedOpportunity["arm"] {
  return choice === "chose_A" ? "A" : choice === "chose_B" ? "B" : choice === "chose_other" ? "other" : "unassigned";
}

function completionChoice(inventory: readonly number[], config: ForkConfig, items: StaticItems): Choice {
  if (inventory.includes(config.itemA)) return "chose_A";
  if (inventory.includes(config.itemB)) return "chose_B";
  return inventory.filter((id) => items.has(id) && isCompletedLegendary(items.get(id)!)).length > 1
    ? "chose_other" : "waited";
}

export function auditDecisionOpportunities(
  match: AuditMatch,
  timeline: RiotTimeline,
  staticItems: StaticItems,
  forkConfig: ForkConfig,
) {
  const visits = extractDecisionOpportunities(match, timeline, staticItems, forkConfig);
  const opportunities: AuditedOpportunity[] = [];
  for (const participant of match.info.participants) {
    const candidates = visits.filter((state) => state.participantId === participant.participantId);
    const first = candidates.find((state) => state.exclusionReasons.every((reason) =>
      reason === "inventory_ambiguity" || reason === "gold_ledger_divergence"));
    if (!first) continue;
    const events = participantEvents(timeline, participant.participantId);
    const visit = detectShopVisits(events, forkConfig.shopWindowMs).find((row) => row.startMs === first.timestampMs)!;
    const throughVisit = replayParticipantInventory(events.filter((event) => event.timestamp <= visit.endMs), staticItems, forkConfig.ledger);
    const outcome = completionChoice(throughVisit.finalBag, forkConfig, staticItems);
    let completed: { timestampMs: number; outcome: Completion } | undefined;
    for (const laterVisit of detectShopVisits(events, forkConfig.shopWindowMs)) {
      if (laterVisit.startMs < first.timestampMs) continue;
      const settled = replayParticipantInventory(events.filter((event) => event.timestamp <= laterVisit.endMs), staticItems, forkConfig.ledger);
      const choice = completionChoice(settled.finalBag, forkConfig, staticItems);
      if (choice === "waited") continue;
      let timestampMs = laterVisit.endMs;
      for (const state of [...settled.timeline].reverse()) {
        if (state.timestampMs < laterVisit.startMs || completionChoice(state.inventory, forkConfig, staticItems) !== choice) break;
        timestampMs = state.timestampMs;
      }
      completed = { timestampMs, outcome: choice };
      break;
    }
    const completionOutcome = completed?.outcome ?? "game_ended_before_completion";
    const ambiguityReasons: string[] = [...first.exclusionReasons.filter((reason) => reason === "inventory_ambiguity" || reason === "gold_ledger_divergence")];
    const visitAmbiguities = throughVisit.ambiguities.filter((row) => row.timestampMs >= visit.startMs);
    if (visitAmbiguities.length) ambiguityReasons.push(...visitAmbiguities.map((row) => row.reason));
    const finalFrames = timeline.info.frames.filter((frame) => frame.participantFrames[String(participant.participantId)]);
    const ledger = checkGoldLedgerIntervals(finalFrames.map((frame) => ({ timestamp: frame.timestamp,
      currentGold: frame.participantFrames[String(participant.participantId)]!.currentGold,
      totalGold: frame.participantFrames[String(participant.participantId)]!.totalGold })), events, staticItems, forkConfig.ledger);
    if (ledger.intervals.some((interval) => !interval.passed && interval.startMs <= visit.endMs && interval.endMs >= visit.startMs))
      ambiguityReasons.push("shop_gold_ledger_divergence");
    const arm = armForChoice(outcome);
    opportunities.push({ preDecision: first, arm, classification: ambiguityReasons.length ? "ambiguous_shop_or_undo" : first.affordability,
      outcome, completionOutcome, ambiguityReasons: [...new Set(ambiguityReasons)],
      diedBeforeCompletion: timeline.info.frames.flatMap((frame) => frame.events).some((event) =>
        event.type === "CHAMPION_KILL" && (event as RiotItemEvent & { victimId?: number }).victimId === participant.participantId
        && event.timestamp >= first.timestampMs && (!completed || event.timestamp < completed.timestampMs)),
      matchOutcome: participant.win === undefined ? "unknown" : participant.win ? "win" : "loss" });
  }
  const excludedParticipants = match.info.participants.filter((participant) => {
    const role = participant.teamPosition || participant.individualPosition || "UNKNOWN";
    return participant.championId === forkConfig.championId && (!forkConfig.role || role === forkConfig.role)
      && !opportunities.some((opportunity) => opportunity.preDecision.participantId === participant.participantId);
  }).map((participant) => {
    const candidates = visits.filter((state) => state.participantId === participant.participantId);
    const events = participantEvents(timeline, participant.participantId);
    const replay = replayParticipantInventory(events, staticItems, forkConfig.ledger);
    const outcome = completionChoice(replay.finalBag, forkConfig, staticItems);
    const frames = timeline.info.frames.filter((frame) => frame.participantFrames[String(participant.participantId)]);
    const ledger = checkGoldLedgerIntervals(frames.map((frame) => ({ timestamp: frame.timestamp,
      currentGold: frame.participantFrames[String(participant.participantId)]!.currentGold,
      totalGold: frame.participantFrames[String(participant.participantId)]!.totalGold })), events, staticItems, forkConfig.ledger);
    const reasons = candidates.length ? candidates.flatMap((state) => state.exclusionReasons) : ["no_observable_shop_visit"];
    if (replay.ambiguities.length) reasons.push("inventory_ambiguity");
    if (ledger.firstDivergentTimestampMs !== null) reasons.push("gold_ledger_divergence");
    return { participantId: participant.participantId, role: participant.teamPosition || participant.individualPosition || "UNKNOWN",
      championId: participant.championId, arm: armForChoice(outcome), outcome,
      matchOutcome: participant.win === undefined ? "unknown" as const : participant.win ? "win" as const : "loss" as const,
      reasons: [...new Set(reasons)],
      inventoryAmbiguity: replay.ambiguities.length > 0,
      ledgerDivergence: ledger.firstDivergentTimestampMs !== null };
  });
  const strata = new Map<string, { arm: AuditedOpportunity["arm"]; role: string; championId: number;
    outcome: Choice; matchOutcome: AuditedOpportunity["matchOutcome"]; count: number;
    excluded: number; inventoryAmbiguities: number; ledgerDivergences: number }>();
  const subjects = [
    ...opportunities.map((opportunity) => ({ arm: opportunity.arm, role: opportunity.preDecision.role,
      championId: opportunity.preDecision.championId, outcome: opportunity.outcome, matchOutcome: opportunity.matchOutcome,
      excluded: opportunity.ambiguityReasons.length > 0,
      inventoryAmbiguity: opportunity.ambiguityReasons.some((reason) => !reason.includes("ledger")),
      ledgerDivergence: opportunity.ambiguityReasons.some((reason) => reason.includes("ledger")) })),
    ...excludedParticipants.map((participant) => ({ ...participant, excluded: true })),
  ];
  for (const subject of subjects) {
    const group = { arm: subject.arm, role: subject.role, championId: subject.championId,
      outcome: subject.outcome, matchOutcome: subject.matchOutcome };
    const key = JSON.stringify(group);
    const row = strata.get(key) ?? { ...group, count: 0, excluded: 0, inventoryAmbiguities: 0, ledgerDivergences: 0 };
    row.count += 1;
    if (subject.excluded) row.excluded += 1;
    if (subject.inventoryAmbiguity) row.inventoryAmbiguities += 1;
    if (subject.ledgerDivergence) row.ledgerDivergences += 1;
    strata.set(key, row);
  }
  const exclusionCounts: Record<string, number> = {};
  for (const visit of visits) for (const reason of visit.exclusionReasons) exclusionCounts[reason] = (exclusionCounts[reason] ?? 0) + 1;
  return { matchId: match.metadata.matchId, fork: forkConfig, goldPolicy: "last_pre_visit_frame_less_known_net_spend",
    visits, opportunities, excludedParticipants, strata: [...strata.values()], exclusionCounts };
}

export function truncateTimeline(timeline: RiotTimeline, timestampMs: number): RiotTimeline {
  const events = timeline.info.frames.flatMap((frame) => {
    const containerInPrefix = Number.isFinite(frame.timestamp) && frame.timestamp <= timestampMs;
    return frame.events.filter((event) =>
      Number.isFinite(event.timestamp) ? event.timestamp <= timestampMs : containerInPrefix);
  });
  const frames = timeline.info.frames.filter((frame) => frame.timestamp <= timestampMs)
    .map((frame) => ({ ...frame, events: [] as RiotItemEvent[] }));
  // Riot stores events in the next minute frame. Retain prefix events from removed containers.
  frames.push({ timestamp: timestampMs, participantFrames: {}, events });
  return { ...timeline, info: { ...timeline.info, frames } };
}

export function assertPreDecisionEquality(expected: PreDecisionState, actual: PreDecisionState | undefined): void {
  if (!isDeepStrictEqual(expected, actual)) throw new Error(`Future-truncation invariance failed at ${expected.participantId}:${expected.timestampMs}`);
}

export function verifyFutureTruncationInvariance(
  match: AuditMatch,
  timeline: RiotTimeline,
  staticItems: StaticItems,
  forkConfig: ForkConfig,
) {
  const states = extractDecisionOpportunities(match, timeline, staticItems, forkConfig);
  for (const expected of states) {
    const prefix = extractDecisionOpportunities(match, truncateTimeline(timeline, expected.timestampMs), staticItems, forkConfig);
    assertPreDecisionEquality(expected, prefix.find((state) => state.participantId === expected.participantId && state.timestampMs === expected.timestampMs));
  }
  return { passed: true as const, checkedVisits: states.length, checkedEligibleOpportunities: states.filter((state) => state.eligible).length };
}

async function readLocalJson(path: string): Promise<unknown> {
  const bytes = await readFile(path);
  return JSON.parse((path.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8"));
}

export async function runDecisionAuditCli(args: readonly string[]): Promise<void> {
  const [sourcePath, itemsPath, configPath, timelinePath] = args;
  if (!sourcePath || !itemsPath || !configPath || args.length > 4)
    throw new Error("Usage: pnpm exec tsx tools/dps/audit-decision-opportunities.ts <archive.json[.gz]|match.json> <static-items.json> <fork.json> [timeline.json]");
  const source = await readLocalJson(sourcePath) as { match: AuditMatch; timeline: RiotTimeline };
  const match = timelinePath ? source as unknown as AuditMatch : source.match;
  const timeline = timelinePath ? await readLocalJson(timelinePath) as RiotTimeline : source.timeline;
  if (!match?.info?.participants || !timeline?.info?.frames) throw new Error("Expected a local match/timeline pair or archive");
  const rows = await readLocalJson(itemsPath) as StaticItemShape[];
  if (!Array.isArray(rows)) throw new Error("Static items must be an array of StaticItemShape records");
  const items = new Map(rows.map((item) => [item.id, item]));
  const config = await readLocalJson(configPath) as ForkConfig;
  console.log(JSON.stringify({ audit: auditDecisionOpportunities(match, timeline, items, config),
    invariance: verifyFutureTruncationInvariance(match, timeline, items, config) }, null, 2));
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  runDecisionAuditCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
