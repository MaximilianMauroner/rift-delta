import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  BUILD_EVIDENCE_SCHEMA_VERSION,
  NON_CAUSAL_DISCLAIMER,
  computeSurvivalScalingCurve,
  evaluateBuildFork,
  evaluateFromExtractedDataset,
  extractedCheckpointToInput,
  fingerprintArtifact,
  lobbyRankCoverageFraction,
  normalizeForkSpec,
  publishBuildEvidenceBundle,
  runLaggedAdjustmentNco,
  runNextMatchNco,
  scoreLaggedValues,
  toPublishedBuildEvidenceArtifact,
  verifyBuildEvidenceBundle,
  type DecisionCheckpointInput,
  type ForkSpec,
  type MinuteParityPointInput,
} from "../../tools/analytics/evaluate-builds.ts";
import { parseBuildEvidenceArtifact } from "../../src/domains/dps/evidence-contract.ts";
import {
  DATASET_SCHEMA_VERSION,
  STATE_MODEL_ARTIFACT_VERSION,
  datasetForkId,
  emptyObservedLobbyRank,
  type DatasetManifest,
  type DatasetSplit,
  type ExtractedDecisionCheckpointRecord,
  type ExtractedMinuteFrameRecord,
  type StateModelArtifact,
  type TreatmentArm,
} from "../../tools/analytics/dataset-schema.ts";
import { LIVE_STATE_FIELDS, type LiveStateFeatures } from "../../tools/analytics/live-state.ts";
import { ROLE_ORDER, type RoleDiff } from "../../tools/analytics/state-features.ts";
import { MINUTE_STATE_FEATURE_NAMES, scoreStateModel } from "../../tools/analytics/train-state-model.ts";
import {
  SMOKE_EVALUATE_OPTIONS,
  SMOKE_FORK,
  generateSyntheticBuildDataset,
  runPipelineSmoke,
} from "../../tools/analytics/run-pipeline-smoke.ts";

const CLEAN_OPTIONS = {
  ...SMOKE_EVALUATE_OPTIONS,
  seed: 8,
  kFolds: 5,
  permutations: 12,
  outcomeModel: "ridge" as const,
};

const YUNARA_FORK: ForkSpec = SMOKE_FORK;
const NON_YUNARA_FORK: ForkSpec = {
  ...SMOKE_FORK,
  forkId: "ashe-bot-third-ie-vs-ldr",
  championId: 22,
  championName: "Ashe",
};

describe("evaluateBuildFork", () => {
  test("publishes a clean observable-confounded fork with overlap-weighted ATO and a stable digest", () => {
    const dataset = generateSyntheticBuildDataset({ n: 1600, seed: 21, fork: YUNARA_FORK });
    const first = evaluateBuildFork(dataset.checkpoints, dataset.minuteFrames, YUNARA_FORK, CLEAN_OPTIONS);
    const second = evaluateBuildFork(dataset.checkpoints, dataset.minuteFrames, YUNARA_FORK, CLEAN_OPTIONS);

    expect(first.status).toBe("published");
    expect(first.methodBadge).toBe("overlap-weighted-ato");
    expect(first.hindsight).toBe(false);
    expect(first.schemaVersion).toBe(BUILD_EVIDENCE_SCHEMA_VERSION);
    expect(first.nonCausalDisclaimer).toBe(NON_CAUSAL_DISCLAIMER);
    expect(first.targetPopulation.balancePassed).toBe(true);
    expect(first.targetPopulation.maxAbsWeightedSmd).toBeLessThanOrEqual(0.10);
    expect(first.falsification.allPassed).toBe(true);
    expect(first.falsification.futureTruncation.status).toBe("passed");
    expect(first.falsification.laggedAdjustmentNco.status).toBe("passed");
    expect(first.falsification.nextMatchNco.status).toBe("passed");
    expect(first.falsification.labelPermutation.status).toBe("passed");
    expect(first.falsification.plantedEffect.status).toBe("passed");
    expect(first.falsification.costDelayNull.status).toBe("passed");
    expect(first.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(second.artifactSha256).toBe(first.artifactSha256);
    expect(fingerprintArtifact(first)).toBe(first.artifactSha256);
    expect(first.survivalScaling.every((point) => point.survivalContextualized === true)).toBe(true);
    const published = toPublishedBuildEvidenceArtifact(first);
    expect(parseBuildEvidenceArtifact(published)).toEqual(published);
    expect(published.status).toBe("published");
    expect(published.methodBadge).toBe("overlap-weighted-ato");
    expect(published.fork.slot).toBe(3);
    expect(published.fork.defaultCoreName).toBe("Item 3031");
    expect(published.estimate.uncertaintyAvailable).toBe(true);
    expect(published.estimate.ci95).toHaveLength(2);
  }, 60_000);

  test("fails next-match NCO under a persistent player-skill confounder and blocks publication", () => {
    const dataset = generateSyntheticBuildDataset({
      n: 1600,
      seed: 33,
      fork: NON_YUNARA_FORK,
      playerSkillConfounder: true,
    });
    const nco = runNextMatchNco(dataset.checkpoints, NON_YUNARA_FORK, { ...CLEAN_OPTIONS });
    expect(nco.status).toBe("failed");
    expect(nco.passed).toBe(false);

    const artifact = evaluateBuildFork(
      dataset.checkpoints,
      dataset.minuteFrames,
      NON_YUNARA_FORK,
      CLEAN_OPTIONS,
    );
    expect(artifact.falsification.nextMatchNco.status).toBe("failed");
    expect(artifact.trustFlags.some((flag) =>
      flag.code === "falsification-next-match-nco" && flag.severity === "blocker",
    )).toBe(true);
    expect(artifact.status).toBe("failed-falsification");
    expect(artifact.methodBadge).toBe("observed-association");
  }, 60_000);

  test("fails lagged-adjustment NCO under a pre-buy trajectory confounder and raises a trust flag", () => {
    const dataset = generateSyntheticBuildDataset({
      n: 1600,
      seed: 41,
      fork: NON_YUNARA_FORK,
      trajectoryConfounder: true,
    });
    const nco = runLaggedAdjustmentNco(dataset.checkpoints, NON_YUNARA_FORK, { ...CLEAN_OPTIONS });
    expect(nco.status).toBe("failed");
    expect(nco.passed).toBe(false);

    const artifact = evaluateBuildFork(
      dataset.checkpoints,
      dataset.minuteFrames,
      NON_YUNARA_FORK,
      CLEAN_OPTIONS,
    );
    expect(artifact.falsification.laggedAdjustmentNco.status).toBe("failed");
    expect(artifact.trustFlags.some((flag) =>
      flag.code === "falsification-lagged-adjustment-nco" && flag.severity === "blocker",
    )).toBe(true);
    expect(artifact.status).toBe("failed-falsification");
    expect(artifact.methodBadge).toBe("observed-association");
  }, 60_000);

  test("unavailable next-match NCO cannot publish and is not badged as mechanistic-simulation", () => {
    const dataset = generateSyntheticBuildDataset({ n: 1600, seed: 21, fork: YUNARA_FORK });
    const withoutNext = dataset.checkpoints.map((row) => ({ ...row, nextMatchWin: null }));
    const artifact = evaluateBuildFork(withoutNext, dataset.minuteFrames, YUNARA_FORK, CLEAN_OPTIONS);
    expect(artifact.falsification.nextMatchNco.status).toBe("unavailable");
    expect(artifact.falsification.futureTruncation.status).toBe("passed");
    expect(artifact.falsification.laggedAdjustmentNco.status).toBe("passed");
    expect(artifact.status).toBe("insufficient-evidence");
    expect(artifact.methodBadge).toBe("observed-association");
  }, 60_000);

  test("excludes an eligible waited participant from pairwise ATO and records the arm exclusion", () => {
    const control = pairwiseRow({ matchId: "c1", puuid: "c", treatment: 0, chosenItemId: YUNARA_FORK.defaultCoreItemId });
    const treated = pairwiseRow({ matchId: "t1", puuid: "t", treatment: 1, chosenItemId: YUNARA_FORK.candidateItemId });
    const waited = pairwiseRow({
      matchId: "w1",
      puuid: "waited-player",
      eligible: true,
      treatment: 0,
      treatmentArm: "waited",
      chosenItemId: YUNARA_FORK.defaultCoreItemId,
      outcome: 0,
      win: 0,
    });
    const artifact = evaluateBuildFork(
      [control, treated, waited],
      [],
      YUNARA_FORK,
      { permutations: 2, kFolds: 2, futureTruncationPassed: true },
    );
    expect(artifact.targetPopulation.nRaw).toBe(3);
    expect(artifact.targetPopulation.nEligible).toBe(2);
    expect(artifact.targetPopulation.exclusionCounts.waited_not_in_pairwise_arm).toBe(1);
    expect(artifact.status).not.toBe("published");
  });

  test("1/10 lobby rank coverage flags low-lobby-rank-coverage and 8/10 does not", () => {
    const dataset = generateSyntheticBuildDataset({ n: 80, seed: 9, fork: NON_YUNARA_FORK });
    const options = { ...CLEAN_OPTIONS, permutations: 4 };
    const low = evaluateBuildFork(
      dataset.checkpoints.map((row) => ({ ...row, lobbyRankCoverage: lobbyRankCoverageFraction(1) })),
      dataset.minuteFrames,
      NON_YUNARA_FORK,
      options,
    );
    const high = evaluateBuildFork(
      dataset.checkpoints.map((row) => ({ ...row, lobbyRankCoverage: lobbyRankCoverageFraction(8) })),
      dataset.minuteFrames,
      NON_YUNARA_FORK,
      options,
    );
    const lowFlag = low.trustFlags.find((flag) => flag.code === "low-lobby-rank-coverage");
    expect(lowFlag).toBeDefined();
    expect(lowFlag?.metricValue).toBeCloseTo(0.1, 12);
    expect(high.trustFlags.some((flag) => flag.code === "low-lobby-rank-coverage")).toBe(false);
  }, 60_000);

  test("refuses patch-shock-validated when no passing patch-shock receipt is supplied", () => {
    const dataset = generateSyntheticBuildDataset({ n: 1600, seed: 21, fork: YUNARA_FORK });
    const withoutReceipt = evaluateBuildFork(
      dataset.checkpoints,
      dataset.minuteFrames,
      YUNARA_FORK,
      CLEAN_OPTIONS,
    );
    expect(withoutReceipt.methodBadge).toBe("overlap-weighted-ato");
    expect(withoutReceipt.methodBadge).not.toBe("patch-shock-validated");

    const failedReceipt = evaluateBuildFork(dataset.checkpoints, dataset.minuteFrames, YUNARA_FORK, {
      ...CLEAN_OPTIONS,
      patchShockReceipt: { passed: false, patch: "26.18" },
    });
    expect(failedReceipt.methodBadge).not.toBe("patch-shock-validated");
  }, 60_000);

  test("fails future truncation closed when rows carry no explicit passing receipt", () => {
    const rows = [
      pairwiseRow({ matchId: "c1", puuid: "c", treatment: 0, chosenItemId: YUNARA_FORK.defaultCoreItemId }),
      pairwiseRow({ matchId: "t1", puuid: "t", treatment: 1, chosenItemId: YUNARA_FORK.candidateItemId }),
    ];
    const options = { permutations: 2, kFolds: 2 };
    const missing = evaluateBuildFork(rows, [], YUNARA_FORK, options);
    expect(missing.falsification.futureTruncation.status).toBe("failed");
    expect(missing.status).toBe("failed-falsification");

    const empty = evaluateBuildFork([], [], YUNARA_FORK, options);
    expect(empty.falsification.futureTruncation.status).toBe("failed");

    const receipted = evaluateBuildFork(
      rows.map((row) => ({ ...row, futureTruncationPassed: true })),
      [],
      YUNARA_FORK,
      options,
    );
    expect(receipted.falsification.futureTruncation.status).toBe("passed");
  });

  test("checkpoints tagged with another forkId never enter a fork sharing champion and item", () => {
    const sibling: ForkSpec = { ...YUNARA_FORK, forkId: "yunara-bot-third-ie-vs-rfc", candidateItemId: 3094 };
    const own = [
      pairwiseRow({ forkId: YUNARA_FORK.forkId, matchId: "own-a", puuid: "a", treatment: 0 }),
      pairwiseRow({
        forkId: YUNARA_FORK.forkId,
        matchId: "own-b",
        puuid: "b",
        treatment: 1,
        chosenItemId: YUNARA_FORK.candidateItemId,
      }),
    ];
    const leaked = [
      pairwiseRow({ forkId: sibling.forkId, matchId: "sib-a", puuid: "c", treatment: 0 }),
      pairwiseRow({ forkId: sibling.forkId, matchId: "sib-a2", puuid: "d", treatment: 0 }),
    ];
    const options = { permutations: 2, kFolds: 2, futureTruncationPassed: true };
    const artifact = evaluateBuildFork([...own, ...leaked], [], YUNARA_FORK, options);
    expect(artifact.targetPopulation.nRaw).toBe(own.length);
    const siblingArtifact = evaluateBuildFork([...own, ...leaked], [], sibling, options);
    expect(siblingArtifact.targetPopulation.nRaw).toBe(leaked.length);
  });
});

describe("computeSurvivalScalingCurve", () => {
  test("computes reaching counts, parity-band counts, end hazard, and survivalContextualized", () => {
    const frames: MinuteParityPointInput[] = [
      { matchId: "A", minute: 10, y: 1, teamGoldDiff: 0, gameDurationMinutes: 20 },
      { matchId: "A", minute: 15, y: 1, teamGoldDiff: 100, gameDurationMinutes: 20 },
      { matchId: "A", minute: 20, y: 1, teamGoldDiff: 2000, gameDurationMinutes: 20 },
      { matchId: "B", minute: 10, y: 0, teamGoldDiff: 0, gameDurationMinutes: 15 },
      { matchId: "B", minute: 15, y: 0, teamGoldDiff: 0, gameDurationMinutes: 15 },
      { matchId: "C", minute: 10, y: 1, teamGoldDiff: 8000, gameDurationMinutes: 10 },
    ];
    const points = computeSurvivalScalingCurve(frames, {
      minutes: [10, 11, 15, 16, 20, 21],
      parityGoldBand: 500,
    });
    const byMinute = Object.fromEntries(points.map((point) => [point.minute, point]));

    expect(byMinute[10]?.gamesReachingMinute).toBe(3);
    expect(byMinute[10]?.gamesInParityBand).toBe(2);
    expect(byMinute[10]?.parityWinProb).toBeCloseTo(0.5, 12);
    expect(byMinute[10]?.empiricalEndHazard).toBeCloseTo(1 / 3, 12);
    expect(byMinute[10]?.survivalContextualized).toBe(true);

    expect(byMinute[11]?.gamesReachingMinute).toBe(2);
    expect(byMinute[11]?.empiricalEndHazard).toBe(0);

    expect(byMinute[15]?.gamesReachingMinute).toBe(2);
    expect(byMinute[15]?.gamesInParityBand).toBe(2);
    expect(byMinute[15]?.empiricalEndHazard).toBeCloseTo(0.5, 12);

    expect(byMinute[16]?.gamesReachingMinute).toBe(1);
    expect(byMinute[16]?.empiricalEndHazard).toBe(0);

    expect(byMinute[20]?.gamesReachingMinute).toBe(1);
    expect(byMinute[20]?.gamesInParityBand).toBe(0);
    expect(byMinute[20]?.parityWinProb).toBeNull();
    expect(byMinute[20]?.ci95).toBeNull();
    expect(byMinute[20]?.empiricalEndHazard).toBe(1);

    expect(byMinute[21]?.gamesReachingMinute).toBe(0);
    expect(byMinute[21]?.empiricalEndHazard).toBe(0);
    expect(byMinute[21]?.parityWinProb).toBeNull();
    expect(byMinute[21]?.ci95).toBeNull();
    expect(points).toHaveLength(6);
    expect(points.every((point) => point.survivalContextualized === true)).toBe(true);
    for (const point of points) {
      if (point.gamesInParityBand === 0) {
        expect(point.parityWinProb).toBeNull();
        expect(point.ci95).toBeNull();
      } else {
        expect(point.ci95).toHaveLength(2);
      }
    }
  });
});

describe("survival game-end hazard from extracted frames", () => {
  test("uses gameDurationMinutes instead of the last extracted frame minute", async () => {
    const frames = [
      extractedFrame({ matchId: "long", minute: 10, split: "test", gameDurationMinutes: 31.5 }),
      extractedFrame({ matchId: "long", minute: 15, split: "test", gameDurationMinutes: 31.5 }),
      extractedFrame({ matchId: "ends-15", minute: 10, split: "test", gameDurationMinutes: 15.5 }),
      extractedFrame({ matchId: "ends-15", minute: 15, split: "test", gameDurationMinutes: 15.5 }),
    ];
    const checkpoints = [
      extractedCheckpoint({ matchId: "long", split: "test", treatmentArm: "A", puuid: "long" }),
    ];
    const bundle = await evaluateFromExtractedDataset(
      { frames, checkpoints, manifest: extractedManifest(frames, checkpoints) },
      stubStateModel(),
      [YUNARA_FORK],
      { permutations: 2, kFolds: 2, survivalMinutes: [15, 31], evaluatedAt: "2026-12-05T00:00:00.000Z" },
    );
    const byMinute = Object.fromEntries(bundle.artifacts[0]!.survivalScaling.map((point) => [point.minute, point]));
    // max(frame.minute) would end both matches at minute 15 (hazard 1) and none would reach 31.
    expect(byMinute[15]?.gamesReachingMinute).toBe(2);
    expect(byMinute[15]?.empiricalEndHazard).toBeCloseTo(0.5, 12);
    expect(byMinute[31]?.gamesReachingMinute).toBe(1);
    expect(byMinute[31]?.empiricalEndHazard).toBe(1);
  });
});

describe("runPipelineSmoke", () => {
  test("writes a verified extract-train-evaluate bundle to a temp output directory", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "rift-delta-eval-smoke-"));
    try {
      const receipt = await runPipelineSmoke(outDir);
      expect(receipt.verified).toBe(true);
      expect(receipt.parsed).toBe(true);
      expect(receipt.truncationInvariancePassed).toBe(true);
      expect(receipt.maxAntisymmetryError).toBeLessThan(1e-12);
      expect(receipt.outPath).toBe(join(outDir, "build-evidence-bundle.json"));
      const parsed = JSON.parse(await readFile(receipt.outPath, "utf8")) as {
        schemaVersion: string;
        artifactSha256: string;
        artifacts: Array<{ status: string; methodBadge: string }>;
        published: Array<{ status: string; methodBadge: string; provenance: { patch: string } }>;
      };
      expect(parsed.schemaVersion).toBe(BUILD_EVIDENCE_SCHEMA_VERSION);
      expect(parsed.artifactSha256).toBe(receipt.artifactSha256);
      expect(parsed.published).toHaveLength(parsed.artifacts.length);
      expect(parsed.published[0]?.methodBadge).toBe(receipt.methodBadge);
      expect(parsed.published[0]?.provenance.patch).toBe("16.23");
      expect(["passed", "failed", "unavailable"]).toContain(receipt.laggedAdjustmentNco);
      expect(["passed", "failed", "unavailable"]).toContain(receipt.nextMatchNco);
      expect(receipt.status).toMatch(/^(published|insufficient-evidence|failed-falsification)$/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("bundle fingerprint", () => {
  test("tampering with a published artifact field fails verification", () => {
    const rows = [
      pairwiseRow({ matchId: "c1", puuid: "c", treatment: 0, futureTruncationPassed: true }),
      pairwiseRow({
        matchId: "t1",
        puuid: "t",
        treatment: 1,
        chosenItemId: YUNARA_FORK.candidateItemId,
        futureTruncationPassed: true,
      }),
    ];
    const bundle = publishBuildEvidenceBundle([YUNARA_FORK], {
      checkpoints: rows,
      minuteFrames: [],
      permutations: 2,
      kFolds: 2,
    });
    expect(verifyBuildEvidenceBundle(bundle)).toBe(true);
    const tampered = structuredClone(bundle);
    tampered.published[0]!.targetPopulation.description = "tampered population";
    expect(verifyBuildEvidenceBundle(tampered)).toBe(false);
  });
});

describe("lagged NCO fail-closed", () => {
  test("fails on empty lagged input", () => {
    const rows: DecisionCheckpointInput[] = [{
      matchId: "m0",
      puuid: "u0",
      treatment: 1,
      outcome: 1,
      eligible: true,
    }];
    const receipt = runLaggedAdjustmentNco(rows, YUNARA_FORK);
    expect(receipt.status).toBe("failed");
    expect(receipt.passed).toBe(false);
  });
});

describe("extracted evaluation inputs", () => {
  test("held-out test filtering keeps train and out_of_patch rows out of ATO and survival", async () => {
    const frames = [
      extractedFrame({ matchId: "train-leak", minute: 40, split: "train", teamGoldDiff: 0, y: 1 }),
      extractedFrame({ matchId: "test-only", minute: 10, split: "test", teamGoldDiff: 0, y: 1 }),
      extractedFrame({ matchId: "oop-leak", minute: 40, split: "out_of_patch", teamGoldDiff: 0, y: 1 }),
    ];
    const checkpoints = [
      extractedCheckpoint({ matchId: "train-leak", split: "train", treatmentArm: "B", puuid: "train", win: 1 }),
      extractedCheckpoint({ matchId: "test-only", split: "test", treatmentArm: "A", puuid: "test", win: 0 }),
      extractedCheckpoint({ matchId: "oop-leak", split: "out_of_patch", treatmentArm: "B", puuid: "oop", win: 1 }),
    ];
    const bundle = await evaluateFromExtractedDataset(
      { frames, checkpoints, manifest: extractedManifest(frames, checkpoints) },
      stubStateModel(),
      [YUNARA_FORK],
      { permutations: 2, kFolds: 2, futureTruncationPassed: true, evaluatedAt: "2026-12-05T00:00:00.000Z" },
    );
    const artifact = bundle.artifacts[0]!;
    expect(artifact.targetPopulation.nRaw).toBe(1);
    expect(artifact.targetPopulation.nEligible).toBe(1);
    expect(artifact.survivalScaling.map((point) => point.minute)).toEqual([10]);
    expect(artifact.survivalScaling.some((point) => point.minute === 40)).toBe(false);
  });

  test("laggedCovariates come from the tMinus-10 frame and omit decision-time covariates", () => {
    const lagged = extractedFrame({
      matchId: "lag-1",
      minute: 5,
      split: "test",
      teamGoldDiff: 321,
      attackDamageDiff: 44,
      observedLobbyRank: {
        ...emptyObservedLobbyRank(),
        observedLobbyRankIndex: 1234,
        lobbyRankCoverage: 8,
      },
      roles: rolesWith({ BOTTOM: { totalGold: 111, xp: 222, level: 7 } }),
    });
    const decision = extractedFrame({
      matchId: "lag-1",
      minute: 15,
      split: "test",
      teamGoldDiff: 9999,
      attackDamageDiff: 9,
    });
    const row = extractedCheckpoint({
      matchId: "lag-1",
      split: "test",
      treatmentArm: "A",
      timestampMs: 15 * 60_000 + 20_000,
      laggedStateTimestampMs: 15 * 60_000,
      preDecisionCovariates: {
        currentGold: 880,
        remainingCostA: 400,
        remainingCostB: 900,
        remainingCostDiff: 500,
        bothAffordable: 1,
        onlyAAffordable: 0,
      },
      teamId: 100,
    });
    const scored = scoreLaggedValues(row, [lagged, decision], stubStateModel());
    expect(scored.laggedCovariates).toMatchObject({
      teamGoldDiff: 321,
      minute: 5,
      attackDamageDiff: 44,
      BOTTOM_totalGold: 111,
      BOTTOM_xp: 222,
      BOTTOM_level: 7,
      lobbyRankIndex: 1234,
    });
    expect(scored.laggedCovariates).not.toHaveProperty("currentGold");
    expect(scored.laggedCovariates).not.toHaveProperty("remainingCostA");
    expect(scored.laggedCovariates).not.toHaveProperty("remainingCostB");
    expect(scored.laggedCovariates).not.toHaveProperty("bothAffordable");
    expect(scored.laggedCovariates?.valueLagged10).toBe(scored.valueLagged10);
    expect(scoreLaggedValues(
      { ...row, laggedStateTimestampMs: 3 * 60_000 },
      [lagged, decision],
      stubStateModel(),
    ).laggedCovariates).toBeUndefined();
  });

  test("extracted forks sharing champion and default item keep observations separate", async () => {
    const sibling: ForkSpec = { ...YUNARA_FORK, forkId: "yunara-bot-third-ie-vs-rfc", candidateItemId: 3094 };
    const frames = ["own-1", "own-2", "sib-1", "sib-2"].map((matchId) =>
      extractedFrame({ matchId, minute: 15, split: "test" }),
    );
    const checkpoints = [
      extractedCheckpoint({ matchId: "own-1", split: "test", treatmentArm: "A", puuid: "o1" }),
      extractedCheckpoint({ matchId: "own-2", split: "test", treatmentArm: "B", puuid: "o2" }),
      extractedCheckpoint({
        forkId: sibling.forkId,
        itemB: sibling.candidateItemId,
        matchId: "sib-1",
        split: "test",
        treatmentArm: "A",
        puuid: "s1",
      }),
      extractedCheckpoint({
        forkId: sibling.forkId,
        itemB: sibling.candidateItemId,
        matchId: "sib-2",
        split: "test",
        treatmentArm: "A",
        puuid: "s2",
      }),
    ];
    const bundle = await evaluateFromExtractedDataset(
      { frames, checkpoints, manifest: extractedManifest(frames, checkpoints) },
      stubStateModel(),
      [YUNARA_FORK, sibling],
      { permutations: 2, kFolds: 2, futureTruncationPassed: true, evaluatedAt: "2026-12-05T00:00:00.000Z" },
    );
    const [own, siblingArtifact] = bundle.artifacts;
    expect(own?.targetPopulation.nRaw).toBe(2);
    expect(siblingArtifact?.targetPopulation.nRaw).toBe(2);
    expect(extractedCheckpointToInput(checkpoints[2]!, new Map(), stubStateModel()).forkId).toBe(sibling.forkId);
  });

  test("normalizeForkSpec derives the same fork id as the extractor when forkId is omitted", () => {
    const withoutId: Partial<ForkSpec> = { ...YUNARA_FORK };
    delete withoutId.forkId;
    const normalized = normalizeForkSpec(withoutId as ForkSpec);
    expect(normalized.forkId).toBe(datasetForkId({
      championId: YUNARA_FORK.championId,
      itemA: YUNARA_FORK.defaultCoreItemId,
      itemB: YUNARA_FORK.candidateItemId,
    }));
    expect(normalized.forkId).toBe("champion-804-a-3031-b-3036");
    expect(normalizeForkSpec(YUNARA_FORK).forkId).toBe(YUNARA_FORK.forkId);
  });

  test("primary covariates carry the trained pre-decision state value and pregame prior lag for early purchases", () => {
    const model = { ...stubStateModel(), bias: 0.8 };
    const decision = extractedFrame({ matchId: "early", minute: 5, split: "test", teamGoldDiff: 250 });
    const row = extractedCheckpoint({
      matchId: "early",
      split: "test",
      treatmentArm: "B",
      timestampMs: 5 * 60_000 + 20_000,
      laggedStateTimestampMs: 5 * 60_000,
      teamId: 100,
    });
    const input = extractedCheckpointToInput(row, new Map([["early", [decision]]]), model);
    const expected = scoreStateModel(model, decision);
    expect(Number.isFinite(expected)).toBe(true);
    expect(input.valueAtDecision).toBe(expected);
    expect(input.valueLagged10).toBe(0.5);
    expect(input.laggedCovariates).toMatchObject({ minute: 0, teamGoldDiff: 0, valueLagged10: 0.5 });
    expect(input.covariates).toMatchObject({ ...row.preDecisionCovariates, stateValueAtDecision: expected });

    // Early purchase at minute 8 with minute 2 frame uses earliest available pre-decision frame (no pre-minute-12 blackout).
    const minute2 = extractedFrame({ matchId: "early-8", minute: 2, split: "test", teamGoldDiff: 120 });
    const minute8 = extractedFrame({ matchId: "early-8", minute: 8, split: "test", teamGoldDiff: 600 });
    const row8 = extractedCheckpoint({
      matchId: "early-8",
      split: "test",
      treatmentArm: "A",
      timestampMs: 8 * 60_000 + 15_000,
      laggedStateTimestampMs: 8 * 60_000,
      teamId: 100,
    });
    const scored8 = scoreLaggedValues(row8, [minute2, minute8], model);
    expect(scored8.lagSource).toBe("earliest-available");
    expect(scored8.laggedCovariates?.minute).toBe(2);
    expect(scored8.laggedCovariates?.teamGoldDiff).toBe(120);
  });

  test("perspectiveFrame never infers team side from match outcome and rejects missing side metadata", () => {
    const goldIndex = MINUTE_STATE_FEATURE_NAMES.indexOf("teamGoldDiff");
    const weights = Array<number>(MINUTE_STATE_FEATURE_NAMES.length).fill(0);
    weights[goldIndex] = 0.001;
    const model: StateModelArtifact = { ...stubStateModel(), weights };
    const frameWin = extractedFrame({ matchId: "side-1", minute: 10, split: "test", teamGoldDiff: 2000, y: 1 });
    const frameLoss = extractedFrame({ matchId: "side-1", minute: 10, split: "test", teamGoldDiff: 2000, y: 0 });

    const redRowWin = extractedCheckpoint({
      matchId: "side-1",
      split: "test",
      treatmentArm: "A",
      timestampMs: 10 * 60_000 + 15_000,
      laggedStateTimestampMs: 10 * 60_000,
      participantId: 8,
      win: 1,
    });
    const redRowLoss = { ...redRowWin, win: 0 as const };

    // Flipping match outcomes (row.win and frame.y) must produce the exact same pre-decision score!
    const v1 = scoreLaggedValues(redRowWin, [frameWin], model).valueAtDecision;
    const v2 = scoreLaggedValues(redRowLoss, [frameWin], model).valueAtDecision;
    const v3 = scoreLaggedValues(redRowWin, [frameLoss], model).valueAtDecision;
    expect(v1).toBe(v2);
    expect(v1).toBe(v3);
    // Red player when Blue is +2000 gold ahead has < 0.5 win probability.
    expect(v1).toBeLessThan(0.5);

    // Missing teamId AND invalid participantId must throw instead of leaking outcome!
    const missingSide = { ...redRowWin, participantId: 0 };
    expect(() => scoreLaggedValues(missingSide, [frameWin], model)).toThrow(/refusing outcome-based inference/);
  });

  test("multi-arm mode retains waited and component arms alongside finished item arms", () => {
    const rows: DecisionCheckpointInput[] = [];
    for (let i = 0; i < 40; i += 1) {
      rows.push(
        pairwiseRow({ matchId: `a-${i}`, puuid: `pa-${i}`, treatmentArm: "A", treatment: 0, chosenItemId: YUNARA_FORK.defaultCoreItemId, outcome: i % 2, win: i % 2 }),
        pairwiseRow({ matchId: `b-${i}`, puuid: `pb-${i}`, treatmentArm: "B", treatment: 1, chosenItemId: YUNARA_FORK.candidateItemId, outcome: i % 3 === 0 ? 0 : 1, win: i % 3 === 0 ? 0 : 1 }),
        pairwiseRow({ matchId: `w-${i}`, puuid: `pw-${i}`, treatmentArm: "waited", chosenItemId: undefined, treatment: undefined, outcome: i % 4 === 0 ? 1 : 0, win: i % 4 === 0 ? 1 : 0 }),
        pairwiseRow({ matchId: `c-${i}`, puuid: `pc-${i}`, treatmentArm: "component", chosenItemId: 1038, treatment: undefined, outcome: i % 2, win: i % 2 }),
      );
    }
    const artifact = evaluateBuildFork(rows, [], YUNARA_FORK, {
      comparisonMode: "multi-arm",
      permutations: 2,
      kFolds: 2,
      futureTruncationPassed: true,
    });
    expect(artifact.targetPopulation.nRaw).toBe(160);
    expect(artifact.targetPopulation.nEligible).toBe(160);
    expect(artifact.targetPopulation.exclusionCounts.waited_not_in_pairwise_arm).toBeUndefined();
    expect(artifact.multiArmSummary).toBeDefined();
    expect(artifact.multiArmSummary?.retainedArms).toEqual(["A", "B", "waited", "component"]);
    expect(artifact.multiArmSummary?.nRetained).toBe(160);
    expect(artifact.multiArmSummary?.arms.map((arm) => arm.arm)).toEqual(["A", "B", "waited", "component"]);

    // Direct pairwise contrast against waited arm also works without dropping waited decisions.
    const vsWaited = evaluateBuildFork(rows, [], YUNARA_FORK, {
      compareAgainstArm: "waited",
      permutations: 2,
      kFolds: 2,
      futureTruncationPassed: true,
    });
    expect(vsWaited.targetPopulation.nEligible).toBe(80);
    expect(vsWaited.estimate.deltaWinProb).toBeGreaterThan(0);
    expect(vsWaited.compareAgainstArm).toBe("waited");
    expect(vsWaited.targetPopulation.description).toContain("waited");
  });

  test("waited and component comparisons retain their controls through both negative-control falsification checks", () => {
    const dataset = generateSyntheticBuildDataset({ n: 1200, seed: 55, fork: YUNARA_FORK });
    const waitedCheckpoints: DecisionCheckpointInput[] = dataset.checkpoints.map((row) =>
      row.treatment === 0
        ? { ...row, treatment: undefined, treatmentArm: "waited", chosenItemId: undefined }
        : { ...row, treatmentArm: "B" },
    );
    const componentCheckpoints: DecisionCheckpointInput[] = dataset.checkpoints.map((row) =>
      row.treatment === 0
        ? { ...row, treatment: undefined, treatmentArm: "component", chosenItemId: 1038 }
        : { ...row, treatmentArm: "B" },
    );

    for (const [arm, checkpoints] of [
      ["waited", waitedCheckpoints],
      ["component", componentCheckpoints],
    ] as const) {
      const artifact = evaluateBuildFork(checkpoints, dataset.minuteFrames, YUNARA_FORK, {
        ...CLEAN_OPTIONS,
        compareAgainstArm: arm,
      });
      expect(artifact.compareAgainstArm).toBe(arm);
      expect(artifact.targetPopulation.description).toContain(`Pairwise ${arm} vs ${YUNARA_FORK.candidateItemId}`);
      expect(artifact.falsification.laggedAdjustmentNco.status).toBe("passed");
      expect(artifact.falsification.nextMatchNco.status).toBe("passed");
      expect(artifact.falsification.allPassed).toBe(true);
      expect(artifact.status).toBe("published");

      const published = toPublishedBuildEvidenceArtifact(artifact);
      expect(published.compareAgainstArm).toBe(arm);
      expect(published.fork.defaultCoreName).toBe(
        arm === "waited" ? "Waited (held gold)" : "Component purchase",
      );
      expect(published.fork.defaultCoreName).not.toContain(`Item ${YUNARA_FORK.defaultCoreItemId}`);
    }
  }, 60_000);

  test("scoreLaggedValues and extractedCheckpointToInput ignore jittered post-decision minute-5 frames", () => {
    const goldIndex = MINUTE_STATE_FEATURE_NAMES.indexOf("teamGoldDiff");
    const weights = Array<number>(MINUTE_STATE_FEATURE_NAMES.length).fill(0);
    weights[goldIndex] = 0.0005;
    const model: StateModelArtifact = { ...stubStateModel(), weights };
    const minute4 = extractedFrame({
      matchId: "jitter-1",
      minute: 4,
      split: "test",
      teamGoldDiff: 200,
      frameTimestampMs: 244_000,
    });
    const minute5 = extractedFrame({
      matchId: "jitter-1",
      minute: 5,
      split: "test",
      teamGoldDiff: 12_000,
      frameTimestampMs: 304_000,
    });
    const row = extractedCheckpoint({
      matchId: "jitter-1",
      split: "test",
      treatmentArm: "A",
      timestampMs: 302_000,
      goldAnchorTimestampMs: 244_000,
      laggedStateTimestampMs: 244_000,
      teamId: 100,
    });
    const expectedMinute4 = scoreStateModel(model, minute4);
    const expectedMinute5 = scoreStateModel(model, minute5);
    expect(expectedMinute4).not.toBeCloseTo(expectedMinute5, 6);

    const scored = scoreLaggedValues(row, [minute4, minute5], model);
    const input = extractedCheckpointToInput(row, new Map([["jitter-1", [minute4, minute5]]]), model);
    const covariates = input.covariates as Record<string, number> | undefined;
    expect(scored.valueAtDecision).toBe(expectedMinute4);
    expect(scored.valueAtDecision).not.toBe(expectedMinute5);
    expect(input.valueAtDecision).toBe(expectedMinute4);
    expect(covariates?.stateValueAtDecision).toBe(expectedMinute4);
    expect(covariates?.stateValueAtDecision).not.toBe(expectedMinute5);

    const truncatedInput = extractedCheckpointToInput(row, new Map([["jitter-1", [minute4]]]), model);
    const truncatedCovariates = truncatedInput.covariates as Record<string, number> | undefined;
    expect(truncatedInput.valueAtDecision).toBe(input.valueAtDecision);
    expect(truncatedCovariates?.stateValueAtDecision).toBe(covariates?.stateValueAtDecision);
  });

  test("evaluateFromExtractedDataset rejects v1 manifests and v2 frames with invalid duration or timestamp", async () => {
    const validFrames = [extractedFrame({ matchId: "m1", minute: 10, split: "test" })];
    const checkpoints = [extractedCheckpoint({ matchId: "m1", split: "test", treatmentArm: "A" })];
    const evalOptions = { permutations: 2, kFolds: 2, evaluatedAt: "2026-12-05T00:00:00.000Z" };

    const v1Manifest = {
      ...extractedManifest(validFrames, checkpoints),
      schemaVersion: "rift-delta-dataset-v1",
    } as unknown as DatasetManifest;
    await expect(
      evaluateFromExtractedDataset(
        { frames: validFrames, checkpoints, manifest: v1Manifest },
        stubStateModel(),
        [YUNARA_FORK],
        evalOptions,
      ),
    ).rejects.toThrow(new RegExp(`rift-delta-dataset-v1.*incompatible with ${DATASET_SCHEMA_VERSION}`));

    const zeroDurationFrames = [
      extractedFrame({ matchId: "m1", minute: 10, split: "test", gameDurationMinutes: 0 }),
    ];
    await expect(
      evaluateFromExtractedDataset(
        { frames: zeroDurationFrames, checkpoints, manifest: extractedManifest(zeroDurationFrames, checkpoints) },
        stubStateModel(),
        [YUNARA_FORK],
        evalOptions,
      ),
    ).rejects.toThrow(/invalid gameDurationMinutes/);

    const missingDurationFrames = [
      extractedFrame({
        matchId: "m1",
        minute: 10,
        split: "test",
        gameDurationMinutes: undefined as unknown as number,
      }),
    ];
    await expect(
      evaluateFromExtractedDataset(
        { frames: missingDurationFrames, checkpoints, manifest: extractedManifest(missingDurationFrames, checkpoints) },
        stubStateModel(),
        [YUNARA_FORK],
        evalOptions,
      ),
    ).rejects.toThrow(/invalid gameDurationMinutes/);

    const negativeTimestampFrames = [
      extractedFrame({ matchId: "m1", minute: 10, split: "test", frameTimestampMs: -1 }),
    ];
    await expect(
      evaluateFromExtractedDataset(
        { frames: negativeTimestampFrames, checkpoints, manifest: extractedManifest(negativeTimestampFrames, checkpoints) },
        stubStateModel(),
        [YUNARA_FORK],
        evalOptions,
      ),
    ).rejects.toThrow(/invalid frameTimestampMs/);

    const missingTimestampFrames = [
      extractedFrame({
        matchId: "m1",
        minute: 10,
        split: "test",
        frameTimestampMs: undefined as unknown as number,
      }),
    ];
    await expect(
      evaluateFromExtractedDataset(
        { frames: missingTimestampFrames, checkpoints, manifest: extractedManifest(missingTimestampFrames, checkpoints) },
        stubStateModel(),
        [YUNARA_FORK],
        evalOptions,
      ),
    ).rejects.toThrow(/invalid frameTimestampMs/);
  });
});

function pairwiseRow(overrides: Partial<DecisionCheckpointInput> = {}): DecisionCheckpointInput {
  return {
    matchId: "m0",
    puuid: "u0",
    championId: YUNARA_FORK.championId,
    championName: YUNARA_FORK.championName,
    role: YUNARA_FORK.role,
    slot: YUNARA_FORK.slot,
    treatment: 0,
    chosenItemId: YUNARA_FORK.defaultCoreItemId,
    outcome: 1,
    win: 1,
    eligible: true,
    covariates: { x1: 0 },
    laggedCovariates: { x1: 0 },
    valueAtDecision: 0.5,
    valueLagged10: 0.5,
    nextMatchWin: 1,
    lobbyRankCoverage: 1,
    ...overrides,
  };
}

const ZERO_ROLE: RoleDiff = {
  totalGold: 0,
  itemizedGold: 0,
  currentGold: 0,
  xp: 0,
  level: 0,
  cs: 0,
  ultSpike6: 0,
  ultSpike11: 0,
  ultSpike16: 0,
  kills: 0,
  deaths: 0,
  assists: 0,
};

function rolesWith(overrides: Partial<Record<(typeof ROLE_ORDER)[number], Partial<RoleDiff>>> = {}) {
  return Object.fromEntries(ROLE_ORDER.map((role) => [
    role,
    { ...ZERO_ROLE, ...overrides[role] },
  ])) as Record<(typeof ROLE_ORDER)[number], RoleDiff>;
}

function extractedFrame(
  overrides: Partial<ExtractedMinuteFrameRecord> & Pick<ExtractedMinuteFrameRecord, "matchId" | "minute" | "split">,
): ExtractedMinuteFrameRecord {
  return {
    side: 0,
    y: 1,
    teamGoldDiff: 0,
    roles: rolesWith(),
    attackDamageDiff: 0,
    abilityPowerDiff: 0,
    armorDiff: 0,
    magicResistDiff: 0,
    maxHealthDiff: 0,
    abilityHasteDiff: 0,
    top1CarryGoldShareDiff: 0,
    top2CarryGoldShareDiff: 0,
    carryVsSupportGoldLeadDiff: 0,
    dragonPitBlueCount: 0,
    dragonPitRedCount: 0,
    baronPitBlueCount: 0,
    baronPitRedCount: 0,
    inBaseBlueCount: 0,
    inBaseRedCount: 0,
    meanDistanceToEnemyNexusDiff: 0,
    blueMeanX: 0,
    blueMeanY: 0,
    redMeanX: 0,
    redMeanY: 0,
    platesTakenBlue: 0,
    platesTakenRed: 0,
    platesTakenDiff: 0,
    outerTurretsBlue: 0,
    outerTurretsRed: 0,
    outerTurretsDiff: 0,
    innerTurretsBlue: 0,
    innerTurretsRed: 0,
    innerTurretsDiff: 0,
    inhibTurretsBlue: 0,
    inhibTurretsRed: 0,
    inhibTurretsDiff: 0,
    nexusTurretsBlue: 0,
    nexusTurretsRed: 0,
    nexusTurretsDiff: 0,
    inhibsDownBlue: 0,
    inhibsDownRed: 0,
    inhibsDownDiff: 0,
    dragonKillsBlue: 0,
    dragonKillsRed: 0,
    dragonKillsDiff: 0,
    soulPointsBlue: 0,
    soulPointsRed: 0,
    soulPointsDiff: 0,
    soulOwner: 0,
    voidgrubsBlue: 0,
    voidgrubsRed: 0,
    voidgrubsDiff: 0,
    heraldBlue: 0,
    heraldRed: 0,
    heraldDiff: 0,
    baronBlue: 0,
    baronRed: 0,
    baronDiff: 0,
    elderBlue: 0,
    elderRed: 0,
    elderDiff: 0,
    wardPlacedDiff: 0,
    wardKilledDiff: 0,
    teamXpDiff: 0,
    goldDiffShare: 0,
    xpDiffShare: 0,
    ...(Object.fromEntries(LIVE_STATE_FIELDS.map((field) => [field, 0])) as unknown as LiveStateFeatures),
    perPlayer: [],
    perTeam: [],
    patch: "16.23",
    gameCreation: 1,
    observedLobbyRank: emptyObservedLobbyRank(),
    samplingRegime: "apex_full_ladder",
    gameDurationMinutes: 30,
    frameTimestampMs: overrides.minute * 60_000,
    ...overrides,
  };
}

function extractedCheckpoint(
  overrides: Partial<ExtractedDecisionCheckpointRecord> & {
    matchId: string;
    split: DatasetSplit;
    treatmentArm: TreatmentArm;
    teamId?: number;
  },
): ExtractedDecisionCheckpointRecord {
  return {
    forkId: YUNARA_FORK.forkId,
    championId: YUNARA_FORK.championId,
    itemA: YUNARA_FORK.defaultCoreItemId,
    itemB: YUNARA_FORK.candidateItemId,
    defaultCoreItemId: YUNARA_FORK.defaultCoreItemId,
    role: YUNARA_FORK.role,
    puuid: "puuid-4",
    participantId: 4,
    patch: "16.23",
    gameCreation: 1,
    timestampMs: 15 * 60_000 + 20_000,
    goldAnchorTimestampMs: 14 * 60_000,
    eligible: true,
    exclusionReasons: [],
    ambiguityReasons: [],
    win: 1,
    nextMatchWin: 1,
    preDecisionCovariates: {
      currentGold: 999,
      remainingCostA: 400,
      remainingCostB: 500,
      remainingCostDiff: 100,
      bothAffordable: 1,
    },
    laggedStateTimestampMs: 15 * 60_000,
    observedLobbyRank: { ...emptyObservedLobbyRank(), lobbyRankCoverage: 10 },
    ...overrides,
  };
}

function extractedManifest(
  frames: ExtractedMinuteFrameRecord[],
  checkpoints: ExtractedDecisionCheckpointRecord[],
): DatasetManifest {
  return {
    schemaVersion: DATASET_SCHEMA_VERSION,
    extractorVersion: "test-extractor",
    patch: "16.23",
    createdAt: "2026-12-05T00:00:00.000Z",
    matchCountsBySplit: {
      train: checkpoints.filter((row) => row.split === "train").length,
      calibrate: checkpoints.filter((row) => row.split === "calibrate").length,
      test: checkpoints.filter((row) => row.split === "test").length,
      out_of_patch: checkpoints.filter((row) => row.split === "out_of_patch").length,
    },
    frameCount: frames.length,
    checkpointCount: checkpoints.length,
    matchContextCount: new Set(frames.map((frame) => frame.matchId)).size,
    skippedArchives: {},
    sampling: { labelsDir: null, excludedRegimes: [], regimes: {}, tiers: {} },
    truncationInvariancePassed: true,
    truncationFailures: [],
    minuteFrameTruncation: { checkedMatches: 1, checkedFrames: 3, failures: 0 },
    rankPolls: null,
    files: { minuteFramesSha256: "aa", decisionCheckpointsSha256: "bb", matchContextSha256: "cc" },
  };
}

function stubStateModel(): StateModelArtifact {
  const n = MINUTE_STATE_FEATURE_NAMES.length;
  return {
    schemaVersion: STATE_MODEL_ARTIFACT_VERSION,
    modelFamily: "regularized-logistic-v1",
    modelConfigHash: "stub-model",
    datasetSchemaVersion: DATASET_SCHEMA_VERSION,
    trainedPatch: "16.23",
    featureNames: [...MINUTE_STATE_FEATURE_NAMES],
    standardization: { means: Array(n).fill(0), stds: Array(n).fill(1) },
    weights: Array(n).fill(0),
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
