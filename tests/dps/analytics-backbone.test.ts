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
  test("drops the terminal frame, remakes, and off-queue matches", () => {
    const match = rankedMatch();
    const timeline = timelineFor([0, 60_000, 120_000, 180_000, 195_000], {
      1: { totalGold: 2000, currentGold: 400, level: 6, xp: 2000, championStats: { attackDamage: 80 } },
    });
    const frames = extractMinuteStateFrames(match, timeline);
    expect(frames.map((frame) => frame.minute)).toEqual([2, 3]);
    expect(frames.every((frame) => frame.inverseMatchLengthWeight === 0.5)).toBe(true);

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
    const timeline = timelineFor([0, 60_000, 120_000, 150_000]);
    const [frame] = extractMinuteStateFrames(match, timeline);
    expect(frame).toBeDefined();
    const biased = (row: MinuteStateFrame) => (row.side === 1 ? 0.91 : 0.17);
    const p = predictAntisymmetric(biased, frame!);
    const pSwap = predictAntisymmetric(biased, swapTeamPerspective(frame!));
    expect(Math.abs(p + pSwap - 1)).toBeLessThan(1e-12);
    expect(swapTeamPerspective(swapTeamPerspective(frame!)).side).toBe(frame!.side);
    expect(swapTeamPerspective(frame!).y).toBe(1 - frame!.y);
  });
});

describe("smooth minute calibrator", () => {
  test("is smooth across minute 14/15/16/20 and reduces log-loss and ECE", () => {
    const rows: CalibrationRow[] = [];
    for (let i = 0; i < 800; i++) {
      const minute = 10 + (i % 16);
      const logitTrue = -0.8 + 0.06 * minute;
      const pTrue = 1 / (1 + Math.exp(-logitTrue));
      const y = ((i * 17) % 10) / 10 < pTrue ? 1 : 0;
      const p = Math.min(0.95, Math.max(0.05, 0.25 + 0.5 * pTrue));
      rows.push({ y, p, minute, goldDiff: (i % 5) * 800 - 1600 });
    }
    const before = evaluateCalibrationSlices(rows);
    const calibrator = fitSmoothMinuteCalibrator(rows, { degree: 3, lambda: 0.5 });
    const calibrated = rows.map((row) => ({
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

function syntheticRecords(n: number, seed: number, separated: boolean): AtoRecord[] {
  let state = seed >>> 0;
  const rng = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
