import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import {
  GAME_STATE_PRODUCTS_VERSION,
  parseGameStateIndex,
  parseGameStateProducts,
  type GameStateProducts,
} from "../../../src/domains/game-state/artifacts.ts";
import { ChampionScalingPanel } from "../../../src/views/scaling/ChampionScalingPanel.tsx";
import { GoldValuePanel } from "../../../src/views/scaling/GoldValuePanel.tsx";
import { ModelCardPanel } from "../../../src/views/scaling/ModelCardPanel.tsx";
import { ObjectiveValuePanel } from "../../../src/views/scaling/ObjectiveValuePanel.tsx";

const DATASET = "euw1-16.23";

describe("game-state products boundary", () => {
  test("accepts the published shape and rejects files from another dataset", () => {
    const files = fixtureFiles();
    const products = parseGameStateProducts(DATASET, files);
    expect(products.champions.entries[0]?.championName).toBe("Kayle");
    expect(() => parseGameStateProducts(DATASET, { ...files, gold: { ...files.gold, datasetId: "na1-16.23" } }))
      .toThrow("gold-value.json belongs to na1-16.23");
    expect(() => parseGameStateProducts(DATASET, { ...files, objectives: { ...files.objectives, evidence: "causal" } })).toThrow();
    expect(parseGameStateIndex({ schemaVersion: GAME_STATE_PRODUCTS_VERSION, datasets: [pick(meta())] }).datasets).toHaveLength(1);
  });
});

describe("game-state panels", () => {
  const products = parseGameStateProducts(DATASET, fixtureFiles()) as GameStateProducts;

  test("model card compares the selected model with the gold-only baseline on held-out matches", () => {
    const html = renderToStaticMarkup(createElement(ModelCardPanel, { modelCard: products.modelCard }));
    expect(html).toContain("Win-probability model");
    expect(html).toContain("Held-out test");
    expect(html).toContain("Gradient-boosted trees");
    expect(html).toContain("Gold difference only");
    expect(html).toContain("0.031 lower");
    expect(html).toContain("Lobby rank is missing and not a model input");
    expect(html).toContain("rank polls began on Dec 5, 2026");
    expect(html).toContain("Calibration error by minute");
    expect(html).toContain("Calibration by side");
    expect(html).toContain("47.0% at 10 min");
    expect(html).toContain("every minute frame counts");
    expect(html).toContain("Calibration in long games");
    expect(html).toContain("0.86");
    expect(html).toContain("stays at its minute-36 value");
    expect(html).toContain("Past minute 36 the side term");
    expect(html).toContain("150 game-state features at each minute, including who is dead and which buffs are active");
    expect(html).toContain("rebuilt from their public descriptions");
    expect(html).toContain("against this model&#x27;s <span class=\"tabular-nums\">0.4800</span>");
    expect(html).toContain("previous model <span class=\"tabular-nums\">0.4835</span>");
    expect(html).toContain("0.0035</span> higher (95% interval <span class=\"tabular-nums\">0.0029 to 0.0040</span>)");
    expect(html).toContain("but lower in 1 of 11 4-minute periods");
    expect(html).toContain("above 1 means they are not sure enough");
  });

  test("champion scaling shows the most-played champion with players, shape interval and survival context", () => {
    const html = renderToStaticMarkup(createElement(ChampionScalingPanel, { scaling: products.champions }));
    expect(html).toContain("Observed association");
    expect(html).toContain("<h3>Kayle <span class=\"text-muted\">Top</span></h3>");
    expect(html).toContain("Share of games still running");
    expect(html).toContain("Low sample");
    expect(html).toContain("+3.0 pp");
    expect(html).not.toContain("+6.0 pp"); // only the shrunk shape is shown
    expect(html).toContain("+0.4 to +5.6 pp");
    expect(html).toContain("Rises more than a non-scaling champion:");
    expect(html).toContain('data-clear="up"');
    expect(html).toContain("0.040");
    expect(html).toContain("−0.6 pp");
    expect(html).toContain("Known late-game champions can read flat here.");
    expect(html).toContain("(3 champion–role pairs)");
    expect(html).toContain("95% pointwise interval");
    expect(html).toContain("passed");
    expect(html).toContain("Champion stat totals");
  });

  test("champion scaling names no direction when the interval includes the reference, and none for few players", () => {
    const [kayle, zed] = products.champions.entries;
    const close = { ...products.champions, entries: [{ ...kayle!, shapeShrunkLow: -0.01 }] };
    const html = renderToStaticMarkup(createElement(ChampionScalingPanel, { scaling: close }));
    expect(html).toContain("Too close to call:");
    expect(html).not.toContain("data-clear=");
    const few = renderToStaticMarkup(createElement(ChampionScalingPanel, { scaling: { ...products.champions, entries: [zed!] } }));
    expect(few).toContain("No scaling estimate:");
  });

  test("champion scaling leaves the change empty when an end minute is cut", () => {
    const html = renderToStaticMarkup(createElement(ChampionScalingPanel, { scaling: products.champions }));
    expect(html).toMatch(/Zed.*?—/s);
  });

  test("gold value renders one chart per role as an association with nothing held fixed", () => {
    const html = renderToStaticMarkup(createElement(GoldValuePanel, { gold: products.gold }));
    for (const role of ["Top", "Jungle", "Mid", "Bot", "Support"]) expect(html).toContain(`>${role}</figcaption>`);
    expect(html).toContain("Nothing else is held fixed");
    expect(html).not.toContain("worth</");
  });

  test("objective table labels association, shows solo takes and game-ending share, and leaves thin cells empty", () => {
    const html = renderToStaticMarkup(createElement(ObjectiveValuePanel, { objectives: products.objectives }));
    expect(html).toContain("Association, not the causal effect");
    expect(html).toContain("Baron Nashor");
    expect(html).toContain("+12.0 pp");
    expect(html).toContain("Solo takes");
    expect(html).toContain("before 62%");
    expect(html).toContain("Realized");
    expect(html).toContain("+15.0 pp");
    expect(html).toContain("Active buffs are in V.");
    expect(html).toContain("—");
  });
});

function meta() {
  return {
    productsVersion: GAME_STATE_PRODUCTS_VERSION,
    datasetId: DATASET,
    platform: "EUW1",
    population: "Master+ ladder-seeded SoloQ",
    patch: "16.23",
    createdAt: "2026-12-08T12:00:00Z",
    matches: 1000,
    frames: 25000,
    evidence: "observed-association",
  };
}

function pick(value: ReturnType<typeof meta>) {
  const { datasetId, platform, population, patch, createdAt, matches } = value;
  return { datasetId, platform, population, patch, createdAt, matches };
}

function metrics(logLoss: number) {
  return { logLoss, brier: logLoss / 3, ece: 0.01, n: 5000 };
}

function sideGap(predicted: number, observed: number) {
  return { meanPredicted: predicted, observed, gapLow: -0.01, gapHigh: 0.01, ece: 0.01, frames: 5000 };
}

function candidate(logLoss: number) {
  const bins = Array.from({ length: 10 }, (_, bin) => ({
    bin,
    lower: bin / 10,
    upper: (bin + 1) / 10,
    meanPredicted: bin / 10 + 0.05,
    observed: bin / 10 + 0.04,
    observedLow: bin / 10 + 0.02,
    observedHigh: bin / 10 + 0.06,
    frames: 400,
    matches: 120,
  }));
  return {
    fitSeconds: 10,
    earlyStop: metrics(logLoss),
    calibrate: metrics(logLoss),
    test: {
      overall: metrics(logLoss),
      byMinute: ["0-10", "10-15", "15-20", "20-25", "25+"].map((bucket) => ({ bucket, ...metrics(logLoss) })),
      byGoldDiff: ["behind-hard", "behind", "ahead", "ahead-hard"].map((bucket) => ({ bucket, ...metrics(logLoss) })),
    },
    reliability: bins,
    reliabilityByMinute: [{ bucket: "0-10", bins }],
    sides: [
      { side: "blue", ...sideGap(0.49, 0.48), byMinute: [{ bucket: "0-10", ...sideGap(0.49, 0.48) }] },
      { side: "red", ...sideGap(0.51, 0.52), byMinute: [{ bucket: "0-10", ...sideGap(0.51, 0.52) }] },
    ],
    evenState: [{ minute: 10, blue: 0.47 }, { minute: 20, blue: 0.48 }],
    lateMinutes: [
      { bucket: "35-40", frames: 2000, matches: 700, plattSlope: 0.93, favouredPredicted: 0.71, favouredObserved: 0.7, ece: 0.02 },
      { bucket: "40+", frames: 500, matches: 160, plattSlope: 0.86, favouredPredicted: 0.7, favouredObserved: 0.68, ece: 0.03 },
    ],
    maxAntisymmetryError: 1e-16,
    maxMinuteBoundaryJump: 0.02,
  };
}

function split(matches: number) {
  return { matches, frames: matches * 25, firstGameCreation: 1_790_000_000_000, lastGameCreation: 1_791_000_000_000 };
}

function entryStats() {
  return { players: 60, effectivePlayers: 40.5, topPlayerShare: 0.1, fewPlayers: false, level: 0.5, ranked: false };
}

function fixtureFiles() {
  const base = meta();
  const curve = Array.from({ length: 29 }, (_, index) => ({
    minute: index + 2,
    p: 0.46 + index * 0.004,
    low: 0.43 + index * 0.004,
    high: 0.49 + index * 0.004,
    running: Math.max(30, 240 - index * 7),
  }));
  return {
    modelCard: {
      ...base,
      card: {
        scope: {
          queue: "Ranked Solo/Duo (queue 420) on Summoner's Rift",
          firstGameCreation: 1_790_000_000_000,
          lastGameCreation: 1_791_000_000_000,
          inPatchMatches: 1000,
          seedTiers: ["CHALLENGER", "GRANDMASTER", "MASTER"],
          seedPlayers: 11000,
          masterMinLp: 493,
          excludedRemakes: 500,
          exclusionRule: "Remakes are excluded.",
          samplingNote: "Frequent players are over-represented.",
          generalization: "Does not carry over.",
        },
        splitMethod: "time-forward",
        weighting: "every minute frame counts once",
        splits: { train: split(550), earlyStop: split(100), calibrate: split(150), test: split(200) },
        outOfPatchMatches: 40,
        lobbyRank: {
          status: "missing-not-used",
          matchesWithAnyObservedRank: 12,
          inPatchMatches: 1000,
          pollsFrom: "2026-12-05T14:22:31.405Z",
          pollsTo: "2026-12-08T10:17:18.666Z",
          note: "polls began late",
        },
        selected: "lightgbm",
        featureCount: 150,
        selectionRule: "lowest early-stop-split log loss among non-baseline candidates; test split only scored",
        sideTerm: "Past minute 36 the side term keeps that minute's value.",
        calibratorClamp: { sideMinuteMax: 36, slopeMinuteMax: 42, sideSupportMatches: 400, slopeSupportMatches: 50 },
        candidates: { lightgbm: candidate(0.48), logistic: candidate(0.49), "gold-baseline": candidate(0.511) },
        baselineComparison: {
          baseline: "gold-baseline",
          model: "lightgbm",
          logLossReduction: 0.031,
          logLossReductionLow: 0.028,
          logLossReductionHigh: 0.034,
          relativeReduction: 0.06,
        },
        benchmark: {
          selectedLogLoss: 0.48,
          frames: 5000,
          matches: 200,
          interval: "paired match-clustered bootstrap, 95%",
          versus: [
            { model: "lightgbm-round2", label: "previous model", logLoss: 0.4835, difference: -0.0035, low: -0.004, high: -0.0029, bucketsBetter: 9, bucketsWorse: 0, buckets: 11 },
            { model: "gold-table-calibrated", label: "gold and XP win-rate table", logLoss: 0.49, difference: -0.01, low: -0.012, high: -0.009, bucketsBetter: 10, bucketsWorse: 1, buckets: 11 },
          ],
        },
      },
      crossFit: { family: "lightgbm", folds: 5, overall: metrics(0.485), byMinute: [] },
    },
    champions: {
      ...base,
      method: {
        estimand: "even-state win probability",
        evenState: "Champion stat totals are left out.",
        model: "logistic offset",
        interval: "player-clustered bootstrap",
        ranking: "shrunk",
        shrinkage: "prior centred on the no-scaling reference.",
        shrinkagePriorSd: 0.024,
        multipleComparisons: "BH over ranked entries against the no-scaling reference.",
        colliderNote: "Known late-game champions can read flat here.",
        horizonNote: "Late games are shorter.",
        horizonNullSlope: -0.3,
        minimumMatches: 100,
        lowSampleBelow: 300,
        minimumEffectivePlayers: 20,
        minimumRunning: 30,
        shapeFrom: 15,
        shapeTo: 30,
        survivorshipNote: "Later minutes only include games that lasted that long.",
        offsetModel: { dropped: ["attackDamageDiff"], logLoss: 0.5, ece: 0.01 },
        flatCurveGate: { rule: "rule", passed: true, cells: [{ matches: 150, winRate: 0.35, trials: 400, meanShape: 0.001, meanShapeSe: 0.001, coverage: 0.95 }] },
      },
      overallRunning: curve.map((point) => ({ minute: point.minute, share: point.running / 260 })),
      suppressed: 3,
      entries: [
        { ...entryStats(), championId: 10, championName: "Kayle", role: "TOP", matches: 240, winRate: 0.52, lowSample: true, shape: 0.06, shapeLow: 0.02, shapeHigh: 0.1, shapeReference: -0.006, shapeShrunk: 0.03, shapeShrunkLow: 0.004, shapeShrunkHigh: 0.056, qValue: 0.04, fdrSignificant: true, curve },
        { ...entryStats(), championId: 238, championName: "Zed", role: "MIDDLE", matches: 180, winRate: 0.49, lowSample: true, fewPlayers: true, shape: null, shapeLow: null, shapeHigh: null, shapeReference: 0.003, shapeShrunk: null, shapeShrunkLow: null, shapeShrunkHigh: null, qValue: null, fdrSignificant: false, curve },
      ],
    },
    gold: {
      ...base,
      method: {
        estimand: "per 1000 gold lead",
        model: "logistic per role",
        interval: "cluster-robust",
        support: "starts where 5% of frames have a 1,000 gold lead",
        fitSplits: ["train", "calibrate"],
        testMatches: 200,
      },
      series: ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"].map((role) => ({
        role,
        resource: "gold",
        startMinute: 6,
        testLogLoss: 0.6,
        points: curve.filter((point) => point.minute >= 6).map((point) => ({ minute: point.minute, deltaWinProbability: 0.03, low: 0.02, high: 0.04, leadShare: 0.2 })),
      })),
    },
    objectives: {
      ...base,
      method: {
        estimand: "delta V",
        caveat: "Association, not the causal effect of choosing the objective",
        realizedExcess: "Realized: win rate minus V before.",
        buffNote: "V knows which buffs are running at each minute frame.",
        interval: "bootstrap",
        grouping: "one take per window",
        solo: "solo takes share their window with nothing else",
        traded: "traded takes share it with the same kind by the other team",
        minimumMatches: 20,
      },
      minuteBuckets: ["0-10", "10-15"],
      rows: [{
        kind: "baron",
        all: {
          n: 300, matches: 280, meanDelta: 0.12, low: 0.1, high: 0.14, realizedExcess: 0.15, realizedExcessLow: 0.13, realizedExcessHigh: 0.17, meanBefore: 0.62, contestedShare: 0.3, tradedShare: 0.01, gameEndedShare: 0.05,
          solo: { n: 120, matches: 118, meanDelta: 0.08, low: 0.06, high: 0.1 },
        },
        byMinute: [{ bucket: "0-10", stats: null }, { bucket: "10-15", stats: null }],
      }],
    },
  };
}
