import type {
  CalibrationSlice,
  MetricSummary,
  MinuteStateFrame,
  ObjectiveEvent,
  RoleName,
  SmoothMinuteCalibrator,
} from "./state-features.ts";
import type { SamplingRegime } from "../../scripts/dps/ingestion/seed-sampling.ts";
import type { CollectorSamplingRegime, SamplingMix } from "../collect/sample-labels.ts";

export const DATASET_SCHEMA_VERSION = "rift-delta-dataset-v5";
export const DATASET_EXTRACTOR_VERSION = "archive-dataset-extractor-v4";
export const STATE_MODEL_ARTIFACT_VERSION = "state-model-v2";

export type DatasetSplit = "train" | "calibrate" | "test" | "out_of_patch";
export type TreatmentArm = "A" | "B" | "other" | "waited" | "unassigned";
export type StateModelFamily = "regularized-logistic-v1" | "gbdt-json-v1";
export type DatasetSamplingRegime = SamplingRegime | CollectorSamplingRegime | "unknown";

export const VISIBLE_RANK_TIERS = [
  "IRON",
  "BRONZE",
  "SILVER",
  "GOLD",
  "PLATINUM",
  "EMERALD",
  "DIAMOND",
  "MASTER",
  "GRANDMASTER",
  "CHALLENGER",
] as const;

export const VISIBLE_RANK_DIVISIONS = ["IV", "III", "II", "I"] as const;
export const APEX_VISIBLE_RANK_TIERS = new Set(["MASTER", "GRANDMASTER", "CHALLENGER"]);
export const LP_PER_DIVISION = 100;
export const NON_APEX_TIER_COUNT = 7;
export const APEX_VISIBLE_RANK_BASE = NON_APEX_TIER_COUNT * VISIBLE_RANK_DIVISIONS.length * LP_PER_DIVISION;

export interface ObservedLobbyRankSummary {
  observedLobbyRankIndex: number | null;
  rankSpread: number | null;
  lobbyRankCoverage: number;
  maxStalenessSec: number | null;
  label: "observed-visible-rank-index";
}

export interface ExtractedMinuteFrameRecord extends MinuteStateFrame {
  patch: string;
  gameCreation: number;
  split: DatasetSplit;
  observedLobbyRank: ObservedLobbyRankSummary;
  samplingRegime: DatasetSamplingRegime;
  gameDurationMinutes: number;
  frameTimestampMs: number;
}

/** Per-match facts that minute frames do not repeat: who played where, and when objectives fell. */
export interface ExtractedMatchContextRecord {
  matchId: string;
  patch: string;
  gameCreation: number;
  split: DatasetSplit;
  samplingRegime: DatasetSamplingRegime;
  gameDurationMinutes: number;
  /** 1 when blue (team 100) won. */
  blueWin: 0 | 1;
  /** Champion id by side and team position; 0 when Riot assigned no position. */
  champions: Record<"blue" | "red", Record<RoleName, number>>;
  /** Hashed player id by side and team position (hashPlayer); "" when unknown. Local use only. */
  players: Record<"blue" | "red", Record<RoleName, string>>;
  /** Riot championName for each champion id in this match. */
  championNames: Record<string, string>;
  objectives: ObjectiveEvent[];
  observedLobbyRank: ObservedLobbyRankSummary;
}

export interface ExtractedDecisionCheckpointRecord {
  forkId: string;
  championId: number;
  itemA: number;
  itemB: number;
  defaultCoreItemId: number;
  role?: string;
  matchId: string;
  puuid: string;
  participantId: number;
  patch: string;
  gameCreation: number;
  split: DatasetSplit;
  timestampMs: number;
  goldAnchorTimestampMs: number | null;
  treatmentArm: TreatmentArm;
  eligible: boolean;
  exclusionReasons: string[];
  ambiguityReasons: string[];
  win: 0 | 1;
  nextMatchWin: 0 | 1 | null;
  preDecisionCovariates: Record<string, number>;
  laggedStateTimestampMs: number | null;
  observedLobbyRank: ObservedLobbyRankSummary;
}

export interface DatasetManifestFiles {
  minuteFramesSha256: string;
  decisionCheckpointsSha256: string;
  matchContextSha256: string;
}

export interface DatasetManifest {
  schemaVersion: typeof DATASET_SCHEMA_VERSION;
  extractorVersion: string;
  patch: string;
  createdAt: string;
  matchCountsBySplit: Record<DatasetSplit, number>;
  frameCount: number;
  checkpointCount: number;
  /** Matches with at least one minute frame; split counts also include matches that yield none. */
  matchContextCount: number;
  /** Archives read but not extracted, by reason (invalid source, short game, duplicate id, unreadable). */
  skippedArchives: Record<string, number>;
  /** null when no truncation check ran. */
  truncationInvariancePassed: boolean | null;
  truncationFailures: TruncationFailure[];
  minuteFrameTruncation: { checkedMatches: number; checkedFrames: number; failures: number };
  /** Span of the rank polls read for observed lobby rank; null when none were given. */
  rankPolls: {
    players: number;
    firstCapturedAt: string;
    lastCapturedAt: string;
    playersByTier: Record<string, number>;
    masterMinLp: number | null;
  } | null;
  files: DatasetManifestFiles;
  sampling: DatasetSamplingSummary;
}

/** Regime and tier mix of the planned matches, after any regime exclusion. */
export interface DatasetSamplingSummary extends SamplingMix {
  /** Collector `samples/` directory the labels came from; null when only envelopes labelled matches. */
  labelsDir: string | null;
  excludedRegimes: string[];
}

export interface TruncationFailure {
  matchId: string;
  forkId: string;
  message: string;
}

export interface StateModelEvaluationReceipt {
  overall: MetricSummary;
  slices: CalibrationSlice[];
  maxAntisymmetryError: number;
  maxMinuteBoundaryJump: number;
  trainMatchCount: number;
  calibrateMatchCount: number;
  testMatchCount: number;
}

export interface FeatureStandardization {
  means: number[];
  stds: number[];
}

export interface StateModelArtifact {
  schemaVersion: typeof STATE_MODEL_ARTIFACT_VERSION;
  modelFamily: StateModelFamily;
  modelConfigHash: string;
  datasetSchemaVersion: typeof DATASET_SCHEMA_VERSION;
  trainedPatch: string;
  featureNames: string[];
  standardization: FeatureStandardization | null;
  weights: number[];
  bias: number;
  calibrator: SmoothMinuteCalibrator;
  /** Log-odds per (Elder holders on the frame's side minus the other side) / 5, added after the calibrator. */
  elderTerm?: { coefficient: number };
  evaluation: StateModelEvaluationReceipt;
  gbdtModel?: unknown;
}

export const EMPTY_SPLIT_COUNTS: Record<DatasetSplit, number> = {
  train: 0,
  calibrate: 0,
  test: 0,
  out_of_patch: 0,
};

export const EMPTY_OBSERVED_LOBBY_RANK: ObservedLobbyRankSummary = {
  observedLobbyRankIndex: null,
  rankSpread: null,
  lobbyRankCoverage: 0,
  maxStalenessSec: null,
  label: "observed-visible-rank-index",
};

const TIER_INDEX = new Map<string, number>(VISIBLE_RANK_TIERS.map((tier, index) => [tier, index]));
const DIVISION_INDEX = new Map<string, number>(VISIBLE_RANK_DIVISIONS.map((division, index) => [division, index]));

/** Visible ranked-solo ladder index from displayed tier, division, and LP. */
export function tierDivisionLpToIndex(tier: string, division: string, lp: number): number {
  const normalizedTier = String(tier ?? "").trim().toUpperCase();
  const normalizedDivision = String(division ?? "").trim().toUpperCase();
  const tierIndex = TIER_INDEX.get(normalizedTier);
  const lpValue = Number(lp);
  if (tierIndex === undefined || !Number.isFinite(lpValue)) return Number.NaN;
  if (APEX_VISIBLE_RANK_TIERS.has(normalizedTier)) return APEX_VISIBLE_RANK_BASE + lpValue;
  const divisionIndex = DIVISION_INDEX.get(normalizedDivision);
  if (divisionIndex === undefined) return Number.NaN;
  return tierIndex * VISIBLE_RANK_DIVISIONS.length * LP_PER_DIVISION + divisionIndex * LP_PER_DIVISION + lpValue;
}

export function majorMinorPatch(value: string | undefined | null): string {
  const parts = String(value ?? "").trim().split(".");
  if (parts.length < 2 || parts[0] === "" || parts[1] === "") return String(value ?? "").trim();
  return `${parts[0]}.${parts[1]}`;
}

export function emptySplitCounts(): Record<DatasetSplit, number> {
  return { ...EMPTY_SPLIT_COUNTS };
}

export function emptyObservedLobbyRank(): ObservedLobbyRankSummary {
  return { ...EMPTY_OBSERVED_LOBBY_RANK };
}

/** Fail closed on manifests or minute frames that do not satisfy the current dataset schema. */
export function validateExtractedDataset(
  manifest: Pick<DatasetManifest, "schemaVersion">,
  frames: readonly ExtractedMinuteFrameRecord[],
): void {
  if (manifest.schemaVersion !== DATASET_SCHEMA_VERSION) {
    throw new Error(
      `Dataset schema version ${JSON.stringify(manifest.schemaVersion)} is incompatible with ${DATASET_SCHEMA_VERSION}`,
    );
  }
  for (const frame of frames) {
    if (!(Number.isFinite(frame.gameDurationMinutes) && frame.gameDurationMinutes > 0)) {
      throw new Error(
        `Minute frame ${frame.matchId}:${frame.minute} has invalid gameDurationMinutes ${JSON.stringify(frame.gameDurationMinutes)}`,
      );
    }
    if (!(Number.isFinite(frame.frameTimestampMs) && frame.frameTimestampMs >= 0)) {
      throw new Error(
        `Minute frame ${frame.matchId}:${frame.minute} has invalid frameTimestampMs ${JSON.stringify(frame.frameTimestampMs)}`,
      );
    }
  }
}

/** Stable fork identity shared by the extractor (checkpoint rows) and the evaluator (fork specs). */
export function datasetForkId(fork: {
  forkId?: string;
  championId: number;
  itemA: number;
  itemB: number;
}): string {
  return fork.forkId?.trim() || `champion-${fork.championId}-a-${fork.itemA}-b-${fork.itemB}`;
}
