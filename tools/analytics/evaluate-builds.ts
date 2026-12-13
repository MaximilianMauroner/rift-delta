import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
import {
  datasetForkId,
  validateExtractedDataset,
  type DatasetManifest,
  type DatasetSplit,
  type ExtractedDecisionCheckpointRecord,
  type ExtractedMinuteFrameRecord,
  type StateModelArtifact,
  type TreatmentArm,
} from "./dataset-schema.ts";
import { ROLE_ORDER, swapTeamPerspective } from "./state-features.ts";
import { scoreStateModel } from "./train-state-model.ts";
import {
  parseBuildEvidenceArtifact,
  REQUIRED_FALSIFICATION_GATES,
  type BuildEvidenceArtifact as PublishedBuildEvidenceArtifact,
} from "../../src/domains/dps/evidence-contract.ts";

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

const Z95 = 1.95996398454;
const MINUTE_MS = 60_000;
const SLOT_INDEX: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
};
export type ExtendedTreatmentArm = TreatmentArm | "component";
export const MULTI_ARM_LABELS = ["A", "B", "waited", "component", "other"] as const;
export type MultiArmLabel = (typeof MULTI_ARM_LABELS)[number];
const PAIRWISE_ARM_EXCLUSIONS: Record<Exclude<ExtendedTreatmentArm, "A" | "B">, string> = {
  waited: "waited_not_in_pairwise_arm",
  component: "component_not_in_pairwise_arm",
  other: "chose_other_not_in_pairwise_arm",
  unassigned: "unassigned_not_in_pairwise_arm",
};
const BLUE_TEAM = 100;
const RED_TEAM = 200;
const LOBBY_RANK_HEADCOUNT = 10;
export type BuildEvidenceStatus = "published" | "insufficient-evidence" | "failed-falsification";
export type MethodBadge =
  | "observed-association"
  | "overlap-weighted-ato"
  | "patch-shock-validated";
export type FalsificationGateStatus = "passed" | "failed" | "unavailable";
export type TrustSeverity = "warning" | "blocker";

export interface DecisionCheckpointInput {
  forkId?: string;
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
  treatmentArm?: ExtendedTreatmentArm;
  teamId?: number;
  participantId?: number;
}

export interface MinuteParityPointInput {
  matchId: string;
  minute: number;
  y: number;
  teamGoldDiff?: number;
  inParityBand?: boolean;
  gameDurationMinutes: number;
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
  defaultCoreName?: string;
  candidateName?: string;
  itemA?: number;
  itemB?: number;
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
  futureTruncationPassed?: boolean;
  patchShockReceipt?: PatchShockReceipt;
  samplingRegime?: string;
  modelConfigHash?: string;
  extractorVersion?: string;
  datasetSchemaVersion?: string;
  evaluatedAt?: string;
  patch?: string;
  evaluationSample?: "test" | "pooled-in-patch";
  pooledInPatchEvaluation?: boolean;
  comparisonMode?: "pairwise" | "multi-arm";
  compareAgainstArm?: "A" | "waited" | "component";
}

export interface MultiArmEstimate {
  arm: MultiArmLabel;
  n: number;
  effectiveN: number;
  rawWinRate: number;
  adjustedWinRate: number;
  deltaVsReference: number;
  se: number;
  ci90: [number, number];
  ci95: [number, number];
}

export interface MultiArmComparisonSummary {
  referenceArm: MultiArmLabel;
  retainedArms: MultiArmLabel[];
  nRetained: number;
  arms: MultiArmEstimate[];
}

export interface PublishBuildEvidenceOptions extends EvaluateBuildOptions {
  checkpoints: DecisionCheckpointInput[];
  minuteFrames: MinuteParityPointInput[];
}

export interface SurvivalScalingPoint {
  minute: number;
  parityWinProb: number | null;
  ci95: [number, number] | null;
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
  provenance: BuildEvidenceProvenance;
  compareAgainstArm?: "A" | "waited" | "component";
  multiArmSummary?: MultiArmComparisonSummary;
}

export interface BuildEvidenceBundle {
  schemaVersion: typeof BUILD_EVIDENCE_SCHEMA_VERSION;
  artifactSha256: string;
  evaluatedAt: string;
  artifacts: BuildEvidenceArtifact[];
  published: PublishedBuildEvidenceArtifact[];
}

export interface ExtractedEvaluationInputs {
  frames: readonly ExtractedMinuteFrameRecord[];
  checkpoints: readonly ExtractedDecisionCheckpointRecord[];
  manifest: DatasetManifest;
}

export interface PublishAdapterOptions {
  parityGoldBand?: number;
  patchShockReceipt?: PatchShockReceipt;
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

  const matched = checkpointsForFork(checkpoints, fork, options);
  const compareAgainst = options.compareAgainstArm ?? "A";
  const multiArmMode = options.comparisonMode === "multi-arm";
  const eligible = matched.filter((row) =>
    row.eligible !== false && pairwiseTreatment(row, fork, compareAgainst) !== null,
  );
  const multiArmEligible = matched.filter((row) => {
    if (row.eligible === false) return false;
    const arm = classifyTreatmentArm(row, fork);
    return arm === "A" || arm === "B" || arm === "waited" || arm === "component";
  });
  const hasNonPairwiseArms = multiArmEligible.some((row) => {
    const arm = classifyTreatmentArm(row, fork);
    return arm === "waited" || arm === "component";
  });
  const multiArmSummary = multiArmMode || hasNonPairwiseArms
    ? evaluateMultiArmComparison(multiArmEligible, fork, {
        ...atoOpts,
        referenceArm: compareAgainst,
      })
    : undefined;
  const records = eligible.map((row) => toPrimaryRecord(row, fork, compareAgainst));
  const ato = estimatePairwiseAto(records, atoOpts);
  const rawDiff = unweightedDiff(records);
  const usable = atoUsable(ato);

  const falsification = runFalsificationSuite(eligible, records, fork, options, atoOpts, ncoTolerance);
  const survivalScaling = computeSurvivalScalingCurve(minuteFrames, {
    minutes: options.survivalMinutes,
    parityGoldBand: options.parityGoldBand,
  });

  const exclusions = tallyExclusions(matched, fork, { multiArmMode, compareAgainst });
  const nRaw = matched.length;
  const nEligible = multiArmMode ? multiArmEligible.length : eligible.length;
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
  if (options.pooledInPatchEvaluation) {
    trustFlags.push({
      code: "pooled-in-patch-evaluation",
      severity: "warning",
      message: "Estimates pooled in-patch splits instead of held-out test.",
      metricValue: 1,
      threshold: 0,
    });
  }

  const blocker = trustFlags.some((flag) => flag.severity === "blocker");
  const failedGate = hasFailedGate(falsification);
  const nextMatchPassed = falsification.nextMatchNco.status === "passed";
  const publishedQuality = usable && balancePassed && falsification.allPassed && nextMatchPassed && !blocker;
  let status: BuildEvidenceStatus = "published";
  if (failedGate) status = "failed-falsification";
  else if (!publishedQuality) status = "insufficient-evidence";

  const methodBadge = chooseMethodBadge({
    status,
    publishedQuality: status === "published" && publishedQuality,
    patchShock: options.patchShockReceipt,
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
      description: multiArmMode
        ? `Multi-arm (${multiArmSummary?.retainedArms.join("/") ?? "A/B/waited/component"}) for champion ${fork.championId} ${fork.role} ${fork.slot}`
        : compareAgainst === "A"
          ? `Pairwise ${fork.defaultCoreItemId} vs ${fork.candidateItemId} for champion ${fork.championId} ${fork.role} ${fork.slot}`
          : `Pairwise ${compareAgainst} vs ${fork.candidateItemId} for champion ${fork.championId} ${fork.role} ${fork.slot}`,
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
    provenance: {
      patch: options.patch ?? fork.frozenFromPatch,
      samplingRegime: options.samplingRegime ?? "supplied-checkpoints",
      modelConfigHash: options.modelConfigHash ?? sha256Canonical(atoOpts),
      extractorVersion: options.extractorVersion ?? "evaluate-builds-v1",
      datasetSchemaVersion: options.datasetSchemaVersion ?? "rift-delta-decision-checkpoint-v1",
      evaluatedAt,
    },
    compareAgainstArm: compareAgainst,
    ...(multiArmSummary ? { multiArmSummary } : {}),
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
  const published = artifacts.map((artifact) =>
    toPublishedBuildEvidenceArtifact(artifact, {
      parityGoldBand: options.parityGoldBand,
      patchShockReceipt: options.patchShockReceipt,
    }),
  );
  const bundle: BuildEvidenceBundle = {
    schemaVersion: BUILD_EVIDENCE_SCHEMA_VERSION,
    artifactSha256: "",
    evaluatedAt,
    artifacts,
    published,
  };
  bundle.artifactSha256 = fingerprintBundle(bundle);
  return bundle;
}

export function publishedSlotIndex(slot: string | number): number {
  if (typeof slot === "number" && Number.isInteger(slot) && slot >= 0) return slot;
  const normalized = String(slot).trim().toLowerCase();
  if (normalized in SLOT_INDEX) return SLOT_INDEX[normalized]!;
  const parsed = Number(normalized);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  return 0;
}

export function toPublishedBuildEvidenceArtifact(
  artifact: BuildEvidenceArtifact,
  options: PublishAdapterOptions = {},
): PublishedBuildEvidenceArtifact {
  const fork = artifact.fork;
  const compareAgainstArm = artifact.compareAgainstArm ?? "A";
  const controlLabel = compareAgainstArm === "waited"
    ? "Waited (held gold)"
    : compareAgainstArm === "component"
      ? "Component purchase"
      : (fork.defaultCoreName ?? `Item ${fork.defaultCoreItemId}`);
  const patchShockReceipt = publishedPatchShock(options.patchShockReceipt);
  const published = {
    schemaVersion: artifact.schemaVersion,
    status: artifact.status,
    compareAgainstArm,
    fork: {
      forkId: fork.forkId,
      championId: fork.championId,
      role: fork.role,
      slot: publishedSlotIndex(fork.slot),
      defaultCoreItemId: fork.defaultCoreItemId,
      defaultCoreName: controlLabel,
      candidateItemId: fork.candidateItemId,
      candidateName: fork.candidateName ?? `Item ${fork.candidateItemId}`,
      frozenFromPatch: fork.frozenFromPatch,
    },
    estimate: {
      deltaWinProb: finiteOrNull(artifact.estimate.deltaWinProb),
      ci95: artifact.estimate.uncertaintyAvailable ? finitePairOrNull(artifact.estimate.ci95) : null,
      se: finiteOrNull(artifact.estimate.se),
      uncertaintyAvailable: artifact.estimate.uncertaintyAvailable,
      rawDiff: finiteOrNull(artifact.estimate.rawDiff),
    },
    methodBadge: artifact.methodBadge,
    hindsight: artifact.hindsight,
    targetPopulation: {
      description: artifact.targetPopulation.description,
      dominantContext: artifact.targetPopulation.dominantContext,
      nRaw: artifact.targetPopulation.nRaw,
      nEligible: artifact.targetPopulation.nEligible,
      nEffTreated: artifact.targetPopulation.nEffTreated,
      nEffControl: artifact.targetPopulation.nEffControl,
      maxAbsWeightedSmd: Number.isFinite(artifact.targetPopulation.maxAbsWeightedSmd)
        ? artifact.targetPopulation.maxAbsWeightedSmd
        : null,
      balancePassed: artifact.targetPopulation.balancePassed,
      exclusionCounts: artifact.targetPopulation.exclusionCounts,
    },
    falsification: REQUIRED_FALSIFICATION_GATES.map((name) => {
      const gate = artifact.falsification[name];
      return { name, status: gate.status, detail: gate.detail };
    }),
    trustFlags: artifact.trustFlags.map((flag) => ({
      code: flag.code,
      severity: flag.severity,
      message: flag.message,
      metricValue: finiteOrNull(flag.metricValue),
      threshold: finiteOrNull(flag.threshold),
    })),
    nonCausalDisclaimer: artifact.nonCausalDisclaimer,
    survivalScaling: {
      survivalContextualized: true as const,
      parityGoldBand: options.parityGoldBand ?? DEFAULT_PARITY_GOLD_BAND,
      points: artifact.survivalScaling.map((point) => ({
        minute: point.minute,
        parityWinProb: finiteOrNull(point.parityWinProb),
        ci95: finitePairOrNull(point.ci95),
        gamesReachingMinute: point.gamesReachingMinute,
        gamesInParityBand: point.gamesInParityBand,
        empiricalEndHazard: point.empiricalEndHazard,
      })),
    },
    provenance: {
      ...artifact.provenance,
      artifactSha256: artifact.artifactSha256,
    },
    ...(patchShockReceipt ? { patchShockReceipt } : {}),
  };
  return parseBuildEvidenceArtifact(published);
}

export function normalizeForkSpec(
  raw: ForkSpec & { itemA?: number; itemB?: number; slot?: string | number },
  fallbackPatch = "",
): ForkSpec {
  const defaultCoreItemId = raw.defaultCoreItemId ?? raw.itemA;
  const candidateItemId = raw.candidateItemId ?? raw.itemB;
  if (!Number.isFinite(defaultCoreItemId) || !Number.isFinite(candidateItemId)) {
    throw new Error("Fork requires defaultCoreItemId/itemA and candidateItemId/itemB");
  }
  const frozenFromPatch = raw.frozenFromPatch?.trim() || fallbackPatch;
  if (!frozenFromPatch) throw new Error("Fork requires frozenFromPatch");
  return {
    forkId: datasetForkId({
      forkId: raw.forkId,
      championId: raw.championId,
      itemA: raw.itemA ?? defaultCoreItemId,
      itemB: raw.itemB ?? candidateItemId,
    }),
    championId: raw.championId,
    ...(raw.championName ? { championName: raw.championName } : {}),
    role: raw.role?.trim() || "BOTTOM",
    slot: String(raw.slot ?? "second"),
    defaultCoreItemId,
    candidateItemId,
    frozenFromPatch,
    ...(raw.defaultCoreName ? { defaultCoreName: raw.defaultCoreName } : {}),
    ...(raw.candidateName ? { candidateName: raw.candidateName } : {}),
  };
}

export async function evaluateFromExtractedDataset(
  datasetDirOrInputs: string | ExtractedEvaluationInputs,
  stateModelArtifact: string | StateModelArtifact,
  forks: ForkSpec[],
  options: EvaluateBuildOptions = {},
): Promise<BuildEvidenceBundle> {
  const inputs = typeof datasetDirOrInputs === "string"
    ? await readExtractedDataset(datasetDirOrInputs)
    : datasetDirOrInputs;
  validateExtractedDataset(inputs.manifest, inputs.frames);
  const model = typeof stateModelArtifact === "string"
    ? await readJsonFile<StateModelArtifact>(stateModelArtifact)
    : stateModelArtifact;
  const resolvedForks = forks.map((fork) => normalizeForkSpec(fork, inputs.manifest.patch));
  const sample = selectEvaluationSample(inputs, options.evaluationSample);
  const framesByMatch = groupFramesByMatch(sample.frames);
  const checkpoints = sample.checkpoints.map((row) =>
    extractedCheckpointToInput(row, framesByMatch, model),
  );
  const minuteFrames: MinuteParityPointInput[] = sample.frames.map((frame) => ({
    matchId: frame.matchId,
    minute: frame.minute,
    y: frame.y,
    teamGoldDiff: frame.teamGoldDiff,
    gameDurationMinutes: frame.gameDurationMinutes,
  }));
  return publishBuildEvidenceBundle(resolvedForks, {
    ...options,
    pooledInPatchEvaluation: sample.pooled,
    checkpoints,
    minuteFrames,
    futureTruncationPassed: options.futureTruncationPassed ?? inputs.manifest.truncationInvariancePassed === true,
    patch: options.patch ?? inputs.manifest.patch,
    extractorVersion: options.extractorVersion ?? inputs.manifest.extractorVersion,
    datasetSchemaVersion: options.datasetSchemaVersion ?? inputs.manifest.schemaVersion,
    modelConfigHash: options.modelConfigHash ?? model.modelConfigHash,
    samplingRegime: options.samplingRegime
      ?? majorityString(inputs.frames.map((frame) => frame.samplingRegime))
      ?? "extracted-offline-dataset",
  });
}

export function runLaggedAdjustmentNco(
  checkpoints: DecisionCheckpointInput[],
  fork: ForkSpec,
  options: AtoOptions & { ncoTolerance?: number; compareAgainstArm?: "A" | "waited" | "component" } = {},
): FalsificationGateReceipt {
  const tolerance = options.ncoTolerance ?? DEFAULT_NCO_TOLERANCE;
  const compareAgainst = options.compareAgainstArm ?? "A";
  const rows = checkpoints.filter((row) =>
    row.eligible !== false
    && pairwiseTreatment(row, fork, compareAgainst) !== null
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
    treatment: treatmentOf(row, fork, compareAgainst),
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
  options: AtoOptions & { ncoTolerance?: number; compareAgainstArm?: "A" | "waited" | "component" } = {},
): FalsificationGateReceipt {
  const tolerance = options.ncoTolerance ?? DEFAULT_NCO_TOLERANCE;
  const compareAgainst = options.compareAgainstArm ?? "A";
  const rows = checkpoints.filter((row) =>
    row.eligible !== false
    && pairwiseTreatment(row, fork, compareAgainst) !== null
    && row.nextMatchWin !== null && row.nextMatchWin !== undefined
    && Number.isFinite(row.nextMatchWin),
  );
  const treated = rows.some((row) => treatmentOf(row, fork, compareAgainst) === 1);
  const control = rows.some((row) => treatmentOf(row, fork, compareAgainst) === 0);
  if (rows.length < 8 || !treated || !control) {
    return gate("unavailable", "insufficient paired next-match observations", { threshold: tolerance });
  }
  const records: AtoRecord[] = rows.map((row) => ({
    matchId: row.matchId,
    puuid: row.puuid,
    treatment: treatmentOf(row, fork, compareAgainst),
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
    const ended = reaching.filter((id) => {
      const duration = durations.get(id) ?? 0;
      return duration >= minute && duration < minute + 1;
    });
    const gamesReachingMinute = reaching.length;
    const empiricalEndHazard = gamesReachingMinute > 0 ? ended.length / gamesReachingMinute : 0;

    const atMinute = latestFramePerMatch(
      minuteFrames.filter((frame) => frame.minute === minute && reachingSet.has(frame.matchId)),
    );
    const parity = atMinute.filter((frame) => inParityBand(frame, band));
    if (parity.length === 0) {
      return {
        minute,
        parityWinProb: null,
        ci95: null,
        gamesReachingMinute,
        gamesInParityBand: 0,
        empiricalEndHazard,
        survivalContextualized: true,
      };
    }
    const clustered = clusteredMean(parity.map((frame) => ({ matchId: frame.matchId, y: frame.y })));
    return {
      minute,
      parityWinProb: clustered.mean,
      ci95: clustered.ci95,
      gamesReachingMinute,
      gamesInParityBand: parity.length,
      empiricalEndHazard,
      survivalContextualized: true,
    };
  });
}

export function fingerprintArtifact(artifact: BuildEvidenceArtifact): string {
  return sha256Canonical({ ...artifact, artifactSha256: undefined });
}

export function fingerprintBundle(bundle: BuildEvidenceBundle): string {
  return sha256Canonical({
    schemaVersion: bundle.schemaVersion,
    evaluatedAt: bundle.evaluatedAt,
    artifacts: bundle.artifacts.map((artifact) => artifact.artifactSha256),
    published: bundle.published,
  });
}

export function verifyBuildEvidenceBundle(bundle: BuildEvidenceBundle): boolean {
  if (bundle.schemaVersion !== BUILD_EVIDENCE_SCHEMA_VERSION) return false;
  if (bundle.artifactSha256 !== fingerprintBundle(bundle)) return false;
  if (!Array.isArray(bundle.published) || bundle.published.length !== bundle.artifacts.length) return false;
  try {
    for (const artifact of bundle.published) parseBuildEvidenceArtifact(artifact);
  } catch {
    return false;
  }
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
    (eligible.length > 0 && eligible.every((row) => row.futureTruncationPassed === true));
  const futureTruncation = futureTruncationPassed
    ? gate("passed", "extraction manifest reported future truncation", {})
    : gate("failed", "extraction manifest failed future truncation", {});

  const compareAgainstArm = options.compareAgainstArm ?? "A";
  const laggedAdjustmentNco = runLaggedAdjustmentNco(eligible, fork, { ...atoOpts, ncoTolerance, compareAgainstArm });
  const nextMatchNco = runNextMatchNco(eligible, fork, { ...atoOpts, ncoTolerance, compareAgainstArm });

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
    && nextMatchNco.passed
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

function checkpointsForFork(
  rows: DecisionCheckpointInput[],
  fork: ForkSpec,
  options: Pick<EvaluateBuildOptions, "comparisonMode" | "compareAgainstArm"> = {},
): DecisionCheckpointInput[] {
  const retainNonPairwise = options.comparisonMode === "multi-arm" || options.compareAgainstArm !== undefined;
  return rows.filter((row) => {
    if (row.forkId !== undefined && row.forkId !== fork.forkId) return false;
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
    if (row.treatmentArm === "waited" || row.treatmentArm === "component") {
      return true;
    }
    if (!retainNonPairwise
      && row.chosenItemId !== undefined
      && row.chosenItemId !== fork.defaultCoreItemId
      && row.chosenItemId !== fork.candidateItemId) return false;
    return true;
  });
}

function toPrimaryRecord(
  row: DecisionCheckpointInput,
  fork: ForkSpec,
  compareAgainst: "A" | "waited" | "component" = "A",
): AtoRecord {
  return {
    matchId: row.matchId,
    puuid: row.puuid,
    treatment: treatmentOf(row, fork, compareAgainst),
    outcome: outcomeOf(row),
    covariates: row.covariates ?? {},
    stratum: row.stratum,
    gold: row.gold,
    futureGold: row.futureGold,
  };
}

export function classifyTreatmentArm(
  row: DecisionCheckpointInput,
  fork: ForkSpec,
): MultiArmLabel | null {
  if (row.treatmentArm === "waited") return "waited";
  if (row.treatmentArm === "component") return "component";
  if (row.treatmentArm === "other") return "other";
  if (row.treatmentArm === "unassigned") return null;
  if (row.treatmentArm === "B" || row.chosenItemId === fork.candidateItemId) return "B";
  if (row.treatmentArm === "A" || row.chosenItemId === fork.defaultCoreItemId) return "A";
  if (row.chosenItemId !== undefined && row.chosenItemId > 0) return "component";
  if (row.treatment === 1) return "B";
  if (row.treatment === 0) return "A";
  return null;
}

function pairwiseTreatment(
  row: DecisionCheckpointInput,
  fork: ForkSpec,
  compareAgainst: "A" | "waited" | "component" = "A",
): 0 | 1 | null {
  const arm = classifyTreatmentArm(row, fork);
  if (arm === null || arm === "other") return null;
  if (compareAgainst === "A") {
    if (arm === "B") return 1;
    if (arm === "A") return 0;
    return null;
  }
  if (arm === "B") return 1;
  if (arm === compareAgainst) return 0;
  return null;
}

function treatmentOf(
  row: DecisionCheckpointInput,
  fork: ForkSpec,
  compareAgainst: "A" | "waited" | "component" = "A",
): 0 | 1 {
  return pairwiseTreatment(row, fork, compareAgainst) ?? 0;
}

export function evaluateMultiArmComparison(
  rows: DecisionCheckpointInput[],
  fork: ForkSpec,
  options: AtoOptions & { referenceArm?: MultiArmLabel } = {},
): MultiArmComparisonSummary {
  const Z90 = 1.6448536269514722;
  const eligible = rows
    .filter((row) => row.eligible !== false)
    .map((row) => ({ row, arm: classifyTreatmentArm(row, fork) }))
    .filter((entry): entry is { row: DecisionCheckpointInput; arm: MultiArmLabel } =>
      entry.arm === "A" || entry.arm === "B" || entry.arm === "waited" || entry.arm === "component",
    );
  const armOrder: MultiArmLabel[] = ["A", "B", "waited", "component"];
  const retainedArms = armOrder.filter((arm) => eligible.some((entry) => entry.arm === arm));
  const referenceArm: MultiArmLabel =
    options.referenceArm && retainedArms.includes(options.referenceArm)
      ? options.referenceArm
      : retainedArms[0] ?? "A";
  if (eligible.length === 0 || retainedArms.length === 0) {
    return { referenceArm, retainedArms, nRetained: 0, arms: [] };
  }

  // Stabilized empirical multi-arm overlap weights stratified by coarse state/stratum.
  const stratumCounts = new Map<string, Map<MultiArmLabel, number>>();
  const stratumTotals = new Map<string, number>();
  for (const { row, arm } of eligible) {
    const key = multiArmStratumKey(row);
    let counts = stratumCounts.get(key);
    if (!counts) {
      counts = new Map();
      stratumCounts.set(key, counts);
    }
    counts.set(arm, (counts.get(arm) ?? 0) + 1);
    stratumTotals.set(key, (stratumTotals.get(key) ?? 0) + 1);
  }

  const globalPrior = new Map<MultiArmLabel, number>();
  for (const arm of retainedArms) {
    const count = eligible.filter((entry) => entry.arm === arm).length;
    globalPrior.set(arm, (count + 1) / (eligible.length + retainedArms.length));
  }

  const weightedByArm = new Map<MultiArmLabel, Array<{ puuid: string; y: number; w: number }>>();
  for (const arm of retainedArms) weightedByArm.set(arm, []);

  for (const { row, arm } of eligible) {
    const key = multiArmStratumKey(row);
    const counts = stratumCounts.get(key)!;
    const total = stratumTotals.get(key)!;
    const smooth = 5;
    let invSum = 0;
    let pArm = 0;
    for (const k of retainedArms) {
      const prior = globalPrior.get(k)!;
      const pk = Math.max(0.05, Math.min(0.95, ((counts.get(k) ?? 0) + smooth * prior) / (total + smooth)));
      invSum += 1 / pk;
      if (k === arm) pArm = pk;
    }
    // Li & Li generalized multi-arm overlap weight: proportional to (1 / e_k) / sum_j (1 / e_j).
    const w = (1 / pArm) / invSum;
    weightedByArm.get(arm)!.push({ puuid: row.puuid, y: outcomeOf(row), w });
  }

  const statsByArm = new Map<MultiArmLabel, {
    n: number;
    effectiveN: number;
    rawWinRate: number;
    adjustedWinRate: number;
    varMean: number;
  }>();

  for (const arm of retainedArms) {
    const items = weightedByArm.get(arm)!;
    const n = items.length;
    const rawWinRate = items.reduce((s, item) => s + item.y, 0) / Math.max(1, n);
    const wSum = items.reduce((s, item) => s + item.w, 0);
    const wSqSum = items.reduce((s, item) => s + item.w * item.w, 0);
    const effectiveN = wSqSum > 0 ? (wSum * wSum) / wSqSum : 0;
    const adjustedWinRate = wSum > 0
      ? items.reduce((s, item) => s + item.w * item.y, 0) / wSum
      : rawWinRate;
    const byPlayer = new Map<string, number>();
    for (const item of items) {
      byPlayer.set(item.puuid, (byPlayer.get(item.puuid) ?? 0) + item.w * (item.y - adjustedWinRate));
    }
    const g = byPlayer.size;
    const meat = [...byPlayer.values()].reduce((s, v) => s + v * v, 0);
    const varMean = wSum > 0
      ? (g >= 2 ? (g / (g - 1)) : 1) * meat / (wSum * wSum)
      : 0;
    statsByArm.set(arm, { n, effectiveN, rawWinRate, adjustedWinRate, varMean });
  }

  const refStats = statsByArm.get(referenceArm)!;
  const arms: MultiArmEstimate[] = retainedArms.map((arm) => {
    const current = statsByArm.get(arm)!;
    const delta = arm === referenceArm ? 0 : current.adjustedWinRate - refStats.adjustedWinRate;
    const se = arm === referenceArm ? 0 : Math.sqrt(Math.max(0, current.varMean + refStats.varMean));
    return {
      arm,
      n: current.n,
      effectiveN: current.effectiveN,
      rawWinRate: current.rawWinRate,
      adjustedWinRate: current.adjustedWinRate,
      deltaVsReference: delta,
      se,
      ci90: [delta - Z90 * se, delta + Z90 * se],
      ci95: [delta - Z95 * se, delta + Z95 * se],
    };
  });

  return { referenceArm, retainedArms, nRetained: eligible.length, arms };
}

function multiArmStratumKey(row: DecisionCheckpointInput): string {
  const cov = row.covariates && !Array.isArray(row.covariates) ? row.covariates : undefined;
  const val = row.valueAtDecision ?? cov?.stateValueAtDecision;
  const valueBucket = Number.isFinite(val) ? Math.min(4, Math.max(0, Math.floor((val as number) * 5))) : 2;
  const minuteBucket = Number.isFinite(row.minute) ? Math.min(4, Math.floor((row.minute as number) / 6)) : 2;
  return `${row.stratum ?? "all"}:v${valueBucket}:m${minuteBucket}`;
}

function armExclusionReason(
  row: Pick<DecisionCheckpointInput, "treatmentArm">,
  arm?: MultiArmLabel | null,
): string {
  if (arm === "A" || row.treatmentArm === "A") return "arm_a_not_in_pairwise_arm";
  if (arm === "waited" || row.treatmentArm === "waited") return PAIRWISE_ARM_EXCLUSIONS.waited;
  if (arm === "component" || row.treatmentArm === "component") return PAIRWISE_ARM_EXCLUSIONS.component;
  if (arm === "other" || row.treatmentArm === "other") return PAIRWISE_ARM_EXCLUSIONS.other;
  return PAIRWISE_ARM_EXCLUSIONS.unassigned;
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

function tallyExclusions(
  rows: DecisionCheckpointInput[],
  fork: ForkSpec,
  options: { multiArmMode?: boolean; compareAgainst?: "A" | "waited" | "component" } = {},
): {
  counts: Record<string, number>;
  stratified: Record<string, number>;
} {
  const counts: Record<string, number> = {};
  const stratified: Record<string, number> = {};
  for (const row of rows) {
    const reasons: string[] = [];
    const arm = classifyTreatmentArm(row, fork);
    const excludedForArm = options.multiArmMode
      ? !(arm === "A" || arm === "B" || arm === "waited" || arm === "component")
      : pairwiseTreatment(row, fork, options.compareAgainst ?? "A") === null;
    if (excludedForArm) {
      reasons.push(armExclusionReason(row, arm));
    } else if (row.eligible === false) {
      reasons.push(...(row.exclusionReasons?.length ? row.exclusionReasons : ["ineligible"]));
    } else {
      continue;
    }
    for (const reason of reasons) {
      counts[reason] = (counts[reason] ?? 0) + 1;
      const key = `${row.stratum ?? "unstratified"}:${reason}`;
      stratified[key] = (stratified[key] ?? 0) + 1;
    }
  }
  return { counts, stratified };
}

export function lobbyRankCoverageFraction(headcount: number): number {
  if (!Number.isFinite(headcount) || headcount < 0) return 0;
  return Math.min(1, headcount / LOBBY_RANK_HEADCOUNT);
}

function coverageOf(rows: DecisionCheckpointInput[]): number {
  if (rows.length === 0) return 0;
  const explicit = rows
    .map((row) => row.lobbyRankCoverage)
    .filter((value): value is number => Number.isFinite(value));
  if (explicit.length === rows.length) {
    const mean = explicit.reduce((sum, value) => sum + value, 0) / rows.length;
    return mean > 1 ? lobbyRankCoverageFraction(mean) : mean;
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
  status: BuildEvidenceStatus;
  publishedQuality: boolean;
  patchShock?: PatchShockReceipt;
}): MethodBadge {
  const passingShock = input.patchShock?.passed === true;
  if (input.status === "published" && input.publishedQuality && passingShock) return "patch-shock-validated";
  if (input.status === "published" && input.publishedQuality) return "overlap-weighted-ato";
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
    if (!previous || frame.minute >= previous.minute) byMatch.set(frame.matchId, frame);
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

function finiteOrNull(value: number | undefined | null): number | null {
  return Number.isFinite(value) ? value as number : null;
}

function finitePairOrNull(ci: [number, number] | undefined | null): [number, number] | null {
  if (!ci || !Number.isFinite(ci[0]) || !Number.isFinite(ci[1])) return null;
  return ci[0] <= ci[1] ? [ci[0], ci[1]] : [ci[1], ci[0]];
}

function publishedPatchShock(
  receipt: PatchShockReceipt | undefined,
): { validated: boolean; sourcePatches: string[] } | undefined {
  if (!receipt) return undefined;
  return {
    validated: receipt.passed === true,
    sourcePatches: receipt.patch ? [receipt.patch] : [],
  };
}

export function extractedCheckpointToInput(
  row: ExtractedDecisionCheckpointRecord,
  framesByMatch: Map<string, ExtractedMinuteFrameRecord[]>,
  model: StateModelArtifact,
): DecisionCheckpointInput {
  const lagged = scoreLaggedValues(row, framesByMatch.get(row.matchId) ?? [], model);
  const rank = row.observedLobbyRank.observedLobbyRankIndex;
  const gold = row.preDecisionCovariates.currentGold;
  const pairwise = row.treatmentArm === "A" || row.treatmentArm === "B";
  const chosenItemId = row.treatmentArm === "B"
    ? row.itemB
    : row.treatmentArm === "A"
      ? row.itemA
      : undefined;
  const armExclusion = pairwise ? undefined : armExclusionReason({ treatmentArm: row.treatmentArm });
  const teamId = optionalTeamId(row);
  const valueAtDecision = lagged.valueAtDecision;
  return {
    forkId: row.forkId,
    matchId: row.matchId,
    puuid: row.puuid,
    championId: row.championId,
    ...(row.role ? { role: row.role } : {}),
    patch: row.patch,
    timestampMs: row.timestampMs,
    minute: Math.round(row.timestampMs / MINUTE_MS),
    ...(pairwise ? { treatment: (row.treatmentArm === "B" ? 1 : 0) as 0 | 1 } : {}),
    treatmentArm: row.treatmentArm,
    ...(chosenItemId !== undefined ? { chosenItemId } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    participantId: row.participantId,
    outcome: row.win,
    win: row.win,
    covariates: {
      ...row.preDecisionCovariates,
      ...(Number.isFinite(valueAtDecision) ? { stateValueAtDecision: valueAtDecision as number } : {}),
    },
    ...(lagged.laggedCovariates ? { laggedCovariates: lagged.laggedCovariates } : {}),
    ...(lagged.valueAtDecision !== undefined ? { valueAtDecision: lagged.valueAtDecision } : {}),
    ...(lagged.valueLagged10 !== undefined ? { valueLagged10: lagged.valueLagged10 } : {}),
    nextMatchWin: row.nextMatchWin,
    ...(Number.isFinite(rank) ? { nextMatchCovariates: { rank: rank as number }, preMatchRank: rank as number } : {}),
    ...(Number.isFinite(gold) ? { gold } : {}),
    stratum: `${row.split}:${row.patch}`,
    eligible: row.eligible && pairwise,
    exclusionReasons: armExclusion
      ? [...row.exclusionReasons, armExclusion]
      : [...row.exclusionReasons],
    lobbyRankCoverage: lobbyRankCoverageFraction(row.observedLobbyRank.lobbyRankCoverage),
  };
}

export function scoreLaggedValues(
  row: ExtractedDecisionCheckpointRecord,
  matchFrames: readonly ExtractedMinuteFrameRecord[],
  model: StateModelArtifact,
): {
  valueAtDecision?: number;
  valueLagged10?: number;
  laggedCovariates?: Record<string, number>;
  lagSource?: "exact-10m" | "earliest-available" | "pregame-prior";
} {
  const laggedMs = row.laggedStateTimestampMs;
  if (laggedMs === null || !Number.isFinite(laggedMs)) return {};
  // Strict pre-decision ordering on actual frame timestamps: a minute frame whose
  // jittered timestamp lands after the decision can never become the decision state.
  const preDecision = matchFrames.filter((frame) => frame.frameTimestampMs < row.timestampMs);
  const atDecision = preDecision.find((frame) => frame.frameTimestampMs === laggedMs)
    ?? latestFrameAtOrBefore(preDecision, laggedMs);
  if (!atDecision) return {};
  const decisionFrame = perspectiveFrame(atDecision, row);
  const decision = { valueAtDecision: scoreStateModel(model, decisionFrame) };
  const earlier = preDecision.filter((frame) => frame.frameTimestampMs < atDecision.frameTimestampMs);
  const exactLagged10 = earlier.find((frame) => frame.minute === atDecision.minute - 10);
  if (exactLagged10) {
    const laggedFrame = perspectiveFrame(exactLagged10, row);
    const valueLagged10 = scoreStateModel(model, laggedFrame);
    return {
      ...decision,
      valueLagged10,
      laggedCovariates: laggedCovariatesFromMinuteFrame(laggedFrame, valueLagged10),
      lagSource: "exact-10m",
    };
  }
  // Eliminate pre-minute-12 blackout: use the earliest available pre-decision frame
  // closest to max(0, minute - 10), or a neutral pregame prior for early purchases.
  if (earlier.length > 0) {
    const targetMinute = Math.max(0, atDecision.minute - 10);
    let chosen = earlier[0]!;
    let bestDist = Math.abs(chosen.minute - targetMinute);
    for (const candidate of earlier.slice(1)) {
      const dist = Math.abs(candidate.minute - targetMinute);
      if (dist < bestDist || (dist === bestDist && candidate.frameTimestampMs < chosen.frameTimestampMs)) {
        chosen = candidate;
        bestDist = dist;
      }
    }
    const laggedFrame = perspectiveFrame(chosen, row);
    const valueLagged10 = scoreStateModel(model, laggedFrame);
    return {
      ...decision,
      valueLagged10,
      laggedCovariates: laggedCovariatesFromMinuteFrame(laggedFrame, valueLagged10),
      lagSource: "earliest-available",
    };
  }
  if (atDecision.minute > 0 && atDecision.minute <= 12) {
    const pregamePriorValue = 0.5;
    return {
      ...decision,
      valueLagged10: pregamePriorValue,
      laggedCovariates: pregamePriorLagCovariates(decisionFrame, pregamePriorValue),
      lagSource: "pregame-prior",
    };
  }
  return decision;
}

function pregamePriorLagCovariates(
  referenceFrame: ExtractedMinuteFrameRecord,
  pregamePriorValue: number,
): Record<string, number> {
  const covariates: Record<string, number> = {
    teamGoldDiff: 0,
    minute: 0,
    attackDamageDiff: 0,
    abilityPowerDiff: 0,
    armorDiff: 0,
    magicResistDiff: 0,
    maxHealthDiff: 0,
    abilityHasteDiff: 0,
    valueLagged10: pregamePriorValue,
  };
  const rank = referenceFrame.observedLobbyRank.observedLobbyRankIndex;
  if (Number.isFinite(rank)) covariates.lobbyRankIndex = rank as number;
  for (const role of ROLE_ORDER) {
    covariates[`${role}_totalGold`] = 0;
    covariates[`${role}_xp`] = 0;
    covariates[`${role}_level`] = 0;
  }
  return covariates;
}

function latestFrameAtOrBefore(
  frames: readonly ExtractedMinuteFrameRecord[],
  laggedMs: number,
): ExtractedMinuteFrameRecord | undefined {
  let best: ExtractedMinuteFrameRecord | undefined;
  for (const frame of frames) {
    if (frame.frameTimestampMs > laggedMs) continue;
    if (!best || frame.frameTimestampMs > best.frameTimestampMs) best = frame;
  }
  return best;
}

export function laggedCovariatesFromMinuteFrame(
  frame: ExtractedMinuteFrameRecord,
  valueLagged10: number,
): Record<string, number> {
  const covariates: Record<string, number> = {
    teamGoldDiff: frame.teamGoldDiff,
    minute: frame.minute,
    attackDamageDiff: frame.attackDamageDiff,
    abilityPowerDiff: frame.abilityPowerDiff,
    armorDiff: frame.armorDiff,
    magicResistDiff: frame.magicResistDiff,
    maxHealthDiff: frame.maxHealthDiff,
    abilityHasteDiff: frame.abilityHasteDiff,
    valueLagged10,
  };
  const rank = frame.observedLobbyRank.observedLobbyRankIndex;
  if (Number.isFinite(rank)) covariates.lobbyRankIndex = rank as number;
  for (const role of ROLE_ORDER) {
    const diff = frame.roles[role];
    covariates[`${role}_totalGold`] = diff.totalGold;
    covariates[`${role}_xp`] = diff.xp;
    covariates[`${role}_level`] = diff.level;
  }
  return covariates;
}

function optionalTeamId(row: ExtractedDecisionCheckpointRecord): number | undefined {
  const teamId = (row as ExtractedDecisionCheckpointRecord & { teamId?: number }).teamId;
  return teamId === BLUE_TEAM || teamId === RED_TEAM ? teamId : undefined;
}

function resolvePlayerIsBlue(row: ExtractedDecisionCheckpointRecord): boolean {
  const teamId = optionalTeamId(row);
  if (teamId === BLUE_TEAM) return true;
  if (teamId === RED_TEAM) return false;
  if (Number.isInteger(row.participantId) && row.participantId >= 1 && row.participantId <= 10) {
    return row.participantId <= 5;
  }
  throw new Error(
    `Cannot determine player team perspective for match ${row.matchId}: `
    + "explicit teamId (100/200) or valid participantId (1-10) is required; refusing outcome-based inference",
  );
}

function perspectiveFrame(
  frame: ExtractedMinuteFrameRecord,
  row: ExtractedDecisionCheckpointRecord,
): ExtractedMinuteFrameRecord {
  const playerIsBlue = resolvePlayerIsBlue(row);
  if (playerIsBlue) return frame;
  return {
    ...swapTeamPerspective(frame),
    patch: frame.patch,
    gameCreation: frame.gameCreation,
    split: frame.split,
    observedLobbyRank: frame.observedLobbyRank,
    samplingRegime: frame.samplingRegime,
    gameDurationMinutes: frame.gameDurationMinutes,
    frameTimestampMs: frame.frameTimestampMs,
  };
}

function selectEvaluationSample(
  inputs: ExtractedEvaluationInputs,
  evaluationSample: EvaluateBuildOptions["evaluationSample"],
): {
  frames: ExtractedMinuteFrameRecord[];
  checkpoints: ExtractedDecisionCheckpointRecord[];
  pooled: boolean;
} {
  const pooled = evaluationSample === "pooled-in-patch";
  const allowed: ReadonlySet<DatasetSplit> = pooled
    ? new Set(["train", "calibrate", "test"])
    : new Set(["test"]);
  return {
    frames: inputs.frames.filter((row) => allowed.has(row.split)),
    checkpoints: inputs.checkpoints.filter((row) => allowed.has(row.split)),
    pooled,
  };
}

function groupFramesByMatch(
  frames: readonly ExtractedMinuteFrameRecord[],
): Map<string, ExtractedMinuteFrameRecord[]> {
  const byMatch = new Map<string, ExtractedMinuteFrameRecord[]>();
  for (const frame of frames) {
    const rows = byMatch.get(frame.matchId);
    if (rows) rows.push(frame);
    else byMatch.set(frame.matchId, [frame]);
  }
  return byMatch;
}

function majorityString(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (!value) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestCount = -1;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

async function readExtractedDataset(dir: string): Promise<ExtractedEvaluationInputs> {
  const root = resolve(dir);
  const [frames, checkpoints, manifestRaw] = await Promise.all([
    readNdjson<ExtractedMinuteFrameRecord>(join(root, "minute_frames.ndjson")),
    readNdjson<ExtractedDecisionCheckpointRecord>(join(root, "decision_checkpoints.ndjson")),
    readFile(join(root, "dataset-manifest.json"), "utf8"),
  ]);
  return { frames, checkpoints, manifest: JSON.parse(manifestRaw) as DatasetManifest };
}

async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(path), "utf8")) as T;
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
      dataset: { type: "string" },
      model: { type: "string" },
    },
    strict: true,
  });
  if (!values.forks || !values.out) throw new Error(evaluateCliUsage());
  const forks = await readForks(values.forks);
  let bundle: BuildEvidenceBundle;
  if (values.dataset) {
    if (!values.model) throw new Error(evaluateCliUsage());
    bundle = await evaluateFromExtractedDataset(values.dataset, values.model, forks);
  } else if (values.checkpoints && values.frames) {
    const [checkpoints, minuteFrames] = await Promise.all([
      readNdjson<DecisionCheckpointInput>(values.checkpoints),
      readNdjson<MinuteParityPointInput>(values.frames),
    ]);
    bundle = publishBuildEvidenceBundle(
      forks.map((fork) => normalizeForkSpec(fork)),
      { checkpoints, minuteFrames },
    );
  } else {
    throw new Error(evaluateCliUsage());
  }
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(resolve(values.out), `${JSON.stringify(bundle, jsonNumberReplacer, 2)}\n`, "utf8");
  return bundle;
}

function evaluateCliUsage(): string {
  return "Usage: pnpm exec tsx tools/analytics/evaluate-builds.ts (--dataset <dir> --model <state-model.json> | --checkpoints <ndjson> --frames <ndjson>) --forks <json> --out <bundle.json>";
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
  runEvaluateBuildsCli(process.argv.slice(2).filter((token) => token !== "--")).then((bundle) => {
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
