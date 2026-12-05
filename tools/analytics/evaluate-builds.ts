import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  estimatePairwiseAto,
  runCostDelayNullTest,
  runLabelPermutationTest,
  runPlantedEffectReplay,
  type AtoEstimate,
  type AtoOptions,
  type AtoRecord,
  type CostDelayNullResult,
  type LabelPermutationResult,
  type PlantedEffectResult,
} from "./causal-ato.ts";
import { fixtureTargets } from "../../src/domains/dps/fixtures.ts";
import { compareAcrossSamples } from "../../src/domains/dps/simulator.ts";
import type { Build, SimulationInput, Target } from "../../src/domains/dps/types.ts";

export const BUILD_EVIDENCE_SCHEMA_VERSION = "rift-delta-build-evidence-v1";
export const NON_CAUSAL_DISCLAIMER = "Absence of alerts does not prove causality.";
export const YUNARA_CHAMPION_ID = 804;
export const SMD_BALANCE_THRESHOLD = 0.1;
export const DEFAULT_NEFF_THRESHOLD = 40;
export const DEFAULT_NCO_TOLERANCE = 0.03;
export const DEFAULT_PARITY_GOLD_BAND = 500;
export const DEFAULT_PLANTED_TAU = 0.04;
export const DEFAULT_COST_DELAY_GOLD = 400;
export const DEFAULT_PERMUTATIONS = 24;
export const DEFAULT_SHRINKAGE = 0.5;
export const SIMULATOR_UNSUPPORTED_REASON = "Mechanistic simulator currently models Yunara only";
export const SIMULATOR_RESIDUAL_LABEL = "unexplained-by-simulator" as const;

const Z95 = 1.95996398454;
const YUNARA_CORE_ITEMS = [3032, 3006, 3085];
const DEFAULT_YUNARA_BASE: Omit<SimulationInput, "build" | "target"> = {
  level: 13,
  ranks: { q: 5, w: 3, e: 1, r: 2 },
  durationSeconds: 5,
  actions: ["R", "Q", "W", "AA", "AA"],
  continueAutos: true,
};

export type BuildEvidenceStatus = "published" | "insufficient-evidence" | "failed-falsification";
export type MethodBadge =
  | "observed-association"
  | "overlap-weighted-ato"
  | "patch-shock-validated"
  | "mechanistic-simulation";
export type FalsificationGateStatus = "passed" | "failed" | "unavailable";
export type TrustSeverity = "warning" | "blocker";

export interface DecisionCheckpointInput {
  matchId: string;
  puuid: string;
  championId?: number;
  championName?: string;
  role?: string;
  slot?: string;
  patch?: string;
  timestampMs?: number;
  minute?: number;
  treatment?: 0 | 1;
  chosenItemId?: number;
  outcome?: number;
  win?: number;
  covariates?: number[] | Record<string, number>;
  laggedCovariates?: number[] | Record<string, number>;
  valueAtDecision?: number;
  valueLagged10?: number;
  nextMatchWin?: number | null;
  nextMatchCovariates?: number[] | Record<string, number>;
  preMatchRank?: number;
  gold?: number;
  futureGold?: number;
  stratum?: string;
  eligible?: boolean;
  exclusionReasons?: string[];
  futureTruncationPassed?: boolean;
  lobbyRankCoverage?: number;
}

export interface MinuteParityPointInput {
  matchId: string;
  minute: number;
  y: number;
  teamGoldDiff?: number;
  inParityBand?: boolean;
  gameDurationMinutes: number;
  predictedWinProb?: number;
}

export interface ForkSpec {
  forkId: string;
  championId: number;
  championName?: string;
  role: string;
  slot: string;
  defaultCoreItemId: number;
  candidateItemId: number;
  frozenFromPatch: string;
}

export interface PatchShockReceipt {
  passed: boolean;
  patch?: string;
  estimate?: number;
  ci95?: [number, number];
}

export interface EvaluateBuildOptions extends AtoOptions {
  permutations?: number;
  plantedTau?: number;
  costDelayGold?: number;
  nEffThreshold?: number;
  ncoTolerance?: number;
  lobbyRankCoverageThreshold?: number;
  stratumExclusionThreshold?: number;
  parityGoldBand?: number;
  survivalMinutes?: number[];
  shrinkage?: number;
  futureTruncationPassed?: boolean;
  patchShockReceipt?: PatchShockReceipt;
  samplingRegime?: string;
  modelConfigHash?: string;
  extractorVersion?: string;
  datasetSchemaVersion?: string;
  evaluatedAt?: string;
  patch?: string;
  simulator?: SimulatorComparisonOptions;
}

export interface SimulatorComparisonOptions {
  base?: Omit<SimulationInput, "build" | "target">;
  defaultBuild?: Build;
  candidateBuild?: Build;
  targets?: Target[];
  metric?: "damage" | "ttk";
  shrinkage?: number;
  obsDelta?: number;
}

export interface PublishBuildEvidenceOptions extends EvaluateBuildOptions {
  checkpoints: DecisionCheckpointInput[];
  minuteFrames: MinuteParityPointInput[];
}

export interface SurvivalScalingPoint {
  minute: number;
  parityWinProb: number;
  ci95: [number, number];
  gamesReachingMinute: number;
  gamesInParityBand: number;
  empiricalEndHazard: number;
  survivalContextualized: true;
}

export interface EpistemicTrustFlag {
  code: string;
  severity: TrustSeverity;
  message: string;
  metricValue: number;
  threshold: number;
}

export interface FalsificationGateReceipt {
  status: FalsificationGateStatus;
  passed: boolean;
  estimate: number | null;
  ci95: [number | null, number | null];
  se: number | null;
  detail: string;
  metricValue: number | null;
  threshold: number | null;
  coversZero?: boolean;
  meanEstimate?: number | null;
  recovered?: boolean;
  biasDetected?: boolean;
  nullPassed?: boolean;
  distortionDetected?: boolean;
}

export interface FalsificationSuiteReceipt {
  futureTruncation: FalsificationGateReceipt;
  laggedAdjustmentNco: FalsificationGateReceipt;
  nextMatchNco: FalsificationGateReceipt;
  labelPermutation: FalsificationGateReceipt;
  plantedEffect: FalsificationGateReceipt;
  costDelayNull: FalsificationGateReceipt;
  allPassed: boolean;
}

export interface TargetPopulation {
  description: string;
  dominantContext: string;
  nRaw: number;
  nEligible: number;
  nEffTreated: number;
  nEffControl: number;
  maxAbsWeightedSmd: number;
  balancePassed: boolean;
  exclusionCounts: Record<string, number>;
  stratifiedExclusions: Record<string, number>;
}

export interface BuildEstimate {
  deltaWinProb: number;
  ci95: [number, number];
  se: number;
  uncertaintyAvailable: boolean;
  rawDiff: number;
}

export type SimulatorComparisonSummary =
  | { status: "unsupported"; reason: string }
  | { status: "unavailable"; reason: string }
  | {
      status: "compared";
      label: typeof SIMULATOR_RESIDUAL_LABEL;
      obsDelta: number;
      simPredictedDelta: number;
      shrunkResidual: number;
      shrinkage: number;
      metric: "damage" | "ttk";
      count: number;
      medianRelativeDelta: number;
      buildAWinRate: number;
    };

export interface BuildEvidenceProvenance {
  patch: string;
  samplingRegime: string;
  modelConfigHash: string;
  extractorVersion: string;
  datasetSchemaVersion: string;
  evaluatedAt: string;
}

export interface BuildEvidenceArtifact {
  schemaVersion: typeof BUILD_EVIDENCE_SCHEMA_VERSION;
  artifactSha256: string;
  status: BuildEvidenceStatus;
  fork: ForkSpec;
  estimate: BuildEstimate;
  methodBadge: MethodBadge;
  hindsight: false;
  targetPopulation: TargetPopulation;
  falsification: FalsificationSuiteReceipt;
  trustFlags: EpistemicTrustFlag[];
  nonCausalDisclaimer: typeof NON_CAUSAL_DISCLAIMER;
  survivalScaling: SurvivalScalingPoint[];
  simulatorComparison: SimulatorComparisonSummary;
  provenance: BuildEvidenceProvenance;
}

export interface BuildEvidenceBundle {
  schemaVersion: typeof BUILD_EVIDENCE_SCHEMA_VERSION;
  artifactSha256: string;
  evaluatedAt: string;
  artifacts: BuildEvidenceArtifact[];
}

export function isYunaraChampion(fork: Pick<ForkSpec, "championId" | "championName">): boolean {
  if (fork.championId === YUNARA_CHAMPION_ID) return true;
  return (fork.championName ?? "").trim().toLowerCase() === "yunara";
}

export function evaluateBuildFork(
  checkpoints: DecisionCheckpointInput[],
  minuteFrames: MinuteParityPointInput[],
  fork: ForkSpec,
  options: EvaluateBuildOptions = {},
): BuildEvidenceArtifact {
  const evaluatedAt = options.evaluatedAt ?? "1970-01-01T00:00:00.000Z";
  const atoOpts = atoOptions(options);
  const nEffThreshold = options.nEffThreshold ?? DEFAULT_NEFF_THRESHOLD;
  const smdThreshold = options.smdThreshold ?? SMD_BALANCE_THRESHOLD;
  const coverageThreshold = options.lobbyRankCoverageThreshold ?? 0.5;
  const exclusionThreshold = options.stratumExclusionThreshold ?? 0.25;
  const ncoTolerance = options.ncoTolerance ?? DEFAULT_NCO_TOLERANCE;

  const matched = checkpointsForFork(checkpoints, fork);
  const eligible = matched.filter((row) => row.eligible !== false);
  const records = eligible.map((row) => toPrimaryRecord(row, fork));
  const ato = estimatePairwiseAto(records, atoOpts);
  const rawDiff = unweightedDiff(records);
  const usable = atoUsable(ato);

  const falsification = runFalsificationSuite(eligible, records, fork, options, atoOpts, ncoTolerance);
  const survivalScaling = computeSurvivalScalingCurve(minuteFrames, {
    minutes: options.survivalMinutes,
    parityGoldBand: options.parityGoldBand,
  });
  const simulatorComparison = computeYunaraSimulatorSummary(fork, {
    ...options.simulator,
    obsDelta: options.simulator?.obsDelta ?? finiteOr(ato.estimate, 0),
    shrinkage: options.simulator?.shrinkage ?? options.shrinkage,
    defaultBuild: options.simulator?.defaultBuild ?? buildFromItem("default-core", fork.defaultCoreItemId),
    candidateBuild: options.simulator?.candidateBuild ?? buildFromItem("candidate", fork.candidateItemId),
    targets: options.simulator?.targets ?? fixtureTargets,
    base: options.simulator?.base ?? DEFAULT_YUNARA_BASE,
  });

  const exclusions = tallyExclusions(matched);
  const nRaw = matched.length;
  const nEligible = eligible.length;
  const exclusionRate = nRaw === 0 ? 0 : (nRaw - nEligible) / nRaw;
  const lobbyRankCoverage = coverageOf(eligible);
  const minNeff = Math.min(ato.nEffTreated, ato.nEffControl);
  const balancePassed = ato.balancePassed && Number.isFinite(ato.maxAbsWeightedSmd)
    && ato.maxAbsWeightedSmd <= smdThreshold;

  const trustFlags = collectTrustFlags({
    minNeff,
    nEffThreshold,
    maxAbsWeightedSmd: ato.maxAbsWeightedSmd,
    smdThreshold,
    uncertaintyAvailable: usable,
    lobbyRankCoverage,
    coverageThreshold,
    exclusionRate,
    exclusionThreshold,
    falsification,
  });

  const blocker = trustFlags.some((flag) => flag.severity === "blocker");
  const failedGate = hasFailedGate(falsification);
  const publishedQuality = usable && balancePassed && falsification.allPassed && !blocker;
  let status: BuildEvidenceStatus = "published";
  if (failedGate) status = "failed-falsification";
  else if (!publishedQuality) status = "insufficient-evidence";

  const methodBadge = chooseMethodBadge({
    publishedQuality: status === "published" && publishedQuality,
    patchShock: options.patchShockReceipt,
    simulatorStatus: simulatorComparison.status,
  });

  const artifact: BuildEvidenceArtifact = {
    schemaVersion: BUILD_EVIDENCE_SCHEMA_VERSION,
    artifactSha256: "",
    status,
    fork: { ...fork },
    estimate: {
      deltaWinProb: finiteOr(ato.estimate, 0),
      ci95: [finiteOr(ato.ci95[0], 0), finiteOr(ato.ci95[1], 0)],
      se: finiteOr(ato.standardError, 0),
      uncertaintyAvailable: usable,
      rawDiff: finiteOr(rawDiff, 0),
    },
    methodBadge,
    hindsight: false,
    targetPopulation: {
      description:
        `Pairwise ${fork.defaultCoreItemId} vs ${fork.candidateItemId} for champion ${fork.championId} ${fork.role} ${fork.slot}`,
      dominantContext: `${fork.role} ${fork.slot} patch=${fork.frozenFromPatch}`,
      nRaw,
      nEligible,
      nEffTreated: ato.nEffTreated,
      nEffControl: ato.nEffControl,
      maxAbsWeightedSmd: finiteOr(ato.maxAbsWeightedSmd, Number.POSITIVE_INFINITY),
      balancePassed,
      exclusionCounts: exclusions.counts,
      stratifiedExclusions: exclusions.stratified,
    },
    falsification,
    trustFlags,
    nonCausalDisclaimer: NON_CAUSAL_DISCLAIMER,
    survivalScaling,
    simulatorComparison,
    provenance: {
      patch: options.patch ?? fork.frozenFromPatch,
      samplingRegime: options.samplingRegime ?? "supplied-checkpoints",
      modelConfigHash: options.modelConfigHash ?? sha256Canonical(atoOpts),
      extractorVersion: options.extractorVersion ?? "evaluate-builds-v1",
      datasetSchemaVersion: options.datasetSchemaVersion ?? "rift-delta-decision-checkpoint-v1",
      evaluatedAt,
    },
  };
  artifact.artifactSha256 = fingerprintArtifact(artifact);
  return artifact;
}

export function publishBuildEvidenceBundle(
  forks: ForkSpec[],
  options: PublishBuildEvidenceOptions,
): BuildEvidenceBundle {
  const evaluatedAt = options.evaluatedAt ?? "1970-01-01T00:00:00.000Z";
  const artifacts = forks.map((fork) =>
    evaluateBuildFork(options.checkpoints, options.minuteFrames, fork, { ...options, evaluatedAt }),
  );
  const bundle: BuildEvidenceBundle = {
    schemaVersion: BUILD_EVIDENCE_SCHEMA_VERSION,
    artifactSha256: "",
    evaluatedAt,
    artifacts,
  };
  bundle.artifactSha256 = fingerprintBundle(bundle);
  return bundle;
}

export function runLaggedAdjustmentNco(
  checkpoints: DecisionCheckpointInput[],
  fork: ForkSpec,
  options: AtoOptions & { ncoTolerance?: number } = {},
): FalsificationGateReceipt {
  const tolerance = options.ncoTolerance ?? DEFAULT_NCO_TOLERANCE;
  const rows = checkpoints.filter((row) =>
    row.eligible !== false
    && row.laggedCovariates !== undefined
    && Number.isFinite(row.valueAtDecision)
    && Number.isFinite(row.valueLagged10),
  );
  if (rows.length === 0) {
    return gate("failed", "empty lagged-adjustment input", { threshold: tolerance });
  }
  const records: AtoRecord[] = rows.map((row) => ({
    matchId: row.matchId,
    puuid: row.puuid,
    treatment: treatmentOf(row, fork),
    outcome: (row.valueAtDecision ?? 0) - (row.valueLagged10 ?? 0),
    covariates: row.laggedCovariates ?? {},
    stratum: row.stratum,
    gold: row.gold,
    futureGold: row.futureGold,
  }));
  const estimate = estimatePairwiseAto(records, options);
  if (!atoUsable(estimate)) {
    return gate("failed", "lagged-adjustment NCO was not estimable", {
      estimate,
      threshold: tolerance,
    });
  }
  const significant = excludesZero(estimate.ci95) && Math.abs(estimate.estimate) > tolerance;
  if (significant) {
    return gate("failed", "lagged-adjustment NCO detected pre-buy trajectory confounding", {
      estimate,
      threshold: tolerance,
      metricValue: estimate.estimate,
    });
  }
  return gate("passed", "lagged-adjustment NCO consistent with a null trajectory effect", {
    estimate,
    threshold: tolerance,
    metricValue: estimate.estimate,
  });
}

export function runNextMatchNco(
  checkpoints: DecisionCheckpointInput[],
  fork: ForkSpec,
  options: AtoOptions & { ncoTolerance?: number } = {},
): FalsificationGateReceipt {
  const tolerance = options.ncoTolerance ?? DEFAULT_NCO_TOLERANCE;
  const rows = checkpoints.filter((row) =>
    row.eligible !== false && row.nextMatchWin !== null && row.nextMatchWin !== undefined
    && Number.isFinite(row.nextMatchWin),
  );
  const treated = rows.some((row) => treatmentOf(row, fork) === 1);
  const control = rows.some((row) => treatmentOf(row, fork) === 0);
  if (rows.length < 8 || !treated || !control) {
    return gate("unavailable", "insufficient paired next-match observations", { threshold: tolerance });
  }
  const records: AtoRecord[] = rows.map((row) => ({
    matchId: row.matchId,
    puuid: row.puuid,
    treatment: treatmentOf(row, fork),
    outcome: row.nextMatchWin ?? 0,
    covariates: row.nextMatchCovariates ?? (Number.isFinite(row.preMatchRank) ? { rank: row.preMatchRank ?? 0 } : {}),
    stratum: row.stratum,
    gold: row.gold,
    futureGold: row.futureGold,
  }));
  const estimate = estimatePairwiseAto(records, options);
  if (!atoUsable(estimate)) {
    return gate("unavailable", "next-match NCO was not estimable", { estimate, threshold: tolerance });
  }
  const significant = excludesZero(estimate.ci95) && Math.abs(estimate.estimate) > tolerance;
  if (significant) {
    return gate("failed", "next-match NCO detected persistent player-skill confounding", {
      estimate,
      threshold: tolerance,
      metricValue: estimate.estimate,
    });
  }
  return gate("passed", "next-match NCO consistent with a null carry-over effect", {
    estimate,
    threshold: tolerance,
    metricValue: estimate.estimate,
  });
}

export function computeSurvivalScalingCurve(
  minuteFrames: MinuteParityPointInput[],
  options: { minutes?: number[]; parityGoldBand?: number } = {},
): SurvivalScalingPoint[] {
  const band = options.parityGoldBand ?? DEFAULT_PARITY_GOLD_BAND;
  const durations = new Map<string, number>();
  for (const frame of minuteFrames) {
    const previous = durations.get(frame.matchId);
    const duration = Number.isFinite(frame.gameDurationMinutes) ? frame.gameDurationMinutes : 0;
    if (previous === undefined || duration > previous) durations.set(frame.matchId, duration);
  }
  const minutes = options.minutes?.slice().sort((left, right) => left - right)
    ?? uniqueMinutes(minuteFrames);
  return minutes.map((minute) => {
    const reaching = [...durations.entries()].filter(([, duration]) => duration >= minute).map(([id]) => id);
    const reachingSet = new Set(reaching);
    const alivePrevious = [...durations.entries()]
      .filter(([, duration]) => duration >= minute - 1)
      .map(([id]) => id);
    const ended = alivePrevious.filter((id) => (durations.get(id) ?? 0) < minute);
    const empiricalEndHazard = alivePrevious.length === 0 ? 0 : ended.length / alivePrevious.length;

    const atMinute = latestFramePerMatch(
      minuteFrames.filter((frame) => frame.minute === minute && reachingSet.has(frame.matchId)),
    );
    const parity = atMinute.filter((frame) => inParityBand(frame, band));
    const clustered = clusteredMean(parity.map((frame) => ({ matchId: frame.matchId, y: frame.y })));
    return {
      minute,
      parityWinProb: clustered.mean,
      ci95: clustered.ci95,
      gamesReachingMinute: reaching.length,
      gamesInParityBand: parity.length,
      empiricalEndHazard,
      survivalContextualized: true,
    };
  });
}

export function computeYunaraSimulatorSummary(
  fork: Pick<ForkSpec, "championId" | "championName" | "defaultCoreItemId" | "candidateItemId">,
  options: SimulatorComparisonOptions = {},
): SimulatorComparisonSummary {
  if (!isYunaraChampion(fork)) {
    return { status: "unsupported", reason: SIMULATOR_UNSUPPORTED_REASON };
  }
  const targets = options.targets ?? [];
  const defaultBuild = options.defaultBuild ?? buildFromItem("default-core", fork.defaultCoreItemId);
  const candidateBuild = options.candidateBuild ?? buildFromItem("candidate", fork.candidateItemId);
  if (targets.length === 0) {
    return { status: "unavailable", reason: "Simulator targets were not supplied" };
  }
  const metric = options.metric ?? "damage";
  const comparison = compareAcrossSamples(
    options.base ?? DEFAULT_YUNARA_BASE,
    candidateBuild,
    defaultBuild,
    targets,
    { metric, includeEvents: false },
  );
  const obsDelta = options.obsDelta ?? 0;
  const simPredictedDelta = comparison.medianRelativeDelta / 100;
  const shrinkage = clamp01(options.shrinkage ?? DEFAULT_SHRINKAGE);
  return {
    status: "compared",
    label: SIMULATOR_RESIDUAL_LABEL,
    obsDelta,
    simPredictedDelta,
    shrunkResidual: shrinkage * (obsDelta - simPredictedDelta),
    shrinkage,
    metric,
    count: comparison.count,
    medianRelativeDelta: comparison.medianRelativeDelta,
    buildAWinRate: comparison.buildAWinRate,
  };
}

export function fingerprintArtifact(artifact: BuildEvidenceArtifact): string {
  return sha256Canonical({ ...artifact, artifactSha256: undefined });
}

export function fingerprintBundle(bundle: BuildEvidenceBundle): string {
  return sha256Canonical({
    schemaVersion: bundle.schemaVersion,
    evaluatedAt: bundle.evaluatedAt,
    artifacts: bundle.artifacts.map((artifact) => artifact.artifactSha256),
  });
}

export function verifyBuildEvidenceBundle(bundle: BuildEvidenceBundle): boolean {
  if (bundle.schemaVersion !== BUILD_EVIDENCE_SCHEMA_VERSION) return false;
  if (bundle.artifactSha256 !== fingerprintBundle(bundle)) return false;
  return bundle.artifacts.every((artifact) =>
    artifact.schemaVersion === BUILD_EVIDENCE_SCHEMA_VERSION
    && artifact.nonCausalDisclaimer === NON_CAUSAL_DISCLAIMER
    && artifact.hindsight === false
    && artifact.artifactSha256 === fingerprintArtifact(artifact),
  );
}

function runFalsificationSuite(
  eligible: DecisionCheckpointInput[],
  records: AtoRecord[],
  fork: ForkSpec,
  options: EvaluateBuildOptions,
  atoOpts: AtoOptions,
  ncoTolerance: number,
): FalsificationSuiteReceipt {
  const futureTruncationPassed = options.futureTruncationPassed ??
    eligible.every((row) => row.futureTruncationPassed !== false);
  const futureTruncation = futureTruncationPassed
    ? gate("passed", "extraction manifest reported future truncation", {})
    : gate("failed", "extraction manifest failed future truncation", {});

  const laggedAdjustmentNco = runLaggedAdjustmentNco(eligible, fork, { ...atoOpts, ncoTolerance });
  const nextMatchNco = runNextMatchNco(eligible, fork, { ...atoOpts, ncoTolerance });

  const permutation = runLabelPermutationTest(records, {
    ...atoOpts,
    permutations: options.permutations ?? DEFAULT_PERMUTATIONS,
  });
  const labelPermutation = permutationReceipt(permutation);

  const plantedTau = options.plantedTau ?? DEFAULT_PLANTED_TAU;
  const planted = runPlantedEffectReplay(records, plantedTau, { ...atoOpts, confounder: true });
  const plantedEffect = plantedReceipt(planted, plantedTau);

  const costDelay = runCostDelayNullTest(records, options.costDelayGold ?? DEFAULT_COST_DELAY_GOLD, atoOpts);
  const costDelayNull = costDelayReceipt(costDelay);

  const allPassed = futureTruncation.passed
    && laggedAdjustmentNco.passed
    && (nextMatchNco.passed || nextMatchNco.status === "unavailable")
    && labelPermutation.passed
    && plantedEffect.passed
    && costDelayNull.passed;

  return {
    futureTruncation,
    laggedAdjustmentNco,
    nextMatchNco,
    labelPermutation,
    plantedEffect,
    costDelayNull,
    allPassed,
  };
}

function checkpointsForFork(rows: DecisionCheckpointInput[], fork: ForkSpec): DecisionCheckpointInput[] {
  return rows.filter((row) => {
    if (row.championId !== undefined && row.championId !== fork.championId) {
      const sameName = (row.championName ?? "").trim().toLowerCase() === (fork.championName ?? "").trim().toLowerCase()
        && (row.championName ?? "").length > 0;
      if (!sameName && !(isYunaraChampion(fork) && isYunaraChampion({
        championId: row.championId,
        championName: row.championName,
      }))) return false;
    }
    if (row.role !== undefined && normalizeRole(row.role) !== normalizeRole(fork.role)) return false;
    if (row.slot !== undefined && row.slot !== fork.slot) return false;
    if (row.chosenItemId !== undefined
      && row.chosenItemId !== fork.defaultCoreItemId
      && row.chosenItemId !== fork.candidateItemId) return false;
    return true;
  });
}

function toPrimaryRecord(row: DecisionCheckpointInput, fork: ForkSpec): AtoRecord {
  return {
    matchId: row.matchId,
    puuid: row.puuid,
    treatment: treatmentOf(row, fork),
    outcome: outcomeOf(row),
    covariates: row.covariates ?? {},
    stratum: row.stratum,
    gold: row.gold,
    futureGold: row.futureGold,
  };
}

function treatmentOf(row: DecisionCheckpointInput, fork: ForkSpec): 0 | 1 {
  if (row.treatment === 0 || row.treatment === 1) return row.treatment;
  if (row.chosenItemId === fork.candidateItemId) return 1;
  return 0;
}

function outcomeOf(row: DecisionCheckpointInput): number {
  if (Number.isFinite(row.outcome)) return row.outcome as number;
  if (Number.isFinite(row.win)) return row.win as number;
  return 0;
}

function unweightedDiff(records: AtoRecord[]): number {
  const treated = records.filter((row) => row.treatment === 1);
  const control = records.filter((row) => row.treatment === 0);
  if (treated.length === 0 || control.length === 0) return Number.NaN;
  const mean = (rows: AtoRecord[]) => rows.reduce((sum, row) => sum + row.outcome, 0) / rows.length;
  return mean(treated) - mean(control);
}

function tallyExclusions(rows: DecisionCheckpointInput[]): {
  counts: Record<string, number>;
  stratified: Record<string, number>;
} {
  const counts: Record<string, number> = {};
  const stratified: Record<string, number> = {};
  for (const row of rows) {
    if (row.eligible !== false) continue;
    const reasons = row.exclusionReasons?.length ? row.exclusionReasons : ["ineligible"];
    for (const reason of reasons) {
      counts[reason] = (counts[reason] ?? 0) + 1;
      const key = `${row.stratum ?? "unstratified"}:${reason}`;
      stratified[key] = (stratified[key] ?? 0) + 1;
    }
  }
  return { counts, stratified };
}

function coverageOf(rows: DecisionCheckpointInput[]): number {
  if (rows.length === 0) return 0;
  const explicit = rows
    .map((row) => row.lobbyRankCoverage)
    .filter((value): value is number => Number.isFinite(value));
  if (explicit.length === rows.length) {
    return explicit.reduce((sum, value) => sum + value, 0) / rows.length;
  }
  const ranked = rows.filter((row) => Number.isFinite(row.preMatchRank)).length;
  return ranked / rows.length;
}

function collectTrustFlags(input: {
  minNeff: number;
  nEffThreshold: number;
  maxAbsWeightedSmd: number;
  smdThreshold: number;
  uncertaintyAvailable: boolean;
  lobbyRankCoverage: number;
  coverageThreshold: number;
  exclusionRate: number;
  exclusionThreshold: number;
  falsification: FalsificationSuiteReceipt;
}): EpistemicTrustFlag[] {
  const flags: EpistemicTrustFlag[] = [];
  if (input.minNeff < input.nEffThreshold) {
    flags.push({
      code: "low-neff",
      severity: input.minNeff < input.nEffThreshold / 2 ? "blocker" : "warning",
      message: "Effective overlap-weighted sample is below the publication threshold.",
      metricValue: input.minNeff,
      threshold: input.nEffThreshold,
    });
  }
  if (!(input.maxAbsWeightedSmd <= input.smdThreshold)) {
    flags.push({
      code: "smd-imbalance",
      severity: "blocker",
      message: "Overlap-weighted standardized mean difference exceeds 0.10.",
      metricValue: input.maxAbsWeightedSmd,
      threshold: input.smdThreshold,
    });
  }
  if (!input.uncertaintyAvailable) {
    flags.push({
      code: "uncertainty-unavailable",
      severity: "blocker",
      message: "Clustered uncertainty is unavailable for this comparison.",
      metricValue: 0,
      threshold: 1,
    });
  }
  if (input.lobbyRankCoverage < input.coverageThreshold) {
    flags.push({
      code: "low-lobby-rank-coverage",
      severity: "warning",
      message: "Lobby rank coverage is below the trust threshold.",
      metricValue: input.lobbyRankCoverage,
      threshold: input.coverageThreshold,
    });
  }
  if (input.exclusionRate > input.exclusionThreshold) {
    flags.push({
      code: "high-stratum-exclusion",
      severity: "warning",
      message: "Stratum exclusion or inventory-ambiguity rate is high.",
      metricValue: input.exclusionRate,
      threshold: input.exclusionThreshold,
    });
  }
  const gates: Array<[keyof Omit<FalsificationSuiteReceipt, "allPassed">, string]> = [
    ["futureTruncation", "falsification-future-truncation"],
    ["laggedAdjustmentNco", "falsification-lagged-adjustment-nco"],
    ["nextMatchNco", "falsification-next-match-nco"],
    ["labelPermutation", "falsification-label-permutation"],
    ["plantedEffect", "falsification-planted-effect"],
    ["costDelayNull", "falsification-cost-delay-null"],
  ];
  for (const [key, code] of gates) {
    const receipt = input.falsification[key];
    if (receipt.status === "failed") {
      flags.push({
        code,
        severity: "blocker",
        message: receipt.detail,
        metricValue: receipt.metricValue ?? 0,
        threshold: receipt.threshold ?? 0,
      });
    } else if (receipt.status === "unavailable" && key === "nextMatchNco") {
      flags.push({
        code,
        severity: "warning",
        message: receipt.detail,
        metricValue: 0,
        threshold: 8,
      });
    }
  }
  return flags;
}

function chooseMethodBadge(input: {
  publishedQuality: boolean;
  patchShock?: PatchShockReceipt;
  simulatorStatus: SimulatorComparisonSummary["status"];
}): MethodBadge {
  const passingShock = input.patchShock?.passed === true;
  if (input.publishedQuality && passingShock) return "patch-shock-validated";
  if (input.publishedQuality) return "overlap-weighted-ato";
  if (input.simulatorStatus === "compared") return "mechanistic-simulation";
  return "observed-association";
}

function hasFailedGate(suite: FalsificationSuiteReceipt): boolean {
  return [
    suite.futureTruncation,
    suite.laggedAdjustmentNco,
    suite.nextMatchNco,
    suite.labelPermutation,
    suite.plantedEffect,
    suite.costDelayNull,
  ].some((gate) => gate.status === "failed");
}

function permutationReceipt(result: LabelPermutationResult): FalsificationGateReceipt {
  const status: FalsificationGateStatus = result.passed ? "passed" : "failed";
  return {
    status,
    passed: result.passed,
    estimate: finiteOrNull(result.meanEstimate),
    ci95: [finiteOrNull(result.quantile025), finiteOrNull(result.quantile975)],
    se: null,
    detail: result.passed
      ? "Label permutation interval covers zero"
      : "Label permutation failed 0-centering",
    metricValue: finiteOrNull(result.meanEstimate),
    threshold: 0.03,
    coversZero: result.coversZero,
    meanEstimate: finiteOrNull(result.meanEstimate),
  };
}

function plantedReceipt(result: PlantedEffectResult, tau: number): FalsificationGateReceipt {
  return {
    status: result.passed ? "passed" : "failed",
    passed: result.passed,
    estimate: finiteOrNull(result.unconfounded.estimate),
    ci95: [finiteOrNull(result.unconfounded.ci95[0]), finiteOrNull(result.unconfounded.ci95[1])],
    se: finiteOrNull(result.unconfounded.standardError),
    detail: result.passed
      ? `Planted effect ${tau} recovered`
      : "Planted-effect replay failed recovery or bias detection",
    metricValue: finiteOrNull(result.unconfounded.estimate),
    threshold: tau,
    recovered: result.recovered,
    biasDetected: result.biasDetected,
  };
}

function costDelayReceipt(result: CostDelayNullResult): FalsificationGateReceipt {
  return {
    status: result.passed ? "passed" : "failed",
    passed: result.passed,
    estimate: finiteOrNull(result.preDecision.estimate),
    ci95: [finiteOrNull(result.preDecision.ci95[0]), finiteOrNull(result.preDecision.ci95[1])],
    se: finiteOrNull(result.preDecision.standardError),
    detail: result.passed
      ? "Cost-delay null held and immortal-time distortion was detected"
      : "Cost-delay null test failed",
    metricValue: finiteOrNull(result.preDecision.estimate),
    threshold: 0.04,
    nullPassed: result.nullPassed,
    distortionDetected: result.distortionDetected,
  };
}

function gate(
  status: FalsificationGateStatus,
  detail: string,
  extras: {
    estimate?: AtoEstimate;
    threshold?: number;
    metricValue?: number;
  },
): FalsificationGateReceipt {
  const estimate = extras.estimate;
  return {
    status,
    passed: status === "passed",
    estimate: finiteOrNull(estimate?.estimate),
    ci95: [finiteOrNull(estimate?.ci95[0]), finiteOrNull(estimate?.ci95[1])],
    se: finiteOrNull(estimate?.standardError),
    detail,
    metricValue: finiteOrNull(extras.metricValue ?? estimate?.estimate),
    threshold: extras.threshold ?? null,
  };
}

function atoOptions(options: EvaluateBuildOptions): AtoOptions {
  return {
    kFolds: options.kFolds ?? 5,
    seed: options.seed ?? 8,
    smdThreshold: options.smdThreshold ?? SMD_BALANCE_THRESHOLD,
    propensityLambda: options.propensityLambda,
    outcomeLambda: options.outcomeLambda,
    calibratePropensity: options.calibratePropensity,
    outcomeModel: options.outcomeModel,
  };
}

function atoUsable(result: AtoEstimate): boolean {
  return result.uncertaintyAvailable
    && Number.isFinite(result.estimate)
    && Number.isFinite(result.standardError)
    && result.ci95.every(Number.isFinite)
    && result.nEffTreated > 0
    && result.nEffControl > 0;
}

function excludesZero(ci: [number, number]): boolean {
  return Number.isFinite(ci[0]) && Number.isFinite(ci[1]) && (ci[0] > 0 || ci[1] < 0);
}

function uniqueMinutes(frames: MinuteParityPointInput[]): number[] {
  return [...new Set(frames.map((frame) => frame.minute))].sort((left, right) => left - right);
}

function latestFramePerMatch(frames: MinuteParityPointInput[]): MinuteParityPointInput[] {
  const byMatch = new Map<string, MinuteParityPointInput>();
  for (const frame of frames) {
    const previous = byMatch.get(frame.matchId);
    if (!previous) byMatch.set(frame.matchId, frame);
  }
  return [...byMatch.values()].sort((left, right) => left.matchId < right.matchId ? -1 : left.matchId > right.matchId ? 1 : 0);
}

function inParityBand(frame: MinuteParityPointInput, band: number): boolean {
  if (frame.inParityBand !== undefined) return frame.inParityBand;
  return Math.abs(frame.teamGoldDiff ?? 0) <= band;
}

function clusteredMean(rows: Array<{ matchId: string; y: number }>): { mean: number; ci95: [number, number]; se: number } {
  const n = rows.length;
  if (n === 0) return { mean: 0, ci95: [0, 0], se: 0 };
  const mean = rows.reduce((sum, row) => sum + row.y, 0) / n;
  const phi = rows.map((row) => row.y - mean);
  const groups = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    groups.set(rows[i]!.matchId, (groups.get(rows[i]!.matchId) ?? 0) + phi[i]!);
  }
  const g = groups.size;
  const clustered = g < 2
    ? phi.reduce((sum, value) => sum + value * value, 0) / Math.max(1, n * (n - 1))
    : (g / (g - 1)) * [...groups.values()].reduce((meat, sum) => meat + sum * sum, 0) / (n * n);
  const se = Math.sqrt(Math.max(0, clustered));
  return { mean, se, ci95: [mean - Z95 * se, mean + Z95 * se] };
}

function buildFromItem(name: string, itemId: number): Build {
  const itemIds = YUNARA_CORE_ITEMS.includes(itemId) ? [itemId] : [...YUNARA_CORE_ITEMS, itemId];
  return { name, itemIds };
}

function normalizeRole(value: string): string {
  const role = value.toUpperCase();
  if (role === "MID") return "MIDDLE";
  if (role === "BOT" || role === "CARRY") return "BOTTOM";
  if (role === "SUPPORT") return "UTILITY";
  return role;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? value as number : fallback;
}

function finiteOrNull(value: number | undefined): number | null {
  return Number.isFinite(value) ? value as number : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SHRINKAGE;
  return Math.min(1, Math.max(0, value));
}

export function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value), (_key, nested) =>
    typeof nested === "number" && !Number.isFinite(nested) ? null : nested,
  );
}

function sortValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) sorted[key] = sortValue(record[key]);
  }
  return sorted;
}

function jsonNumberReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

export async function runEvaluateBuildsCli(argv: string[]): Promise<BuildEvidenceBundle> {
  const { values } = parseArgs({
    args: argv,
    options: {
      checkpoints: { type: "string" },
      frames: { type: "string" },
      forks: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
  });
  if (!values.checkpoints || !values.frames || !values.forks || !values.out) {
    throw new Error(
      "Usage: pnpm exec tsx tools/analytics/evaluate-builds.ts --checkpoints <ndjson> --frames <ndjson> --forks <json> --out <bundle.json>",
    );
  }
  const [checkpoints, minuteFrames, forks] = await Promise.all([
    readNdjson<DecisionCheckpointInput>(values.checkpoints),
    readNdjson<MinuteParityPointInput>(values.frames),
    readForks(values.forks),
  ]);
  const bundle = publishBuildEvidenceBundle(forks, { checkpoints, minuteFrames });
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(resolve(values.out), `${JSON.stringify(bundle, jsonNumberReplacer, 2)}\n`, "utf8");
  return bundle;
}

async function readNdjson<T>(path: string): Promise<T[]> {
  const text = await readFile(resolve(path), "utf8");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

async function readForks(path: string): Promise<ForkSpec[]> {
  const parsed: unknown = JSON.parse(await readFile(resolve(path), "utf8"));
  if (Array.isArray(parsed)) return parsed as ForkSpec[];
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { forks?: unknown }).forks)) {
    return (parsed as { forks: ForkSpec[] }).forks;
  }
  return [parsed as ForkSpec];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runEvaluateBuildsCli(process.argv.slice(2)).then((bundle) => {
    const first = bundle.artifacts[0];
    console.log(
      JSON.stringify({
        schemaVersion: bundle.schemaVersion,
        artifactSha256: bundle.artifactSha256,
        n: bundle.artifacts.length,
        status: first?.status,
        methodBadge: first?.methodBadge,
      }),
    );
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
