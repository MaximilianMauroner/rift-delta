import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DATASET_SCHEMA_VERSION,
  STATE_MODEL_ARTIFACT_VERSION,
  validateExtractedDataset,
  type DatasetManifest,
  type ExtractedMinuteFrameRecord,
  type FeatureStandardization,
  type StateModelArtifact,
  type StateModelEvaluationReceipt,
} from "./dataset-schema.ts";
import { LIVE_STATE_FIELDS } from "./live-state.ts";
import {
  applySmoothMinuteCalibrator,
  evaluateCalibrationSlices,
  fitSmoothMinuteCalibrator,
  predictAntisymmetric,
  ROLE_ORDER,
  swapTeamPerspective,
  type CalibrationRow,
  type MinuteStateFrame,
  type SmoothMinuteCalibrator,
} from "./state-features.ts";

const PROB_EPS = 1e-15;
const DEFAULT_LAMBDA = 1;
const DEFAULT_CALIBRATOR_DEGREE = 3;
const DEFAULT_CALIBRATOR_LAMBDA = 1;
const ANTISYMMETRY_TOLERANCE = 1e-12;
const MINUTE_BOUNDARY_PAIRS = [[14, 15], [15, 16], [19, 20]] as const;

const ROLE_FIELDS = [
  "totalGold",
  "itemizedGold",
  "currentGold",
  "xp",
  "level",
  "cs",
  "ultSpike6",
  "ultSpike11",
  "ultSpike16",
  "kills",
  "deaths",
  "assists",
] as const;

const SCALAR_FIELDS = [
  "minute",
  "teamGoldDiff",
  "attackDamageDiff",
  "abilityPowerDiff",
  "armorDiff",
  "magicResistDiff",
  "maxHealthDiff",
  "abilityHasteDiff",
  "top1CarryGoldShareDiff",
  "top2CarryGoldShareDiff",
  "carryVsSupportGoldLeadDiff",
  "dragonPitBlueCount",
  "dragonPitRedCount",
  "baronPitBlueCount",
  "baronPitRedCount",
  "inBaseBlueCount",
  "inBaseRedCount",
  "meanDistanceToEnemyNexusDiff",
  "blueMeanX",
  "blueMeanY",
  "redMeanX",
  "redMeanY",
  "platesTakenBlue",
  "platesTakenRed",
  "platesTakenDiff",
  "outerTurretsBlue",
  "outerTurretsRed",
  "outerTurretsDiff",
  "innerTurretsBlue",
  "innerTurretsRed",
  "innerTurretsDiff",
  "inhibTurretsBlue",
  "inhibTurretsRed",
  "inhibTurretsDiff",
  "nexusTurretsBlue",
  "nexusTurretsRed",
  "nexusTurretsDiff",
  "inhibsDownBlue",
  "inhibsDownRed",
  "inhibsDownDiff",
  "dragonKillsBlue",
  "dragonKillsRed",
  "dragonKillsDiff",
  "soulPointsBlue",
  "soulPointsRed",
  "soulPointsDiff",
  "soulOwner",
  "voidgrubsBlue",
  "voidgrubsRed",
  "voidgrubsDiff",
  "heraldBlue",
  "heraldRed",
  "heraldDiff",
  "baronBlue",
  "baronRed",
  "baronDiff",
  "elderBlue",
  "elderRed",
  "elderDiff",
  "wardPlacedDiff",
  "wardKilledDiff",
  "teamXpDiff",
  "goldDiffShare",
  "xpDiffShare",
  ...LIVE_STATE_FIELDS,
] as const;

export const MINUTE_STATE_FEATURE_NAMES: string[] = [
  ...ROLE_ORDER.flatMap((role) => ROLE_FIELDS.map((field) => `roles.${role}.${field}`)),
  ...SCALAR_FIELDS,
];

export interface TrainStateModelOptions {
  lambda?: number;
  calibratorDegree?: number;
  calibratorLambda?: number;
  trainedPatch?: string;
}

export function vectorizeMinuteStateFrame(frame: MinuteStateFrame): number[] {
  const values: number[] = [];
  for (const role of ROLE_ORDER) {
    const row = frame.roles[role];
    for (const field of ROLE_FIELDS) values.push(num(row[field]));
  }
  for (const field of SCALAR_FIELDS) values.push(num(frame[field]));
  return values;
}

export function trainStateModel(
  frames: readonly ExtractedMinuteFrameRecord[],
  options: TrainStateModelOptions = {},
): StateModelArtifact {
  const lambda = options.lambda ?? DEFAULT_LAMBDA;
  const calibratorDegree = options.calibratorDegree ?? DEFAULT_CALIBRATOR_DEGREE;
  const calibratorLambda = options.calibratorLambda ?? DEFAULT_CALIBRATOR_LAMBDA;
  const train = frames.filter((frame) => frame.split === "train");
  const calibrate = frames.filter((frame) => frame.split === "calibrate");
  const test = frames.filter((frame) => frame.split === "test");
  if (train.length === 0) throw new Error("Train split has no minute frames");

  const augmented = augmentTrainFrames(train);
  const trainMatrix = augmented.map((frame) => vectorizeMinuteStateFrame(frame));
  const trainY = augmented.map((frame) => frame.y);
  const trainWeights = augmented.map(() => 1);
  const standardization = fitStandardization(trainMatrix);
  const standardized = trainMatrix.map((row) => standardize(row, standardization));
  const fitted = fitRegularizedLogistic(standardized, trainY, trainWeights, lambda);
  const identityCalibrator = fitSmoothMinuteCalibrator([], { degree: calibratorDegree, lambda: calibratorLambda });
  const draft: Omit<StateModelArtifact, "evaluation" | "calibrator" | "modelConfigHash"> & {
    calibrator: SmoothMinuteCalibrator;
  } = {
    schemaVersion: STATE_MODEL_ARTIFACT_VERSION,
    modelFamily: "regularized-logistic-v1",
    datasetSchemaVersion: DATASET_SCHEMA_VERSION,
    trainedPatch: options.trainedPatch ?? majorityPatch(train),
    featureNames: [...MINUTE_STATE_FEATURE_NAMES],
    standardization,
    weights: fitted.weights,
    bias: fitted.bias,
    calibrator: identityCalibrator,
  };
  const calibrator = fitSmoothMinuteCalibrator(
    calibrate.map((frame) => ({
      y: frame.y,
      p: predictAntisymmetric((row) => rawLogisticProbability(draft, row), frame),
      minute: frame.minute,
      goldDiff: frame.teamGoldDiff,
    })),
    { degree: calibratorDegree, lambda: calibratorLambda },
  );
  const artifactBase = { ...draft, calibrator };
  const evaluation = evaluateStateModel(artifactBase, { train, calibrate, test });
  if (evaluation.maxAntisymmetryError >= ANTISYMMETRY_TOLERANCE) {
    throw new Error(`Antisymmetry error ${evaluation.maxAntisymmetryError} exceeds ${ANTISYMMETRY_TOLERANCE}`);
  }
  return {
    ...artifactBase,
    modelConfigHash: hashModelConfig({
      modelFamily: "regularized-logistic-v1",
      lambda,
      calibratorDegree,
      calibratorLambda,
      featureNames: MINUTE_STATE_FEATURE_NAMES,
      trainedPatch: artifactBase.trainedPatch,
    }),
    evaluation,
  };
}

export function scoreStateModel(
  artifact: Pick<StateModelArtifact, "modelFamily" | "featureNames" | "weights" | "bias" | "standardization" | "calibrator" | "elderTerm">,
  frame: MinuteStateFrame,
): number {
  assertRegularizedLogisticScorer(artifact);
  const sideNeutral = predictAntisymmetric((row) => rawLogisticProbability(artifact, row), frame);
  const calibrated = applySmoothMinuteCalibrator(artifact.calibrator, sideNeutral, frame.minute, frame.side);
  const coefficient = artifact.elderTerm?.coefficient ?? 0;
  if (coefficient === 0) return calibrated;
  // Same as state_frames.apply_elder_term: the holder difference is read in the frame's own perspective.
  const holders = (frame.elderBuffPlayersBlue - frame.elderBuffPlayersRed) / 5;
  return 1 / (1 + Math.exp(-(Math.log(calibrated / (1 - calibrated)) + coefficient * holders)));
}

export async function runTrainStateModelCli(args: readonly string[]): Promise<void> {
  const parsed = parseTrainCliArgs(args);
  const frames = await readNdjson<ExtractedMinuteFrameRecord>(resolve(parsed.dataset, "minute_frames.ndjson"));
  const manifest = await readJsonIfPresent<DatasetManifest>(resolve(parsed.dataset, "dataset-manifest.json"));
  if (!manifest) throw new Error(`Dataset manifest dataset-manifest.json is missing in ${parsed.dataset}`);
  validateExtractedDataset(manifest, frames);
  const artifact = trainStateModel(frames, {
    trainedPatch: parsed.patch ?? manifest.patch,
    lambda: parsed.lambda,
  });
  await mkdir(dirname(parsed.out), { recursive: true });
  await writeFile(parsed.out, `${JSON.stringify(artifact, null, 2)}\n`);
  console.log(JSON.stringify({
    out: parsed.out,
    modelFamily: artifact.modelFamily,
    modelConfigHash: artifact.modelConfigHash,
    evaluation: artifact.evaluation.overall,
    maxAntisymmetryError: artifact.evaluation.maxAntisymmetryError,
    maxMinuteBoundaryJump: artifact.evaluation.maxMinuteBoundaryJump,
  }, null, 2));
}

export function parseTrainCliArgs(args: readonly string[]) {
  const dataset = flagValue(args, "--dataset");
  const out = flagValue(args, "--out");
  if (!dataset || !out || unknownTrainFlags(args)) {
    throw new Error("Usage: pnpm exec tsx tools/analytics/train-state-model.ts --dataset <dir> --out <state-model.json> [--patch 16.23] [--lambda 1]");
  }
  const lambdaRaw = flagValue(args, "--lambda");
  const lambda = lambdaRaw === undefined ? undefined : Number(lambdaRaw);
  if (lambdaRaw !== undefined && (!Number.isFinite(lambda) || Number(lambda) < 0)) {
    throw new Error("lambda must be finite and non-negative");
  }
  return { dataset, out, patch: flagValue(args, "--patch"), lambda };
}

function augmentTrainFrames(train: readonly ExtractedMinuteFrameRecord[]): ExtractedMinuteFrameRecord[] {
  const rows: ExtractedMinuteFrameRecord[] = [];
  for (const frame of train) {
    rows.push(frame);
    rows.push({
      ...swapTeamPerspective(frame),
      patch: frame.patch,
      gameCreation: frame.gameCreation,
      split: frame.split,
      observedLobbyRank: frame.observedLobbyRank,
      samplingRegime: frame.samplingRegime,
      gameDurationMinutes: frame.gameDurationMinutes,
      frameTimestampMs: frame.frameTimestampMs,
    });
  }
  return rows;
}

function evaluateStateModel(
  artifact: Omit<StateModelArtifact, "evaluation" | "modelConfigHash">,
  splits: {
    train: readonly ExtractedMinuteFrameRecord[];
    calibrate: readonly ExtractedMinuteFrameRecord[];
    test: readonly ExtractedMinuteFrameRecord[];
  },
): StateModelEvaluationReceipt {
  const scored: CalibrationRow[] = splits.test.map((frame) => ({
    y: frame.y,
    p: scoreStateModel(artifact, frame),
    minute: frame.minute,
    goldDiff: frame.teamGoldDiff,
  }));
  const report = evaluateCalibrationSlices(scored);
  let maxAntisymmetryError = 0;
  for (const frame of splits.test) {
    const p = scoreStateModel(artifact, frame);
    const pSwap = scoreStateModel(artifact, swapTeamPerspective(frame));
    maxAntisymmetryError = Math.max(maxAntisymmetryError, Math.abs(p + pSwap - 1));
  }
  return {
    overall: report.overall,
    slices: report.slices,
    maxAntisymmetryError,
    maxMinuteBoundaryJump: measureMinuteBoundaryJump(artifact, splits.test),
    trainMatchCount: uniqueMatchCount(splits.train),
    calibrateMatchCount: uniqueMatchCount(splits.calibrate),
    testMatchCount: uniqueMatchCount(splits.test),
  };
}

function measureMinuteBoundaryJump(
  artifact: Pick<StateModelArtifact, "modelFamily" | "featureNames" | "weights" | "bias" | "standardization" | "calibrator">,
  frames: readonly MinuteStateFrame[],
): number {
  let maxJump = 0;
  for (const frame of frames) {
    for (const [left, right] of MINUTE_BOUNDARY_PAIRS) {
      const pLeft = scoreStateModel(artifact, cloneWithMinute(frame, left));
      const pRight = scoreStateModel(artifact, cloneWithMinute(frame, right));
      maxJump = Math.max(maxJump, Math.abs(pRight - pLeft));
    }
  }
  return maxJump;
}

function cloneWithMinute(frame: MinuteStateFrame, minute: number): MinuteStateFrame {
  return { ...frame, minute };
}

function assertRegularizedLogisticScorer(
  artifact: Pick<StateModelArtifact, "modelFamily" | "featureNames" | "weights">,
): void {
  if (artifact.modelFamily !== "regularized-logistic-v1") {
    throw new Error(
      `Unsupported modelFamily "${artifact.modelFamily}": TypeScript scorer currently supports regularized-logistic-v1 only`,
    );
  }
  if (artifact.weights.length !== artifact.featureNames.length) {
    throw new Error(
      `State model weights length ${artifact.weights.length} does not match featureNames length ${artifact.featureNames.length}`,
    );
  }
  const mismatch = MINUTE_STATE_FEATURE_NAMES.findIndex((name, index) => artifact.featureNames[index] !== name);
  if (mismatch >= 0 || artifact.featureNames.length !== MINUTE_STATE_FEATURE_NAMES.length) {
    throw new Error(
      `State model featureNames differ from MINUTE_STATE_FEATURE_NAMES at index ${mismatch >= 0 ? mismatch : MINUTE_STATE_FEATURE_NAMES.length}; `
      + "retrain it, or keep state_frames.py FEATURE_NAMES and train-state-model.ts SCALAR_FIELDS in the same order",
    );
  }
}

function rawLogisticProbability(
  artifact: Pick<StateModelArtifact, "weights" | "bias" | "standardization">,
  frame: MinuteStateFrame,
): number {
  if (!artifact.standardization) {
    throw new Error("regularized-logistic-v1 requires standardization");
  }
  const features = standardize(vectorizeMinuteStateFrame(frame), artifact.standardization);
  return sigmoid(artifact.bias + dot(artifact.weights, features));
}

function fitStandardization(rows: number[][]): FeatureStandardization {
  const width = rows[0]?.length ?? 0;
  const means = new Array(width).fill(0);
  const stds = new Array(width).fill(0);
  if (rows.length === 0 || width === 0) return { means, stds };
  for (const row of rows) {
    for (let i = 0; i < width; i += 1) means[i] += row[i]!;
  }
  for (let i = 0; i < width; i += 1) means[i] /= rows.length;
  for (const row of rows) {
    for (let i = 0; i < width; i += 1) stds[i] += (row[i]! - means[i]!) ** 2;
  }
  for (let i = 0; i < width; i += 1) {
    const std = Math.sqrt(stds[i]! / rows.length);
    stds[i] = std > 1e-12 ? std : 1;
  }
  return { means, stds };
}

function standardize(row: number[], stats: FeatureStandardization): number[] {
  return row.map((value, index) => {
    const mean = stats.means[index] ?? 0;
    const std = stats.stds[index] ?? 1;
    return (value - mean) / (std > 0 ? std : 1);
  });
}

function fitRegularizedLogistic(
  X: number[][],
  y: number[],
  sampleWeights: number[],
  lambda: number,
): { weights: number[]; bias: number } {
  const n = X.length;
  const p = (X[0]?.length ?? 0) + 1;
  if (n === 0 || p <= 1) return { weights: [], bias: 0 };
  const design = X.map((row) => [1, ...row]);
  let weights = new Array(p).fill(0);
  let loss = logisticLoss(design, y, sampleWeights, weights, lambda);
  for (let iter = 0; iter < 40; iter += 1) {
    const grad = new Array(p).fill(0);
    const hessian = zeros(p);
    for (let i = 0; i < n; i += 1) {
      const row = design[i]!;
      const pi = sigmoid(dot(row, weights));
      const residual = sampleWeights[i]! * (pi - y[i]!);
      const curvature = sampleWeights[i]! * Math.max(pi * (1 - pi), 1e-8);
      for (let j = 0; j < p; j += 1) {
        grad[j] += row[j]! * residual;
        for (let k = 0; k <= j; k += 1) hessian[j]![k]! += row[j]! * row[k]! * curvature;
      }
    }
    for (let j = 1; j < p; j += 1) {
      grad[j] += lambda * weights[j]!;
      hessian[j]![j]! += lambda;
    }
    for (let j = 0; j < p; j += 1) {
      for (let k = j + 1; k < p; k += 1) hessian[j]![k] = hessian[k]![j]!;
    }
    hessian[0]![0]! += 1e-6;
    const step = solveLinearSystem(hessian, grad);
    if (!step) break;
    let scale = 1;
    let next = weights.map((value, j) => value - step[j]!);
    let nextLoss = logisticLoss(design, y, sampleWeights, next, lambda);
    while (nextLoss > loss && scale > 1 / 1024) {
      scale /= 2;
      next = weights.map((value, j) => value - scale * step[j]!);
      nextLoss = logisticLoss(design, y, sampleWeights, next, lambda);
    }
    if (nextLoss > loss) break;
    weights = next;
    loss = nextLoss;
    if (Math.max(...step.map((value) => Math.abs(scale * value))) < 1e-8) break;
  }
  return { bias: weights[0]!, weights: weights.slice(1) };
}

function logisticLoss(
  X: number[][],
  y: number[],
  sampleWeights: number[],
  weights: number[],
  lambda: number,
): number {
  let loss = 0;
  for (let i = 0; i < X.length; i += 1) {
    const z = dot(X[i]!, weights);
    loss += sampleWeights[i]! * (Math.max(z, 0) + Math.log1p(Math.exp(-Math.abs(z))) - y[i]! * z);
  }
  for (let j = 1; j < weights.length; j += 1) loss += 0.5 * lambda * weights[j]! ** 2;
  return loss;
}

function zeros(p: number): number[][] {
  return Array.from({ length: p }, () => new Array(p).fill(0));
}

function solveLinearSystem(matrix: number[][], vector: number[]): number[] | undefined {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) return undefined;
    if (pivot !== col) {
      const swap = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = swap;
    }
    const divisor = a[col]![col]!;
    for (let j = col; j <= n; j += 1) a[col]![j]! /= divisor;
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = a[row]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= n; j += 1) a[row]![j]! -= factor * a[col]![j]!;
    }
  }
  return a.map((row) => row[n]!);
}

function hashModelConfig(config: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

function uniqueMatchCount(frames: readonly ExtractedMinuteFrameRecord[]): number {
  return new Set(frames.map((frame) => frame.matchId)).size;
}

function majorityPatch(frames: readonly ExtractedMinuteFrameRecord[]): string {
  const counts = new Map<string, number>();
  for (const frame of frames) {
    if (!frame.patch) continue;
    counts.set(frame.patch, (counts.get(frame.patch) ?? 0) + 1);
  }
  let best = "";
  let bestCount = -1;
  for (const patch of [...counts.keys()].sort()) {
    const count = counts.get(patch) ?? 0;
    if (count > bestCount) {
      best = patch;
      bestCount = count;
    }
  }
  return best;
}

function num(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function sigmoid(z: number): number {
  if (z >= 30) return 1 - PROB_EPS;
  if (z <= -30) return PROB_EPS;
  return 1 / (1 + Math.exp(-z));
}

function dot(left: number[], right: number[]): number {
  let sum = 0;
  for (let i = 0; i < left.length; i += 1) sum += left[i]! * right[i]!;
  return sum;
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

function unknownTrainFlags(args: readonly string[]): boolean {
  const known = new Set(["--dataset", "--out", "--patch", "--lambda"]);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) continue;
    if (!known.has(token)) return true;
    index += 1;
  }
  return false;
}

async function readNdjson<T>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8");
  return text.split(/\r?\n/).filter((line) => line.length > 0).map((line) => JSON.parse(line) as T);
}

async function readJsonIfPresent<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  runTrainStateModelCli(process.argv.slice(2).filter((token) => token !== "--")).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}