import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import {
  APEX_VISIBLE_RANK_BASE,
  DATASET_SCHEMA_VERSION,
  STATE_MODEL_ARTIFACT_VERSION,
  emptyObservedLobbyRank,
  majorMinorPatch,
  tierDivisionLpToIndex,
  type DatasetSplit,
  type ExtractedMinuteFrameRecord,
  type StateModelArtifact,
} from "../../tools/analytics/dataset-schema.ts";
import { extractedCheckpointToInput, scoreLaggedValues } from "../../tools/analytics/evaluate-builds.ts";
import {
  assignTimeForwardMatchSplits,
  computeObservedLobbyRank,
  extractOfflineDataset,
  runExtractDatasetCli,
  type DatasetForkConfig,
  type DatasetMatch,
  type OfflineArchiveRecord,
} from "../../tools/analytics/extract-dataset.ts";
import {
  MINUTE_STATE_FEATURE_NAMES,
  runTrainStateModelCli,
  scoreStateModel,
  trainStateModel,
  vectorizeMinuteStateFrame,
} from "../../tools/analytics/train-state-model.ts";
import { applySmoothMinuteCalibrator, evaluateCalibrationSlices, swapTeamPerspective } from "../../tools/analytics/state-features.ts";
import { truncateTimeline, verifyFutureTruncationInvariance } from "../../tools/dps/audit-decision-opportunities.ts";
import type { RankSnapshot } from "../../scripts/dps/ingestion/rank-snapshots.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";
import type { RiotItemEvent, TimelineFrame } from "../../src/domains/dps/observation-types.ts";

vi.mock("../../tools/dps/audit-decision-opportunities.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tools/dps/audit-decision-opportunities.ts")>();
  return {
    ...actual,
    verifyFutureTruncationInvariance: vi.fn(actual.verifyFutureTruncationInvariance),
  };
});

const ROLES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"] as const;
const FORK: DatasetForkConfig = {
  forkId: "test-second-item",
  championId: 804,
  itemA: 20,
  itemB: 21,
  defaultCoreItemId: 20,
};
const ITEMS = new Map([
  item(1, 350),
  item(2, 350),
  item(4, 0),
  item(9, 300),
  item(10, 2500, [9]),
  item(20, 2500, [1, 1, 2]),
  item(21, 3000, [1, 2, 2]),
  item(30, 2400, [9]),
].map((row) => [row.id, row]));
const CREATION_BASE = Date.parse("2026-09-11T00:00:00.000Z");

describe("visible rank index", () => {
  test("maps displayed tier, division, and LP and never claims hidden MMR", () => {
    expect(tierDivisionLpToIndex("IRON", "IV", 0)).toBe(0);
    expect(tierDivisionLpToIndex("gold", "II", 50)).toBe(3 * 400 + 2 * 100 + 50);
    expect(tierDivisionLpToIndex("MASTER", "I", 200)).toBe(APEX_VISIBLE_RANK_BASE + 200);
    expect(tierDivisionLpToIndex("CHALLENGER", "I", 800)).toBe(APEX_VISIBLE_RANK_BASE + 800);
    expect(Number.isNaN(tierDivisionLpToIndex("UNKNOWN", "I", 10))).toBe(true);
    expect(emptyObservedLobbyRank().label).toBe("observed-visible-rank-index");
  });
});

describe("time-forward match-grouped splits", () => {
  test("assigns contiguous splits with zero matchId leakage", () => {
    const matches = [
      { matchId: "m02", gameCreation: 20, patch: "16.23.1.9" },
      { matchId: "m00", gameCreation: 10, patch: "16.23.1.9" },
      { matchId: "m00", gameCreation: 99, patch: "16.23.1.9" },
      { matchId: "m01", gameCreation: 10, patch: "16.23.1.9" },
      { matchId: "m03", gameCreation: 30, patch: "16.23.1.9" },
      { matchId: "m04", gameCreation: 40, patch: "16.23.1.9" },
      { matchId: "m05", gameCreation: 50, patch: "16.24.1.1" },
    ];
    const splits = assignTimeForwardMatchSplits(matches, { targetPatch: "16.23", train: 0.5, calibrate: 0.25, test: 0.25 });
    expect(splits.get("m05")).toBe("out_of_patch");
    expect(majorMinorPatch("16.23.1.9")).toBe("16.23");
    const grouped = groupSplitIds(splits);
    expect(grouped.train.size + grouped.calibrate.size + grouped.test.size + grouped.out_of_patch.size).toBe(6);
    expect(intersection(grouped.train, grouped.calibrate).size).toBe(0);
    expect(intersection(grouped.train, grouped.test).size).toBe(0);
    expect(intersection(grouped.calibrate, grouped.test).size).toBe(0);
    expect(intersection(grouped.train, grouped.out_of_patch).size).toBe(0);
    expect([...grouped.train]).toEqual(["m00", "m01"]);
    expect([...grouped.calibrate]).toEqual(["m02"]);
    expect([...grouped.test]).toEqual(["m03", "m04"]);
    expect([...grouped.out_of_patch]).toEqual(["m05"]);
  });
});

describe("observed lobby rank as-of", () => {
  test("uses strictly earlier finite snapshots and ignores later or invalid captures", () => {
    const gameCreation = CREATION_BASE;
    const participants = Array.from({ length: 10 }, (_, index) => ({ puuid: `p${index}` }));
    const snapshots = new Map<string, RankSnapshot[]>([
      ["p0", [
        rankSnapshot("p0", "GOLD", "II", 50, "2026-09-10T23:59:59.000Z"),
        rankSnapshot("p0", "GOLD", "I", 90, "2026-09-11T00:00:00.000Z"),
        rankSnapshot("p0", "MASTER", "I", 10, "2026-09-11T00:00:01.000Z"),
      ]],
      ["p1", [rankSnapshot("p1", "GOLD", "II", 50, "2026-09-10T23:00:00.000Z")]],
      ["p2", [rankSnapshot("p2", "IRON", "IV", 0, "2026-09-10T23:59:00.000Z")]],
      ["p3", [rankSnapshot("p3", "GOLD", "II", 10, "not-a-date")]],
    ]);
    const summary = computeObservedLobbyRank(participants, snapshots, gameCreation);
    const goldTwo = tierDivisionLpToIndex("GOLD", "II", 50);
    expect(summary.label).toBe("observed-visible-rank-index");
    expect(summary.lobbyRankCoverage).toBe(3);
    expect(summary.observedLobbyRankIndex).toBe(goldTwo);
    expect(summary.rankSpread).toBe(goldTwo - tierDivisionLpToIndex("IRON", "IV", 0));
    expect(summary.maxStalenessSec).toBe(Math.ceil((gameCreation - Date.parse("2026-09-10T23:00:00.000Z")) / 1000));
    expect(() => computeObservedLobbyRank(participants, snapshots, Number.NaN)).toThrow("finite");
  });
});

describe("offline archive extraction", () => {
  test("drops leaking checkpoints when future-truncation invariance fails", async () => {
    const verify = vi.mocked(verifyFutureTruncationInvariance);
    const original = verify.getMockImplementation() ?? verifyFutureTruncationInvariance;
    verify.mockImplementation((match, timeline, items, fork) => {
      if (match.metadata.matchId === "EUW1_000") {
        throw new Error("Future-truncation invariance failed at 4:70000");
      }
      return original(match, timeline, items, fork);
    });
    const scratch = await tempDir("truncation-drop-");
    try {
      const archives = makeArchives(1, 0);
      const dataset = await extractOfflineDataset(
        { archives, items: ITEMS, forks: [FORK], rankSnapshotsByPuuid: lobbyRanks(archives) },
        { targetPatch: "16.23", patch: "16.23", outDir: scratch, createdAt: "2026-09-12T00:00:00.000Z" },
      );
      expect(dataset.manifest.truncationInvariancePassed).toBe(false);
      expect(dataset.manifest.truncationFailures).toEqual([
        {
          matchId: "EUW1_000",
          forkId: FORK.forkId,
          message: "Future-truncation invariance failed at 4:70000",
        },
      ]);
      expect(dataset.checkpoints).toEqual([]);
      expect(dataset.manifest.checkpointCount).toBe(0);
      expect(await readFile(join(scratch, "decision_checkpoints.ndjson"), "utf8")).toBe("");
    } finally {
      verify.mockImplementation(original);
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test("writes NDJSON, SHA-256 manifest, nextMatchWin, and a future-truncation gate", async () => {
    const archives = makeArchives(24, 4);
    const ranks = lobbyRanks(archives);
    const scratch = await tempDir("extract-dataset-");
    try {
      const dataset = await extractOfflineDataset(
        { archives, items: ITEMS, forks: [FORK], rankSnapshotsByPuuid: ranks },
        { targetPatch: "16.23", patch: "16.23", outDir: scratch, createdAt: "2026-09-12T00:00:00.000Z" },
      );
      expect(dataset.manifest.schemaVersion).toBe(DATASET_SCHEMA_VERSION);
      expect(dataset.manifest.truncationInvariancePassed).toBe(true);
      expect(dataset.manifest.truncationFailures).toEqual([]);
      expect(dataset.manifest.frameCount).toBe(dataset.frames.length);
      expect(dataset.manifest.checkpointCount).toBe(dataset.checkpoints.length);
      expect(dataset.manifest.matchCountsBySplit.out_of_patch).toBe(4);
      expect(dataset.manifest.matchCountsBySplit.train
        + dataset.manifest.matchCountsBySplit.calibrate
        + dataset.manifest.matchCountsBySplit.test).toBe(24);
      expect(splitOverlap(dataset.frames.map((frame) => [frame.matchId, frame.split]))).toBe(false);
      expect(dataset.checkpoints.length).toBeGreaterThan(0);
      const first = dataset.checkpoints.find((row) => row.matchId === "EUW1_000" && row.puuid === "puuid-4");
      const second = dataset.checkpoints.find((row) => row.matchId === "EUW1_001" && row.puuid === "puuid-4");
      expect(first).toBeDefined();
      expect(first?.nextMatchWin).toBe(second?.win ?? null);
      expect(first?.nextMatchWin).not.toBeNull();
      expect(first?.treatmentArm === "A" || first?.treatmentArm === "B").toBe(true);
      const lastInPatch = dataset.checkpoints.filter((row) => row.split !== "out_of_patch")
        .sort((left, right) => left.gameCreation - right.gameCreation || (left.matchId < right.matchId ? -1 : 1))
        .at(-1);
      const laterOutOfPatch = dataset.checkpoints.find((row) =>
        row.split === "out_of_patch" && row.puuid === lastInPatch?.puuid && row.gameCreation > (lastInPatch?.gameCreation ?? 0),
      );
      expect(lastInPatch?.nextMatchWin).toBe(laterOutOfPatch?.win ?? null);
      const frameBytes = await readFile(join(scratch, "minute_frames.ndjson"));
      const checkpointBytes = await readFile(join(scratch, "decision_checkpoints.ndjson"));
      expect(sha256(frameBytes)).toBe(dataset.manifest.files.minuteFramesSha256);
      expect(sha256(checkpointBytes)).toBe(dataset.manifest.files.decisionCheckpointsSha256);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe("extraction provenance regressions", () => {
  test("attaches the true match duration, not the last retained frame minute", async () => {
    const dataset = await extractOfflineDataset(
      { archives: makeArchives(1, 0), items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(dataset.frames.length).toBeGreaterThan(0);
    const maxMinute = Math.max(...dataset.frames.map((frame) => frame.minute));
    expect(dataset.frames.every((frame) => frame.gameDurationMinutes === 30)).toBe(true);
    expect(30).toBeGreaterThan(maxMinute);

    const [archive] = makeArchives(1, 0);
    const noDuration = { ...archive!, match: { ...archive!.match, info: { ...archive!.match.info, gameDuration: 0 } } };
    const fallback = await extractOfflineDataset(
      { archives: [noDuration], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(fallback.frames).toHaveLength(0);
    expect(fallback.checkpoints).toHaveLength(0);
  });

  test("excludes post-decision jittered minute-5 frames from laggedStateTimestampMs and stateValueAtDecision", async () => {
    const matchId = "EUW1_JITTER_001";
    const timeline = jitteredTimelineFor(matchId, true, "A");
    const archive: OfflineArchiveRecord = {
      match: rankedMatch(matchId, 0, true, false),
      timeline,
      patch: "16.23",
      samplingRegime: "apex_full_ladder",
    };
    const dataset = await extractOfflineDataset(
      { archives: [archive], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(dataset.manifest.truncationInvariancePassed).toBe(true);
    const minute4 = dataset.frames.find((frame) => frame.minute === 4);
    const minute5 = dataset.frames.find((frame) => frame.minute === 5);
    expect(minute4?.frameTimestampMs).toBe(244_000);
    expect(minute5?.frameTimestampMs).toBe(304_000);

    const checkpoint = dataset.checkpoints.find((row) => row.matchId === matchId && row.participantId === 4);
    expect(checkpoint).toBeDefined();
    expect(checkpoint?.eligible).toBe(true);
    expect(checkpoint?.timestampMs).toBe(302_000);
    expect(checkpoint?.laggedStateTimestampMs).toBe(244_000);
    expect(checkpoint?.laggedStateTimestampMs).not.toBe(304_000);

    const model = teamGoldStateModel();
    const scoreMinute4 = scoreStateModel(model, minute4!);
    const scoreMinute5 = scoreStateModel(model, minute5!);
    expect(scoreMinute4).not.toBeCloseTo(scoreMinute5, 6);

    const scored = scoreLaggedValues(checkpoint!, dataset.frames, model);
    const input = extractedCheckpointToInput(checkpoint!, new Map([[matchId, dataset.frames]]), model);
    const covariates = input.covariates as Record<string, number> | undefined;
    expect(scored.valueAtDecision).toBe(scoreMinute4);
    expect(scored.valueAtDecision).not.toBe(scoreMinute5);
    expect(input.valueAtDecision).toBe(scoreMinute4);
    expect(covariates?.stateValueAtDecision).toBe(scoreMinute4);
    expect(covariates?.stateValueAtDecision).not.toBe(scoreMinute5);

    const truncatedArchive: OfflineArchiveRecord = {
      ...archive,
      timeline: truncateTimeline(timeline, 302_000),
    };
    const truncated = await extractOfflineDataset(
      { archives: [truncatedArchive], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(truncated.manifest.truncationInvariancePassed).toBe(true);
    expect(truncated.frames.every((frame) => frame.frameTimestampMs < 302_000)).toBe(true);
    const truncatedCheckpoint = truncated.checkpoints.find((row) => row.matchId === matchId && row.participantId === 4);
    expect(truncatedCheckpoint).toBeDefined();
    expect(truncatedCheckpoint?.laggedStateTimestampMs).toBe(checkpoint?.laggedStateTimestampMs);
    const truncatedInput = extractedCheckpointToInput(
      truncatedCheckpoint!,
      new Map([[matchId, truncated.frames]]),
      model,
    );
    const truncatedCovariates = truncatedInput.covariates as Record<string, number> | undefined;
    expect(truncatedInput.valueAtDecision).toBe(input.valueAtDecision);
    expect(truncatedCovariates?.stateValueAtDecision).toBe(covariates?.stateValueAtDecision);
  });

  test("retains the earliest qualifying minute-5 frame across competing timestamps for prefix stability", async () => {
    const matchId = "EUW1_COMPETING_M5_001";
    const timeline = competingMinute5TimelineFor(matchId, true, "A");
    const archive: OfflineArchiveRecord = {
      match: rankedMatch(matchId, 0, true, false),
      timeline,
      patch: "16.23",
      samplingRegime: "apex_full_ladder",
    };
    const dataset = await extractOfflineDataset(
      { archives: [archive], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(dataset.manifest.truncationInvariancePassed).toBe(true);
    const minute4 = dataset.frames.find((frame) => frame.minute === 4);
    const minute5 = dataset.frames.find((frame) => frame.minute === 5);
    expect(minute4?.frameTimestampMs).toBe(240_000);
    expect(minute5?.frameTimestampMs).toBe(296_000);
    expect(minute5?.frameTimestampMs).not.toBe(300_000);

    const checkpoint = dataset.checkpoints.find((row) => row.matchId === matchId && row.participantId === 4);
    expect(checkpoint).toBeDefined();
    expect(checkpoint?.timestampMs).toBe(298_000);
    expect(checkpoint?.laggedStateTimestampMs).toBe(296_000);

    const model = teamGoldStateModel();
    const scoreMinute4 = scoreStateModel(model, minute4!);
    const scoreMinute5 = scoreStateModel(model, minute5!);
    const scoreCompeting300 = scoreStateModel(model, {
      ...minute5!,
      teamGoldDiff: minute5!.teamGoldDiff + 12_000,
    });
    expect(scoreMinute5).not.toBeCloseTo(scoreMinute4, 6);
    expect(scoreMinute5).not.toBeCloseTo(scoreCompeting300, 6);

    const scored = scoreLaggedValues(checkpoint!, dataset.frames, model);
    const input = extractedCheckpointToInput(checkpoint!, new Map([[matchId, dataset.frames]]), model);
    const covariates = input.covariates as Record<string, number> | undefined;
    expect(scored.valueAtDecision).toBe(scoreMinute5);
    expect(input.valueAtDecision).toBe(scoreMinute5);
    expect(covariates?.stateValueAtDecision).toBe(scoreMinute5);

    const truncatedTimeline = truncateTimeline(timeline, 298_000);
    expect(truncatedTimeline.info.frames.at(-1)?.timestamp).toBe(298_000);
    expect(truncatedTimeline.info.frames.every((frame) => frame.timestamp <= 298_000)).toBe(true);
    const truncated = await extractOfflineDataset(
      { archives: [{ ...archive, timeline: truncatedTimeline }], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(truncated.manifest.truncationInvariancePassed).toBe(true);
    const truncatedMinute5 = truncated.frames.find((frame) => frame.minute === 5);
    expect(truncatedMinute5?.frameTimestampMs).toBe(296_000);
    expect(truncatedMinute5?.teamGoldDiff).toBe(minute5?.teamGoldDiff);
    expect(vectorizeMinuteStateFrame(truncatedMinute5!)).toEqual(vectorizeMinuteStateFrame(minute5!));

    const truncatedCheckpoint = truncated.checkpoints.find((row) => row.matchId === matchId && row.participantId === 4);
    expect(truncatedCheckpoint).toBeDefined();
    expect(truncatedCheckpoint?.laggedStateTimestampMs).toBe(296_000);
    expect(truncatedCheckpoint?.laggedStateTimestampMs).toBe(checkpoint?.laggedStateTimestampMs);
    const truncatedInput = extractedCheckpointToInput(
      truncatedCheckpoint!,
      new Map([[matchId, truncated.frames]]),
      model,
    );
    const truncatedCovariates = truncatedInput.covariates as Record<string, number> | undefined;
    expect(truncatedInput.valueAtDecision).toBe(input.valueAtDecision);
    expect(truncatedCovariates?.stateValueAtDecision).toBe(covariates?.stateValueAtDecision);
  });

  test("marks ambiguous shop purchases ineligible and lists the ambiguity as an exclusion", async () => {
    const [archive] = makeArchives(1, 0);
    const frames = archive!.timeline.info.frames as TimelineFrame[];
    const decisionFrame = frames.find((frame) => frame.timestamp === 120_000)!;
    decisionFrame.events = [...decisionFrame.events, { type: "ITEM_UNDO", timestamp: 70_000, participantId: 4, beforeId: 0, afterId: 0 }];
    const dataset = await extractOfflineDataset(
      { archives: [archive!], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(dataset.checkpoints.length).toBeGreaterThan(0);
    for (const checkpoint of dataset.checkpoints) {
      expect(checkpoint.ambiguityReasons.length).toBeGreaterThan(0);
      expect(checkpoint.eligible).toBe(false);
      for (const reason of checkpoint.ambiguityReasons) expect(checkpoint.exclusionReasons).toContain(reason);
      expect(new Set(checkpoint.exclusionReasons).size).toBe(checkpoint.exclusionReasons.length);
    }
  });

  test("resolves the majority patch before splitting when no patch is given", async () => {
    const dataset = await extractOfflineDataset(
      { archives: makeArchives(6, 2), items: ITEMS, forks: [FORK] },
      { createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(dataset.manifest.patch).toBe("16.23");
    expect(dataset.manifest.matchCountsBySplit.out_of_patch).toBe(2);
    expect(dataset.frames.some((frame) => frame.patch === "16.24")).toBe(true);
    for (const frame of dataset.frames) {
      expect(frame.split === "out_of_patch").toBe(frame.patch === "16.24");
    }
  });

  test("stamps a missing sampling regime as unknown", async () => {
    const [unlabeled] = makeArchives(1, 0);
    delete unlabeled!.samplingRegime;
    const dataset = await extractOfflineDataset(
      { archives: [unlabeled!], items: ITEMS, forks: [FORK] },
      { patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    expect(dataset.frames.length).toBeGreaterThan(0);
    expect(dataset.frames.every((frame) => frame.samplingRegime === "unknown")).toBe(true);
  });
});

describe("calibrated antisymmetric state model", () => {
  test("improves held-out log-loss, stays antisymmetric, and round-trips JSON", async () => {
    const dataset = await extractOfflineDataset(
      { archives: makeArchives(24, 4), items: ITEMS, forks: [FORK], rankSnapshotsByPuuid: lobbyRanks(makeArchives(24, 4)) },
      { targetPatch: "16.23", patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    const artifact = trainStateModel(dataset.frames, { trainedPatch: "16.23" });
    expect(artifact.schemaVersion).toBe(STATE_MODEL_ARTIFACT_VERSION);
    expect(artifact.featureNames).toEqual(MINUTE_STATE_FEATURE_NAMES);
    expect(artifact.evaluation.testMatchCount).toBe(dataset.manifest.matchCountsBySplit.test);
    expect(artifact.evaluation.calibrateMatchCount).toBe(dataset.manifest.matchCountsBySplit.calibrate);
    expect(artifact.evaluation.maxAntisymmetryError).toBeLessThan(1e-12);
    const testFrames = dataset.frames.filter((frame) => frame.split === "test");
    const baseline = evaluateCalibrationSlices(testFrames.map((frame) => ({
      y: frame.y,
      p: 0.5,
      minute: frame.minute,
      goldDiff: frame.teamGoldDiff,
    })));
    expect(artifact.evaluation.overall.logLoss).toBeLessThan(baseline.overall.logLoss);
    const frame = testFrames[0]!;
    expect(vectorizeMinuteStateFrame(frame)).toHaveLength(MINUTE_STATE_FEATURE_NAMES.length);
    const p = scoreStateModel(artifact, frame);
    const pSwap = scoreStateModel(artifact, swapTeamPerspective(frame));
    expect(Math.abs(p + pSwap - 1)).toBeLessThan(1e-12);
    const roundtrip = JSON.parse(JSON.stringify(artifact));
    expect(scoreStateModel(roundtrip, frame)).toBeCloseTo(p, 12);
    expect(artifact.evaluation.slices.length).toBeGreaterThan(0);
    expect(Number.isFinite(artifact.evaluation.maxMinuteBoundaryJump)).toBe(true);
    expect(artifact.evaluation.maxMinuteBoundaryJump).toBeCloseTo(fullModelMinuteBoundaryJump(artifact, testFrames), 12);
    for (const raw of [0.2, 0.5, 0.8]) {
      const calibrated = [14, 15, 16, 19, 20].map((minute) => applySmoothMinuteCalibrator(artifact.calibrator, raw, minute));
      expect(calibrated.every((value) => value > 0 && value < 1)).toBe(true);
      for (let index = 1; index < calibrated.length; index += 1) {
        expect(Math.abs(calibrated[index]! - calibrated[index - 1]!)).toBeLessThan(1);
      }
    }
  });

  test("scoreStateModel scores gbdt-json-v1 natively via JSON trees and LightGBM text, and rejects missing payload", async () => {
    const dataset = await extractOfflineDataset(
      { archives: makeArchives(1, 0), items: ITEMS, forks: [FORK], rankSnapshotsByPuuid: lobbyRanks(makeArchives(1, 0)) },
      { targetPatch: "16.23", patch: "16.23", createdAt: "2026-09-12T00:00:00.000Z" },
    );
    const frame = { ...dataset.frames[0]!, teamGoldDiff: 1800, elderBuffPlayersBlue: 2, elderBuffPlayersRed: 0 };
    const calibrator = {
      degree: 3,
      intercept: [0, 0, 0, 0],
      slope: [1, 0, 0, 0],
      minuteShift: 15,
      minuteScale: 10,
      minuteMin: 0,
      minuteMax: 60,
      sideMinuteMax: 60,
    };
    const missingGbdt = {
      modelFamily: "gbdt-json-v1" as const,
      featureNames: [...MINUTE_STATE_FEATURE_NAMES],
      weights: [] as number[],
      bias: 0,
      standardization: null,
      calibrator,
    };
    expect(() => scoreStateModel(missingGbdt, frame)).toThrow(/Invalid gbdt-json-v1 artifact/);

    const goldIdx = MINUTE_STATE_FEATURE_NAMES.indexOf("teamGoldDiff");
    const jsonGbdt = {
      ...missingGbdt,
      gbdtModel: {
        baseScore: 0.0,
        featureNames: [...MINUTE_STATE_FEATURE_NAMES],
        tree_info: [
          {
            tree_structure: {
              split_feature: goldIdx,
              threshold: 0,
              decision_type: "<=",
              default_left: true,
              left_child: { leaf_value: -0.9 },
              right_child: { leaf_value: 0.9 },
            },
          },
        ],
      },
    };
    const pJson = scoreStateModel(jsonGbdt, frame);
    const pJsonSwap = scoreStateModel(jsonGbdt, swapTeamPerspective(frame));
    expect(pJson).toBeGreaterThan(0.65);
    expect(Math.abs(pJson + pJsonSwap - 1)).toBeLessThan(1e-12);

    const textGbdt = {
      ...missingGbdt,
      gbdtModel: {
        format: "lightgbm-text",
        featureNames: ["teamGoldDiff"],
        modelText: [
          "tree",
          "version=v4",
          "num_class=1",
          "feature_names=teamGoldDiff",
          "Tree=0",
          "num_leaves=2",
          "split_feature=0",
          "threshold=0",
          "decision_type=2",
          "left_child=-1",
          "right_child=-2",
          "leaf_value=-0.9 0.9",
          "end of trees",
        ].join("\n"),
      },
    };
    const pText = scoreStateModel(textGbdt, frame);
    expect(pText).toBeCloseTo(pJson, 12);

    expect(() => scoreStateModel({ ...missingGbdt, modelFamily: "regularized-logistic-v1", standardization: { means: [], stds: [] } }, frame))
      .toThrow(/weights length 0 does not match featureNames length/);
  });
});

describe("offline CLIs", () => {
  test("extracts and trains from local json and gzip archives in a scratch directory", async () => {
    const root = await tempDir("pipeline-cli-");
    const archivesDir = join(root, "archives");
    const pollsDir = join(root, "rank-polls");
    const outDir = join(root, "dataset");
    const modelPath = join(root, "state-model.json");
    await mkdir(archivesDir, { recursive: true });
    await mkdir(pollsDir, { recursive: true });
    const archives = makeArchives(12, 2);
    for (const [index, archive] of archives.entries()) {
      const body = JSON.stringify({
        schemaVersion: "riot-match-timeline-v1",
        match: archive.match,
        timeline: archive.timeline,
        patch: archive.patch,
        samplingRegime: archive.samplingRegime,
      });
      const name = index === 0 ? "match-000.json" : `match-${String(index).padStart(3, "0")}.json.gz`;
      await writeFile(join(archivesDir, name), index === 0 ? body : gzipSync(body));
    }
    await writeFile(join(root, "items.json"), JSON.stringify([...ITEMS.values()]));
    await writeFile(join(root, "forks.json"), JSON.stringify([FORK]));
    await writeFile(join(pollsDir, "snapshots.json"), JSON.stringify(
      [...lobbyRanks(archives).values()].flat(),
    ));
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runExtractDatasetCli([
        "--archives", archivesDir,
        "--items", join(root, "items.json"),
        "--forks", join(root, "forks.json"),
        "--out", outDir,
        "--rank-polls", pollsDir,
        "--patch", "16.23",
      ]);
      await runTrainStateModelCli(["--dataset", outDir, "--out", modelPath, "--patch", "16.23"]);
      const manifest = JSON.parse(await readFile(join(outDir, "dataset-manifest.json"), "utf8"));
      const model = JSON.parse(await readFile(modelPath, "utf8"));
      expect(manifest.truncationInvariancePassed).toBe(true);
      expect(manifest.frameCount).toBeGreaterThan(0);
      expect(model.schemaVersion).toBe(STATE_MODEL_ARTIFACT_VERSION);
      expect(model.evaluation.maxAntisymmetryError).toBeLessThan(1e-12);
    } finally {
      output.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("python trainer modules compile", () => {
    const result = spawnSync("python3", ["-m", "py_compile", "tools/analytics/state_frames.py", "tools/analytics/train_state_models.py", "tools/analytics/game_state_products.py"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });

  // Runs every tools/analytics/test_*.py module (products and benchmark), which takes longer than one unit test.
  test("python product estimators keep their statistical properties", () => {
    const result = spawnSync("python3", ["-m", "unittest", "discover", "-s", "tools/analytics", "-p", "test_*.py"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
  }, 300_000);

  test("python trainer fails with the requirements-ml.txt hint when lightgbm is missing", () => {
    const result = spawnSync("python3", ["tools/analytics/train_state_models.py", "--dataset", ".", "--out", "models"], {
      encoding: "utf8",
      cwd: process.cwd(),
    });
    expect(result.status, result.stderr || result.stdout).not.toBe(0);
    expect(`${result.stderr}\n${result.stdout}`).toContain("requirements-ml.txt");
  });

  test("the python logistic artifact scores identically in the TypeScript scorer", async () => {
    const scratch = await tempDir("python-parity-");
    try {
      const archives = makeArchives(40, 0).map((archive, index) => jitterGold(archive, index));
      const dataset = await extractOfflineDataset(
        { archives, items: ITEMS, forks: [] },
        { patch: "16.23", outDir: scratch, createdAt: "2026-09-12T00:00:00.000Z" },
      );
      const result = spawnSync("python3", [
        "tools/analytics/train_state_models.py",
        "--dataset", scratch,
        "--out", join(scratch, "models"),
        "--families", "gold-baseline,logistic",
      ], { encoding: "utf8", cwd: process.cwd() });
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const artifact = JSON.parse(await readFile(join(scratch, "models", "state-model.logistic.json"), "utf8")) as StateModelArtifact;
      expect(artifact.modelFamily).toBe("regularized-logistic-v1");
      expect(artifact.featureNames).toEqual(MINUTE_STATE_FEATURE_NAMES);
      const test = dataset.frames.filter((frame) => frame.split === "test");
      const report = evaluateCalibrationSlices(test.map((frame) => ({
        y: frame.y,
        p: scoreStateModel(artifact, frame),
        minute: frame.minute,
        goldDiff: frame.teamGoldDiff,
      })));
      expect(report.overall.n).toBe(artifact.evaluation.overall.n);
      expect(report.overall.logLoss).toBeCloseTo(artifact.evaluation.overall.logLoss, 9);
      expect(report.overall.brier).toBeCloseTo(artifact.evaluation.overall.brier, 9);
      expect(artifact.evaluation.maxAntisymmetryError).toBeLessThan(1e-12);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    // Trains in a Python child process, which takes up to a minute on a loaded machine.
  }, 120_000);
});

function fullModelMinuteBoundaryJump(
  artifact: Parameters<typeof scoreStateModel>[0],
  frames: ExtractedMinuteFrameRecord[],
): number {
  let maxJump = 0;
  for (const frame of frames) {
    for (const [left, right] of [[14, 15], [15, 16], [19, 20]] as const) {
      maxJump = Math.max(
        maxJump,
        Math.abs(scoreStateModel(artifact, { ...frame, minute: right }) - scoreStateModel(artifact, { ...frame, minute: left })),
      );
    }
  }
  return maxJump;
}

function groupSplitIds(splits: Map<string, DatasetSplit>) {
  const grouped: Record<DatasetSplit, Set<string>> = {
    train: new Set(),
    calibrate: new Set(),
    test: new Set(),
    out_of_patch: new Set(),
  };
  for (const [matchId, split] of splits) grouped[split].add(matchId);
  return grouped;
}

function intersection(left: Set<string>, right: Set<string>): Set<string> {
  return new Set([...left].filter((value) => right.has(value)));
}

function splitOverlap(rows: Array<[string, DatasetSplit]>): boolean {
  const seen = new Map<string, DatasetSplit>();
  for (const [matchId, split] of rows) {
    const previous = seen.get(matchId);
    if (previous && previous !== split) return true;
    seen.set(matchId, split);
  }
  return false;
}

function jitterGold(archive: OfflineArchiveRecord, index: number): OfflineArchiveRecord {
  const shift = ((index * 7919) % 23 - 11) * 180;
  const frames = archive.timeline.info.frames.map((frame) => ({
    ...frame,
    participantFrames: Object.fromEntries(Object.entries(frame.participantFrames).map(([id, row]) => [
      id,
      Number(id) <= 5 ? { ...row, totalGold: row.totalGold + shift } : row,
    ])),
  }));
  return { ...archive, timeline: { ...archive.timeline, info: { ...archive.timeline.info, frames } } } as OfflineArchiveRecord;
}

function makeArchives(inPatch: number, outOfPatch: number): OfflineArchiveRecord[] {
  return Array.from({ length: inPatch + outOfPatch }, (_, index) => {
    const out = index >= inPatch;
    const matchId = `EUW1_${String(index).padStart(3, "0")}`;
    const blueWins = index % 2 === 0;
    const choice = index % 2 === 0 ? "A" : "B";
    return {
      match: rankedMatch(matchId, index, blueWins, out),
      timeline: timelineFor(matchId, blueWins, choice),
      patch: out ? "16.24" : "16.23",
      samplingRegime: "apex_full_ladder",
    };
  });
}

function rankedMatch(matchId: string, index: number, blueWins: boolean, outOfPatch: boolean): DatasetMatch {
  return {
    metadata: { matchId },
    info: {
      queueId: 420,
      mapId: 11,
      gameDuration: 1800,
      gameCreation: CREATION_BASE + index * 3_600_000,
      gameVersion: outOfPatch ? "16.24.1.1" : "16.23.1.1",
      gameEndedInEarlySurrender: false,
      participants: [
        ...ROLES.map((role, offset) => participant(offset + 1, 100, role, blueWins, offset === 3 ? 804 : 100 + offset)),
        ...ROLES.map((role, offset) => participant(offset + 6, 200, role, !blueWins, 200 + offset)),
      ],
      teams: [
        { teamId: 100, win: blueWins, earlySurrender: false },
        { teamId: 200, win: !blueWins, earlySurrender: false },
      ],
    },
  };
}

function participant(id: number, teamId: number, role: string, win: boolean, championId: number) {
  return {
    participantId: id,
    puuid: `puuid-${id}`,
    teamId,
    teamPosition: role,
    championId,
    win,
    gameEndedInEarlySurrender: false,
  };
}

function timelineFor(matchId: string, blueWins: boolean, choice: "A" | "B") {
  const firstPrice = choice === "A" ? 1800 : 2300;
  const events: RiotItemEvent[] = [
    event("ITEM_PURCHASED", 10_000, 10, 4),
    event("ITEM_PURCHASED", 20_000, 1, 4),
    event("ITEM_PURCHASED", 20_000, 2, 4),
    event("ITEM_DESTROYED", 70_000, 1, 4),
    event("ITEM_DESTROYED", 70_000, 2, 4),
    event("ITEM_PURCHASED", 70_000, choice === "A" ? 20 : 21, 4),
  ];
  const timestamps = [0, 60_000, 120_000, 180_000, 240_000, 250_000];
  return {
    metadata: { matchId },
    info: {
      frameInterval: 60_000,
      frames: timestamps.map((timestamp): TimelineFrame => ({
        timestamp,
        events: events.filter((row) => row.timestamp > timestamp - 60_000 && row.timestamp <= timestamp),
        participantFrames: Object.fromEntries(
          Array.from({ length: 10 }, (_, offset) => {
            const id = offset + 1;
            const blue = id <= 5;
            const lead = blue === blueWins;
            if (id === 4) {
              const budget = 2600;
              const earned = timestamp === 0 ? 500 : 3200 + budget + (timestamp >= 180_000 ? 1000 : 0);
              const spent = timestamp === 0 ? 0 : 3200 + (timestamp >= 120_000 ? firstPrice : 0);
              return [String(id), {
                participantId: id,
                level: 10,
                xp: 6000,
                totalGold: earned,
                currentGold: earned - spent,
                minionsKilled: 80,
                jungleMinionsKilled: 0,
                position: { x: 1200, y: 1200 },
                championStats: { healthMax: 1600, armor: 60, magicResist: 40, attackDamage: 90, abilityPower: 10, abilityHaste: 10 },
              }];
            }
            return [String(id), {
              participantId: id,
              level: lead ? 9 : 7,
              xp: lead ? 5000 : 3000,
              totalGold: lead ? 4200 : 1600,
              currentGold: 300,
              minionsKilled: lead ? 70 : 40,
              jungleMinionsKilled: 0,
              position: { x: blue ? 800 : 14000, y: blue ? 800 : 14000 },
              championStats: {
                healthMax: lead ? 1600 : 1400,
                armor: 50,
                magicResist: 32,
                attackDamage: lead ? 90 : 70,
                abilityPower: 20,
                abilityHaste: 10,
              },
            }];
          }),
        ),
      })),
    },
  };
}

function jitteredTimelineFor(matchId: string, blueWins: boolean, choice: "A" | "B") {
  const firstPrice = choice === "A" ? 1800 : 2300;
  const events: RiotItemEvent[] = [
    event("ITEM_PURCHASED", 10_000, 10, 4),
    event("ITEM_PURCHASED", 20_000, 1, 4),
    event("ITEM_PURCHASED", 20_000, 2, 4),
    event("ITEM_DESTROYED", 302_000, 1, 4),
    event("ITEM_DESTROYED", 302_000, 2, 4),
    event("ITEM_PURCHASED", 302_000, choice === "A" ? 20 : 21, 4),
  ];
  const timestamps = [0, 60_000, 120_000, 180_000, 244_000, 304_000, 364_000];
  return {
    metadata: { matchId },
    info: {
      frameInterval: 60_000,
      frames: timestamps.map((timestamp, frameIndex): TimelineFrame => {
        const previousTimestamp = frameIndex === 0 ? -1 : timestamps[frameIndex - 1]!;
        return {
          timestamp,
          events: events.filter((row) => row.timestamp > previousTimestamp && row.timestamp <= timestamp),
          participantFrames: Object.fromEntries(
            Array.from({ length: 10 }, (_, offset) => {
              const id = offset + 1;
              const blue = id <= 5;
              const lead = blue === blueWins;
              if (id === 4) {
                const earned = timestamp === 0 ? 500 : 5800;
                const spent = timestamp === 0 ? 0 : 3200 + (timestamp >= 304_000 ? firstPrice : 0);
                return [String(id), {
                  participantId: id,
                  level: 10,
                  xp: 6000,
                  totalGold: earned,
                  currentGold: earned - spent,
                  minionsKilled: 80,
                  jungleMinionsKilled: 0,
                  position: { x: 1200, y: 1200 },
                  championStats: { healthMax: 1600, armor: 60, magicResist: 40, attackDamage: 90, abilityPower: 10, abilityHaste: 10 },
                }];
              }
              // Post-decision gold swing at 304_000 ms so minute-4 and minute-5 score differently.
              const postDecisionSwing = id === 1 && timestamp >= 304_000 ? 12_000 : 0;
              return [String(id), {
                participantId: id,
                level: lead ? 9 : 7,
                xp: lead ? 5000 : 3000,
                totalGold: (lead ? 4200 : 1600) + postDecisionSwing,
                currentGold: 300,
                minionsKilled: lead ? 70 : 40,
                jungleMinionsKilled: 0,
                position: { x: blue ? 800 : 14000, y: blue ? 800 : 14000 },
                championStats: {
                  healthMax: lead ? 1600 : 1400,
                  armor: 50,
                  magicResist: 32,
                  attackDamage: lead ? 90 : 70,
                  abilityPower: 20,
                  abilityHaste: 10,
                },
              }];
            }),
          ),
        };
      }),
    },
  };
}

function competingMinute5TimelineFor(matchId: string, blueWins: boolean, choice: "A" | "B") {
  const firstPrice = choice === "A" ? 1800 : 2300;
  const events: RiotItemEvent[] = [
    event("ITEM_PURCHASED", 10_000, 10, 4),
    event("ITEM_PURCHASED", 20_000, 1, 4),
    event("ITEM_PURCHASED", 20_000, 2, 4),
    event("ITEM_DESTROYED", 298_000, 1, 4),
    event("ITEM_DESTROYED", 298_000, 2, 4),
    event("ITEM_PURCHASED", 298_000, choice === "A" ? 20 : 21, 4),
  ];
  const timestamps = [0, 60_000, 120_000, 180_000, 240_000, 296_000, 300_000, 360_000, 420_000];
  return {
    metadata: { matchId },
    info: {
      frameInterval: 60_000,
      frames: timestamps.map((timestamp, frameIndex): TimelineFrame => {
        const previousTimestamp = frameIndex === 0 ? -1 : timestamps[frameIndex - 1]!;
        return {
          timestamp,
          events: events.filter((row) => row.timestamp > previousTimestamp && row.timestamp <= timestamp),
          participantFrames: Object.fromEntries(
            Array.from({ length: 10 }, (_, offset) => {
              const id = offset + 1;
              const blue = id <= 5;
              const lead = blue === blueWins;
              if (id === 4) {
                const earned = timestamp === 0 ? 500 : 5800;
                const spent = timestamp === 0 ? 0 : 3200 + (timestamp >= 300_000 ? firstPrice : 0);
                return [String(id), {
                  participantId: id,
                  level: 10,
                  xp: 6000,
                  totalGold: earned,
                  currentGold: earned - spent,
                  minionsKilled: 80,
                  jungleMinionsKilled: 0,
                  position: { x: 1200, y: 1200 },
                  championStats: { healthMax: 1600, armor: 60, magicResist: 40, attackDamage: 90, abilityPower: 10, abilityHaste: 10 },
                }];
              }
              // Distinct gold states across minute 4 (240s), early minute 5 (296s), and competing minute 5 (300s).
              const goldShift = id === 1
                ? (timestamp >= 300_000 ? 16_000 : timestamp >= 296_000 ? 4_000 : 0)
                : 0;
              return [String(id), {
                participantId: id,
                level: lead ? 9 : 7,
                xp: lead ? 5000 : 3000,
                totalGold: (lead ? 4200 : 1600) + goldShift,
                currentGold: 300,
                minionsKilled: lead ? 70 : 40,
                jungleMinionsKilled: 0,
                position: { x: blue ? 800 : 14000, y: blue ? 800 : 14000 },
                championStats: {
                  healthMax: lead ? 1600 : 1400,
                  armor: 50,
                  magicResist: 32,
                  attackDamage: lead ? 90 : 70,
                  abilityPower: 20,
                  abilityHaste: 10,
                },
              }];
            }),
          ),
        };
      }),
    },
  };
}

function teamGoldStateModel(): StateModelArtifact {
  const n = MINUTE_STATE_FEATURE_NAMES.length;
  const weights = Array<number>(n).fill(0);
  const goldIndex = MINUTE_STATE_FEATURE_NAMES.indexOf("teamGoldDiff");
  if (goldIndex < 0) throw new Error("teamGoldDiff missing from MINUTE_STATE_FEATURE_NAMES");
  weights[goldIndex] = 0.0005;
  return {
    schemaVersion: STATE_MODEL_ARTIFACT_VERSION,
    modelFamily: "regularized-logistic-v1",
    modelConfigHash: "jitter-test-model",
    datasetSchemaVersion: DATASET_SCHEMA_VERSION,
    trainedPatch: "16.23",
    featureNames: [...MINUTE_STATE_FEATURE_NAMES],
    standardization: { means: Array<number>(n).fill(0), stds: Array<number>(n).fill(1) },
    weights,
    bias: 0,
    calibrator: { degree: 0, intercept: [0], slope: [1], minuteShift: 0, minuteScale: 1, minuteMin: 0, minuteMax: 60, sideMinuteMax: 60 },
    evaluation: {
      overall: { logLoss: 0, brier: 0, ece: 0, n: 0 },
      slices: [],
      maxAntisymmetryError: 0,
      maxMinuteBoundaryJump: 0,
      trainMatchCount: 0,
      calibrateMatchCount: 0,
      testMatchCount: 0,
    },
  };
}

function event(type: string, timestamp: number, itemId: number, participantId: number): RiotItemEvent {
  return { type, timestamp, itemId, participantId };
}

function item(id: number, goldTotal: number, fromIds: number[] = []): StaticItemShape {
  return {
    id,
    name: `Synthetic ${id}`,
    goldTotal,
    fromIds,
    intoIds: [],
    tags: [],
    purchasable: true,
    maps: { "11": true },
  };
}

function rankSnapshot(puuid: string, tier: string, division: string, lp: number, capturedAt: string): RankSnapshot {
  return {
    puuid,
    queueType: "RANKED_SOLO_5x5",
    tier,
    division,
    lp,
    wins: 10,
    losses: 5,
    capturedAt,
  };
}

function lobbyRanks(archives: OfflineArchiveRecord[]): Map<string, RankSnapshot[]> {
  const snapshots = new Map<string, RankSnapshot[]>();
  const firstCreation = Math.min(...archives.map((archive) => Number(archive.match.info.gameCreation)));
  for (let id = 1; id <= 10; id += 1) {
    snapshots.set(`puuid-${id}`, [
      rankSnapshot(`puuid-${id}`, "GOLD", "II", 40 + id, new Date(firstCreation - 3_600_000).toISOString()),
    ]);
  }
  return snapshots;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function tempDir(prefix: string): Promise<string> {
  const root = join(tmpdir(), "agent-scratch", "rift-delta");
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, prefix));
}
