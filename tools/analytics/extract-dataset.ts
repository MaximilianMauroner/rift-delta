import { createHash } from "node:crypto";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  auditDecisionOpportunities,
  verifyFutureTruncationInvariance,
  type AuditMatch,
  type AuditedOpportunity,
  type ForkConfig,
} from "../dps/audit-decision-opportunities.ts";
import { classifyDpsMatch } from "../../scripts/dps/ingestion/match-classification.ts";
import { rankAsOf, rankSnapshotsFromPages, timestampMs, type RankPollPage, type RankSnapshot } from "../../scripts/dps/ingestion/rank-snapshots.ts";
import type { SamplingRegime } from "../../scripts/dps/ingestion/seed-sampling.ts";
import type { RiotTimeline } from "../../src/domains/dps/observation-types.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";
import {
  DATASET_EXTRACTOR_VERSION,
  DATASET_SCHEMA_VERSION,
  datasetForkId,
  emptyObservedLobbyRank,
  emptySplitCounts,
  majorMinorPatch,
  tierDivisionLpToIndex,
  type DatasetManifest,
  type DatasetSamplingRegime,
  type DatasetSplit,
  type ExtractedDecisionCheckpointRecord,
  type ExtractedMinuteFrameRecord,
  type ObservedLobbyRankSummary,
  type TreatmentArm,
  type TruncationFailure,
} from "./dataset-schema.ts";
import { extractMinuteStateFrames, type MatchV5, type TimelineV5 } from "./state-features.ts";

const MINUTE_MS = 60_000;
const MINUTE_TOLERANCE_MS = 5_000;
const DEFAULT_TRAIN = 0.65;
const DEFAULT_CALIBRATE = 0.15;
const DEFAULT_TEST = 0.20;

export interface SplitMatch {
  matchId: string;
  gameCreation: number;
  patch?: string;
}

export interface SplitAssignmentOptions {
  train?: number;
  calibrate?: number;
  test?: number;
  targetPatch?: string;
}

export interface DatasetParticipant {
  participantId: number;
  puuid?: string;
  teamId?: number;
  championId?: number;
  teamPosition?: string;
  individualPosition?: string;
  lane?: string;
  win?: boolean;
  gameEndedInEarlySurrender?: boolean;
}

export interface DatasetMatch {
  metadata?: { matchId?: string };
  info: {
    queueId?: unknown;
    mapId?: unknown;
    gameDuration?: unknown;
    gameCreation?: unknown;
    gameVersion?: unknown;
    gameEndedInEarlySurrender?: boolean;
    participants: DatasetParticipant[];
    teams?: Array<{ teamId: number; win?: boolean | string; earlySurrender?: boolean }>;
  };
}

export interface OfflineArchiveRecord {
  match: DatasetMatch;
  timeline: TimelineV5;
  patch?: string;
  samplingRegime?: SamplingRegime;
}

export interface DatasetForkConfig extends ForkConfig {
  forkId?: string;
  defaultCoreItemId?: number;
}

export interface ExtractDatasetInputs {
  archives: readonly OfflineArchiveRecord[];
  items: ReadonlyMap<number, StaticItemShape>;
  forks: readonly DatasetForkConfig[];
  rankSnapshotsByPuuid?: ReadonlyMap<string, readonly RankSnapshot[]>;
}

export interface ExtractDatasetOptions extends SplitAssignmentOptions {
  outDir?: string;
  createdAt?: string;
  extractorVersion?: string;
  patch?: string;
}

export interface ExtractedDataset {
  frames: ExtractedMinuteFrameRecord[];
  checkpoints: ExtractedDecisionCheckpointRecord[];
  manifest: DatasetManifest;
}

interface EligibleArchive {
  matchId: string;
  match: DatasetMatch;
  timeline: TimelineV5;
  gameCreation: number;
  patch: string;
  samplingRegime: DatasetSamplingRegime;
}

export function assignTimeForwardMatchSplits(
  matches: readonly SplitMatch[],
  options: SplitAssignmentOptions = {},
): Map<string, DatasetSplit> {
  const ordered: SplitMatch[] = [];
  const seen = new Set<string>();
  for (const match of [...matches].sort(compareSplitMatches)) {
    if (seen.has(match.matchId)) continue;
    seen.add(match.matchId);
    ordered.push(match);
  }
  const target = options.targetPatch ? majorMinorPatch(options.targetPatch) : "";
  const inPatch: SplitMatch[] = [];
  const splits = new Map<string, DatasetSplit>();
  for (const match of ordered) {
    if (target && majorMinorPatch(match.patch) !== target) {
      splits.set(match.matchId, "out_of_patch");
    } else {
      inPatch.push(match);
    }
  }
  const trainRatio = options.train ?? DEFAULT_TRAIN;
  const calibrateRatio = options.calibrate ?? DEFAULT_CALIBRATE;
  const testRatio = options.test ?? DEFAULT_TEST;
  const total = trainRatio + calibrateRatio + testRatio;
  if (!(total > 0) || ![trainRatio, calibrateRatio, testRatio].every((value) => Number.isFinite(value) && value >= 0)) {
    throw new RangeError("Split ratios must be finite and non-negative");
  }
  const nTrain = Math.floor(inPatch.length * (trainRatio / total));
  const nCalibrate = Math.floor(inPatch.length * (calibrateRatio / total));
  inPatch.forEach((match, index) => {
    const split: DatasetSplit = index < nTrain ? "train" : index < nTrain + nCalibrate ? "calibrate" : "test";
    splits.set(match.matchId, split);
  });
  return splits;
}

export function computeObservedLobbyRank(
  participants: ReadonlyArray<{ puuid?: string }>,
  rankSnapshotsByPuuid: ReadonlyMap<string, readonly RankSnapshot[]>,
  gameCreation: unknown,
): ObservedLobbyRankSummary {
  const creation = timestampMs(gameCreation);
  const indices: number[] = [];
  const staleness: number[] = [];
  for (const participant of participants) {
    const puuid = participant.puuid;
    if (!puuid) continue;
    const snapshots = (rankSnapshotsByPuuid.get(puuid) ?? []).filter((row) => finiteTimestamp(row.capturedAt));
    if (snapshots.length === 0) continue;
    const rank = rankAsOf(snapshots, creation);
    if (!rank) continue;
    const index = tierDivisionLpToIndex(rank.tier, rank.division, rank.lp);
    if (!Number.isFinite(index)) continue;
    indices.push(index);
    staleness.push(Math.ceil((creation - timestampMs(rank.capturedAt)) / 1000));
  }
  if (indices.length === 0) return emptyObservedLobbyRank();
  const sorted = [...indices].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    observedLobbyRankIndex: median,
    rankSpread: sorted[sorted.length - 1]! - sorted[0]!,
    lobbyRankCoverage: Math.min(10, indices.length),
    maxStalenessSec: Math.max(...staleness),
    label: "observed-visible-rank-index",
  };
}

export async function extractOfflineDataset(
  inputs: ExtractDatasetInputs,
  options: ExtractDatasetOptions = {},
): Promise<ExtractedDataset> {
  const eligible = collectEligibleArchives(inputs.archives, options.patch ?? options.targetPatch);
  const targetPatch = options.patch ?? options.targetPatch ?? majorityPatch(eligible);
  const splits = assignTimeForwardMatchSplits(eligible, { ...options, targetPatch });
  const matchCountsBySplit = emptySplitCounts();
  for (const split of splits.values()) matchCountsBySplit[split] += 1;

  const playerMatches = new Map<string, Array<{ gameCreation: number; matchId: string; win: 0 | 1 | null }>>();
  for (const archive of eligible) {
    for (const participant of archive.match.info.participants) {
      if (!participant.puuid) continue;
      const rows = playerMatches.get(participant.puuid) ?? [];
      rows.push({
        gameCreation: archive.gameCreation,
        matchId: archive.matchId,
        win: participant.win === true ? 1 : participant.win === false ? 0 : null,
      });
      playerMatches.set(participant.puuid, rows);
    }
  }
  for (const rows of playerMatches.values()) rows.sort(compareSplitMatches);

  const frames: ExtractedMinuteFrameRecord[] = [];
  const checkpoints: ExtractedDecisionCheckpointRecord[] = [];
  const truncationFailures: TruncationFailure[] = [];
  const rankSnapshots = inputs.rankSnapshotsByPuuid ?? new Map<string, RankSnapshot[]>();

  for (const archive of eligible) {
    const split = splits.get(archive.matchId);
    if (!split) continue;
    const observedLobbyRank = computeObservedLobbyRank(
      archive.match.info.participants,
      rankSnapshots,
      archive.gameCreation,
    );
    const minuteFrames = extractMinuteStateFrames(archive.match as MatchV5, archive.timeline);
    const frameTimestampMsByMinute = timelineFrameTimestampMsByMinute(archive.timeline);
    const gameDurationMinutes = matchDurationMinutes(archive.match);
    const timestampedMinutes: Array<{ minute: number; frameTimestampMs: number }> = [];
    for (const frame of minuteFrames) {
      const frameTimestampMs = frameTimestampMsByMinute.get(frame.minute);
      if (frameTimestampMs === undefined) {
        throw new Error(`No timeline frame matches extracted minute ${frame.minute} for ${archive.matchId}`);
      }
      timestampedMinutes.push({ minute: frame.minute, frameTimestampMs });
      frames.push({
        ...frame,
        patch: archive.patch,
        gameCreation: archive.gameCreation,
        split,
        observedLobbyRank,
        samplingRegime: archive.samplingRegime,
        gameDurationMinutes,
        frameTimestampMs,
      });
    }
    for (const fork of inputs.forks) {
      const forkId = datasetForkId(fork);
      const auditMatch = asAuditMatch(archive.match, archive.matchId);
      try {
        verifyFutureTruncationInvariance(auditMatch, archive.timeline as RiotTimeline, inputs.items, fork);
      } catch (error) {
        truncationFailures.push({
          matchId: archive.matchId,
          forkId,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      const audit = auditDecisionOpportunities(auditMatch, archive.timeline as RiotTimeline, inputs.items, fork);
      for (const opportunity of audit.opportunities) {
        const participant = archive.match.info.participants.find(
          (row) => row.participantId === opportunity.preDecision.participantId,
        );
        const puuid = participant?.puuid ?? "";
        checkpoints.push({
          forkId,
          championId: opportunity.preDecision.championId,
          itemA: fork.itemA,
          itemB: fork.itemB,
          defaultCoreItemId: fork.defaultCoreItemId ?? fork.itemA,
          ...(fork.role ? { role: fork.role } : {}),
          matchId: archive.matchId,
          puuid,
          participantId: opportunity.preDecision.participantId,
          patch: archive.patch,
          gameCreation: archive.gameCreation,
          split,
          timestampMs: opportunity.preDecision.timestampMs,
          goldAnchorTimestampMs: opportunity.preDecision.goldAnchorTimestampMs,
          treatmentArm: treatmentArm(opportunity),
          eligible: opportunity.preDecision.eligible && opportunity.ambiguityReasons.length === 0,
          exclusionReasons: [...new Set([...opportunity.preDecision.exclusionReasons, ...opportunity.ambiguityReasons])],
          ambiguityReasons: [...opportunity.ambiguityReasons],
          win: opportunity.matchOutcome === "win" ? 1 : 0,
          nextMatchWin: nextMatchWinFor(playerMatches.get(puuid), archive.gameCreation),
          preDecisionCovariates: preDecisionCovariates(opportunity),
          laggedStateTimestampMs: latestLaggedMinute(timestampedMinutes, opportunity.preDecision.timestampMs),
          observedLobbyRank,
        });
      }
    }
  }

  frames.sort(compareFrames);
  checkpoints.sort(compareCheckpoints);
  const frameNdjson = toNdjson(frames);
  const checkpointNdjson = toNdjson(checkpoints);
  const manifest: DatasetManifest = {
    schemaVersion: DATASET_SCHEMA_VERSION,
    extractorVersion: options.extractorVersion ?? DATASET_EXTRACTOR_VERSION,
    patch: targetPatch,
    createdAt: options.createdAt ?? new Date().toISOString(),
    matchCountsBySplit,
    frameCount: frames.length,
    checkpointCount: checkpoints.length,
    truncationInvariancePassed: truncationFailures.length === 0,
    truncationFailures,
    files: {
      minuteFramesSha256: sha256Utf8(frameNdjson),
      decisionCheckpointsSha256: sha256Utf8(checkpointNdjson),
    },
  };
  if (options.outDir) {
    await mkdir(options.outDir, { recursive: true });
    await writeFile(join(options.outDir, "minute_frames.ndjson"), frameNdjson);
    await writeFile(join(options.outDir, "decision_checkpoints.ndjson"), checkpointNdjson);
    await writeFile(join(options.outDir, "dataset-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return { frames, checkpoints, manifest };
}

export async function runExtractDatasetCli(args: readonly string[]): Promise<void> {
  const parsed = parseExtractCliArgs(args);
  const archiveFiles = await listJsonFiles(parsed.archives);
  if (archiveFiles.length === 0) throw new Error("No archive JSON files found");
  const archives: OfflineArchiveRecord[] = [];
  for (const path of archiveFiles) {
    const archive = asArchive(await readLocalJson(path));
    if (archive) archives.push(archive);
  }
  const itemsJson = await readLocalJson(parsed.items);
  if (!Array.isArray(itemsJson)) throw new Error("Static items must be an array of StaticItemShape records");
  const items = new Map((itemsJson as StaticItemShape[]).map((item) => [item.id, item]));
  const forksJson = await readLocalJson(parsed.forks);
  const forks = (Array.isArray(forksJson) ? forksJson : [forksJson]) as DatasetForkConfig[];
  const rankSnapshotsByPuuid = new Map<string, RankSnapshot[]>();
  if (parsed.rankPolls) {
    for (const path of await listJsonFiles(parsed.rankPolls)) {
      ingestRankSource(await readLocalJson(path), rankSnapshotsByPuuid);
    }
  }
  const dataset = await extractOfflineDataset(
    { archives, items, forks, rankSnapshotsByPuuid },
    { outDir: parsed.out, targetPatch: parsed.patch, patch: parsed.patch },
  );
  console.log(JSON.stringify({
    outDir: parsed.out,
    frameCount: dataset.manifest.frameCount,
    checkpointCount: dataset.manifest.checkpointCount,
    truncationInvariancePassed: dataset.manifest.truncationInvariancePassed,
    files: dataset.manifest.files,
  }, null, 2));
}

export function parseExtractCliArgs(args: readonly string[]) {
  const archives = flagValue(args, "--archives");
  const items = flagValue(args, "--items");
  const forks = flagValue(args, "--forks");
  const out = flagValue(args, "--out");
  if (!archives || !items || !forks || !out || unknownExtractFlags(args)) {
    throw new Error("Usage: pnpm exec tsx tools/analytics/extract-dataset.ts --archives <dir> --items <items.json> --forks <forks.json> --out <outDir> [--rank-polls <dir>] [--patch 16.23]");
  }
  return {
    archives,
    items,
    forks,
    out,
    rankPolls: flagValue(args, "--rank-polls"),
    patch: flagValue(args, "--patch"),
  };
}

function collectEligibleArchives(
  archives: readonly OfflineArchiveRecord[],
  fallbackPatch: string | undefined,
): EligibleArchive[] {
  const eligible: EligibleArchive[] = [];
  const seen = new Set<string>();
  for (const archive of [...archives].sort((left, right) => compareSplitMatches(identityOf(left), identityOf(right)))) {
    const info = archive.match.info;
    if (classifyDpsMatch(info) !== "eligible") continue;
    const matchId = sourceMatchId(archive.match, archive.timeline);
    if (!matchId) continue;
    if (seen.has(matchId)) continue;
    seen.add(matchId);
    eligible.push({
      matchId,
      match: archive.match,
      timeline: archive.timeline,
      gameCreation: timestampMs(info.gameCreation),
      patch: archive.patch
        ?? (majorMinorPatch(typeof info.gameVersion === "string" ? info.gameVersion : fallbackPatch) || fallbackPatch || ""),
      samplingRegime: archive.samplingRegime ?? "unknown",
    });
  }
  return eligible;
}

function identityOf(archive: OfflineArchiveRecord): SplitMatch {
  return {
    matchId: sourceMatchId(archive.match, archive.timeline) ?? "",
    gameCreation: finiteTimestamp(archive.match.info.gameCreation) ? timestampMs(archive.match.info.gameCreation) : Number.POSITIVE_INFINITY,
    patch: archive.patch,
  };
}

function sourceMatchId(match: DatasetMatch, timeline: TimelineV5): string | null {
  const matchId = typeof match.metadata?.matchId === "string" ? match.metadata.matchId : "";
  const timelineId = typeof timeline.metadata?.matchId === "string" ? timeline.metadata.matchId : "";
  if (matchId && timelineId && matchId !== timelineId) throw new Error("Match/timeline identity mismatch");
  return matchId || timelineId || null;
}

function asAuditMatch(match: DatasetMatch, matchId: string): AuditMatch {
  return {
    metadata: { matchId },
    info: {
      participants: match.info.participants.map((participant) => ({
        participantId: participant.participantId,
        championId: participant.championId ?? 0,
        teamPosition: participant.teamPosition,
        individualPosition: participant.individualPosition,
        win: participant.win,
      })),
    },
  };
}

function asArchive(source: unknown): OfflineArchiveRecord | null {
  if (!source || typeof source !== "object") return null;
  const record = source as {
    match?: DatasetMatch;
    timeline?: TimelineV5;
    patch?: string;
    samplingRegime?: SamplingRegime;
    source?: { match?: DatasetMatch; timeline?: TimelineV5; patch?: string; samplingRegime?: SamplingRegime };
  };
  const nested = record.source;
  const match = record.match ?? nested?.match;
  const timeline = record.timeline ?? nested?.timeline;
  if (!match?.info?.participants || !timeline?.info?.frames) return null;
  return {
    match,
    timeline,
    patch: record.patch ?? nested?.patch,
    samplingRegime: record.samplingRegime ?? nested?.samplingRegime,
  };
}

function ingestRankSource(source: unknown, into: Map<string, RankSnapshot[]>) {
  if (Array.isArray(source)) {
    for (const row of source) addSnapshot(row as RankSnapshot, into);
    return;
  }
  if (!source || typeof source !== "object") return;
  const record = source as {
    pages?: unknown;
    queueType?: unknown;
    snapshots?: RankSnapshot[];
    puuid?: unknown;
  };
  if (Array.isArray(record.pages) && typeof record.queueType === "string") {
    for (const snapshot of rankSnapshotsFromPages(record.pages as RankPollPage[], record.queueType)) addSnapshot(snapshot, into);
    return;
  }
  if (Array.isArray(record.snapshots)) {
    for (const snapshot of record.snapshots) addSnapshot(snapshot, into);
    return;
  }
  if (typeof record.puuid === "string") addSnapshot(record as RankSnapshot, into);
}

function addSnapshot(snapshot: RankSnapshot, into: Map<string, RankSnapshot[]>) {
  if (!snapshot?.puuid) return;
  const rows = into.get(snapshot.puuid) ?? [];
  rows.push(snapshot);
  into.set(snapshot.puuid, rows);
}

function treatmentArm(opportunity: AuditedOpportunity): TreatmentArm {
  if (opportunity.outcome === "waited") return "waited";
  if (opportunity.arm === "A" || opportunity.arm === "B" || opportunity.arm === "other") return opportunity.arm;
  return "unassigned";
}

function preDecisionCovariates(opportunity: AuditedOpportunity): Record<string, number> {
  const pre = opportunity.preDecision;
  const currentGold = Number.isFinite(pre.currentGold) ? Number(pre.currentGold) : 0;
  const goldAnchorAgeMs = pre.goldAnchorTimestampMs === null ? -1 : pre.timestampMs - pre.goldAnchorTimestampMs;
  return {
    currentGold,
    remainingCostA: pre.recipeA.remainingCost,
    remainingCostB: pre.recipeB.remainingCost,
    remainingCostDiff: pre.recipeB.remainingCost - pre.recipeA.remainingCost,
    inventoryCount: pre.inventory.length,
    bothAffordable: pre.affordability === "both_affordable" ? 1 : 0,
    onlyAAffordable: pre.affordability === "only_A_affordable" ? 1 : 0,
    onlyBAffordable: pre.affordability === "only_B_affordable" ? 1 : 0,
    goldAnchorAgeMs,
    timestampMs: pre.timestampMs,
    recipeALegal: pre.recipeA.legal ? 1 : 0,
    recipeBLegal: pre.recipeB.legal ? 1 : 0,
  };
}

function matchDurationMinutes(match: DatasetMatch): number {
  const seconds = Number(match.info.gameDuration);
  if (!(Number.isFinite(seconds) && seconds > 0)) {
    throw new Error(`Match ${match.metadata?.matchId ?? ""} has invalid gameDuration ${JSON.stringify(match.info.gameDuration)}`);
  }
  return seconds / 60;
}

/**
 * Actual source-timeline timestamp for each extracted minute frame, mirroring the
 * selection in extractMinuteStateFrames (non-terminal frames within the ±5s tolerance,
 * closest to the minute boundary). Minute labels can jitter across decision timestamps,
 * so lagged-state selection must use these actual timestamps.
 */
function timelineFrameTimestampMsByMinute(timeline: TimelineV5): Map<number, number> {
  const frames = [...(timeline.info?.frames ?? [])].sort((left, right) => left.timestamp - right.timestamp);
  const byMinute = new Map<number, number>();
  for (const frame of frames.slice(0, -1)) {
    const minute = Math.round(frame.timestamp / MINUTE_MS);
    const offset = Math.abs(frame.timestamp - minute * MINUTE_MS);
    if (!Number.isFinite(offset) || minute < 2 || offset > MINUTE_TOLERANCE_MS) continue;
    const previous = byMinute.get(minute);
    if (previous === undefined || offset < Math.abs(previous - minute * MINUTE_MS)) {
      byMinute.set(minute, frame.timestamp);
    }
  }
  return byMinute;
}

function latestLaggedMinute(
  frames: ReadonlyArray<{ minute: number; frameTimestampMs: number }>,
  timestampMs: number,
): number | null {
  let latest: number | null = null;
  for (const frame of frames) {
    if (!(frame.frameTimestampMs < timestampMs)) continue;
    if (latest === null || frame.frameTimestampMs > latest) latest = frame.frameTimestampMs;
  }
  return latest;
}

function nextMatchWinFor(
  history: Array<{ gameCreation: number; matchId: string; win: 0 | 1 | null }> | undefined,
  gameCreation: number,
): 0 | 1 | null {
  if (!history) return null;
  const later = history.find((row) => row.gameCreation > gameCreation);
  return later?.win ?? null;
}

function majorityPatch(archives: readonly EligibleArchive[]): string {
  const counts = new Map<string, number>();
  for (const archive of archives) {
    if (!archive.patch) continue;
    counts.set(archive.patch, (counts.get(archive.patch) ?? 0) + 1);
  }
  let best = "";
  let bestCount = -1;
  for (const [patch, count] of [...counts.entries()].sort(([left], [right]) => compareText(left, right))) {
    if (count > bestCount) {
      best = patch;
      bestCount = count;
    }
  }
  return best;
}

function compareSplitMatches(left: SplitMatch, right: SplitMatch): number {
  if (left.gameCreation !== right.gameCreation) return left.gameCreation - right.gameCreation;
  return compareText(left.matchId, right.matchId);
}

function compareFrames(left: ExtractedMinuteFrameRecord, right: ExtractedMinuteFrameRecord): number {
  const match = compareText(left.matchId, right.matchId);
  if (match !== 0) return match;
  if (left.minute !== right.minute) return left.minute - right.minute;
  return left.side - right.side;
}

function compareCheckpoints(left: ExtractedDecisionCheckpointRecord, right: ExtractedDecisionCheckpointRecord): number {
  const match = compareText(left.matchId, right.matchId);
  if (match !== 0) return match;
  const fork = compareText(left.forkId, right.forkId);
  if (fork !== 0) return fork;
  if (left.participantId !== right.participantId) return left.participantId - right.participantId;
  return left.timestampMs - right.timestampMs;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function finiteTimestamp(value: unknown): boolean {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) && Number.isFinite(new Date(parsed).getTime());
}

function toNdjson(rows: readonly object[]): string {
  if (rows.length === 0) return "";
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function sha256Utf8(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

function unknownExtractFlags(args: readonly string[]): boolean {
  const known = new Set(["--archives", "--items", "--forks", "--out", "--rank-polls", "--patch"]);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) continue;
    if (!known.has(token)) return true;
    index += 1;
  }
  return false;
}

async function listJsonFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((left, right) => compareText(left.name, right.name));
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await listJsonFiles(path));
    else if (entry.name.endsWith(".json") || entry.name.endsWith(".json.gz")) files.push(path);
  }
  return files;
}

async function readLocalJson(path: string): Promise<unknown> {
  const bytes = await readFile(path);
  return JSON.parse((path.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8"));
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  runExtractDatasetCli(process.argv.slice(2).filter((token) => token !== "--")).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
