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
    expect(html).toContain("Calibration error by minute");
  });

  test("champion scaling shows the most-played champion with sample size, interval and survival context", () => {
    const html = renderToStaticMarkup(createElement(ChampionScalingPanel, { scaling: products.champions }));
    expect(html).toContain("Observed association");
    expect(html).toContain("<h3>Kayle <span class=\"text-muted\">Top</span></h3>");
    expect(html).toContain("Share of games still running");
    expect(html).toContain("Low sample");
    expect(html).toContain("+6.0 pp");
    expect(html).toContain("(3 champion–role pairs)");
  });

  test("gold value renders one chart per role and states the held-fixed assumptions", () => {
    const html = renderToStaticMarkup(createElement(GoldValuePanel, { gold: products.gold }));
    for (const role of ["Top", "Jungle", "Mid", "Bot", "Support"]) expect(html).toContain(`>${role}</figcaption>`);
    expect(html).toContain("objective count held fixed");
  });

  test("objective table labels association and leaves thin cells empty", () => {
    const html = renderToStaticMarkup(createElement(ObjectiveValuePanel, { objectives: products.objectives }));
    expect(html).toContain("not the value of choosing the objective");
    expect(html).toContain("Baron Nashor");
    expect(html).toContain("+12.0 pp");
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

function candidate(logLoss: number) {
  return {
    fitSeconds: 10,
    calibrate: metrics(logLoss),
    test: {
      overall: metrics(logLoss),
      byMinute: ["0-10", "10-15", "15-20", "20-25", "25+"].map((bucket) => ({ bucket, ...metrics(logLoss) })),
      byGoldDiff: ["behind-hard", "behind", "ahead", "ahead-hard"].map((bucket) => ({ bucket, ...metrics(logLoss) })),
    },
    reliability: Array.from({ length: 10 }, (_, bin) => ({
      bin,
      lower: bin / 10,
      upper: (bin + 1) / 10,
      meanPredicted: bin / 10 + 0.05,
      observed: bin / 10 + 0.04,
      observedLow: bin / 10 + 0.02,
      observedHigh: bin / 10 + 0.06,
      frames: 400,
      matches: 120,
    })),
    maxAntisymmetryError: 1e-16,
    maxMinuteBoundaryJump: 0.02,
  };
}

function split(matches: number) {
  return { matches, frames: matches * 25, firstGameCreation: 1_790_000_000_000, lastGameCreation: 1_791_000_000_000 };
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
        splitMethod: "time-forward",
        weighting: "per match",
        splits: { train: split(650), calibrate: split(150), test: split(200) },
        outOfPatchMatches: 40,
        lobbyRank: { status: "missing-not-used", matchesWithAnyObservedRank: 12, inPatchMatches: 1000, note: "polls began late" },
        selected: "lightgbm",
        selectionRule: "lowest calibrate-split log loss among non-baseline candidates; test split only scored",
        candidates: { lightgbm: candidate(0.48), logistic: candidate(0.49), "gold-baseline": candidate(0.511) },
        baselineComparison: {
          baseline: "gold-baseline",
          model: "lightgbm",
          logLossReduction: 0.031,
          logLossReductionLow: 0.028,
          logLossReductionHigh: 0.034,
          relativeReduction: 0.06,
        },
      },
      crossFit: { family: "lightgbm", folds: 5, overall: metrics(0.485), byMinute: [] },
    },
    champions: {
      ...base,
      method: {
        estimand: "even-state win probability",
        model: "logistic offset",
        interval: "match-clustered bootstrap",
        minimumMatches: 100,
        lowSampleBelow: 300,
        minimumRunning: 30,
        survivorshipNote: "Later minutes only include games that lasted that long.",
      },
      overallRunning: curve.map((point) => ({ minute: point.minute, share: point.running / 260 })),
      suppressed: 3,
      entries: [
        { championId: 10, championName: "Kayle", role: "TOP", matches: 240, winRate: 0.52, lowSample: true, scalingDelta: 0.06, scalingDeltaLow: 0.02, scalingDeltaHigh: 0.1, curve },
        { championId: 238, championName: "Zed", role: "MIDDLE", matches: 180, winRate: 0.49, lowSample: true, scalingDelta: -0.03, scalingDeltaLow: -0.07, scalingDeltaHigh: 0.01, curve },
      ],
    },
    gold: {
      ...base,
      method: {
        estimand: "per 1000 gold",
        model: "logistic decomposition",
        interval: "cluster-robust",
        testMetrics: metrics(0.5),
        fitMatches: 800,
        fitFrames: 20000,
        medianAbsRoleGoldLead: 600,
      },
      series: ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"].flatMap((role) => (["gold", "xp"] as const).map((resource) => ({
        role,
        resource,
        points: curve.map((point) => ({ minute: point.minute, deltaWinProbability: 0.03, low: 0.02, high: 0.04 })),
      }))),
    },
    objectives: {
      ...base,
      method: { estimand: "delta V", caveat: "association", interval: "bootstrap", grouping: "one take per window", minimumTakes: 20 },
      minuteBuckets: ["0-10", "10-15"],
      rows: [{
        kind: "baron",
        all: { n: 300, meanDelta: 0.12, low: 0.1, high: 0.14, meanBefore: 0.62, contestedShare: 0.3 },
        byMinute: [{ bucket: "0-10", stats: null }, { bucket: "10-15", stats: null }],
      }],
    },
  };
}
