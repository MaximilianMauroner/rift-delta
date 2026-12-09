import { describe, expect, test } from "vitest";
import {
  assignGroupedFolds,
  estimatePairwiseAto,
  runCostDelayNullTest,
  runLabelPermutationTest,
  runPlantedEffectReplay,
  type AtoRecord,
} from "../../tools/analytics/causal-ato.ts";
import {
  applySmoothMinuteCalibrator,
  evaluateCalibrationSlices,
  extractMinuteStateFrames,
  fitSmoothMinuteCalibrator,
  mirrorSrCoordinate,
  predictAntisymmetric,
  SR_LANDMARKS,
  SUMMONERS_RIFT_MAP_MAX,
  swapTeamPerspective,
  type CalibrationRow,
  type MatchV5,
  type MinuteStateFrame,
  type TimelineV5,
} from "../../tools/analytics/state-features.ts";

const ROLES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"] as const;

describe("anti-diagonal map symmetry", () => {
  test("swaps nexuses and keeps Dragon and Baron on their own sides", () => {
    const c = SUMMONERS_RIFT_MAP_MAX;
    const blue = mirrorSrCoordinate(SR_LANDMARKS.blueNexus.x, SR_LANDMARKS.blueNexus.y);
    const red = mirrorSrCoordinate(SR_LANDMARKS.redNexus.x, SR_LANDMARKS.redNexus.y);
    const dragon = mirrorSrCoordinate(SR_LANDMARKS.dragonPit.x, SR_LANDMARKS.dragonPit.y);
    const baron = mirrorSrCoordinate(SR_LANDMARKS.baronPit.x, SR_LANDMARKS.baronPit.y);

    expect(distance(blue, SR_LANDMARKS.redNexus)).toBeLessThan(200);
    expect(distance(red, SR_LANDMARKS.blueNexus)).toBeLessThan(200);
    expect(distance(dragon, SR_LANDMARKS.dragonPit)).toBeLessThan(1500);
    expect(distance(dragon, SR_LANDMARKS.baronPit)).toBeGreaterThan(4000);
    expect(distance(baron, SR_LANDMARKS.baronPit)).toBeLessThan(1500);
    expect(distance(baron, SR_LANDMARKS.dragonPit)).toBeGreaterThan(4000);

    const naiveDragon = {
      x: c - SR_LANDMARKS.dragonPit.x,
      y: c - SR_LANDMARKS.dragonPit.y,
    };
    expect(distance(naiveDragon, SR_LANDMARKS.baronPit)).toBeLessThan(100);
    expect(distance(naiveDragon, SR_LANDMARKS.dragonPit)).toBeGreaterThan(4000);
  });
});

describe("minute state extraction", () => {
  test("retains jittered minute snapshots, deduplicates, and drops the terminal snapshot", () => {
    const timestamps = [0, 60_016, 120_032, 121_000, 180_048, 210_000, 240_064, 241_000];
    const timeline = timelineFor(timestamps);
    const frames = extractMinuteStateFrames(rankedMatch(), timeline);
    expect(frames.map((frame) => frame.minute)).toEqual([2, 3, 4]);
    expect(frames[0]!.roles.TOP.kills).toBe(1);

    const terminalOnMinute = timelineFor([0, 60_016, 120_032, 180_048]);
    expect(extractMinuteStateFrames(rankedMatch(), terminalOnMinute).map((frame) => frame.minute))
      .toEqual([2]);
    const earlyTicks = timelineFor([0, 59_990, 119_980, 179_970, 200_000]);
    expect(extractMinuteStateFrames(rankedMatch(), earlyTicks).map((frame) => frame.minute))
      .toEqual([2, 3]);
  });

  test("drops the terminal frame, remakes, and off-queue matches", () => {
    const match = rankedMatch();
    const timeline = timelineFor([0, 60_000, 120_000, 180_000, 195_000], {
      1: { totalGold: 2000, currentGold: 400, level: 6, xp: 2000, championStats: { attackDamage: 80 } },
    });
    const frames = extractMinuteStateFrames(match, timeline);
    expect(frames.map((frame) => frame.minute)).toEqual([2, 3]);
    expect(frames.every((frame) => !("inverseMatchLengthWeight" in frame))).toBe(true);

    expect(extractMinuteStateFrames({ ...match, info: { ...match.info, queueId: 440 } }, timeline)).toEqual([]);
    expect(extractMinuteStateFrames({ ...match, info: { ...match.info, mapId: 12 } }, timeline)).toEqual([]);
    expect(
      extractMinuteStateFrames(
        { ...match, info: { ...match.info, gameEndedInEarlySurrender: true } },
        timeline,
      ),
    ).toEqual([]);
  });

  test("extracts championStats, spent gold, and role diffs from Timeline-V5 frames", () => {
    const match = rankedMatch();
    const timeline = timelineFor([0, 60_000, 120_000, 180_000, 181_000], {
      1: {
        totalGold: 3000,
        currentGold: 500,
        level: 11,
        xp: 8000,
        minionsKilled: 80,
        championStats: { attackDamage: 120, abilityPower: 10, armor: 70, magicResist: 40, healthMax: 1800, abilityHaste: 20 },
        position: { x: SR_LANDMARKS.dragonPit.x, y: SR_LANDMARKS.dragonPit.y },
      },
      6: {
        totalGold: 2000,
        currentGold: 800,
        level: 9,
        xp: 5000,
        minionsKilled: 50,
        championStats: { attackDamage: 90, abilityPower: 0, armor: 50, magicResist: 30, healthMax: 1500, abilityHaste: 0 },
        position: { x: SR_LANDMARKS.baronPit.x, y: SR_LANDMARKS.baronPit.y },
      },
    });
    const [frame] = extractMinuteStateFrames(match, timeline);
    expect(frame).toBeDefined();
    expect(frame!.roles.TOP.totalGold).toBe(1000);
    expect(frame!.roles.TOP.itemizedGold).toBe(1300);
    expect(frame!.roles.TOP.currentGold).toBe(-300);
    expect(frame!.roles.TOP.xp).toBe(3000);
    expect(frame!.roles.TOP.level).toBe(2);
    expect(frame!.roles.TOP.cs).toBe(30);
    expect(frame!.roles.TOP.ultSpike11).toBe(1);
    expect(frame!.attackDamageDiff).toBe(30);
    expect(frame!.abilityHasteDiff).toBe(20);
    expect(frame!.maxHealthDiff).toBe(300);
    expect(frame!.dragonPitBlueCount).toBeGreaterThan(0);
    expect(frame!.baronPitRedCount).toBeGreaterThan(0);
  });
});

describe("antisymmetric prediction", () => {
  test("p(S) + p(swap(S)) equals 1 even for a biased side-dependent predictor", () => {
    const match = rankedMatch();
    const timeline = timelineFor([0, 60_000, 120_000, 150_000], { 1: { position: { x: 1001, y: 803 } } });
    const [frame] = extractMinuteStateFrames(match, timeline);
    expect(frame).toBeDefined();
    const biased = (row: MinuteStateFrame) => (row.side === 1 ? 0.91 : 0.17);
    const p = predictAntisymmetric(biased, frame!);
    const pSwap = predictAntisymmetric(biased, swapTeamPerspective(frame!));
    expect(Math.abs(p + pSwap - 1)).toBeLessThan(1e-12);
    expect(swapTeamPerspective(swapTeamPerspective(frame!))).toEqual(frame);
    expect(swapTeamPerspective(frame!).y).toBe(1 - frame!.y);
  });

  test("a calibrator side intercept moves an even state off 50% and keeps blue + red = 1", () => {
    const calibrator = { degree: 0, intercept: [-0.08], slope: [1.1], minuteShift: 15, minuteScale: 10, minuteMin: 2, minuteMax: 35, sideMinuteMax: 35 };
    const blueEven = applySmoothMinuteCalibrator(calibrator, 0.5, 12, 1);
    const redEven = applySmoothMinuteCalibrator(calibrator, 0.5, 12, 0);
    expect(blueEven).toBeLessThan(0.49);
    expect(blueEven + redEven).toBeCloseTo(1, 12);
    expect(applySmoothMinuteCalibrator(calibrator, 0.7, 12, 1) + applySmoothMinuteCalibrator(calibrator, 0.3, 12, 0)).toBeCloseTo(1, 12);
  });
});

describe("smooth minute calibrator", () => {
  test("is smooth across minute 14/15/16/20 and improves held-out calibration", () => {
    const training = calibrationRows(2400, 41);
    const heldOut = calibrationRows(2400, 71);
    const before = evaluateCalibrationSlices(heldOut);
    const calibrator = fitSmoothMinuteCalibrator(training, { degree: 3, lambda: 0.5 });
    const calibrated = heldOut.map((row) => ({
      ...row,
      p: applySmoothMinuteCalibrator(calibrator, row.p, row.minute),
    }));
    const after = evaluateCalibrationSlices(calibrated);
    expect(after.overall.logLoss).toBeLessThan(before.overall.logLoss);
    expect(after.overall.ece).toBeLessThan(before.overall.ece);

    const raw = 0.62;
    const p14 = applySmoothMinuteCalibrator(calibrator, raw, 14);
    const p15 = applySmoothMinuteCalibrator(calibrator, raw, 15);
    const p16 = applySmoothMinuteCalibrator(calibrator, raw, 16);
    const p20 = applySmoothMinuteCalibrator(calibrator, raw, 20);
    expect(Math.abs(p15 - p14)).toBeLessThan(0.05);
    expect(Math.abs(p16 - p15)).toBeLessThan(0.05);
    expect(Math.abs((p16 - p15) - (p15 - p14))).toBeLessThan(0.03);
    expect(Math.abs(p20 - p16)).toBeLessThan(0.12);
    expect(new Set([p14, p15, p16, p20]).size).toBeGreaterThan(1);
  });

  test("fits weighted outcomes and ignores zero-weight rows", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      y: i < 10 ? 1 : 0,
      p: 0.5,
      minute: 15,
      weight: i < 10 ? 10 : 1,
    }));
    const calibrator = fitSmoothMinuteCalibrator(rows, { degree: 0 });
    expect(applySmoothMinuteCalibrator(calibrator, 0.5, 15)).toBeCloseTo(100 / 190, 6);
    const withIgnoredRows = fitSmoothMinuteCalibrator([
      ...rows,
      ...Array.from({ length: 100 }, () => ({ y: 1, p: 0.5, minute: 15, weight: 0 })),
    ], { degree: 0 });
    expect(applySmoothMinuteCalibrator(withIgnoredRows, 0.5, 15)).toBeCloseTo(100 / 190, 6);

    const heldOut = Array.from({ length: 190 }, (_, i) => ({ y: i < 100 ? 1 : 0, p: 0.1, minute: 15 }));
    const before = evaluateCalibrationSlices(heldOut);
    const after = evaluateCalibrationSlices(heldOut.map((row) => ({
      ...row,
      p: applySmoothMinuteCalibrator(calibrator, row.p, row.minute),
    })));
    expect(after.overall.logLoss).toBeLessThan(before.overall.logLoss);
    expect(after.overall.ece).toBeLessThan(before.overall.ece);
  });

  test("holds the linear side term at the last well-supported minute and keeps it off a thin tail", () => {
    // 980 frames on minutes 2-30 (about 34 per minute), 20 frames on 31-44 where blue wins 90%.
    const rows = Array.from({ length: 1000 }, (_, i) => {
      const minute = i < 980 ? 2 + (i % 29) : 31 + (i % 14);
      return { y: minute > 38 ? (i % 10 < 9 ? 1 : 0) : (i % 25 < 12 ? 1 : 0), p: 0.5, minute };
    });
    const calibrator = fitSmoothMinuteCalibrator(rows, { degree: 3 });
    expect(calibrator.minuteMin).toBe(2);
    expect(calibrator.sideMinuteMax).toBe(30);
    expect(calibrator.intercept.slice(2)).toEqual([0, 0]);
    const edge = applySmoothMinuteCalibrator(calibrator, 0.5, calibrator.sideMinuteMax);
    expect(applySmoothMinuteCalibrator(calibrator, 0.5, 50)).toBeCloseTo(edge, 12);
    expect(edge).toBeLessThan(0.6); // the 90% tail past minute 38 does not leak into the edge
  });

  test("lets the slope keep falling past the side-term clamp", () => {
    const calibrator = {
      degree: 1, intercept: [0, 0], slope: [1, -0.2], minuteShift: 15, minuteScale: 10,
      minuteMin: 2, minuteMax: 40, sideMinuteMax: 30,
    };
    const at = (minute: number) => applySmoothMinuteCalibrator(calibrator, 0.8, minute);
    expect(at(35)).toBeLessThan(at(30));
    expect(at(40)).toBeLessThan(at(35));
    expect(at(50)).toBeCloseTo(at(40), 12);
  });

  test("adds the slope bend after its knot, like state_frames.apply_calibrator", () => {
    const calibrator = {
      degree: 1, intercept: [0, 0], slope: [1, 0.1, -0.4], slopeKnots: [35], minuteShift: 15, minuteScale: 10,
      minuteMin: 2, minuteMax: 45, sideMinuteMax: 30,
    };
    const logOdds = Math.log(0.8 / 0.2);
    const at = (minute: number) => Math.log(applySmoothMinuteCalibrator(calibrator, 0.8, minute) / (1 - applySmoothMinuteCalibrator(calibrator, 0.8, minute)));
    expect(at(30)).toBeCloseTo((1 + 0.1 * 1.5) * logOdds, 12);
    expect(at(40)).toBeCloseTo((1 + 0.1 * 2.5 - 0.4 * 0.5) * logOdds, 12);
    expect(at(60)).toBeCloseTo((1 + 0.1 * 3 - 0.4 * 1) * logOdds, 12);
    expect(fitSmoothMinuteCalibrator(calibrationRows(400, 3)).slopeKnots).toEqual([]);
    expect(fitSmoothMinuteCalibrator(calibrationRows(400, 3), { slopeKnots: [35] }).slopeKnots).toEqual([35]);
  });

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid calibration weight %s", (weight) => {
    expect(() => fitSmoothMinuteCalibrator([{ y: 1, p: 0.5, minute: 15, weight }]))
      .toThrow("Calibration weights must be finite and non-negative");
  });
});

describe("puuid-grouped folds", () => {
  test("never places the same PUUID in train and validation", () => {
    const records = Array.from({ length: 40 }, (_, index) => ({
      puuid: `p${index % 10}`,
      matchId: `m${index}`,
    }));
    const folds = assignGroupedFolds(records, 5, 13);
    expect(new Set(folds).size).toBe(5);
    const foldByPuuid = new Map<string, number>();
    records.forEach((record, index) => {
      const fold = folds[index]!;
      const previous = foldByPuuid.get(record.puuid);
      if (previous === undefined) foldByPuuid.set(record.puuid, fold);
      else expect(previous).toBe(fold);
    });
    for (let fold = 0; fold < 5; fold++) {
      const train = new Set(
        records.filter((_, index) => folds[index] !== fold).map((record) => record.puuid),
      );
      const validation = new Set(
        records.filter((_, index) => folds[index] === fold).map((record) => record.puuid),
      );
      for (const puuid of validation) expect(train.has(puuid)).toBe(false);
    }
  });
});

describe("pairwise ATO", () => {
  test("recovers a constant effect with logistic assignment and a nonlinear baseline", () => {
    const rng = seededRng(42);
    const records: AtoRecord[] = Array.from({ length: 20_000 }, (_, i) => {
      const x = 4 * rng() - 2;
      const treatment = (rng() < 1 / (1 + Math.exp(0.6 - 1.4 * x)) ? 1 : 0) as 0 | 1;
      return {
        matchId: `m${i}`,
        puuid: `p${i}`,
        treatment,
        outcome: 0.2 + 0.14 * x ** 2 + 0.04 * treatment + 0.04 * (rng() - 0.5),
        covariates: [x],
      };
    });
    const result = estimatePairwiseAto(records, { seed: 8, outcomeModel: "ridge" });
    expect(result.uncertaintyAvailable).toBe(true);
    expect(result.estimate).toBeCloseTo(0.04, 2);
    expect(result.ci95[0]).toBeLessThanOrEqual(0.04);
    expect(result.ci95[1]).toBeGreaterThanOrEqual(0.04);
  });

  test.each([[0.5, 0.5], [0.6, 0.4]])("matches the analytical intercept-only SE for p1=%s and p0=%s", (p1, p0) => {
    const records = balancedBinaryRecords(4000, p1, p0);
    const result = estimatePairwiseAto(records, { seed: 8 });
    const exactSe = Math.sqrt(p1 * (1 - p1) / 2000 + p0 * (1 - p0) / 2000);
    expect(result.estimate).toBeCloseTo(p1 - p0, 10);
    expect(result.standardError).toBeCloseTo(exactSe, 5);
    expect(result.standardError).toBeCloseTo(exactSe * Math.sqrt(4000 / 3999), 10);
  });

  test("keeps balanced inference available when propensity temperature has no effect", () => {
    const result = estimatePairwiseAto(balancedBinaryRecords(4000, 0.5, 0.5), {
      seed: 8, calibratePropensity: true,
    });
    expect(result.uncertaintyAvailable).toBe(true);
    expect(result.standardError).toBeCloseTo(Math.sqrt(0.25 / 2000 + 0.25 / 2000), 5);
  });

  test("includes estimated overlap-weight uncertainty when effects vary by covariate", () => {
    const players = Array.from({ length: 8000 }, (_, i) => ({ puuid: `p${i}` }));
    const folds = assignGroupedFolds(players, 5, 8);
    const counts = new Array(5).fill(0);
    const records: AtoRecord[] = players.map((player, i) => {
      const position = counts[folds[i]!]++;
      const x = position < 800 ? 0 : 1;
      const withinX = position % 800;
      const nTreated = x ? 640 : 160;
      const treatment = (withinX < nTreated ? 1 : 0) as 0 | 1;
      const withinArm = treatment ? withinX : withinX - nTreated;
      const probability = treatment ? (x ? 0.8 : 0.4) : 0.2;
      return {
        ...player, matchId: `m${i}`, treatment,
        outcome: withinArm % 10 < probability * 10 ? 1 : 0,
        covariates: [x],
      };
    });
    const result = estimatePairwiseAto(records, { seed: 8, propensityLambda: 0, outcomeLambda: 0 });
    const meanH = 0.16;
    let influenceVariance = 0;
    for (const [e, p1, p0] of [[0.2, 0.4, 0.2], [0.8, 0.8, 0.2]] as const) {
      const h = e * (1 - e);
      const residualVariance = h ** 2 * (p1 * (1 - p1) / e + p0 * (1 - p0) / (1 - e));
      const weightVariance = (h ** 2 + h * (1 - 2 * e) ** 2) * (p1 - p0 - 0.4) ** 2;
      influenceVariance += 0.5 * (residualVariance + weightVariance) / meanH ** 2;
    }
    expect(result.estimate).toBeCloseTo(0.4, 9);
    expect(result.standardError).toBeCloseTo(Math.sqrt(influenceVariance / 7999), 9);
  });

  test("has near-nominal 95% CI coverage across independent binary samples", () => {
    let covered = 0;
    const repetitions = 80;
    for (let sample = 0; sample < repetitions; sample++) {
      const rng = seededRng(900 + sample);
      const records: AtoRecord[] = Array.from({ length: 4000 }, (_, i) => {
        const treatment = (i % 2) as 0 | 1;
        return {
          matchId: `m${i}`,
          puuid: `p${i}`,
          treatment,
          outcome: rng() < (treatment ? 0.6 : 0.4) ? 1 : 0,
          covariates: [],
        };
      });
      const result = estimatePairwiseAto(records, { seed: sample + 1 });
      expect(result.uncertaintyAvailable).toBe(true);
      if (result.ci95[0] <= 0.2 && result.ci95[1] >= 0.2) covered++;
    }
    expect(covered / repetitions).toBeGreaterThanOrEqual(0.85);
    expect(covered / repetitions).toBeLessThanOrEqual(1);
  }, 60_000);

  test("does not report uncertainty from a single match cluster", () => {
    const records = syntheticRecords(100, 4, false).map((record, i) => ({
      ...record, matchId: "one-match", puuid: `p${i}`,
    }));
    const result = estimatePairwiseAto(records);
    expect(Number.isFinite(result.estimate)).toBe(true);
    expect(result.uncertaintyAvailable).toBe(false);
    expect(Number.isNaN(result.standardError)).toBe(true);
    expect(result.ci95.every(Number.isNaN)).toBe(true);
  });

  test("rejects undersized, single-class, and dominant-PUUID training folds", () => {
    const records = syntheticRecords(100, 4, false);
    const unsupported = [
      records.slice(0, 8),
      records.map((row, i) => ({ ...row, puuid: i < 95 ? "dominant" : `p${i}` })),
      records.map((row) => ({ ...row, puuid: `arm-${row.treatment}` })),
      records.map((row) => ({ ...row, puuid: "single-player" })),
    ];
    for (const rows of unsupported) {
      const result = estimatePairwiseAto(rows, { kFolds: 5 });
      expect(Number.isNaN(result.estimate)).toBe(true);
      expect(result.uncertaintyAvailable).toBe(false);
      expect(result.nEffTreated).toBe(0);
      expect(result.nEffControl).toBe(0);
    }
    expect(estimatePairwiseAto(records, { kFolds: 1 }).uncertaintyAvailable).toBe(false);
  });

  test("fails all falsification gates when data or uncertainty is unavailable", () => {
    const records = syntheticRecords(100, 4, false);
    const unsupported: AtoRecord[][] = [
      [],
      records.slice(0, 6),
      records.map((row) => ({ ...row, treatment: 0 })),
      records.map((row) => ({ ...row, matchId: "one-match" })),
      records.map((row, i) => ({ ...row, puuid: i < 95 ? "dominant" : `p${i}` })),
    ];
    for (const rows of unsupported) {
      const permutation = runLabelPermutationTest(rows, { permutations: 2 });
      expect(permutation.passed).toBe(false);
      expect(permutation.coversZero).toBe(false);
      const planted = runPlantedEffectReplay(rows, 0.04, { confounder: true });
      expect(planted.recovered).toBe(false);
      expect(planted.biasDetected).toBe(false);
      expect(planted.passed).toBe(false);
      const delayed = runCostDelayNullTest(rows, 400);
      expect(delayed.nullPassed).toBe(false);
      expect(delayed.distortionDetected).toBe(false);
      expect(delayed.passed).toBe(false);
    }
    expect(runLabelPermutationTest(records, { permutations: 0 }).passed).toBe(false);
  });

  test("recovers a planted 0.04 effect, balances overlap, and flags no-overlap", () => {
    const overlapping = syntheticRecords(1600, 21, false);
    const recovered = estimatePairwiseAto(overlapping, {
      kFolds: 5,
      seed: 8,
      outcomeModel: "ridge",
      smdThreshold: 0.1,
    });
    expect(recovered.maxAbsWeightedSmd).toBeLessThan(0.1);
    expect(recovered.balancePassed).toBe(true);
    expect(recovered.ci95[0]).toBeLessThanOrEqual(0.04);
    expect(recovered.ci95[1]).toBeGreaterThanOrEqual(0.04);
    expect(Math.abs(recovered.estimate - 0.04)).toBeLessThan(0.03);

    const planted = runPlantedEffectReplay(overlapping, 0.04, {
      kFolds: 5,
      seed: 9,
      outcomeModel: "ridge",
      confounder: true,
    });
    expect(planted.recovered).toBe(true);
    expect(planted.unconfounded.ci95[0]).toBeLessThanOrEqual(0.04);
    expect(planted.unconfounded.ci95[1]).toBeGreaterThanOrEqual(0.04);
    expect(planted.unconfounded.maxAbsWeightedSmd).toBeLessThan(0.1);

    const separated = syntheticRecords(400, 3, true);
    const failed = estimatePairwiseAto(separated, { kFolds: 4, seed: 4, outcomeModel: "ridge" });
    expect(failed.balancePassed).toBe(false);
    expect(failed.maxAbsWeightedSmd).toBeGreaterThan(0.1);
  });

  test("passes label-permutation 0-centering and the cost-delay null", () => {
    const records = syntheticRecords(900, 15, false);
    const permutation = runLabelPermutationTest(records, {
      permutations: 24,
      kFolds: 4,
      seed: 19,
      outcomeModel: "ridge",
    });
    expect(Math.abs(permutation.meanEstimate)).toBeLessThan(0.03);
    expect(permutation.coversZero).toBe(true);
    expect(permutation.passed).toBe(true);

    const delayed = records.map((record, index) => ({
      ...record,
      gold: 800 + (index % 7) * 50,
      futureGold: 800 + (index % 7) * 50 + 500 * record.outcome,
    }));
    const costDelay = runCostDelayNullTest(delayed, 400, {
      kFolds: 4,
      seed: 21,
      outcomeModel: "ridge",
    });
    expect(costDelay.nullPassed).toBe(true);
    expect(costDelay.distortionDetected).toBe(true);
    expect(costDelay.passed).toBe(true);
    expect(costDelay.preDecision.ci95[0]).toBeLessThanOrEqual(0);
    expect(costDelay.preDecision.ci95[1]).toBeGreaterThanOrEqual(0);
  });
});

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function rankedMatch(): MatchV5 {
  return {
    metadata: { matchId: "EUW1_1" },
    info: {
      queueId: 420,
      mapId: 11,
      gameDuration: 1800,
      gameEndedInEarlySurrender: false,
      participants: [
        ...ROLES.map((role, index) => participant(index + 1, 100, role, true)),
        ...ROLES.map((role, index) => participant(index + 6, 200, role, false)),
      ],
      teams: [
        { teamId: 100, win: true, earlySurrender: false },
        { teamId: 200, win: false, earlySurrender: false },
      ],
    },
  };
}

function participant(id: number, teamId: number, role: string, win: boolean) {
  return {
    participantId: id,
    puuid: `puuid-${id}`,
    teamId,
    teamPosition: role,
    win,
    gameEndedInEarlySurrender: false,
  };
}

function timelineFor(
  timestamps: number[],
  overrides: Record<number, Partial<FrameOverride>> = {},
): TimelineV5 {
  return {
    metadata: { matchId: "EUW1_1" },
    info: {
      frameInterval: 60_000,
      frames: timestamps.map((timestamp, index) => ({
        timestamp,
        events:
          index === 2
            ? [
                {
                  type: "CHAMPION_KILL",
                  timestamp: timestamp - 1000,
                  killerId: 1,
                  victimId: 6,
                  assistingParticipantIds: [2],
                },
                {
                  type: "ELITE_MONSTER_KILL",
                  timestamp: timestamp - 2000,
                  killerId: 2,
                  monsterType: "DRAGON",
                  monsterSubType: "FIRE_DRAGON",
                },
                {
                  type: "WARD_PLACED",
                  timestamp: timestamp - 3000,
                  creatorId: 5,
                },
              ]
            : [],
        participantFrames: Object.fromEntries(
          Array.from({ length: 10 }, (_, offset) => {
            const id = offset + 1;
            const blue = id <= 5;
            const override = overrides[id] ?? {};
            return [
              String(id),
              {
                participantId: id,
                level: override.level ?? (blue ? 7 : 6),
                xp: override.xp ?? (blue ? 3000 : 2500),
                totalGold: override.totalGold ?? (blue ? 2500 : 2200),
                currentGold: override.currentGold ?? 300,
                minionsKilled: override.minionsKilled ?? 40,
                jungleMinionsKilled: override.jungleMinionsKilled ?? 0,
                position: override.position ?? {
                  x: blue ? 800 : 14000,
                  y: blue ? 800 : 14000,
                },
                championStats: {
                  healthMax: 1400,
                  armor: 50,
                  magicResist: 32,
                  attackDamage: 70,
                  abilityPower: 20,
                  abilityHaste: 10,
                  ...override.championStats,
                },
              },
            ];
          }),
        ),
      })),
    },
  };
}

interface FrameOverride {
  level: number;
  xp: number;
  totalGold: number;
  currentGold: number;
  minionsKilled: number;
  jungleMinionsKilled: number;
  position: { x: number; y: number };
  championStats: Record<string, number>;
}

function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function calibrationRows(n: number, seed: number): CalibrationRow[] {
  const rng = seededRng(seed);
  return Array.from({ length: n }, (_, i) => {
    const minute = 10 + (i % 16);
    const pTrue = 1 / (1 + Math.exp(2 - 0.12 * minute));
    return {
      minute,
      p: 0.25 + 0.5 * pTrue,
      y: rng() < pTrue ? 1 : 0,
      goldDiff: (i % 5) * 800 - 1600,
    };
  });
}

function balancedBinaryRecords(n: number, p1: number, p0: number): AtoRecord[] {
  const players = Array.from({ length: n }, (_, i) => ({ puuid: `p${i}` }));
  const folds = assignGroupedFolds(players, 5, 8);
  const counts = new Array(5).fill(0);
  return players.map((player, i) => {
    const withinFold = counts[folds[i]!]++;
    const treatment = (withinFold % 2) as 0 | 1;
    return {
      ...player,
      matchId: `m${i}`,
      treatment,
      outcome: Math.floor(withinFold / 2) % 10 < 10 * (treatment ? p1 : p0) ? 1 : 0,
      covariates: [],
    };
  });
}

function syntheticRecords(n: number, seed: number, separated: boolean): AtoRecord[] {
  const rng = seededRng(seed);
  const gaussian = () => {
    const u = Math.max(rng(), 1e-12);
    const v = Math.max(rng(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  return Array.from({ length: n }, (_, index) => {
    const x1 = separated ? (index % 2 === 0 ? 6 + 0.1 * gaussian() : -6 + 0.1 * gaussian()) : gaussian();
    const x2 = gaussian();
    const propensity = separated ? (x1 > 0 ? 0.98 : 0.02) : 1 / (1 + Math.exp(-1.15 * x1));
    const treatment = (rng() < propensity ? 1 : 0) as 0 | 1;
    const outcome = clamp(
      0.5 + 0.13 * x1 + 0.04 * treatment + 0.03 * gaussian(),
      0.02,
      0.98,
    );
    return {
      matchId: `m${Math.floor(index / 2)}`,
      puuid: `u${index % Math.max(40, Math.floor(n / 8))}`,
      treatment,
      outcome,
      covariates: { x1, x2 },
    };
  });
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}
