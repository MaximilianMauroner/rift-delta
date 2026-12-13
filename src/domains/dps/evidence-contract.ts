/**
 * Browser-safe published build-evidence contract. Parses statistical outcome
 * artifacts and the awaiting state used when none has been trained.
 */

export const BUILD_EVIDENCE_SCHEMA_VERSION = "rift-delta-build-evidence-v1";

export const METHOD_BADGES = [
  "observed-association",
  "overlap-weighted-ato",
  "patch-shock-validated",
  "mechanistic-simulation",
] as const;

export type MethodBadge = (typeof METHOD_BADGES)[number];

export const CONFIDENCE_TIERS = ["strong", "lean", "transferred", "descriptive"] as const;
export type ConfidenceTier = (typeof CONFIDENCE_TIERS)[number];

export const ARTIFACT_STATUSES = [
  "published",
  "insufficient-evidence",
  "failed-falsification",
] as const;

export type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number];

export const COMPARE_AGAINST_ARMS = ["A", "waited", "component"] as const;
export type CompareAgainstArm = (typeof COMPARE_AGAINST_ARMS)[number];

export const TRUST_FLAG_SEVERITIES = ["warning", "blocker"] as const;
export type TrustFlagSeverity = (typeof TRUST_FLAG_SEVERITIES)[number];

export const FALSIFICATION_STATUSES = ["passed", "failed", "unavailable"] as const;
export type FalsificationStatus = (typeof FALSIFICATION_STATUSES)[number];

export const AWAITING_EVIDENCE_REASONS = ["awaiting-data", "awaiting-training"] as const;
export type AwaitingEvidenceReason = (typeof AWAITING_EVIDENCE_REASONS)[number];

export const AWAITING_EVIDENCE_HEADLINE = "Awaiting retained match data & offline training";

export const DEFAULT_NON_CAUSAL_DISCLAIMER = "Absence of alerts does not prove causality";

export const REQUIRED_FALSIFICATION_GATES = [
  "futureTruncation",
  "laggedAdjustmentNco",
  "nextMatchNco",
  "labelPermutation",
  "plantedEffect",
  "costDelayNull",
] as const;

export interface EpistemicTrustFlag {
  code: string;
  severity: TrustFlagSeverity;
  message: string;
  metricValue?: number | null;
  threshold?: number | null;
}

export interface FalsificationGateStatus {
  name: string;
  status: FalsificationStatus;
  detail: string;
}

export interface SurvivalScalingPoint {
  minute: number;
  parityWinProb: number | null;
  ci95: [number, number] | null;
  gamesReachingMinute: number;
  gamesInParityBand: number;
  empiricalEndHazard: number;
}

export interface BuildEvidenceFork {
  forkId: string;
  championId: number;
  role: string;
  slot: number;
  defaultCoreItemId: number;
  defaultCoreName: string;
  candidateItemId: number;
  candidateName: string;
  frozenFromPatch: string;
}

export interface BuildEvidenceEstimate {
  deltaWinProb: number | null;
  ci95: [number, number] | null;
  se: number | null;
  uncertaintyAvailable: boolean;
  rawDiff: number | null;
}

export interface BuildEvidencePopulation {
  description: string;
  dominantContext: string;
  nRaw: number;
  nEligible: number;
  nEffTreated: number;
  nEffControl: number;
  maxAbsWeightedSmd: number | null;
  balancePassed: boolean;
  exclusionCounts: Record<string, number>;
}

export interface BuildEvidenceProvenance {
  patch: string;
  samplingRegime: string;
  modelConfigHash: string;
  extractorVersion: string;
  datasetSchemaVersion: string;
  evaluatedAt: string;
  artifactSha256?: string;
}

export interface PatchShockReceipt {
  validated: boolean;
  sourcePatches: string[];
}

export interface SurvivalScaling {
  survivalContextualized: true;
  parityGoldBand: number;
  points: SurvivalScalingPoint[];
}

export interface BuildEvidenceArtifact {
  schemaVersion: typeof BUILD_EVIDENCE_SCHEMA_VERSION;
  status: ArtifactStatus;
  confidenceTier?: ConfidenceTier;
  compareAgainstArm?: CompareAgainstArm;
  transferAnalogs?: string[];
  fork: BuildEvidenceFork;
  estimate: BuildEvidenceEstimate;
  methodBadge: MethodBadge;
  hindsight: boolean;
  targetPopulation: BuildEvidencePopulation;
  falsification: FalsificationGateStatus[];
  trustFlags: EpistemicTrustFlag[];
  nonCausalDisclaimer: string;
  survivalScaling: SurvivalScaling | null;
  provenance: BuildEvidenceProvenance;
  patchShockReceipt?: PatchShockReceipt | null;
}

export function resolveConfidenceTier(artifact: BuildEvidenceArtifact): ConfidenceTier {
  if (artifact.confidenceTier) return artifact.confidenceTier;
  if (artifact.status === "failed-falsification") return "descriptive";
  const hasFailedGate = artifact.falsification.some((gate) => gate.status === "failed");
  const hasBlocker = artifact.trustFlags.some((flag) => flag.severity === "blocker");
  if (hasFailedGate || hasBlocker) return "descriptive";
  const hasTransferAnalogs = Array.isArray(artifact.transferAnalogs) && artifact.transferAnalogs.length > 0;
  if (hasTransferAnalogs) return "transferred";
  const passedNames = new Set(
    artifact.falsification.filter((gate) => gate.status === "passed").map((gate) => gate.name),
  );
  const allSixPassed = REQUIRED_FALSIFICATION_GATES.every((name) => passedNames.has(name));
  const minNeff = Math.min(artifact.targetPopulation.nEffTreated, artifact.targetPopulation.nEffControl);
  const usableEstimate =
    artifact.estimate.uncertaintyAvailable &&
    artifact.estimate.ci95 !== null &&
    artifact.estimate.deltaWinProb !== null;
  if (artifact.status === "published" && artifact.targetPopulation.balancePassed && usableEstimate) {
    if (allSixPassed || (passedNames.has("futureTruncation") && passedNames.has("labelPermutation") && minNeff >= 150)) {
      return "strong";
    }
    if (passedNames.size > 0) return "lean";
    return "descriptive";
  }
  return "descriptive";
}

export interface AwaitingEvidenceContext {
  patch: string;
  candidateName: string;
  baselineName: string;
  reason: AwaitingEvidenceReason;
}

export interface AwaitingEvidenceState {
  kind: "awaiting";
  reason: AwaitingEvidenceReason;
  patch: string;
  candidateName: string;
  baselineName: string;
  headline: string;
  summary: string;
}

export function createAwaitingEvidenceState(
  context: AwaitingEvidenceContext,
): AwaitingEvidenceState {
  const patch = requiredName(context.patch, "patch");
  const candidateName = requiredName(context.candidateName, "candidateName");
  const baselineName = requiredName(context.baselineName, "baselineName");
  if (!isMember(AWAITING_EVIDENCE_REASONS, context.reason)) {
    throw new Error("Invalid awaiting evidence reason");
  }
  const pair = `${candidateName} versus ${baselineName}`;
  const summary =
    context.reason === "awaiting-training"
      ? `Retained match data for ${pair} on patch ${patch} has not been trained into a published statistical outcome artifact.`
      : `No published statistical outcome artifact exists yet for ${pair} on patch ${patch}.`;
  return {
    kind: "awaiting",
    reason: context.reason,
    patch,
    candidateName,
    baselineName,
    headline: AWAITING_EVIDENCE_HEADLINE,
    summary,
  };
}

export function parseBuildEvidenceArtifact(raw: unknown): BuildEvidenceArtifact {
  const root = asRecord(raw, "root");
  const schemaVersion = requiredText(root.schemaVersion, "schemaVersion");
  if (schemaVersion !== BUILD_EVIDENCE_SCHEMA_VERSION) {
    fail(`unsupported schemaVersion ${schemaVersion}`);
  }
  const status = requiredMember(root.status, ARTIFACT_STATUSES, "status");
  const confidenceTier = root.confidenceTier === undefined
    ? undefined
    : requiredMember(root.confidenceTier, CONFIDENCE_TIERS, "confidenceTier");
  const compareAgainstArm = root.compareAgainstArm === undefined
    ? undefined
    : requiredMember(root.compareAgainstArm, COMPARE_AGAINST_ARMS, "compareAgainstArm");
  const transferAnalogs = parseTransferAnalogs(root.transferAnalogs);
  const methodBadge = requiredMember(root.methodBadge, METHOD_BADGES, "methodBadge");
  const fork = parseFork(root.fork);
  const estimate = parseEstimate(root.estimate);
  const targetPopulation = parsePopulation(root.targetPopulation);
  const falsification = parseFalsification(root.falsification);
  const trustFlags = parseTrustFlags(root.trustFlags);
  const provenance = parseProvenance(root.provenance);
  const survivalScaling = parseSurvivalScaling(root.survivalScaling);
  const patchShockReceipt = parsePatchShockReceipt(root.patchShockReceipt);
  const artifact: BuildEvidenceArtifact = {
    schemaVersion: BUILD_EVIDENCE_SCHEMA_VERSION,
    status,
    fork,
    estimate,
    methodBadge,
    hindsight: requiredBoolean(root.hindsight, "hindsight"),
    targetPopulation,
    falsification,
    trustFlags,
    nonCausalDisclaimer: requiredText(root.nonCausalDisclaimer, "nonCausalDisclaimer"),
    survivalScaling,
    provenance,
  };
  if (confidenceTier !== undefined) artifact.confidenceTier = confidenceTier;
  if (compareAgainstArm !== undefined) artifact.compareAgainstArm = compareAgainstArm;
  if (transferAnalogs !== undefined) artifact.transferAnalogs = transferAnalogs;
  if (patchShockReceipt !== undefined) artifact.patchShockReceipt = patchShockReceipt;
  if (methodBadge === "patch-shock-validated" && patchShockReceipt?.validated !== true) {
    fail("patch-shock-validated requires a validated patchShockReceipt");
  }
  if (status === "published") {
    if (targetPopulation.balancePassed !== true) {
      fail("published artifacts require the target population to pass balance checks");
    }
    if (estimate.uncertaintyAvailable !== true || estimate.ci95 === null || estimate.deltaWinProb === null) {
      fail("published artifacts require a deltaWinProb estimate with a 95% confidence interval");
    }
    if (trustFlags.some((flag) => flag.severity === "blocker")) {
      fail("published artifacts cannot carry blocker trust flags");
    }
    if (falsification.some((gate) => gate.status === "failed")) {
      fail("published artifacts cannot carry failed falsification gates");
    }
    if (confidenceTier === "strong") {
      const passedCount = falsification.filter((gate) => gate.status === "passed").length;
      if (passedCount === 0) {
        fail("strong confidenceTier requires at least one passed falsification gate");
      }
    }
  }
  if (confidenceTier === "strong" && status !== "published") {
    fail("strong confidenceTier requires a published artifact");
  }
  return artifact;
}

function parseFork(raw: unknown): BuildEvidenceFork {
  const value = asRecord(raw, "fork");
  return {
    forkId: requiredText(value.forkId, "fork.forkId"),
    championId: requiredNonNegativeInt(value.championId, "fork.championId"),
    role: requiredText(value.role, "fork.role"),
    slot: requiredNonNegativeInt(value.slot, "fork.slot"),
    defaultCoreItemId: requiredPositiveInt(value.defaultCoreItemId, "fork.defaultCoreItemId"),
    defaultCoreName: requiredText(value.defaultCoreName, "fork.defaultCoreName"),
    candidateItemId: requiredPositiveInt(value.candidateItemId, "fork.candidateItemId"),
    candidateName: requiredText(value.candidateName, "fork.candidateName"),
    frozenFromPatch: requiredText(value.frozenFromPatch, "fork.frozenFromPatch"),
  };
}

function parseEstimate(raw: unknown): BuildEvidenceEstimate {
  const value = asRecord(raw, "estimate");
  const uncertaintyAvailable = requiredBoolean(
    value.uncertaintyAvailable,
    "estimate.uncertaintyAvailable",
  );
  const ci95 = nullable(value.ci95, (item) => parseCi95(item, "estimate.ci95"));
  if (uncertaintyAvailable && ci95 === null) {
    fail("estimate.uncertaintyAvailable requires a finite ci95");
  }
  return {
    deltaWinProb: nullableFinite(value.deltaWinProb, "estimate.deltaWinProb"),
    ci95,
    se: nullableFinite(value.se, "estimate.se"),
    uncertaintyAvailable,
    rawDiff: nullableFinite(value.rawDiff, "estimate.rawDiff"),
  };
}

function parsePopulation(raw: unknown): BuildEvidencePopulation {
  const value = asRecord(raw, "targetPopulation");
  return {
    description: requiredText(value.description, "targetPopulation.description"),
    dominantContext: requiredText(value.dominantContext, "targetPopulation.dominantContext"),
    nRaw: requiredNonNegativeInt(value.nRaw, "targetPopulation.nRaw"),
    nEligible: requiredNonNegativeInt(value.nEligible, "targetPopulation.nEligible"),
    nEffTreated: requiredNonNegativeFinite(value.nEffTreated, "targetPopulation.nEffTreated"),
    nEffControl: requiredNonNegativeFinite(value.nEffControl, "targetPopulation.nEffControl"),
    maxAbsWeightedSmd: nullableNonNegativeFinite(
      value.maxAbsWeightedSmd,
      "targetPopulation.maxAbsWeightedSmd",
    ),
    balancePassed: requiredBoolean(value.balancePassed, "targetPopulation.balancePassed"),
    exclusionCounts: parseExclusionCounts(value.exclusionCounts),
  };
}

function parseExclusionCounts(raw: unknown): Record<string, number> {
  const value = asRecord(raw, "targetPopulation.exclusionCounts");
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (!key.trim()) fail("missing exclusion reason");
    counts[key] = requiredNonNegativeInt(count, `targetPopulation.exclusionCounts.${key}`);
  }
  return counts;
}

function parseFalsification(raw: unknown): FalsificationGateStatus[] {
  if (!Array.isArray(raw)) fail("falsification must be an array");
  return raw.map((item, index) => {
    const value = asRecord(item, `falsification[${index}]`);
    return {
      name: requiredText(value.name, `falsification[${index}].name`),
      status: requiredMember(value.status, FALSIFICATION_STATUSES, `falsification[${index}].status`),
      detail: requiredText(value.detail, `falsification[${index}].detail`),
    };
  });
}

function parseTrustFlags(raw: unknown): EpistemicTrustFlag[] {
  if (!Array.isArray(raw)) fail("trustFlags must be an array");
  return raw.map((item, index) => {
    const value = asRecord(item, `trustFlags[${index}]`);
    const flag: EpistemicTrustFlag = {
      code: requiredText(value.code, `trustFlags[${index}].code`),
      severity: requiredMember(value.severity, TRUST_FLAG_SEVERITIES, `trustFlags[${index}].severity`),
      message: requiredText(value.message, `trustFlags[${index}].message`),
    };
    if ("metricValue" in value) {
      flag.metricValue = nullableFinite(value.metricValue, `trustFlags[${index}].metricValue`);
    }
    if ("threshold" in value) {
      flag.threshold = nullableFinite(value.threshold, `trustFlags[${index}].threshold`);
    }
    return flag;
  });
}

function parseProvenance(raw: unknown): BuildEvidenceProvenance {
  const value = asRecord(raw, "provenance");
  const provenance: BuildEvidenceProvenance = {
    patch: requiredText(value.patch, "provenance.patch"),
    samplingRegime: requiredText(value.samplingRegime, "provenance.samplingRegime"),
    modelConfigHash: requiredText(value.modelConfigHash, "provenance.modelConfigHash"),
    extractorVersion: requiredText(value.extractorVersion, "provenance.extractorVersion"),
    datasetSchemaVersion: requiredText(value.datasetSchemaVersion, "provenance.datasetSchemaVersion"),
    evaluatedAt: requiredText(value.evaluatedAt, "provenance.evaluatedAt"),
  };
  if ("artifactSha256" in value) {
    provenance.artifactSha256 = requiredText(value.artifactSha256, "provenance.artifactSha256");
  }
  return provenance;
}

function parseSurvivalScaling(raw: unknown): SurvivalScaling | null {
  if (raw === null) return null;
  const value = asRecord(raw, "survivalScaling");
  if (value.survivalContextualized !== true) {
    fail("survivalScaling.survivalContextualized must be true");
  }
  if (!Array.isArray(value.points)) fail("survivalScaling.points must be an array");
  return {
    survivalContextualized: true,
    parityGoldBand: requiredNonNegativeFinite(value.parityGoldBand, "survivalScaling.parityGoldBand"),
    points: value.points.map((item, index) => parseSurvivalPoint(item, index)),
  };
}

function parseSurvivalPoint(raw: unknown, index: number): SurvivalScalingPoint {
  const path = `survivalScaling.points[${index}]`;
  const value = asRecord(raw, path);
  const gamesInParityBand = requiredNonNegativeInt(value.gamesInParityBand, `${path}.gamesInParityBand`);
  const parityWinProb = nullableFinite(value.parityWinProb, `${path}.parityWinProb`);
  const ci95 = nullable(value.ci95, (item) => parseCi95(item, `${path}.ci95`));
  if (gamesInParityBand === 0 && (parityWinProb !== null || ci95 !== null)) {
    fail("empty parity cells must emit null win probability and ci95");
  }
  return {
    minute: requiredNonNegativeFinite(value.minute, `${path}.minute`),
    parityWinProb,
    ci95,
    gamesReachingMinute: requiredNonNegativeInt(value.gamesReachingMinute, `${path}.gamesReachingMinute`),
    gamesInParityBand,
    empiricalEndHazard: requiredNonNegativeFinite(value.empiricalEndHazard, `${path}.empiricalEndHazard`),
  };
}

function parseTransferAnalogs(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) fail("transferAnalogs must be an array");
  return raw.map((item, index) => requiredText(item, `transferAnalogs[${index}]`));
}

function parsePatchShockReceipt(raw: unknown): PatchShockReceipt | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const value = asRecord(raw, "patchShockReceipt");
  if (!Array.isArray(value.sourcePatches)) fail("patchShockReceipt.sourcePatches must be an array");
  return {
    validated: requiredBoolean(value.validated, "patchShockReceipt.validated"),
    sourcePatches: value.sourcePatches.map((patch, index) =>
      requiredText(patch, `patchShockReceipt.sourcePatches[${index}]`),
    ),
  };
}

function parseCi95(raw: unknown, path: string): [number, number] {
  if (!Array.isArray(raw) || raw.length !== 2) fail(`${path} must be a pair`);
  const low = requiredFinite(raw[0], `${path}[0]`);
  const high = requiredFinite(raw[1], `${path}[1]`);
  if (low > high) fail(`inverted ci95 at ${path}`);
  return [low, high];
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredName(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Awaiting evidence state requires ${path}`);
  }
  return value;
}

function requiredText(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(
      path.startsWith("provenance.")
        ? `missing provenance string at ${path}`
        : `missing string at ${path}`,
    );
  }
  return value;
}

function requiredBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail(`${path} must be a boolean`);
  return value;
}

function requiredFinite(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(`non-finite number at ${path}`);
  }
  return value;
}

function requiredNonNegativeFinite(value: unknown, path: string): number {
  const number = requiredFinite(value, path);
  if (number < 0) fail(`negative sample count at ${path}`);
  return number;
}

function requiredNonNegativeInt(value: unknown, path: string): number {
  const number = requiredNonNegativeFinite(value, path);
  if (!Number.isInteger(number)) fail(`non-integer sample count at ${path}`);
  return number;
}

function requiredPositiveInt(value: unknown, path: string): number {
  const number = requiredNonNegativeInt(value, path);
  if (number <= 0) fail(`${path} must be a positive integer`);
  return number;
}

function nullableFinite(value: unknown, path: string): number | null {
  return nullable(value, (item) => requiredFinite(item, path));
}

function nullableNonNegativeFinite(value: unknown, path: string): number | null {
  return nullable(value, (item) => requiredNonNegativeFinite(item, path));
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  if (value === null) return null;
  return parse(value);
}

function requiredMember<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (!isMember(allowed, value)) fail(`invalid ${path}`);
  return value;
}

function isMember<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function fail(message: string): never {
  throw new Error(`Invalid build evidence artifact: ${message}`);
}
