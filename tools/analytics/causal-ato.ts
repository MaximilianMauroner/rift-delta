export interface AtoRecord {
  matchId: string;
  puuid: string;
  treatment: 0 | 1;
  outcome: number;
  covariates: number[] | Record<string, number>;
  stratum?: string;
  gold?: number;
  futureGold?: number;
}

export interface SmdRow {
  name: string;
  unweighted: number;
  weighted: number;
}

export interface AtoEstimate {
  estimate: number;
  standardError: number;
  uncertaintyAvailable: boolean;
  ci95: [number, number];
  nEffTreated: number;
  nEffControl: number;
  maxAbsWeightedSmd: number;
  maxAbsUnweightedSmd: number;
  balancePassed: boolean;
  smdByCovariate: SmdRow[];
  n: number;
  nTreated: number;
  nControl: number;
}

export interface AtoOptions {
  kFolds?: number;
  seed?: number;
  smdThreshold?: number;
  propensityLambda?: number;
  outcomeLambda?: number;
  calibratePropensity?: boolean;
  outcomeModel?: "logistic" | "ridge";
}

export interface LabelPermutationResult {
  meanEstimate: number;
  quantile025: number;
  quantile975: number;
  coversZero: boolean;
  estimates: number[];
  passed: boolean;
}

export interface PlantedEffectResult {
  unconfounded: AtoEstimate;
  confounded?: AtoEstimate;
  recovered: boolean;
  biasDetected: boolean;
  passed: boolean;
}

export interface CostDelayNullResult {
  preDecision: AtoEstimate;
  immortalTime: AtoEstimate;
  nullPassed: boolean;
  distortionDetected: boolean;
  passed: boolean;
}

const Z95 = 1.95996398454;
const PROB_EPS = 1e-6;

export function assignGroupedFolds(
  records: Array<{ puuid: string }>,
  k: number,
  seed: number,
): number[] {
  const folds = Math.max(1, Math.floor(k));
  const unique = [...new Set(records.map((record) => record.puuid))].sort();
  const rng = createRng(seed);
  for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const swap = unique[i]!;
    unique[i] = unique[j]!;
    unique[j] = swap;
  }
  const foldCount = Math.max(1, Math.min(folds, unique.length));
  const foldOf = new Map<string, number>();
  unique.forEach((puuid, index) => foldOf.set(puuid, index % foldCount));
  return records.map((record) => foldOf.get(record.puuid) ?? 0);
}

export function estimatePairwiseAto(records: AtoRecord[], options: AtoOptions = {}): AtoEstimate {
  const n = records.length;
  const nTreated = records.filter((record) => record.treatment === 1).length;
  const nControl = n - nTreated;
  const empty = emptyEstimate(n, nTreated, nControl);
  if (n < 8 || nTreated === 0 || nControl === 0) return empty;

  const names = covariateNames(records);
  const raw = records.map((record) => covariateVector(record, names));
  const treatments = records.map((record) => (record.treatment === 1 ? 1 : 0));
  const outcomes = records.map((record) => record.outcome);
  const k = options.kFolds ?? 5;
  const seed = options.seed ?? 1;
  const folds = assignGroupedFolds(records, k, seed);
  const foldCount = 1 + folds.reduce((max, fold) => Math.max(max, fold), 0);
  const propensityLambda = options.propensityLambda ?? 1;
  const outcomeLambda = options.outcomeLambda ?? 1;
  const calibrate = options.calibratePropensity === true;
  const binaryOutcome = outcomes.every((value) => value === 0 || value === 1);
  const outcomeModel = options.outcomeModel ?? (binaryOutcome ? "logistic" : "ridge");

  if (foldCount < 2) return empty;

  const fittedFolds: FittedFold[] = [];
  const propensity = new Array(n).fill(0.5);
  const mu1 = new Array(n).fill(0);
  const mu0 = new Array(n).fill(0);

  for (let fold = 0; fold < foldCount; fold++) {
    const test = indicesWhere(folds, (value) => value === fold);
    if (test.length === 0) continue;
    const train = indicesWhere(folds, (value) => value !== fold);
    if (train.length < 8 || !train.some((i) => treatments[i] === 1) ||
      !train.some((i) => treatments[i] === 0)) return empty;
    const trainX = train.map((index) => raw[index]!);
    const stats = columnStats(trainX);
    const trainZ = trainX.map((row) => zscore(row, stats));
    const trainT = train.map((index) => treatments[index]!);
    const eWeights = fitLogistic(addIntercept(trainZ), trainT, propensityLambda);
    if (!eWeights) return empty;
    let temperature = 1;
    if (calibrate) {
      temperature = fitTemperature(
        trainZ.map((row) => dot(addIntercept([row])[0]!, eWeights)),
        trainT,
      );
    }
    const treatedTrain = train.filter((index) => treatments[index] === 1);
    const controlTrain = train.filter((index) => treatments[index] === 0);
    const mu1Weights = fitOutcome(
      treatedTrain.map((index) => zscore(raw[index]!, stats)),
      treatedTrain.map((index) => outcomes[index]!),
      outcomeLambda,
      outcomeModel,
    );
    const mu0Weights = fitOutcome(
      controlTrain.map((index) => zscore(raw[index]!, stats)),
      controlTrain.map((index) => outcomes[index]!),
      outcomeLambda,
      outcomeModel,
    );
    if (!mu1Weights || !mu0Weights) return empty;
    fittedFolds.push({ train, test, stats, eWeights, temperature, mu1Weights, mu0Weights });
    for (const index of test) {
      const z = zscore(raw[index]!, stats);
      const row = addIntercept([z])[0]!;
      propensity[index] = clipPropensity(sigmoid(dot(row, eWeights) / temperature));
      mu1[index] = predictOutcome(row, mu1Weights, outcomeModel);
      mu0[index] = predictOutcome(row, mu0Weights, outcomeModel);
    }
  }

  const w1: number[] = [];
  const w0: number[] = [];
  const overlap: number[] = [];
  const numerator: number[] = [];
  for (let i = 0; i < n; i++) {
    const e = propensity[i]!;
    const t = treatments[i]!;
    const y = outcomes[i]!;
    const h = e * (1 - e);
    w1[i] = t * (1 - e);
    w0[i] = (1 - t) * e;
    overlap[i] = h;
    numerator[i] = h * (mu1[i]! - mu0[i]!) +
      w1[i]! * (y - mu1[i]!) - w0[i]! * (y - mu0[i]!);
  }
  const overlapSum = sum(overlap);
  if (sum(w1) <= 1e-8 || sum(w0) <= 1e-8 || overlapSum <= 1e-8) return empty;
  const estimate = sum(numerator) / overlapSum;
  if (!Number.isFinite(estimate)) return empty;

  // Linearize the ratio score together with each fold's fitted nuisance scores.
  const score = numerator.map((value, i) => value - estimate * overlap[i]!);
  const influenceAvailable = fittedFolds.every((fold) => addNuisanceInfluence({
    fold, raw, treatments, outcomes, propensity, mu1, mu0, estimate, score,
    propensityLambda, outcomeLambda, outcomeModel, calibrate,
  }));
  const scoreMean = sum(score) / n;
  const phi = score.map((value) => (value - scoreMean) / overlapSum);
  const vMatch = clusterVariance(phi, records.map((record) => record.matchId));
  const vPuuid = clusterVariance(phi, records.map((record) => record.puuid));
  const vIntersection = clusterVariance(
    phi,
    records.map((record) => JSON.stringify([record.matchId, record.puuid])),
  );
  let variance = vMatch + vPuuid - vIntersection;
  if (variance < 0) variance = Math.max(vMatch, vPuuid);
  const uncertaintyAvailable = influenceAvailable && Number.isFinite(variance);
  const standardError = uncertaintyAvailable ? Math.sqrt(variance) : Number.NaN;
  const ci95: [number, number] = [estimate - Z95 * standardError, estimate + Z95 * standardError];
  const smdByCovariate = smdTable(raw, names, treatments, w1, w0);
  const maxAbsWeightedSmd = maxAbs(smdByCovariate.map((row) => row.weighted));
  const maxAbsUnweightedSmd = maxAbs(smdByCovariate.map((row) => row.unweighted));
  const smdThreshold = options.smdThreshold ?? 0.1;

  return {
    estimate,
    standardError,
    uncertaintyAvailable,
    ci95,
    nEffTreated: effectiveN(w1),
    nEffControl: effectiveN(w0),
    maxAbsWeightedSmd,
    maxAbsUnweightedSmd,
    balancePassed: maxAbsWeightedSmd <= smdThreshold,
    smdByCovariate,
    n,
    nTreated,
    nControl,
  };
}

interface FittedFold {
  train: number[];
  test: number[];
  stats: Array<{ mean: number; sd: number }>;
  eWeights: number[];
  temperature: number;
  mu1Weights: number[];
  mu0Weights: number[];
}

function addNuisanceInfluence(input: {
  fold: FittedFold;
  raw: number[][];
  treatments: number[];
  outcomes: number[];
  propensity: number[];
  mu1: number[];
  mu0: number[];
  estimate: number;
  score: number[];
  propensityLambda: number;
  outcomeLambda: number;
  outcomeModel: "logistic" | "ridge";
  calibrate: boolean;
}): boolean {
  const { fold, treatments, outcomes, propensity, mu1, mu0, score, outcomeModel } = input;
  const rowAt = (i: number) => [1, ...zscore(input.raw[i]!, fold.stats)];
  const p = fold.eWeights.length;
  const gradientE = new Array(p).fill(0);
  const gradient1 = new Array(p).fill(0);
  const gradient0 = new Array(p).fill(0);
  let gradientTemperature = 0;
  for (const i of fold.test) {
    const row = rowAt(i);
    const e = propensity[i]!;
    const t = treatments[i]!;
    const y = outcomes[i]!;
    // d(N - tau*h)/de includes h'(e) = 1 - 2e for estimated overlap weights.
    const derivativeE = (1 - 2 * e) * (mu1[i]! - mu0[i]! - input.estimate) -
      t * (y - mu1[i]!) - (1 - t) * (y - mu0[i]!);
    const de = e > PROB_EPS && e < 1 - PROB_EPS ? e * (1 - e) : 0;
    const derivative1 = (1 - e) * (e - t) * outcomeDerivative(mu1[i]!, outcomeModel);
    const derivative0 = e * (e - t) * outcomeDerivative(mu0[i]!, outcomeModel);
    for (let j = 0; j < p; j++) {
      gradientE[j] += derivativeE * de * row[j]! / fold.temperature;
      gradient1[j] += derivative1 * row[j]!;
      gradient0[j] += derivative0 * row[j]!;
    }
    gradientTemperature -= derivativeE * de * dot(row, fold.eWeights) / fold.temperature ** 2;
  }

  const trainX = fold.train.map(rowAt);
  if (input.calibrate && gradientTemperature !== 0 && fold.temperature > 0.05 && fold.temperature < 10) {
    const cross = new Array(p).fill(0);
    const temperatureScores: number[] = [];
    let curvature = 0;
    const temperature = fold.temperature;
    for (let j = 0; j < fold.train.length; j++) {
      const row = trainX[j]!;
      const z = dot(row, fold.eWeights);
      const e = sigmoid(z / temperature);
      const residual = treatments[fold.train[j]!]! - e;
      temperatureScores[j] = -residual * z / temperature ** 2;
      curvature += e * (1 - e) * z ** 2 / temperature ** 4 -
        2 * residual * z / temperature ** 3;
      for (let k = 0; k < p; k++) {
        cross[k] += row[k]! * (residual / temperature ** 2 - e * (1 - e) * z / temperature ** 3);
      }
    }
    if (!Number.isFinite(curvature) || curvature <= 1e-12) return false;
    const direction = gradientTemperature / curvature;
    for (let j = 0; j < p; j++) gradientE[j] -= direction * cross[j]!;
    fold.train.forEach((i, j) => { score[i] += direction * temperatureScores[j]!; });
  }

  const treatedTrain = fold.train.filter((i) => treatments[i] === 1);
  const controlTrain = fold.train.filter((i) => treatments[i] === 0);
  return addRegressionInfluence(fold.train, trainX, treatments, fold.eWeights,
    "logistic", input.propensityLambda, gradientE, score) &&
    addRegressionInfluence(treatedTrain, treatedTrain.map(rowAt), outcomes, fold.mu1Weights,
      outcomeModel, input.outcomeLambda, gradient1, score) &&
    addRegressionInfluence(controlTrain, controlTrain.map(rowAt), outcomes, fold.mu0Weights,
      outcomeModel, input.outcomeLambda, gradient0, score);
}

function outcomeDerivative(prediction: number, model: "logistic" | "ridge"): number {
  if (model === "logistic") return prediction * (1 - prediction);
  return prediction > 0 && prediction < 1 ? 1 : 0;
}

function addRegressionInfluence(
  indices: number[],
  X: number[][],
  y: number[],
  weights: number[],
  model: "logistic" | "ridge",
  lambda: number,
  gradient: number[],
  score: number[],
): boolean {
  const p = weights.length;
  const hessian = zeros(p);
  const residuals: number[] = [];
  for (let i = 0; i < indices.length; i++) {
    const row = X[i]!;
    const fitted = dot(row, weights);
    const prediction = model === "logistic" ? sigmoid(fitted) : fitted;
    const curvature = model === "logistic" ? prediction * (1 - prediction) : 1;
    residuals[i] = y[indices[i]!]! - prediction;
    for (let j = 0; j < p; j++) {
      for (let k = 0; k < p; k++) hessian[j]![k]! += curvature * row[j]! * row[k]!;
    }
  }
  for (let j = 1; j < p; j++) hessian[j]![j]! += lambda;
  if (model === "ridge") hessian[0]![0]! += 1e-6;
  const direction = solveLinearSystem(hessian, gradient);
  if (!direction) return false;
  // H uses sums, so this also accounts for each fold's training sample size.
  for (let i = 0; i < indices.length; i++) {
    score[indices[i]!] += dot(X[i]!, direction) * residuals[i]!;
  }
  return true;
}

export function runLabelPermutationTest(
  records: AtoRecord[],
  options: AtoOptions & { permutations?: number } = {},
): LabelPermutationResult {
  const permutations = options.permutations ?? 40;
  const rng = createRng((options.seed ?? 1) + 97);
  const estimates: number[] = [];
  let available = permutations > 0;
  for (let i = 0; i < permutations; i++) {
    const shuffled = permuteTreatments(records, rng);
    const result = estimatePairwiseAto(shuffled, { ...options, seed: (options.seed ?? 1) + i + 1 });
    available &&= hasUncertainty(result);
    estimates.push(result.estimate);
  }
  const meanEstimate = estimates.reduce((sum, value) => sum + value, 0) / Math.max(1, estimates.length);
  const sorted = [...estimates].sort((left, right) => left - right);
  const quantile025 = quantile(sorted, 0.025);
  const quantile975 = quantile(sorted, 0.975);
  const coversZero = available && quantile025 <= 0 && quantile975 >= 0;
  return {
    meanEstimate,
    quantile025,
    quantile975,
    coversZero,
    estimates,
    passed: available && coversZero && Math.abs(meanEstimate) < 0.03,
  };
}

export function runPlantedEffectReplay(
  records: AtoRecord[],
  trueTau: number,
  options: AtoOptions & { confounder?: boolean } = {},
): PlantedEffectResult {
  const seed = options.seed ?? 11;
  const unconfounded = estimatePairwiseAto(plantOutcomes(records, trueTau, seed, false), options);
  const includeConfounder = options.confounder === true;
  const confounded = includeConfounder
    ? estimatePairwiseAto(plantOutcomes(records, trueTau, seed + 17, true), options)
    : undefined;
  const available = hasTreatmentArms(records) && hasUncertainty(unconfounded) &&
    (!confounded || hasUncertainty(confounded));
  const recovered = available && unconfounded.ci95[0] <= trueTau && trueTau <= unconfounded.ci95[1];
  const unconfoundedError = Math.abs(unconfounded.estimate - trueTau);
  const confoundedError = confounded ? Math.abs(confounded.estimate - trueTau) : 0;
  const biasDetected = available && includeConfounder && confoundedError > unconfoundedError + 0.01;
  return {
    unconfounded,
    confounded,
    recovered,
    biasDetected,
    passed: recovered && (!includeConfounder || biasDetected),
  };
}

export function runCostDelayNullTest(
  records: AtoRecord[],
  costDelayGold: number,
  options: AtoOptions = {},
): CostDelayNullResult {
  const rng = createRng((options.seed ?? 5) + 23);
  const clean = records.map((record) => ({
    ...record,
    treatment: (rng() < 0.5 ? 1 : 0) as 0 | 1,
  }));
  const preDecision = estimatePairwiseAto(clean, options);
  const distorted = records.map((record) => {
    const gold = record.gold ?? firstCovariate(record);
    const future =
      record.futureGold ?? gold + costDelayGold * (0.25 + 1.5 * record.outcome);
    return {
      ...record,
      treatment: (future >= gold + costDelayGold ? 1 : 0) as 0 | 1,
    };
  });
  const immortalTime = estimatePairwiseAto(distorted, options);
  const available = hasTreatmentArms(records) && hasUncertainty(preDecision) && hasUncertainty(immortalTime);
  const nullPassed = available &&
    Math.abs(preDecision.estimate) < 0.04 &&
    preDecision.ci95[0] <= 0 &&
    preDecision.ci95[1] >= 0;
  const distortionDetected = available && Math.abs(immortalTime.estimate) > Math.abs(preDecision.estimate) + 0.02;
  return {
    preDecision,
    immortalTime,
    nullPassed,
    distortionDetected,
    passed: nullPassed && distortionDetected,
  };
}

function hasTreatmentArms(records: AtoRecord[]): boolean {
  return records.some((record) => record.treatment === 1) && records.some((record) => record.treatment === 0);
}

function hasUncertainty(result: AtoEstimate): boolean {
  return result.uncertaintyAvailable && Number.isFinite(result.estimate) &&
    Number.isFinite(result.standardError) && result.ci95.every(Number.isFinite) &&
    result.nEffTreated > 0 && result.nEffControl > 0;
}

function plantOutcomes(
  records: AtoRecord[],
  trueTau: number,
  seed: number,
  confounder: boolean,
): AtoRecord[] {
  const rng = createRng(seed);
  return records.map((record) => {
    const x = firstCovariate(record);
    const u = confounder ? gaussian(rng) : 0;
    const propensity = sigmoid(1.1 * x + (confounder ? 1.5 * u : 0));
    const treatment = (rng() < propensity ? 1 : 0) as 0 | 1;
    const noise = 0.04 * gaussian(rng);
    const outcome = clip01(0.5 + 0.14 * x + trueTau * treatment + 0.16 * u + noise);
    return {
      ...record,
      treatment,
      outcome,
    };
  });
}

function permuteTreatments(records: AtoRecord[], rng: () => number): AtoRecord[] {
  const groups = new Map<string, AtoRecord[]>();
  for (const record of records) {
    const key = record.stratum ?? "_";
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }
  const out: AtoRecord[] = [];
  for (const group of groups.values()) {
    const labels = group.map((record) => record.treatment);
    for (let i = labels.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const swap = labels[i]!;
      labels[i] = labels[j]!;
      labels[j] = swap;
    }
    group.forEach((record, index) => out.push({ ...record, treatment: labels[index]! }));
  }
  return out;
}

function smdTable(
  X: number[][],
  names: string[],
  treatments: number[],
  w1: number[],
  w0: number[],
): SmdRow[] {
  const ones = treatments.map((treatment) => (treatment === 1 ? 1 : 0));
  const zeros = treatments.map((treatment) => (treatment === 1 ? 0 : 1));
  return names.map((name, column) => {
    const values = X.map((row) => row[column]!);
    return {
      name,
      unweighted: standardizedMeanDifference(values, ones, zeros),
      weighted: standardizedMeanDifference(values, w1, w0),
    };
  });
}

function standardizedMeanDifference(values: number[], w1: number[], w0: number[]): number {
  const mean1 = weightedMean(values, w1);
  const mean0 = weightedMean(values, w0);
  const var1 = weightedVariance(values, w1, mean1);
  const var0 = weightedVariance(values, w0, mean0);
  const pooled = Math.sqrt((var1 + var0) / 2);
  if (!Number.isFinite(mean1) || !Number.isFinite(mean0)) return Number.POSITIVE_INFINITY;
  if (pooled < 1e-12) return Math.abs(mean1 - mean0) < 1e-12 ? 0 : Number.POSITIVE_INFINITY;
  return (mean1 - mean0) / pooled;
}

function weightedMean(values: number[], weights: number[]): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < values.length; i++) {
    num += weights[i]! * values[i]!;
    den += weights[i]!;
  }
  return den <= 1e-12 ? Number.NaN : num / den;
}

function weightedVariance(values: number[], weights: number[], mean: number): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < values.length; i++) {
    const weight = weights[i]!;
    num += weight * (values[i]! - mean) ** 2;
    den += weight;
  }
  return den <= 1e-12 ? 0 : num / den;
}

function clusterVariance(phi: number[], ids: string[]): number {
  const groups = new Map<string, number>();
  for (let i = 0; i < phi.length; i++) {
    groups.set(ids[i]!, (groups.get(ids[i]!) ?? 0) + phi[i]!);
  }
  const g = groups.size;
  if (g < 2) return Number.NaN;
  let meat = 0;
  for (const sum of groups.values()) meat += sum * sum;
  const correction = g / (g - 1);
  return correction * meat;
}

function effectiveN(weights: number[]): number {
  let sumW = 0;
  let sumW2 = 0;
  for (const weight of weights) {
    sumW += weight;
    sumW2 += weight * weight;
  }
  if (sumW2 <= 1e-18) return 0;
  return (sumW * sumW) / sumW2;
}

function covariateNames(records: AtoRecord[]): string[] {
  const first = records[0]?.covariates;
  if (Array.isArray(first)) return first.map((_, index) => `x${index}`);
  const names = new Set<string>();
  for (const record of records) {
    if (Array.isArray(record.covariates)) continue;
    for (const key of Object.keys(record.covariates)) names.add(key);
  }
  return [...names].sort();
}

function covariateVector(record: AtoRecord, names: string[]): number[] {
  const covariates = record.covariates;
  if (Array.isArray(covariates)) {
    return names.map((_, index) => Number(covariates[index] ?? 0) || 0);
  }
  return names.map((name) => Number(covariates[name] ?? 0) || 0);
}

function firstCovariate(record: AtoRecord): number {
  if (Array.isArray(record.covariates)) return Number(record.covariates[0] ?? 0) || 0;
  const names = Object.keys(record.covariates).sort();
  return Number(record.covariates[names[0] ?? ""] ?? 0) || 0;
}

function columnStats(rows: number[][]): Array<{ mean: number; sd: number }> {
  const p = rows[0]?.length ?? 0;
  return Array.from({ length: p }, (_, column) => {
    const values = rows.map((row) => row[column]!);
    const mean = values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
    const variance =
      values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, values.length);
    return { mean, sd: Math.sqrt(variance) > 1e-8 ? Math.sqrt(variance) : 1 };
  });
}

function zscore(row: number[], stats: Array<{ mean: number; sd: number }>): number[] {
  return row.map((value, index) => (value - stats[index]!.mean) / stats[index]!.sd);
}

function addIntercept(rows: number[][]): number[][] {
  return rows.map((row) => [1, ...row]);
}

function indicesWhere(values: number[], predicate: (value: number, index: number) => boolean): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) if (predicate(values[i]!, i)) out.push(i);
  return out;
}

function fitOutcome(
  rows: number[][],
  y: number[],
  lambda: number,
  model: "logistic" | "ridge",
): number[] | undefined {
  const X = addIntercept(rows);
  return model === "logistic" ? fitLogistic(X, y, lambda) : fitRidge(X, y, lambda);
}

function predictOutcome(row: number[], weights: number[], model: "logistic" | "ridge"): number {
  const fitted = dot(row, weights);
  return model === "logistic" ? sigmoid(fitted) : clip01(fitted);
}

function fitTemperature(logits: number[], y: number[]): number {
  let temperature = 1;
  for (let iter = 0; iter < 25; iter++) {
    let grad = 0;
    let hess = 0;
    for (let i = 0; i < logits.length; i++) {
      const z = logits[i]! / temperature;
      const p = sigmoid(z);
      const dzdT = -logits[i]! / (temperature * temperature);
      grad += (p - y[i]!) * dzdT;
      hess += p * (1 - p) * dzdT * dzdT;
    }
    hess = Math.max(hess, 1e-8);
    const step = grad / hess;
    temperature = Math.max(0.05, Math.min(10, temperature - step));
    if (Math.abs(step) < 1e-6) break;
  }
  return temperature;
}

function fitLogistic(X: number[][], y: number[], lambda: number): number[] | undefined {
  const n = X.length;
  const p = X[0]?.length ?? 0;
  if (n === 0 || p === 0) return undefined;
  const weights = new Array(p).fill(0);
  for (let iter = 0; iter < 40; iter++) {
    const grad = new Array(p).fill(0);
    const hessian = zeros(p);
    for (let i = 0; i < n; i++) {
      const row = X[i]!;
      const pi = sigmoid(dot(row, weights));
      const residual = pi - y[i]!;
      const curvature = Math.max(pi * (1 - pi), 1e-8);
      for (let j = 0; j < p; j++) {
        grad[j] += row[j]! * residual;
        for (let k = 0; k <= j; k++) hessian[j]![k]! += row[j]! * row[k]! * curvature;
      }
    }
    for (let j = 1; j < p; j++) {
      grad[j] += lambda * weights[j]!;
      hessian[j]![j]! += lambda;
    }
    for (let j = 0; j < p; j++) {
      for (let k = j + 1; k < p; k++) hessian[j]![k] = hessian[k]![j]!;
    }
    hessian[0]![0]! += 1e-6;
    const step = solveLinearSystem(hessian, grad);
    if (!step) return undefined;
    let maxStep = 0;
    for (let j = 0; j < p; j++) {
      weights[j] -= step[j]!;
      maxStep = Math.max(maxStep, Math.abs(step[j]!));
    }
    if (maxStep < 1e-8) break;
  }
  return weights;
}

function fitRidge(X: number[][], y: number[], lambda: number): number[] | undefined {
  const n = X.length;
  const p = X[0]?.length ?? 0;
  if (n === 0 || p === 0) return undefined;
  const a = zeros(p);
  const b = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    const row = X[i]!;
    for (let j = 0; j < p; j++) {
      b[j] += row[j]! * y[i]!;
      for (let k = 0; k <= j; k++) a[j]![k]! += row[j]! * row[k]!;
    }
  }
  for (let j = 1; j < p; j++) a[j]![j]! += lambda;
  for (let j = 0; j < p; j++) {
    for (let k = j + 1; k < p; k++) a[j]![k] = a[k]![j]!;
  }
  a[0]![0]! += 1e-6;
  return solveLinearSystem(a, b);
}

function solveLinearSystem(matrix: number[][], vector: number[]): number[] | undefined {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) return undefined;
    if (pivot !== col) {
      const swap = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = swap;
    }
    const divisor = a[col]![col]!;
    for (let j = col; j <= n; j++) a[col]![j]! /= divisor;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) a[row]![j]! -= factor * a[col]![j]!;
    }
  }
  return a.map((row) => row[n]!);
}

function zeros(p: number): number[][] {
  return Array.from({ length: p }, () => new Array(p).fill(0));
}

function dot(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

function sigmoid(z: number): number {
  if (z >= 30) return 1 - PROB_EPS;
  if (z <= -30) return PROB_EPS;
  return 1 / (1 + Math.exp(-z));
}

function clipPropensity(p: number): number {
  return Math.min(1 - PROB_EPS, Math.max(PROB_EPS, p));
}

function clip01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function sum(values: number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function maxAbs(values: number[]): number {
  let max = 0;
  for (const value of values) {
    const abs = Math.abs(value);
    if (abs > max) max = abs;
  }
  return max;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = (sorted.length - 1) * q;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low]!;
  const weight = index - low;
  return sorted[low]! * (1 - weight) + sorted[high]! * weight;
}

function gaussian(rng: () => number): number {
  const u = Math.max(rng(), 1e-12);
  const v = Math.max(rng(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function emptyEstimate(n: number, nTreated: number, nControl: number): AtoEstimate {
  return {
    estimate: Number.NaN,
    standardError: Number.NaN,
    uncertaintyAvailable: false,
    ci95: [Number.NaN, Number.NaN],
    nEffTreated: 0,
    nEffControl: 0,
    maxAbsWeightedSmd: Number.POSITIVE_INFINITY,
    maxAbsUnweightedSmd: Number.POSITIVE_INFINITY,
    balancePassed: false,
    smdByCovariate: [],
    n,
    nTreated,
    nControl,
  };
}
