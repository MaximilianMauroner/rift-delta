import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import {
  arrayArchiveSource,
  directoryArchiveSource,
  extractDatasetFromSource,
  extractOfflineDataset,
  gameStateEligibility,
  hashPlayer,
  verifyMinuteFrameTruncation,
  type ArchiveSource,
  type OfflineArchiveRecord,
} from "../../tools/analytics/extract-dataset.ts";
import { generateSyntheticOfflinePipeline } from "../../tools/analytics/run-pipeline-smoke.ts";
import { classifyObjectiveEvent, type MatchV5 } from "../../tools/analytics/state-features.ts";

const CREATED_AT = "2026-12-08T00:00:00.000Z";

describe("streaming archive extraction", () => {
  test("directory streaming writes the same bytes as in-memory extraction and reports skipped archives", async () => {
    const pipeline = generateSyntheticOfflinePipeline({ inPatch: 12, outOfPatch: 3 });
    const archives = pipeline.archives.map(withoutEnvelopeOverrides);
    const root = await mkdtemp(join(tmpdir(), "streaming-extract-"));
    try {
      const archiveDir = join(root, "matches");
      await mkdir(archiveDir);
      for (const [index, archive] of [...archives].reverse().entries()) {
        await writeFile(join(archiveDir, `z${String(index).padStart(2, "0")}.json.gz`), gzipSync(envelope(archive)));
      }
      await writeFile(join(archiveDir, "duplicate.json.gz"), gzipSync(envelope(archives[4]!)));
      await writeFile(join(archiveDir, "corrupt.json.gz"), Buffer.from("not gzip"));
      await writeFile(join(archiveDir, ".z00.json.gz.partial"), Buffer.from("in-flight copy"));

      const resources = { items: pipeline.items, forks: pipeline.forks, rankSnapshotsByPuuid: pipeline.rankSnapshotsByPuuid };
      const outDir = join(root, "dataset");
      const streamed = await extractDatasetFromSource(directoryArchiveSource(archiveDir), resources, {
        outDir,
        patch: pipeline.patch,
        createdAt: CREATED_AT,
      });
      const inMemory = await extractOfflineDataset({ archives, ...resources }, { patch: pipeline.patch, createdAt: CREATED_AT });

      expect(streamed.files).toEqual(inMemory.manifest.files);
      expect(streamed.matchCountsBySplit).toEqual(inMemory.manifest.matchCountsBySplit);
      expect(streamed.frameCount).toBe(inMemory.frames.length);
      expect(streamed.checkpointCount).toBeGreaterThan(0);
      expect(streamed.matchContextCount).toBe(15);
      expect(streamed.skippedArchives).toEqual({ unreadable: 1, duplicate_match_id: 1 });
      expect(inMemory.manifest.skippedArchives).toEqual({});
      for (const [name, sha] of [
        ["minute_frames.ndjson", streamed.files.minuteFramesSha256],
        ["decision_checkpoints.ndjson", streamed.files.decisionCheckpointsSha256],
        ["match_context.ndjson", streamed.files.matchContextSha256],
      ] as const) {
        expect(sha256(await readFile(join(outDir, name)))).toBe(sha);
      }
      expect((await readdir(outDir)).some((name) => name.endsWith(".partial"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("scans every archive before loading any, then loads one at a time in matchId order", async () => {
    const archives = generateSyntheticOfflinePipeline({ inPatch: 8, outOfPatch: 2 }).archives.map(withoutEnvelopeOverrides);
    const inner = arrayArchiveSource([...archives].reverse());
    const log: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const source: ArchiveSource = {
      async *scan() {
        for await (const entry of inner.scan()) {
          log.push("scan");
          yield entry;
        }
      },
      async load(key) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const archive = await inner.load(key);
        log.push(`load:${archive.match.metadata?.matchId}`);
        inFlight -= 1;
        return archive;
      },
    };
    const manifest = await extractDatasetFromSource(source, {}, { patch: "16.23", createdAt: CREATED_AT });

    const loads = log.filter((entry) => entry.startsWith("load:"));
    expect(log.slice(0, archives.length)).toEqual(Array(archives.length).fill("scan"));
    expect(loads).toEqual([...loads].sort());
    expect(loads).toHaveLength(archives.length);
    expect(maxInFlight).toBe(1);
    expect(manifest.checkpointCount).toBe(0);
  });

  test("the first pass parses only the match half of a canonical envelope", async () => {
    const [archive] = generateSyntheticOfflinePipeline({ inPatch: 1, outOfPatch: 0 }).archives.map(withoutEnvelopeOverrides);
    const root = await mkdtemp(join(tmpdir(), "streaming-header-"));
    try {
      const text = envelope(archive!);
      const brokenTimeline = text.slice(0, text.indexOf(',"timeline":') + 20);
      await writeFile(join(root, "broken.json"), brokenTimeline);
      const headers = [];
      for await (const entry of directoryArchiveSource(root).scan()) headers.push(entry);
      expect(headers).toHaveLength(1);
      expect("unreadable" in headers[0]!).toBe(false);

      const outDir = join(root, "dataset");
      await expect(extractDatasetFromSource(directoryArchiveSource(root), {}, { outDir, patch: "16.23" }))
        .rejects.toThrow(SyntaxError);
      const written = await readdir(outDir);
      expect(written).not.toContain("dataset-manifest.json");
      expect(written).not.toContain("minute_frames.ndjson");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("trailing envelope overrides are honoured instead of being cut off with the timeline", async () => {
    const [archive] = generateSyntheticOfflinePipeline({ inPatch: 1, outOfPatch: 0 }).archives;
    const root = await mkdtemp(join(tmpdir(), "streaming-override-"));
    try {
      await writeFile(join(root, "match.json"), JSON.stringify({
        schemaVersion: "riot-match-timeline-v1",
        match: archive!.match,
        timeline: archive!.timeline,
        samplingRegime: "legacy_mixed",
      }));
      const frames: string[] = [];
      await extractDatasetFromSource(directoryArchiveSource(root), {}, {
        patch: "16.23",
        onMatch: (output) => frames.push(...output.frames.map((frame) => frame.samplingRegime)),
      });
      expect(frames.length).toBeGreaterThan(0);
      expect(new Set(frames)).toEqual(new Set(["legacy_mixed"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("match context", () => {
  test("records champions by side and role and credits objectives to Riot's killer team", async () => {
    const [base] = generateSyntheticOfflinePipeline({ inPatch: 1, outOfPatch: 0 }).archives.map(withoutEnvelopeOverrides);
    const frames = base!.timeline.info.frames.map((frame) => ({ ...frame, events: [...frame.events] }));
    frames[5]!.events.push(
      { type: "ELITE_MONSTER_KILL", timestamp: 290_000, killerId: 0, killerTeamId: 200, monsterType: "DRAGON", monsterSubType: "FIRE_DRAGON" },
      { type: "ELITE_MONSTER_KILL", timestamp: 295_000, killerId: 3, monsterType: "HORDE" },
      { type: "BUILDING_KILL", timestamp: 299_000, killerId: 2, teamId: 200, buildingType: "TOWER_BUILDING", towerType: "OUTER_TURRET" },
    );
    const archive: OfflineArchiveRecord = { ...base!, timeline: { ...base!.timeline, info: { ...base!.timeline.info, frames } } };
    const dataset = await extractOfflineDataset({ archives: [archive] }, { patch: "16.23", createdAt: CREATED_AT });

    expect(dataset.contexts).toHaveLength(1);
    const context = dataset.contexts[0]!;
    expect(context.champions.blue).toEqual({ TOP: 100, JUNGLE: 101, MIDDLE: 102, BOTTOM: 804, UTILITY: 104 });
    expect(context.champions.red).toEqual({ TOP: 200, JUNGLE: 201, MIDDLE: 202, BOTTOM: 203, UTILITY: 204 });
    expect(context.objectives).toEqual([
      { timestampMs: 290_000, kind: "dragon", team: 200 },
      { timestampMs: 295_000, kind: "voidgrub", team: 100 },
      { timestampMs: 299_000, kind: "outer_turret", team: 100 },
    ]);
    const minute5 = dataset.frames.find((frame) => frame.minute === 5)!;
    expect(minute5.dragonKillsRed).toBe(1);
    expect(minute5.voidgrubsBlue).toBe(1);
    expect(minute5.outerTurretsBlue).toBe(1);
  });

  test("ignores events without a resolvable taking team", () => {
    const teams = new Map([[1, 100], [6, 200]]);
    expect(classifyObjectiveEvent({ type: "ELITE_MONSTER_KILL", timestamp: 1, killerId: 0, monsterType: "BARON_NASHOR" }, teams)).toBeNull();
    expect(classifyObjectiveEvent({ type: "BUILDING_KILL", timestamp: 1, teamId: 300, buildingType: "TOWER_BUILDING", towerType: "OUTER_TURRET" }, teams)).toBeNull();
    expect(classifyObjectiveEvent({ type: "ELITE_MONSTER_KILL", timestamp: 1, killerId: 6, monsterType: "DRAGON", monsterSubType: "ELDER_DRAGON" }, teams))
      .toEqual({ timestampMs: 1, kind: "elder", team: 200 });
  });

  test("collector sample labels set the regime and tier mix and can exclude a regime before splits", async () => {
    const archives = generateSyntheticOfflinePipeline({ inPatch: 6, outOfPatch: 0 }).archives.map(withoutEnvelopeOverrides);
    const ids = archives.map((archive) => archive.match.metadata!.matchId as string);
    const sampleLabels = new Map([
      [ids[0]!, { regime: "retrospective_stratified", tier: "GOLD", division: "II", stratum: "GOLD_II" }],
      [ids[1]!, { regime: "forward_stratified", tier: "MASTER", division: "I", stratum: "MASTER" }],
    ]);
    const all = await extractDatasetFromSource(arrayArchiveSource(archives), { sampleLabels }, { createdAt: CREATED_AT });
    expect(all.sampling).toMatchObject({
      excludedRegimes: [],
      regimes: { forward_stratified: 1, retrospective_stratified: 1, unknown: 4 },
      tiers: { GOLD: 1, MASTER: 1, unknown: 4 },
    });
    const forward = await extractDatasetFromSource(arrayArchiveSource(archives), { sampleLabels }, {
      createdAt: CREATED_AT,
      excludeRegimes: new Set(["retrospective_stratified"]),
    });
    expect(forward.skippedArchives).toEqual({ excluded_regime: 1 });
    expect(forward.sampling.regimes).toEqual({ forward_stratified: 1, unknown: 4 });
  });
});

describe("game-state eligibility and leakage checks", () => {
  test("keeps 5-15 minute games and drops only remakes and early surrenders", () => {
    const [archive] = generateSyntheticOfflinePipeline({ inPatch: 1, outOfPatch: 0 }).archives;
    const info = archive!.match.info;
    expect(gameStateEligibility({ ...info, gameDuration: 600 })).toBe("eligible");
    expect(gameStateEligibility({ ...info, gameDuration: 299 })).toBe("remake");
    expect(gameStateEligibility({ ...info, gameDuration: 1200, gameEndedInEarlySurrender: true })).toBe("remake");
    expect(gameStateEligibility({ ...info, queueId: 440 })).toBe("invalid_source");
  });

  test("match context carries hashed players, never raw PUUIDs", async () => {
    const [archive] = generateSyntheticOfflinePipeline({ inPatch: 1, outOfPatch: 0 }).archives.map(withoutEnvelopeOverrides);
    const dataset = await extractOfflineDataset({ archives: [archive!] }, { patch: "16.23", createdAt: CREATED_AT });
    const context = dataset.contexts[0]!;
    const top = archive!.match.info.participants.find((row) => row.teamId === 100 && row.teamPosition === "TOP")!;
    expect(context.players.blue.TOP).toBe(hashPlayer(top.puuid!));
    expect(JSON.stringify(context)).not.toContain(top.puuid!);
  });

  test("the minute-frame truncation check runs on sampled matches and passes", async () => {
    const pipeline = generateSyntheticOfflinePipeline({ inPatch: 6, outOfPatch: 0 });
    const archives = pipeline.archives.map(withoutEnvelopeOverrides);
    const dataset = await extractOfflineDataset({ archives }, { patch: pipeline.patch, createdAt: CREATED_AT });
    expect(dataset.manifest.minuteFrameTruncation.checkedMatches).toBeGreaterThan(0);
    expect(dataset.manifest.minuteFrameTruncation.failures).toBe(0);
    expect(dataset.manifest.truncationInvariancePassed).toBe(true);
    const check = verifyMinuteFrameTruncation(archives[0]!.match as MatchV5, archives[0]!.timeline);
    expect(check).toEqual({ checkedFrames: expect.any(Number), failure: null });
    expect(check.checkedFrames).toBeGreaterThan(0);
  });

  test("the truncation check keeps an event stamped at the cut time that Riot lists under the next frame", () => {
    const archive = withoutEnvelopeOverrides(generateSyntheticOfflinePipeline({ inPatch: 1, outOfPatch: 0 }).archives[0]!);
    const frames = archive.timeline.info.frames;
    // Every frame after the first also lists a kill stamped exactly at the previous frame's time.
    const timeline = {
      ...archive.timeline,
      info: {
        ...archive.timeline.info,
        frames: frames.map((frame, index) => index === 0 ? frame : {
          ...frame,
          events: [{ type: "CHAMPION_KILL", killerId: 1, victimId: 6, timestamp: frames[index - 1]!.timestamp }, ...(frame.events ?? [])],
        }),
      },
    };
    expect(verifyMinuteFrameTruncation(archive.match as MatchV5, timeline).failure).toBeNull();
  });

  test("reports null instead of a pass when no truncation check ran", async () => {
    const empty = await extractDatasetFromSource(arrayArchiveSource([]), {}, { patch: "16.23", createdAt: CREATED_AT });
    expect(empty.truncationInvariancePassed).toBeNull();
  });
});

function withoutEnvelopeOverrides(archive: OfflineArchiveRecord): OfflineArchiveRecord {
  return { match: archive.match, timeline: archive.timeline };
}

function envelope(archive: OfflineArchiveRecord): string {
  return JSON.stringify({ schemaVersion: "riot-match-timeline-v1", match: archive.match, timeline: archive.timeline });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
