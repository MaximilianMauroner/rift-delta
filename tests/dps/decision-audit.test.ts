import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import {
  assertPreDecisionEquality,
  auditDecisionOpportunities,
  detectShopVisits,
  extractDecisionOpportunities,
  runDecisionAuditCli,
  truncateTimeline,
  verifyFutureTruncationInvariance,
  type AuditMatch,
  type ForkConfig,
} from "../../tools/dps/audit-decision-opportunities.ts";
import type { RiotItemEvent, RiotTimeline, TimelineFrame } from "../../src/domains/dps/observation-types.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";

function item(id: number, goldTotal: number, fromIds: number[] = []): StaticItemShape {
  return { id, name: `Synthetic ${id}`, goldTotal, fromIds, intoIds: [], tags: [], purchasable: true, maps: { "11": true } };
}
const items = new Map([item(1, 350), item(2, 350), item(4, 0), item(9, 300),
  item(10, 2500, [9]), item(20, 2500, [1, 1, 2]), item(21, 3000, [1, 2, 2]), item(30, 2400, [9])].map((row) => [row.id, row]));
const config: ForkConfig = { championId: 804, itemA: 20, itemB: 21, ledger: { tolerance: 0 } };
const match: AuditMatch = { metadata: { matchId: "synthetic-only" }, info: { participants: [
  { participantId: 1, championId: 804, teamPosition: "BOTTOM", win: true },
] } };
function event(type: string, timestamp: number, itemId?: number): RiotItemEvent {
  return { type, timestamp, itemId, participantId: 1 };
}
function purchase(timestamp: number, id: number): RiotItemEvent[] {
  return [event("ITEM_DESTROYED", timestamp, 1), event("ITEM_DESTROYED", timestamp, 2), event("ITEM_PURCHASED", timestamp, id)];
}
function fixture(choice: "A" | "B" | "wait" | "other" = "A", budget = 2600, later?: "A" | "B" | "death"): RiotTimeline {
  const firstPrice = choice === "A" ? 1800 : choice === "B" ? 2300 : choice === "other" ? 2400 : 0;
  const events = [event("ITEM_PURCHASED", 10_000, 10), event("ITEM_PURCHASED", 20_000, 1), event("ITEM_PURCHASED", 20_000, 2),
    ...(choice === "A" ? purchase(70_000, 20) : choice === "B" ? purchase(70_000, 21)
      : [event("ITEM_PURCHASED", 70_000, choice === "other" ? 30 : 4)]),
    ...(later === "A" || later === "B" ? purchase(200_000, later === "A" ? 20 : 21) : []),
    ...(later === "death" ? [{ ...event("CHAMPION_KILL", 190_000), victimId: 1 }] : []),
  ];
  const frames = [0, 60_000, 120_000, 180_000, 240_000, 300_000].map((timestamp): TimelineFrame => {
    const earned = timestamp === 0 ? 500 : 3200 + budget + (timestamp >= 180_000 ? 1000 : 0);
    const spent = timestamp === 0 ? 0 : 3200 + (timestamp >= 120_000 ? firstPrice : 0)
      + (timestamp >= 240_000 && (later === "A" || later === "B") ? later === "A" ? 1800 : 2300 : 0);
    return { timestamp, participantFrames: { "1": { participantId: 1, level: 10, totalGold: earned,
      currentGold: earned - spent, championStats: { healthMax: 1500, armor: 60, magicResist: 40 } } },
      events: events.filter((row) => row.timestamp > timestamp - 60_000 && row.timestamp <= timestamp) };
  });
  return { metadata: { matchId: "synthetic-only" }, info: { frameInterval: 60_000, frames } };
}
function first(timeline: RiotTimeline, fork = config) {
  return auditDecisionOpportunities(match, timeline, items, fork).opportunities[0]!;
}

describe("second-item decision opportunity audit", () => {
  test.each(["A", "B"] as const)("both affordable, chose %s", (choice) => {
    const opportunity = first(fixture(choice));
    expect(opportunity.classification).toBe("both_affordable");
    expect(opportunity.outcome).toBe(`chose_${choice}`);
    expect(opportunity.completionOutcome).toBe(`chose_${choice}`);
    expect(opportunity.preDecision).toMatchObject({ timestampMs: 70_000, inventory: [10, 1, 2],
      goldAnchorTimestampMs: 60_000, currentGold: 2600, eligible: true, divergingComponents: [] });
    expect(opportunity.preDecision.recipeA.remainingCost).toBe(1800);
    expect(opportunity.preDecision.recipeB.remainingCost).toBe(2300);
  });
  test.each(["wait", "other"] as const)("both affordable, %s", (choice) => {
    const opportunity = first(fixture(choice));
    expect(opportunity.classification).toBe("both_affordable");
    expect(opportunity.outcome).toBe(choice === "wait" ? "waited" : "chose_other");
    expect(opportunity.completionOutcome).toBe(choice === "wait" ? "game_ended_before_completion" : "chose_other");
  });
  test("only the cheaper arm is affordable, then the player saves for B", () => {
    const opportunity = first(fixture("wait", 1900, "B"));
    expect(opportunity.classification).toBe("only_A_affordable");
    expect(opportunity.outcome).toBe("waited");
    expect(opportunity.completionOutcome).toBe("chose_B");
    expect(opportunity.diedBeforeCompletion).toBe(false);
  });
  test("retains a cheaper-arm opportunity when the player dies and never completes", () => {
    const opportunity = first(fixture("wait", 1900, "death"));
    expect(opportunity.classification).toBe("only_A_affordable");
    expect(opportunity.outcome).toBe("waited");
    expect(opportunity.completionOutcome).toBe("game_ended_before_completion");
    expect(opportunity.diedBeforeCompletion).toBe(true);
  });
  test("only the cheaper arm is affordable and the player completes A", () => {
    expect(first(fixture("A", 1900))).toMatchObject({ classification: "only_A_affordable", outcome: "chose_A" });
  });
  test("a purchase undone in the same visit is a wait, not a completion", () => {
    const timeline = fixture("A");
    timeline.info.frames[2]!.events.push({ ...event("ITEM_UNDO", 71_000), beforeId: 20, afterId: 0 });
    for (const frame of timeline.info.frames.slice(2)) frame.participantFrames["1"]!.currentGold += 1800;
    expect(first(timeline)).toMatchObject({ outcome: "waited", completionOutcome: "game_ended_before_completion", ambiguityReasons: [] });
  });
  test("does not infer a shop visit from a standalone item destruction", () => {
    expect(detectShopVisits([event("ITEM_DESTROYED", 1, 1)])).toEqual([]);
    expect(detectShopVisits([event("ITEM_DESTROYED", 1, 1), event("ITEM_PURCHASED", 2, 2)])[0]?.startMs).toBe(2);
  });
  test("handles the symmetric only-B-affordable fork", () => {
    expect(first(fixture("wait", 1900), { ...config, itemA: 21, itemB: 20 }).classification).toBe("only_B_affordable");
  });
  test("flags zero-ID undo in the observable visit and reports its stratum", () => {
    const timeline = fixture("A");
    timeline.info.frames[2]!.events.push({ ...event("ITEM_UNDO", 71_000), beforeId: 0, afterId: 0 });
    const report = auditDecisionOpportunities(match, timeline, items, config);
    expect(report.opportunities[0]).toMatchObject({ classification: "ambiguous_shop_or_undo", arm: "A", outcome: "chose_A" });
    expect(report.opportunities[0]?.ambiguityReasons).toContain("zero_id_undo");
    expect(report.strata[0]).toMatchObject({ arm: "A", role: "BOTTOM", championId: 804, outcome: "chose_A", matchOutcome: "win", excluded: 1, inventoryAmbiguities: 1, ledgerDivergences: 1 });
  });
  test.each([false, true])("keeps Magical Footwear costs and zero-ID undo classification stable, undo=%s", (withUndo) => {
    const bootItems = new Map(items);
    for (const boot of [
      { ...item(1001, 300), tags: ["Boots"], intoIds: [3006, 3020] },
      { ...item(2422, 300), tags: ["Boots"], purchasable: false, intoIds: [3006, 3020] },
      { ...item(3006, 1100, [1001]), tags: ["Boots"] },
      { ...item(3020, 1200, [1001]), tags: ["Boots"] },
    ]) bootItems.set(boot.id, boot);
    const bootFork = { ...config, itemA: 3006, itemB: 3020 };
    const timeline = fixture("wait");
    const withoutFootwear = extractDecisionOpportunities(match, timeline, bootItems, bootFork)
      .find((state) => state.timestampMs === 70_000)!;
    timeline.info.frames[1]!.events.push(event("ITEM_PURCHASED", 45_000, 2422));
    if (withUndo) timeline.info.frames[2]!.events.push({ ...event("ITEM_UNDO", 71_000), beforeId: 0, afterId: 0 });
    const opportunity = auditDecisionOpportunities(match, timeline, bootItems, bootFork).opportunities[0]!;
    expect(opportunity.preDecision).toMatchObject({ eligible: true, inventory: [10, 1, 2, 2422],
      recipeA: { remainingCost: 800, consumedComponents: [2422] },
      recipeB: { remainingCost: 900, consumedComponents: [2422] } });
    expect(withoutFootwear.recipeA.remainingCost - opportunity.preDecision.recipeA.remainingCost).toBe(300);
    expect(withoutFootwear.recipeB.remainingCost - opportunity.preDecision.recipeB.remainingCost).toBe(300);
    expect(opportunity.classification).toBe(withUndo ? "ambiguous_shop_or_undo" : "both_affordable");
    expect(opportunity.ambiguityReasons).toEqual(withUndo ? ["zero_id_undo", "shop_gold_ledger_divergence"] : []);
    expect(verifyFutureTruncationInvariance(match, timeline, bootItems, bootFork))
      .toMatchObject({ passed: true, checkedEligibleOpportunities: 1 });
  });
  test("flags a visit-local ledger mismatch without changing its pre-visit eligibility", () => {
    const timeline = fixture("B");
    timeline.info.frames[2]!.participantFrames["1"]!.currentGold -= 50;
    const report = auditDecisionOpportunities(match, timeline, items, config);
    expect(report.opportunities[0]).toMatchObject({ classification: "ambiguous_shop_or_undo", preDecision: { eligible: true } });
    expect(report.strata[0]).toMatchObject({ arm: "B", ledgerDivergences: 1, inventoryAmbiguities: 0 });
  });
  test("excludes a known prior ledger mismatch from valid eligibility", () => {
    const timeline = fixture("A");
    timeline.info.frames[1]!.participantFrames["1"]!.currentGold -= 50;
    const opportunity = first(timeline);
    expect(opportunity.classification).toBe("ambiguous_shop_or_undo");
    expect(opportunity.preDecision).toMatchObject({ eligible: false, firstLedgerDivergenceMs: 0 });
    expect(opportunity.preDecision.exclusionReasons).toContain("gold_ledger_divergence");
  });
  test("separates arm, role, champion, decision and match outcome strata", () => {
    const timeline = fixture("A");
    const second = fixture("B");
    for (const [index, frame] of timeline.info.frames.entries()) {
      frame.participantFrames["2"] = { ...second.info.frames[index]!.participantFrames["1"]!, participantId: 2 };
      frame.events.push(...second.info.frames[index]!.events.map((row) => ({ ...row, participantId: 2 })));
    }
    const twoPlayers: AuditMatch = { ...match, info: { participants: [...match.info.participants,
      { participantId: 2, championId: 804, teamPosition: "TOP", win: false }] } };
    const report = auditDecisionOpportunities(twoPlayers, timeline, items, config);
    expect(report.strata).toMatchObject([
      { arm: "A", role: "BOTTOM", championId: 804, outcome: "chose_A", matchOutcome: "win", count: 1 },
      { arm: "B", role: "TOP", championId: 804, outcome: "chose_B", matchOutcome: "loss", count: 1 },
    ]);
  });
  test("checks shared component multisets and excludes diverging components", () => {
    const timeline = fixture("wait");
    timeline.info.frames[1]!.events.push(event("ITEM_PURCHASED", 21_000, 1));
    for (const frame of timeline.info.frames.slice(1)) frame.participantFrames["1"]!.currentGold -= 350;
    const report = auditDecisionOpportunities(match, timeline, items, config);
    expect(report.visits.find((visit) => visit.timestampMs === 70_000)?.divergingComponents).toEqual([1]);
    expect(report.exclusionCounts.diverging_unshared_components).toBeGreaterThan(0);
    expect(report.opportunities).toEqual([]);
    expect(report.excludedParticipants[0]?.reasons).toContain("diverging_unshared_components");
    expect(report.strata[0]).toMatchObject({ role: "BOTTOM", championId: 804, excluded: 1 });
  });
  test("checks role, second legendary, insufficient gold, slot legality, and stale anchors", () => {
    expect(auditDecisionOpportunities(match, fixture(), items, { ...config, role: "TOP" }).opportunities).toEqual([]);
    expect(first(fixture("wait", 100))).toBeUndefined();
    expect(first(fixture(), { ...config, maxGoldFrameAgeMs: 100 })).toBeUndefined();
    const timeline = fixture("wait");
    timeline.info.frames[1]!.events.push(...[22_000, 22_001, 22_002, 22_003, 22_004].map((time) => event("ITEM_PURCHASED", time, 4)));
    expect(auditDecisionOpportunities(match, timeline, items, config).exclusionCounts.illegal_recipe_or_slots).toBeGreaterThan(0);
  });
  test("anchors at the start of a bounded shop cluster, before component purchases", () => {
    const timeline = fixture("wait");
    timeline.info.frames[2]!.events.push(event("ITEM_PURCHASED", 75_000, 1));
    const state = extractDecisionOpportunities(match, timeline, items, config).find((row) => row.timestampMs === 70_000)!;
    expect(state.inventory).toEqual([10, 1, 2]);
    expect(state.recipeA.remainingCost).toBe(1800);
    expect(detectShopVisits([event("ITEM_PURCHASED", 1, 1), event("ITEM_PURCHASED", 15_001, 2), event("ITEM_PURCHASED", 30_001, 4)])).toHaveLength(2);
  });
});

describe("future-truncation invariance", () => {
  test.each(["A", "B", "wait", "other"] as const)("preserves all pre-decision fields for %s", (choice) => {
    expect(verifyFutureTruncationInvariance(match, fixture(choice), items, config)).toMatchObject({ passed: true, checkedEligibleOpportunities: 1 });
  });
  test("retains earlier events from future minute-frame containers and drops future events and snapshots", () => {
    const timeline = fixture("A");
    const prefix = truncateTimeline(timeline, 70_000);
    expect(prefix.info.frames.every((frame) => frame.timestamp <= 70_000)).toBe(true);
    expect(prefix.info.frames.flatMap((frame) => frame.events).every((row) => row.timestamp <= 70_000)).toBe(true);
    expect(prefix.info.frames.flatMap((frame) => frame.events).some((row) => row.timestamp === 70_000)).toBe(true);
    expect(extractDecisionOpportunities(match, prefix, items, config).at(-1)).toEqual(extractDecisionOpportunities(match, timeline, items, config).at(-1));
  });
  test("future gold, items, and undo bugs cannot change earlier eligibility", () => {
    const timeline = fixture("wait", 1900, "B");
    const before = extractDecisionOpportunities(match, timeline, items, config).find((row) => row.timestampMs === 70_000)!;
    timeline.info.frames[4]!.events.push({ ...event("ITEM_UNDO", 210_000), beforeId: 0, afterId: 0 });
    timeline.info.frames[5]!.participantFrames["1"]!.currentGold = 999_999;
    const after = extractDecisionOpportunities(match, timeline, items, config).find((row) => row.timestampMs === 70_000)!;
    expect(after).toEqual(before);
    expect(verifyFutureTruncationInvariance(match, timeline, items, config).passed).toBe(true);
  });
  test("later-frame NaN timestamps cannot change earlier eligibility or truncation invariance", () => {
    const timeline = fixture("A");
    const before = extractDecisionOpportunities(match, timeline, items, config).find((row) => row.timestampMs === 70_000)!;
    expect(before.eligible).toBe(true);
    timeline.info.frames.at(-1)!.events.push({ ...event("ITEM_PURCHASED", Number.NaN, 4) });
    const after = extractDecisionOpportunities(match, timeline, items, config).find((row) => row.timestampMs === 70_000)!;
    expect(after).toEqual(before);
    expect(after.eligible).toBe(true);
    expect(after.exclusionReasons).not.toContain("inventory_ambiguity");
    expect(after.exclusionReasons).not.toContain("gold_ledger_divergence");
    expect(verifyFutureTruncationInvariance(match, timeline, items, config)).toMatchObject({ passed: true, checkedEligibleOpportunities: 1 });
  });
  test("retains valid earlier finite events stored inside a later minute-frame container", () => {
    const timeline = fixture("wait");
    // Fixture puts the 70_000ms purchase in frame 2 (timestamp 120_000ms). Add a second visit at 100_000ms inside the same 120_000ms container.
    timeline.info.frames[2]!.events.push(
      event("ITEM_PURCHASED", 70_000, 1),
      event("ITEM_DESTROYED", 100_000, 1),
      event("ITEM_DESTROYED", 100_000, 2),
      event("ITEM_PURCHASED", 100_000, 20),
    );
    const visits = extractDecisionOpportunities(match, timeline, items, config);
    const secondVisit = visits.find((row) => row.timestampMs === 100_000);
    expect(secondVisit).toBeDefined();
    expect(secondVisit?.inventory).toEqual([10, 1, 2, 4, 1]);
    expect(verifyFutureTruncationInvariance(match, timeline, items, config)).toMatchObject({ passed: true });
  });
  test("the equality assertion catches a future-derived eligibility field", () => {
    const state = extractDecisionOpportunities(match, fixture("A"), items, config).at(-1)!;
    expect(() => assertPreDecisionEquality(state, { ...state, eligible: !state.eligible })).toThrow("Future-truncation invariance failed");
    expect(() => assertPreDecisionEquality(state, undefined)).toThrow("Future-truncation invariance failed");
    const full = fixture("A");
    full.info.frames.at(-1)!.participantFrames["1"]!.currentGold = 999_999;
    const prefix = truncateTimeline(full, state.timestampMs);
    const leakyEligibility = (timeline: RiotTimeline) => ({ ...state,
      eligible: timeline.info.frames.some((frame) => (frame.participantFrames["1"]?.currentGold ?? 0) > 900_000) });
    expect(() => assertPreDecisionEquality(leakyEligibility(full), leakyEligibility(prefix))).toThrow("Future-truncation invariance failed");
  });
});

describe("offline CLI", () => {
  test("reads a local compressed archive, items and fork config without network or storage writes", async () => {
    const scratch = join(tmpdir(), "agent-scratch", "rift-delta");
    await mkdir(scratch, { recursive: true });
    const dir = await mkdtemp(join(scratch, "decision-audit-"));
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await writeFile(join(dir, "archive.json.gz"), gzipSync(JSON.stringify({ match, timeline: fixture("A") })));
      await writeFile(join(dir, "items.json"), JSON.stringify([...items.values()]));
      await writeFile(join(dir, "fork.json"), JSON.stringify(config));
      await runDecisionAuditCli([join(dir, "archive.json.gz"), join(dir, "items.json"), join(dir, "fork.json")]);
      const report = JSON.parse(output.mock.calls[0]![0]);
      expect(report.invariance.passed).toBe(true);
      expect(report.audit.opportunities[0].outcome).toBe("chose_A");
    } finally {
      output.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
