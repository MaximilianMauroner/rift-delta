import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  BUILD_EVIDENCE_SCHEMA_VERSION,
  NON_CAUSAL_DISCLAIMER,
  SIMULATOR_RESIDUAL_LABEL,
  SIMULATOR_UNSUPPORTED_REASON,
  computeSurvivalScalingCurve,
  computeYunaraSimulatorSummary,
  evaluateBuildFork,
  fingerprintArtifact,
  runLaggedAdjustmentNco,
  runNextMatchNco,
  toPublishedBuildEvidenceArtifact,
  type DecisionCheckpointInput,
  type ForkSpec,
  type MinuteParityPointInput,
} from "../../tools/analytics/evaluate-builds.ts";
import { parseBuildEvidenceArtifact } from "../../src/domains/dps/evidence-contract.ts";
import {
  SMOKE_EVALUATE_OPTIONS,
  SMOKE_FORK,
  generateSyntheticBuildDataset,
  runPipelineSmoke,
} from "../../tools/analytics/run-pipeline-smoke.ts";
import { fixtureTargets } from "../../src/domains/dps/fixtures.ts";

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
    expect(artifact.methodBadge).not.toBe("overlap-weighted-ato");
    expect(artifact.methodBadge).not.toBe("patch-shock-validated");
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
    expect(artifact.methodBadge).not.toBe("overlap-weighted-ato");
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
    expect(byMinute[10]?.empiricalEndHazard).toBe(0);
    expect(byMinute[10]?.survivalContextualized).toBe(true);

    expect(byMinute[11]?.gamesReachingMinute).toBe(2);
    expect(byMinute[11]?.empiricalEndHazard).toBeCloseTo(1 / 3, 12);

    expect(byMinute[15]?.gamesReachingMinute).toBe(2);
    expect(byMinute[15]?.gamesInParityBand).toBe(2);

    expect(byMinute[16]?.gamesReachingMinute).toBe(1);
    expect(byMinute[16]?.empiricalEndHazard).toBeCloseTo(0.5, 12);

    expect(byMinute[20]?.gamesReachingMinute).toBe(1);
    expect(byMinute[20]?.gamesInParityBand).toBe(0);
    expect(byMinute[20]?.parityWinProb).toBe(0);

    expect(byMinute[21]?.gamesReachingMinute).toBe(0);
    expect(byMinute[21]?.empiricalEndHazard).toBe(1);
    expect(points).toHaveLength(6);
    expect(points.every((point) => point.survivalContextualized === true)).toBe(true);
    for (const point of points) expect(point.ci95).toHaveLength(2);
  });
});

describe("computeYunaraSimulatorSummary", () => {
  test("returns unsupported for non-Yunara champions", () => {
    const summary = computeYunaraSimulatorSummary(NON_YUNARA_FORK, {
      obsDelta: 0.04,
      targets: fixtureTargets,
      defaultBuild: { name: "IE", itemIds: [6672, 3085, 3006, 3031] },
      candidateBuild: { name: "LDR", itemIds: [6672, 3085, 3006, 3036] },
    });
    expect(summary).toEqual({ status: "unsupported", reason: SIMULATOR_UNSUPPORTED_REASON });
  });

  test("returns a shrunk unexplained-by-simulator residual for Yunara", () => {
    const summary = computeYunaraSimulatorSummary(YUNARA_FORK, {
      obsDelta: 0.08,
      shrinkage: 0.5,
      targets: fixtureTargets.slice(0, 4),
      defaultBuild: { name: "IE", itemIds: [6672, 3085, 3006, 3031] },
      candidateBuild: { name: "LDR", itemIds: [6672, 3085, 3006, 3036] },
    });
    expect(summary.status).toBe("compared");
    if (summary.status !== "compared") return;
    expect(summary.label).toBe(SIMULATOR_RESIDUAL_LABEL);
    expect(summary.label).not.toBe("tempo/utility signal");
    expect(summary.shrinkage).toBe(0.5);
    expect(summary.count).toBe(4);
    expect(summary.shrunkResidual).toBeCloseTo(0.5 * (0.08 - summary.simPredictedDelta), 12);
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
      expect(receipt.laggedAdjustmentNco).not.toBe("");
      expect(receipt.nextMatchNco).not.toBe("");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }, 120_000);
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
