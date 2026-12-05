import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkGoldLedgerIntervals, replayParticipantInventory } from "../../scripts/dps/ingestion/inventory.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";
import type { RiotTimeline } from "../../src/domains/dps/observation-types.ts";

interface RetainedItems {
  data: Record<string, {
    name: string;
    gold: { total: number; sell?: number; purchasable: boolean };
    tags?: string[];
    from?: string[];
    into?: string[];
    maps?: Record<string, boolean>;
  }>;
}

export async function auditRetainedInventory(directory: string) {
  const source = JSON.parse(await readFile(join(directory, "ddragon-items.json"), "utf8")) as RetainedItems;
  const items = new Map<number, StaticItemShape>(Object.entries(source.data).map(([id, item]) => [Number(id), {
    id: Number(id), name: item.name, goldTotal: item.gold.total, goldSell: item.gold.sell,
    purchasable: item.gold.purchasable, tags: item.tags ?? [], fromIds: (item.from ?? []).map(Number),
    intoIds: (item.into ?? []).map(Number), maps: item.maps ?? {},
  }]));
  const files = (await readdir(directory)).filter((file) => /^EUW1_\d+\.json$/.test(file)).sort();
  const matches = [];
  const ambiguities = [];
  let participants = 0;
  let intervals = 0;
  let partialIntervals = 0;
  let passed = 0;
  let within10g = 0;
  let paidUndosWithGoldGain = 0;
  let paidUndoGoldMismatches = 0;
  for (const file of files) {
    const { timeline } = JSON.parse(await readFile(join(directory, file), "utf8")) as { timeline: RiotTimeline };
    const participantIds = new Set(timeline.info.frames.flatMap((frame) => Object.keys(frame.participantFrames)));
    let matchIntervals = 0;
    let matchPassed = 0;
    let matchWithin10g = 0;
    let matchAmbiguities = 0;
    for (const participantId of participantIds) {
      participants += 1;
      const events = timeline.info.frames.flatMap((frame) => frame.events)
        .filter((event) => event.participantId === Number(participantId));
      const replay = replayParticipantInventory(events, items);
      const frames = timeline.info.frames.filter((frame) => frame.participantFrames[participantId])
        .map((frame) => ({ timestamp: frame.timestamp, totalGold: frame.participantFrames[participantId]!.totalGold,
          currentGold: frame.participantFrames[participantId]!.currentGold }));
      const ledger = checkGoldLedgerIntervals(frames, events, items);
      const minuteIntervals = ledger.intervals.filter((interval) => Math.abs(interval.endMs - interval.startMs - 60_000) <= 5_000);
      partialIntervals += ledger.intervals.length - minuteIntervals.length;
      matchIntervals += minuteIntervals.length;
      matchPassed += minuteIntervals.filter((interval) => interval.passed).length;
      matchWithin10g += minuteIntervals.filter((interval) => Math.abs(interval.residual) <= 10).length;
      matchAmbiguities += replay.ambiguities.length;
      ambiguities.push(...replay.ambiguities.map((ambiguity) => ({ file, participantId, ...ambiguity })));
      for (const transaction of replay.transactions) {
        if (transaction.kind !== "undo" || transaction.undoOf === null) continue;
        const original = replay.transactions[transaction.undoOf]!;
        const item = items.get(original.itemId)!;
        const event = events[transaction.eventIndexes[0]!]!;
        if (item.purchasable && item.goldTotal > 0 && event.goldGain !== undefined) {
          paidUndosWithGoldGain += 1;
          if (event.goldGain !== original.goldDelta) paidUndoGoldMismatches += 1;
        }
      }
      const mismatches = replay.ambiguities.filter((ambiguity) => ambiguity.reason === "undo_mismatch"
        && ambiguity.detail.startsWith("Undo gold ")).length;
      paidUndoGoldMismatches += mismatches;
      paidUndosWithGoldGain += mismatches;
    }
    intervals += matchIntervals;
    passed += matchPassed;
    within10g += matchWithin10g;
    matches.push({ file, intervals: matchIntervals, passed: matchPassed, within10g: matchWithin10g, ambiguities: matchAmbiguities });
  }
  return { matches, participants, intervals, partialIntervals, passed, passRate: intervals ? passed / intervals : null,
    within10g, within10gRate: intervals ? within10g / intervals : null, ambiguityCount: ambiguities.length,
    paidUndosWithGoldGain, paidUndoGoldMismatches, ambiguities };
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  const directory = process.argv[2];
  if (!directory || process.argv.length !== 3) throw new Error("Usage: pnpm exec tsx tools/dps/audit-retained-inventory.ts <capture-directory>");
  console.log(JSON.stringify(await auditRetainedInventory(directory), null, 2));
}
