import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
import { SOURCE_SCHEMA_VERSION } from "../../scripts/dps/storage/archive.ts";
import {
  countSample,
  emptySamplingMix,
  findSamplesDir,
  formatSamplingMix,
  parseExcludedRegimes,
  readSampleLabels,
  sortedSamplingMix,
  UNKNOWN_LABEL,
  type SampleLabel,
} from "../collect/sample-labels.ts";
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
  type ExtractedMatchContextRecord,
  type ExtractedMinuteFrameRecord,
  type ObservedLobbyRankSummary,
  type TreatmentArm,
  type TruncationFailure,
} from "./dataset-schema.ts";
import {
  blueWon,
  extractMinuteStateFrames,
  extractObjectiveEvents,
  normalizeRole,
  ROLE_ORDER,
  type MatchV5,
  type MinuteStateFrame,
  type RoleName,
  type TimelineV5,
  type TimelineV5Frame,
} from "./state-features.ts";

const MINUTE_MS = 60_000;
const MINUTE_TOLERANCE_MS = 5_000;
const DEFAULT_TRAIN = 0.65;
const DEFAULT_CALIBRATE = 0.15;
const DEFAULT_TEST = 0.20;
const PROGRESS_EVERY = 1000;
const DEFAULT_TRUNCATION_SAMPLE_EVERY = 25;
const MINUTE_FRAME_CHECK = "minute-frames";
const OUTPUT_FILES = {
  frames: "minute_frames.ndjson",
  checkpoints: "decision_checkpoints.ndjson",
  contexts: "match_context.ndjson",
  manifest: "dataset-manifest.json",
} as const;
const CANONICAL_ENVELOPE_PREFIX = `{"schemaVersion":${JSON.stringify(SOURCE_SCHEMA_VERSION)},"match":`;
const CANONICAL_TIMELINE_KEY = ',"timeline":';
const TRAILING_OVERRIDE_KEY = /"(patch|samplingRegime)":/;
const TRAILING_KEY_WINDOW = 512;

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
  championName?: string;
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

/** Inputs shared by every archive. Forks are optional: without them no decision checkpoints are audited. */
export interface ExtractDatasetResources {
  items?: ReadonlyMap<number, StaticItemShape>;
  forks?: readonly DatasetForkConfig[];
  rankSnapshotsByPuuid?: ReadonlyMap<string, readonly RankSnapshot[]>;
  /** Collector labels by matchId; an envelope's own samplingRegime wins over them. */
  sampleLabels?: ReadonlyMap<string, SampleLabel>;
  sampleLabelsDir?: string | null;
}

export interface ExtractDatasetInputs extends ExtractDatasetResources {
  archives: readonly OfflineArchiveRecord[];
}

export interface ExtractDatasetOptions extends SplitAssignmentOptions {
  outDir?: string;
  createdAt?: string;
  extractorVersion?: string;
  patch?: string;
  /** Regimes to drop before splits are planned, e.g. retrospective_stratified. */
  excludeRegimes?: ReadonlySet<string>;
}

export interface ExtractedMatchOutput {
  frames: ExtractedMinuteFrameRecord[];
  checkpoints: ExtractedDecisionCheckpointRecord[];
  context: ExtractedMatchContextRecord | null;
}

export interface ExtractProgress {
  phase: "scan" | "extract";
  done: number;
  total: number | null;
}

export interface StreamExtractOptions extends ExtractDatasetOptions {
  /** Check minute-frame future truncation on every Nth match in matchId order (match 0 always). */
  truncationSampleEvery?: number;
  /** Receives each match's rows after they are written; omit to keep memory flat. */
  onMatch?: (output: ExtractedMatchOutput) => void;
  onProgress?: (progress: ExtractProgress) => void;
}

export interface ExtractedDataset {
  frames: ExtractedMinuteFrameRecord[];
  checkpoints: ExtractedDecisionCheckpointRecord[];
  contexts: ExtractedMatchContextRecord[];
  manifest: DatasetManifest;
}

/** Match fields read in the first pass; the timeline may be absent. */
export interface ArchiveHeader {
  key: string;
  match: DatasetMatch;
  timelineMatchId?: string;
  patch?: string;
  samplingRegime?: SamplingRegime;
}

export type ArchiveScanEntry = ArchiveHeader | { key: string; unreadable: string };

/**
 * Two-pass archive access. scan() visits every archive once to plan time-forward splits;
 * load() then reads one full archive at a time, so memory stays flat in the archive count.
 */
export interface ArchiveSource {
  scan(): AsyncIterable<ArchiveScanEntry>;
  load(key: string): Promise<OfflineArchiveRecord>;
}

interface PlannedMatch {
  key: string;
  matchId: string;
  gameCreation: number;
  patch: string;
  samplingRegime: DatasetSamplingRegime;
  sampleTier: string;
  players: Array<{ puuid: string; win: 0 | 1 | null }> | null;
}

interface PlayerMatch {
  gameCreation: number;
  matchId: string;
  win: 0 | 1 | null;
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

/** In-memory extraction for tests and small fixtures; collects every row it writes. */
export async function extractOfflineDataset(
  inputs: ExtractDatasetInputs,
  options: ExtractDatasetOptions = {},
): Promise<ExtractedDataset> {
  const frames: ExtractedMinuteFrameRecord[] = [];
  const checkpoints: ExtractedDecisionCheckpointRecord[] = [];
  const contexts: ExtractedMatchContextRecord[] = [];
  const manifest = await extractDatasetFromSource(arrayArchiveSource(inputs.archives), inputs, {
    ...options,
    onMatch: (output) => {
      frames.push(...output.frames);
      checkpoints.push(...output.checkpoints);
      if (output.context) contexts.push(output.context);
    },
  });
  return { frames, checkpoints, contexts, manifest };
}

/**
 * Streaming extraction. Pass 1 keeps only a small header per archive to assign
 * time-forward, match-grouped splits; pass 2 loads, extracts and writes one match at a time
 * in matchId order, so output bytes match a global (matchId, minute) sort.
 */
export async function extractDatasetFromSource(
  source: ArchiveSource,
  resources: ExtractDatasetResources,
  options: StreamExtractOptions = {},
): Promise<DatasetManifest> {
  const forks = resources.forks ?? [];
  const items = resources.items ?? new Map<number, StaticItemShape>();
  if (forks.length > 0 && items.size === 0) throw new Error("Decision checkpoints need static items for every fork");
  const rankSnapshots = resources.rankSnapshotsByPuuid ?? new Map<string, RankSnapshot[]>();
  const fallbackPatch = options.patch ?? options.targetPatch;
  const excludeRegimes = options.excludeRegimes ?? new Set<string>();
  const { planned, skippedArchives } = await planArchives(source, fallbackPatch, forks.length > 0, options.onProgress, {
    labels: resources.sampleLabels ?? new Map(),
    excludeRegimes,
  });
  const { samplingMix, targetPatch, splits, matchCountsBySplit, ordered } = planSplits(planned, options);
  const playerMatches = forks.length > 0 ? playerHistories(planned) : new Map<string, PlayerMatch[]>();

  const outputs = datasetOutputs(options.outDir);
  if (options.outDir) await mkdir(options.outDir, { recursive: true });
  const tally = emptyTally();
  try {
    await extractOrdered(source, ordered, 0, splits, { items, forks, rankSnapshots, playerMatches }, outputs, tally, options);
  } catch (error) {
    await Promise.allSettled(Object.values(outputs).map((output) => output.abort()));
    throw error;
  }
  return writeManifest(options, {
    targetPatch,
    matchCountsBySplit,
    skippedArchives,
    tally,
    rankSnapshots,
    files: {
      minuteFramesSha256: await outputs.frames.close(),
      decisionCheckpointsSha256: await outputs.checkpoints.close(),
      matchContextSha256: await outputs.contexts.close(),
    },
    sampling: { labelsDir: resources.sampleLabelsDir ?? null, excludedRegimes: [...excludeRegimes].sort(), mix: samplingMix },
  });
}

function planSplits(planned: readonly PlannedMatch[], options: ExtractDatasetOptions) {
  const samplingMix = emptySamplingMix();
  for (const match of planned) countSample(samplingMix, { regime: match.samplingRegime, tier: match.sampleTier });
  const targetPatch = options.patch ?? options.targetPatch ?? majorityPatch(planned);
  const splits = assignTimeForwardMatchSplits(planned, { ...options, targetPatch });
  const matchCountsBySplit = emptySplitCounts();
  for (const split of splits.values()) matchCountsBySplit[split] += 1;
  const ordered = [...planned].sort((left, right) => compareText(left.matchId, right.matchId));
  return { samplingMix, targetPatch, splits, matchCountsBySplit, ordered };
}

interface ExtractionTally {
  frameCount: number;
  checkpointCount: number;
  matchContextCount: number;
  forkChecks: number;
  truncationFailures: TruncationFailure[];
  minuteFrameTruncation: { checkedMatches: number; checkedFrames: number; failures: number };
}

function emptyTally(): ExtractionTally {
  return {
    frameCount: 0,
    checkpointCount: 0,
    matchContextCount: 0,
    forkChecks: 0,
    truncationFailures: [],
    minuteFrameTruncation: { checkedMatches: 0, checkedFrames: 0, failures: 0 },
  };
}

function datasetOutputs(outDir: string | undefined, suffix = "") {
  const name = (file: string) => suffix ? file.replace(/\.ndjson$/, `.${suffix}.ndjson`) : file;
  return {
    frames: new NdjsonOutput(outDir, name(OUTPUT_FILES.frames)),
    checkpoints: new NdjsonOutput(outDir, name(OUTPUT_FILES.checkpoints)),
    contexts: new NdjsonOutput(outDir, name(OUTPUT_FILES.contexts)),
  };
}

/**
 * Extract `ordered` matches (a matchId-ordered run starting at global position `firstIndex`) into
 * `outputs`. The future-truncation check samples by global position, so shards check the same
 * matches a single pass would.
 */
async function extractOrdered(
  source: ArchiveSource,
  ordered: readonly PlannedMatch[],
  firstIndex: number,
  splits: ReadonlyMap<string, DatasetSplit>,
  shared: {
    items: ReadonlyMap<number, StaticItemShape>;
    forks: readonly DatasetForkConfig[];
    rankSnapshots: ReadonlyMap<string, readonly RankSnapshot[]>;
    playerMatches: ReadonlyMap<string, PlayerMatch[]>;
  },
  outputs: ReturnType<typeof datasetOutputs>,
  tally: ExtractionTally,
  options: Pick<StreamExtractOptions, "truncationSampleEvery" | "onMatch" | "onProgress">,
): Promise<void> {
  const sampleEvery = Math.max(1, Math.floor(options.truncationSampleEvery ?? DEFAULT_TRUNCATION_SAMPLE_EVERY));
  for (const [offset, header] of ordered.entries()) {
    const index = firstIndex + offset;
    const split = splits.get(header.matchId);
    if (!split) continue;
    const archive = await source.load(header.key);
    if (sourceMatchId(archive.match, archive.timeline) !== header.matchId) {
      throw new Error(`Archive ${header.key} no longer holds ${header.matchId}`);
    }
    if (archive.patch !== undefined && archive.patch !== header.patch) {
      throw new Error(`Archive ${header.key} patch ${archive.patch} differs from the planned ${header.patch}`);
    }
    const output = extractArchive(archive, header, split, { ...shared, truncationFailures: tally.truncationFailures });
    tally.forkChecks += shared.forks.length;
    if (index % sampleEvery === 0 && output.frames.length > 0) {
      const check = verifyMinuteFrameTruncation(archive.match as MatchV5, archive.timeline);
      tally.minuteFrameTruncation.checkedMatches += 1;
      tally.minuteFrameTruncation.checkedFrames += check.checkedFrames;
      if (check.failure) {
        tally.minuteFrameTruncation.failures += 1;
        tally.truncationFailures.push({ matchId: header.matchId, forkId: MINUTE_FRAME_CHECK, message: check.failure });
      }
    }
    await outputs.frames.write(output.frames);
    await outputs.checkpoints.write(output.checkpoints);
    if (output.context) await outputs.contexts.write([output.context]);
    tally.frameCount += output.frames.length;
    tally.checkpointCount += output.checkpoints.length;
    if (output.context) tally.matchContextCount += 1;
    options.onMatch?.(output);
    if ((offset + 1) % PROGRESS_EVERY === 0) {
      options.onProgress?.({ phase: "extract", done: offset + 1, total: ordered.length });
    }
  }
}

async function writeManifest(
  options: Pick<StreamExtractOptions, "outDir" | "createdAt" | "extractorVersion">,
  facts: {
    targetPatch: string;
    matchCountsBySplit: DatasetManifest["matchCountsBySplit"];
    skippedArchives: Record<string, number>;
    tally: ExtractionTally;
    rankSnapshots: ReadonlyMap<string, readonly RankSnapshot[]>;
    files: DatasetManifest["files"];
    sampling: { labelsDir: string | null; excludedRegimes: string[]; mix: ReturnType<typeof emptySamplingMix> };
  },
): Promise<DatasetManifest> {
  const { tally } = facts;
  const manifest: DatasetManifest = {
    schemaVersion: DATASET_SCHEMA_VERSION,
    extractorVersion: options.extractorVersion ?? DATASET_EXTRACTOR_VERSION,
    patch: facts.targetPatch,
    createdAt: options.createdAt ?? new Date().toISOString(),
    matchCountsBySplit: facts.matchCountsBySplit,
    frameCount: tally.frameCount,
    checkpointCount: tally.checkpointCount,
    matchContextCount: tally.matchContextCount,
    skippedArchives: facts.skippedArchives,
    truncationInvariancePassed: tally.forkChecks + tally.minuteFrameTruncation.checkedMatches === 0
      ? null
      : tally.truncationFailures.length === 0,
    truncationFailures: tally.truncationFailures,
    minuteFrameTruncation: tally.minuteFrameTruncation,
    rankPolls: rankPollSummary(facts.rankSnapshots),
    files: facts.files,
    sampling: {
      labelsDir: facts.sampling.labelsDir,
      excludedRegimes: facts.sampling.excludedRegimes,
      ...sortedSamplingMix(facts.sampling.mix),
    },
  };
  if (options.outDir) {
    await writeFile(join(options.outDir, OUTPUT_FILES.manifest), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest;
}

export function arrayArchiveSource(archives: readonly OfflineArchiveRecord[]): ArchiveSource {
  return {
    async *scan() {
      for (const [index, archive] of archives.entries()) yield headerOf(String(index), archive);
    },
    async load(key) {
      const archive = archives[Number(key)];
      if (!archive) throw new Error(`No archive at index ${key}`);
      return archive;
    },
  };
}

/**
 * Reads `*.json` and `*.json.gz` archives under a directory; pass 1 parses only the match half.
 * With `shard`, scan() visits only every count-th file starting at index.
 */
export function directoryArchiveSource(root: string, shard?: { index: number; count: number }): ArchiveSource {
  let files: Promise<string[]> | undefined;
  return {
    async *scan() {
      files ??= listJsonFiles(root).then((all) => shard ? all.filter((_, position) => position % shard.count === shard.index) : all);
      for (const path of await files) {
        try {
          yield await readArchiveHeader(path);
        } catch (error) {
          yield { key: path, unreadable: error instanceof Error ? error.message : String(error) };
        }
      }
    },
    async load(path) {
      const archive = asArchive(JSON.parse(await readJsonText(path)));
      if (!archive) throw new Error(`${path} is not a match archive`);
      return archive;
    },
  };
}

export async function runExtractDatasetCli(args: readonly string[]): Promise<void> {
  const startedAt = performance.now();
  const parsed = parseExtractCliArgs(args);
  const items = parsed.items ? await readItems(parsed.items) : undefined;
  const forks = parsed.forks ? await readForks(parsed.forks) : undefined;
  const rankSnapshotsByPuuid = new Map<string, RankSnapshot[]>();
  if (parsed.rankPolls) {
    for (const path of await listJsonFiles(parsed.rankPolls)) {
      ingestRankSource(JSON.parse(await readJsonText(path)), rankSnapshotsByPuuid);
    }
  }
  const samples = await readSampleLabels(parsed.samples ?? findSamplesDir(parsed.archives));
  const shardTag = parsed.scanShard ? ` scan ${parsed.scanShard.index + 1}/${parsed.scanShard.count}`
    : parsed.extractShard ? ` extract ${parsed.extractShard.index + 1}/${parsed.extractShard.count}` : "";
  const onProgress = (progress: ExtractProgress) => {
    const rssMb = Math.round(process.memoryUsage.rss() / 1e6);
    console.error(`[extract${shardTag}] ${progress.phase} ${progress.done}${progress.total ? `/${progress.total}` : ""} rss=${rssMb}MB`);
  };
  if (parsed.scanShard) {
    const scanned = await scanCandidates(directoryArchiveSource(parsed.archives, parsed.scanShard), parsed.patch, false, onProgress, {
      labels: samples.labels,
      excludeRegimes: parsed.excludeRegimes,
    });
    await writeFile(parsed.shardOut!, JSON.stringify(scanned));
    return;
  }
  if (parsed.extractShard) {
    await runExtractShard(parsed.archives, parsed.plan!, parsed.extractShard, parsed.shardOut!, rankSnapshotsByPuuid, onProgress);
    return;
  }
  console.error(`[extract] sampling labels: ${samples.dir ? `${samples.labels.size} from ${samples.dir}` : "none found"}`);
  const resources = { items, forks, rankSnapshotsByPuuid, sampleLabels: samples.labels, sampleLabelsDir: samples.dir };
  const options: StreamExtractOptions = {
    outDir: parsed.out,
    excludeRegimes: parsed.excludeRegimes,
    targetPatch: parsed.patch,
    patch: parsed.patch,
    onProgress,
  };
  const manifest = parsed.workers > 1
    ? await extractSharded(args, parsed.archives, parsed.workers, resources, options)
    : await extractDatasetFromSource(directoryArchiveSource(parsed.archives), resources, options);
  console.error(`[extract] ${formatSamplingMix(manifest.sampling)}`);
  if (manifest.frameCount === 0) throw new Error(`No minute frames extracted from ${parsed.archives}`);
  console.log(JSON.stringify({
    outDir: parsed.out,
    patch: manifest.patch,
    matchCountsBySplit: manifest.matchCountsBySplit,
    skippedArchives: manifest.skippedArchives,
    sampling: manifest.sampling,
    frameCount: manifest.frameCount,
    matchContextCount: manifest.matchContextCount,
    checkpointCount: manifest.checkpointCount,
    rankPollPlayers: rankSnapshotsByPuuid.size,
    truncationInvariancePassed: manifest.truncationInvariancePassed,
    wallSeconds: Math.round((performance.now() - startedAt) / 100) / 10,
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    files: manifest.files,
  }, null, 2));
}

export function parseExtractCliArgs(args: readonly string[]) {
  const archives = flagValue(args, "--archives");
  const out = flagValue(args, "--out");
  const items = flagValue(args, "--items");
  const forks = flagValue(args, "--forks");
  const workers = Number(flagValue(args, "--workers") ?? 1);
  const scanShard = parseShard(flagValue(args, "--scan-shard"));
  const extractShard = parseShard(flagValue(args, "--extract-shard"));
  const shardOut = flagValue(args, "--shard-out");
  const plan = flagValue(args, "--plan");
  const child = scanShard || extractShard;
  if (!archives || (!out && !child) || (forks && !items) || unknownExtractFlags(args)
    || !Number.isInteger(workers) || workers < 1 || (workers > 1 && forks)
    || (child && !shardOut) || (extractShard && !plan)) {
    throw new Error("Usage: pnpm exec tsx tools/analytics/extract-dataset.ts --archives <dir> --out <outDir> [--rank-polls <dir>] [--samples <dir>] [--exclude-regime retrospective_stratified] [--patch 16.23] [--workers 3] [--forks <forks.json> --items <items.json>] (--workers needs no --forks)");
  }
  return {
    archives,
    items,
    forks,
    out: out ?? "",
    workers,
    scanShard,
    extractShard,
    shardOut,
    plan,
    rankPolls: flagValue(args, "--rank-polls"),
    patch: flagValue(args, "--patch"),
    samples: flagValue(args, "--samples"),
    excludeRegimes: parseExcludedRegimes(flagValue(args, "--exclude-regime")),
  };
}

function parseShard(value: string | undefined): { index: number; count: number } | undefined {
  if (value === undefined) return undefined;
  const [index, count] = value.split("/").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index! < 0 || index! >= count!) {
    throw new Error(`Shard ${value} must be <index>/<count> with 0 <= index < count`);
  }
  return { index: index!, count: count! };
}

interface ShardPlan {
  ordered: PlannedMatch[];
  splits: Array<[string, DatasetSplit]>;
}

/**
 * The single-pass extraction split over `workers` child processes, with the same output bytes:
 * each child scans every workers-th archive; the parent plans splits over all of them; each child
 * extracts one contiguous matchId range into part files; the parent appends the parts in order.
 */
async function extractSharded(
  args: readonly string[],
  archives: string,
  workers: number,
  resources: ExtractDatasetResources,
  options: StreamExtractOptions,
): Promise<DatasetManifest> {
  const outDir = options.outDir!;
  const shardDir = join(outDir, "shards");
  await mkdir(shardDir, { recursive: true });
  const passThrough = shardPassThrough(args);
  const scanFiles = Array.from({ length: workers }, (_, index) => join(shardDir, `scan-${index}.json`));
  await Promise.all(scanFiles.map((file, index) =>
    runChild([...passThrough, "--archives", archives, "--scan-shard", `${index}/${workers}`, "--shard-out", file])));
  const candidates: PlannedMatch[] = [];
  const skipped: Record<string, number> = {};
  for (const file of scanFiles) {
    const scanned = JSON.parse(await readFile(file, "utf8")) as { candidates: PlannedMatch[]; skippedArchives: Record<string, number> };
    candidates.push(...scanned.candidates);
    for (const [reason, count] of Object.entries(scanned.skippedArchives)) skipped[reason] = (skipped[reason] ?? 0) + count;
  }
  const { planned, skippedArchives } = finalizePlan(candidates, skipped);
  const { samplingMix, targetPatch, splits, matchCountsBySplit, ordered } = planSplits(planned, options);
  const planFile = join(shardDir, "plan.json");
  await writeFile(planFile, JSON.stringify({ ordered, splits: [...splits] } satisfies ShardPlan));
  await Promise.all(Array.from({ length: workers }, (_, index) =>
    runChild([...passThrough, "--archives", archives, "--plan", planFile, "--extract-shard", `${index}/${workers}`, "--shard-out", shardDir])));
  const outputs = datasetOutputs(outDir);
  const tally = emptyTally();
  for (let index = 0; index < workers; index += 1) {
    const part = JSON.parse(await readFile(join(shardDir, `tally-${index}.json`), "utf8")) as ExtractionTally;
    tally.frameCount += part.frameCount;
    tally.checkpointCount += part.checkpointCount;
    tally.matchContextCount += part.matchContextCount;
    tally.forkChecks += part.forkChecks;
    tally.truncationFailures.push(...part.truncationFailures);
    tally.minuteFrameTruncation.checkedMatches += part.minuteFrameTruncation.checkedMatches;
    tally.minuteFrameTruncation.checkedFrames += part.minuteFrameTruncation.checkedFrames;
    tally.minuteFrameTruncation.failures += part.minuteFrameTruncation.failures;
    const parts = datasetOutputs(shardDir, `part-${index}`);
    for (const kind of ["frames", "checkpoints", "contexts"] as const) await outputs[kind].append(parts[kind].finalPath());
  }
  const files = {
    minuteFramesSha256: await outputs.frames.close(),
    decisionCheckpointsSha256: await outputs.checkpoints.close(),
    matchContextSha256: await outputs.contexts.close(),
  };
  await rm(shardDir, { recursive: true, force: true });
  return writeManifest(options, {
    targetPatch,
    matchCountsBySplit,
    skippedArchives,
    tally,
    rankSnapshots: resources.rankSnapshotsByPuuid ?? new Map(),
    files,
    sampling: {
      labelsDir: resources.sampleLabelsDir ?? null,
      excludedRegimes: [...(options.excludeRegimes ?? new Set<string>())].sort(),
      mix: samplingMix,
    },
  });
}

async function runExtractShard(
  archives: string,
  planFile: string,
  shard: { index: number; count: number },
  shardDir: string,
  rankSnapshots: ReadonlyMap<string, readonly RankSnapshot[]>,
  onProgress: (progress: ExtractProgress) => void,
): Promise<void> {
  const plan = JSON.parse(await readFile(planFile, "utf8")) as ShardPlan;
  const first = Math.floor((plan.ordered.length * shard.index) / shard.count);
  const end = Math.floor((plan.ordered.length * (shard.index + 1)) / shard.count);
  const outputs = datasetOutputs(shardDir, `part-${shard.index}`);
  const tally = emptyTally();
  const shared = { items: new Map<number, StaticItemShape>(), forks: [], rankSnapshots, playerMatches: new Map<string, PlayerMatch[]>() };
  await extractOrdered(directoryArchiveSource(archives), plan.ordered.slice(first, end), first, new Map(plan.splits), shared, outputs, tally, { onProgress });
  for (const output of Object.values(outputs)) await output.close();
  await writeFile(join(shardDir, `tally-${shard.index}.json`), JSON.stringify(tally));
}

/** Flags a child needs to read the same labels, polls and patch as the parent. */
function shardPassThrough(args: readonly string[]): string[] {
  const out: string[] = [];
  for (const flag of ["--rank-polls", "--samples", "--exclude-regime", "--patch"]) {
    const value = flagValue(args, flag);
    if (value !== undefined) out.push(flag, value);
  }
  return out;
}

function runChild(args: string[]): Promise<void> {
  const script = fileURLToPath(import.meta.url);
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...process.execArgv, script, ...args], { stdio: ["ignore", "inherit", "inherit"] });
    child.once("error", fail);
    child.once("exit", (code) => (code === 0 ? done() : fail(new Error(`extract shard ${args.join(" ")} exited with ${code}`))));
  });
}

async function planArchives(
  source: ArchiveSource,
  fallbackPatch: string | undefined,
  keepPlayers: boolean,
  onProgress: StreamExtractOptions["onProgress"],
  sampling: { labels: ReadonlyMap<string, SampleLabel>; excludeRegimes: ReadonlySet<string> },
): Promise<{ planned: PlannedMatch[]; skippedArchives: Record<string, number> }> {
  const scanned = await scanCandidates(source, fallbackPatch, keepPlayers, onProgress, sampling);
  return finalizePlan(scanned.candidates, scanned.skippedArchives);
}

/** Pass 1 over one source: every eligible archive as a planned match, plus skip counts. */
async function scanCandidates(
  source: ArchiveSource,
  fallbackPatch: string | undefined,
  keepPlayers: boolean,
  onProgress: StreamExtractOptions["onProgress"],
  sampling: { labels: ReadonlyMap<string, SampleLabel>; excludeRegimes: ReadonlySet<string> },
): Promise<{ candidates: PlannedMatch[]; skippedArchives: Record<string, number> }> {
  const skippedArchives: Record<string, number> = {};
  const skip = (reason: string) => {
    skippedArchives[reason] = (skippedArchives[reason] ?? 0) + 1;
  };
  const candidates: PlannedMatch[] = [];
  let scanned = 0;
  for await (const entry of source.scan()) {
    scanned += 1;
    if (scanned % PROGRESS_EVERY === 0) onProgress?.({ phase: "scan", done: scanned, total: null });
    if ("unreadable" in entry) {
      skip("unreadable");
      continue;
    }
    const matchId = headerMatchId(entry);
    const info = entry.match.info;
    const eligibility = gameStateEligibility(info);
    if (eligibility !== "eligible") {
      skip(eligibility);
      continue;
    }
    if (!matchId) {
      skip("missing_match_id");
      continue;
    }
    const label = sampling.labels.get(matchId);
    const samplingRegime: DatasetSamplingRegime = entry.samplingRegime
      ?? (label?.regime as DatasetSamplingRegime | undefined)
      ?? "unknown";
    if (sampling.excludeRegimes.has(samplingRegime)) {
      skip("excluded_regime");
      continue;
    }
    candidates.push({
      key: entry.key,
      matchId,
      gameCreation: timestampMs(info.gameCreation),
      patch: entry.patch
        ?? (majorMinorPatch(typeof info.gameVersion === "string" ? info.gameVersion : fallbackPatch) || fallbackPatch || ""),
      samplingRegime,
      sampleTier: label?.tier ?? UNKNOWN_LABEL,
      players: keepPlayers
        ? info.participants.filter((row) => row.puuid).map((row) => ({
          puuid: row.puuid!,
          win: row.win === true ? 1 : row.win === false ? 0 : null,
        }))
        : null,
    });
  }
  return { candidates, skippedArchives };
}

/** Time order, first archive per matchId (ties broken by archive key, so shard order cannot matter). */
function finalizePlan(
  candidates: PlannedMatch[],
  skippedArchives: Record<string, number>,
): { planned: PlannedMatch[]; skippedArchives: Record<string, number> } {
  const skip = (reason: string) => {
    skippedArchives[reason] = (skippedArchives[reason] ?? 0) + 1;
  };
  candidates.sort((left, right) => compareSplitMatches(left, right) || compareText(left.key, right.key));
  const planned: PlannedMatch[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.matchId)) {
      skip("duplicate_match_id");
      continue;
    }
    seen.add(candidate.matchId);
    planned.push(candidate);
  }
  return { planned, skippedArchives };
}

function extractArchive(
  archive: OfflineArchiveRecord,
  header: PlannedMatch,
  split: DatasetSplit,
  context: {
    items: ReadonlyMap<number, StaticItemShape>;
    forks: readonly DatasetForkConfig[];
    rankSnapshots: ReadonlyMap<string, readonly RankSnapshot[]>;
    playerMatches: ReadonlyMap<string, PlayerMatch[]>;
    truncationFailures: TruncationFailure[];
  },
): ExtractedMatchOutput {
  const { matchId, gameCreation, patch } = header;
  const samplingRegime: DatasetSamplingRegime = archive.samplingRegime ?? header.samplingRegime;
  const observedLobbyRank = computeObservedLobbyRank(archive.match.info.participants, context.rankSnapshots, gameCreation);
  const minuteFrames = extractMinuteStateFrames(archive.match as MatchV5, archive.timeline);
  const frameTimestampMsByMinute = timelineFrameTimestampMsByMinute(archive.timeline);
  const gameDurationMinutes = matchDurationMinutes(archive.match);
  const timestampedMinutes: Array<{ minute: number; frameTimestampMs: number }> = [];
  const frames: ExtractedMinuteFrameRecord[] = [];
  for (const frame of minuteFrames) {
    const frameTimestampMs = frameTimestampMsByMinute.get(frame.minute);
    if (frameTimestampMs === undefined) {
      throw new Error(`No timeline frame matches extracted minute ${frame.minute} for ${matchId}`);
    }
    timestampedMinutes.push({ minute: frame.minute, frameTimestampMs });
    frames.push({
      ...frame,
      patch,
      gameCreation,
      split,
      observedLobbyRank,
      samplingRegime,
      gameDurationMinutes,
      frameTimestampMs,
    });
  }
  const matchContext: ExtractedMatchContextRecord | null = frames.length === 0 ? null : {
    matchId,
    patch,
    gameCreation,
    split,
    samplingRegime,
    gameDurationMinutes,
    blueWin: blueWon(archive.match as MatchV5) === 1 ? 1 : 0,
    champions: championsBySide(archive.match),
    players: playersBySide(archive.match),
    championNames: championNames(archive.match),
    objectives: extractObjectiveEvents(archive.match as MatchV5, archive.timeline),
    observedLobbyRank,
  };

  const checkpoints: ExtractedDecisionCheckpointRecord[] = [];
  for (const fork of context.forks) {
    const forkId = datasetForkId(fork);
    const auditMatch = asAuditMatch(archive.match, matchId);
    try {
      verifyFutureTruncationInvariance(auditMatch, archive.timeline as RiotTimeline, context.items, fork);
    } catch (error) {
      context.truncationFailures.push({
        matchId,
        forkId,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const audit = auditDecisionOpportunities(auditMatch, archive.timeline as RiotTimeline, context.items, fork);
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
        matchId,
        puuid,
        participantId: opportunity.preDecision.participantId,
        patch,
        gameCreation,
        split,
        timestampMs: opportunity.preDecision.timestampMs,
        goldAnchorTimestampMs: opportunity.preDecision.goldAnchorTimestampMs,
        treatmentArm: treatmentArm(opportunity),
        eligible: opportunity.preDecision.eligible && opportunity.ambiguityReasons.length === 0,
        exclusionReasons: [...new Set([...opportunity.preDecision.exclusionReasons, ...opportunity.ambiguityReasons])],
        ambiguityReasons: [...opportunity.ambiguityReasons],
        win: opportunity.matchOutcome === "win" ? 1 : 0,
        nextMatchWin: nextMatchWinFor(context.playerMatches.get(puuid), gameCreation),
        preDecisionCovariates: preDecisionCovariates(opportunity),
        laggedStateTimestampMs: latestLaggedMinute(timestampedMinutes, opportunity.preDecision.timestampMs),
        observedLobbyRank,
      });
    }
  }
  checkpoints.sort(compareCheckpoints);
  return { frames, checkpoints, context: matchContext };
}

/** Remakes end before 5:00; every longer, non-surrendered-early ranked solo game is kept. */
export const REMAKE_MAX_SECONDS = 300;

export function gameStateEligibility(info: DatasetMatch["info"]): "eligible" | "invalid_source" | "remake" {
  if (classifyDpsMatch(info) === "invalid") return "invalid_source";
  if (Number(info.gameDuration) < REMAKE_MAX_SECONDS) return "remake";
  if (info.gameEndedInEarlySurrender === true
    || info.participants.some((participant) => participant.gameEndedInEarlySurrender === true)
    || (info.teams ?? []).some((team) => team.earlySurrender === true)) return "remake";
  return "eligible";
}

/** Stable pseudonym for a player in local match context; raw PUUIDs never leave the archive. */
export function hashPlayer(puuid: string): string {
  return createHash("sha256").update(`rift-delta-player:${puuid}`).digest("hex").slice(0, 16);
}

function playersBySide(match: DatasetMatch): ExtractedMatchContextRecord["players"] {
  const empty = () => Object.fromEntries(ROLE_ORDER.map((role) => [role, ""])) as Record<RoleName, string>;
  const players = { blue: empty(), red: empty() };
  for (const participant of match.info.participants) {
    const side = participant.teamId === 100 ? "blue" : participant.teamId === 200 ? "red" : undefined;
    const role = normalizeRole(participant.teamPosition || participant.individualPosition || participant.lane);
    if (side && role && participant.puuid) players[side][role] = hashPlayer(participant.puuid);
  }
  return players;
}

/**
 * Future-truncation check on extractMinuteStateFrames: cut the timeline at a middle minute,
 * drop later events, flip the outcome and shorten the duration. Every frame up to the cut
 * must come out identical apart from the outcome label.
 */
export function verifyMinuteFrameTruncation(
  match: MatchV5,
  timeline: TimelineV5,
): { checkedFrames: number; failure: string | null } {
  const full = extractMinuteStateFrames(match, timeline);
  if (full.length === 0) return { checkedFrames: 0, failure: null };
  const target = full[Math.floor((full.length - 1) / 2)]!;
  const frames = [...timeline.info.frames].sort((left, right) => left.timestamp - right.timestamp) as TimelineV5Frame[];
  const cutIndex = frames.findIndex((frame) =>
    Math.round(frame.timestamp / MINUTE_MS) === target.minute && Math.abs(frame.timestamp - target.minute * MINUTE_MS) <= MINUTE_TOLERANCE_MS);
  if (cutIndex < 0) return { checkedFrames: 0, failure: `no timeline frame for minute ${target.minute}` };
  const cut = frames[cutIndex]!;
  // Riot sometimes lists an event stamped exactly at a frame time under the next frame. The cut
  // keeps every event up to its time, whichever frame lists it, as extraction does.
  const tied = frames.slice(cutIndex + 1).flatMap((frame) => (frame.events ?? []).filter((event) => event.timestamp <= cut.timestamp));
  const kept = frames.slice(0, cutIndex + 1).map((frame, index) => ({
    ...frame,
    events: [...(frame.events ?? []).filter((event) => event.timestamp <= cut.timestamp), ...(index === cutIndex ? tied : [])],
  }));
  const terminal = { ...cut, timestamp: cut.timestamp + MINUTE_MS, events: [] };
  const truncatedTimeline: TimelineV5 = { ...timeline, info: { ...timeline.info, frames: [...kept, terminal] } };
  const flipped: MatchV5 = {
    ...match,
    info: {
      ...match.info,
      gameDuration: Math.round(cut.timestamp / 1000) + 1,
      teams: (match.info.teams ?? []).map((team) => ({ ...team, win: !(team.win === true || team.win === "Win") })),
      participants: match.info.participants.map((participant) => ({ ...participant, win: !participant.win })),
    },
  };
  const truncated = extractMinuteStateFrames(flipped, truncatedTimeline);
  const expected = full.filter((frame) => frame.minute <= target.minute);
  const comparable = (frame: MinuteStateFrame) => JSON.stringify({ ...frame, y: undefined });
  if (truncated.length !== expected.length) {
    return { checkedFrames: expected.length, failure: `kept ${truncated.length} of ${expected.length} frames up to minute ${target.minute}` };
  }
  for (const [index, frame] of expected.entries()) {
    if (comparable(frame) !== comparable(truncated[index]!)) {
      return { checkedFrames: expected.length, failure: `minute ${frame.minute} changed when the future was removed` };
    }
    if (truncated[index]!.y === frame.y) {
      return { checkedFrames: expected.length, failure: `minute ${frame.minute} did not follow the flipped outcome` };
    }
  }
  return { checkedFrames: expected.length, failure: null };
}

function rankPollSummary(snapshots: ReadonlyMap<string, readonly RankSnapshot[]>): DatasetManifest["rankPolls"] {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let masterMinLp: number | null = null;
  const tiers: Record<string, number> = {};
  for (const rows of snapshots.values()) {
    let latest: RankSnapshot | undefined;
    for (const row of rows) {
      const time = timestampMs(row.capturedAt);
      first = Math.min(first, time);
      last = Math.max(last, time);
      if (row.tier === "MASTER" && Number.isFinite(row.lp)) masterMinLp = Math.min(masterMinLp ?? row.lp, row.lp);
      if (!latest || time > timestampMs(latest.capturedAt)) latest = row;
    }
    if (latest) tiers[latest.tier] = (tiers[latest.tier] ?? 0) + 1;
  }
  if (snapshots.size === 0 || !Number.isFinite(first)) return null;
  return {
    players: snapshots.size,
    firstCapturedAt: new Date(first).toISOString(),
    lastCapturedAt: new Date(last).toISOString(),
    playersByTier: tiers,
    masterMinLp,
  };
}

function championsBySide(match: DatasetMatch): ExtractedMatchContextRecord["champions"] {
  const empty = () => Object.fromEntries(ROLE_ORDER.map((role) => [role, 0])) as Record<RoleName, number>;
  const champions = { blue: empty(), red: empty() };
  for (const participant of match.info.participants) {
    const side = participant.teamId === 100 ? "blue" : participant.teamId === 200 ? "red" : undefined;
    const role = normalizeRole(participant.teamPosition || participant.individualPosition || participant.lane);
    if (side && role && Number.isInteger(participant.championId)) champions[side][role] = participant.championId!;
  }
  return champions;
}

function championNames(match: DatasetMatch): Record<string, string> {
  const names: Record<string, string> = {};
  for (const participant of match.info.participants) {
    if (Number.isInteger(participant.championId) && participant.championName) {
      names[String(participant.championId)] = participant.championName;
    }
  }
  return names;
}

function playerHistories(planned: readonly PlannedMatch[]): Map<string, PlayerMatch[]> {
  const histories = new Map<string, PlayerMatch[]>();
  for (const match of planned) {
    for (const player of match.players ?? []) {
      const rows = histories.get(player.puuid) ?? [];
      rows.push({ gameCreation: match.gameCreation, matchId: match.matchId, win: player.win });
      histories.set(player.puuid, rows);
    }
  }
  for (const rows of histories.values()) rows.sort(compareSplitMatches);
  return histories;
}

class NdjsonOutput {
  private readonly hash: Hash = createHash("sha256");
  private readonly path: string | null;
  private stream: WriteStream | null = null;

  constructor(outDir: string | undefined, name: string) {
    this.path = outDir ? join(outDir, name) : null;
  }

  async write(rows: readonly object[]): Promise<void> {
    if (rows.length === 0) return;
    let chunk = "";
    for (const row of rows) chunk += `${JSON.stringify(row)}\n`;
    this.hash.update(chunk, "utf8");
    if (!this.path) return;
    this.stream ??= createWriteStream(`${this.path}.partial`, { encoding: "utf8" });
    if (!this.stream.write(chunk)) await once(this.stream, "drain");
  }

  /** Path the output has after close(). */
  finalPath(): string {
    if (!this.path) throw new Error("In-memory output has no path");
    return this.path;
  }

  /** Append another closed output's bytes, hashing them as if they had been written here. */
  async append(path: string): Promise<void> {
    for await (const chunk of createReadStream(path)) {
      this.hash.update(chunk as Buffer);
      if (!this.path) continue;
      this.stream ??= createWriteStream(`${this.path}.partial`);
      if (!this.stream.write(chunk)) await once(this.stream, "drain");
    }
  }

  async close(): Promise<string> {
    if (this.path) {
      this.stream ??= createWriteStream(`${this.path}.partial`, { encoding: "utf8" });
      const stream = this.stream;
      await new Promise<void>((done, fail) => stream.end((error?: Error | null) => (error ? fail(error) : done())));
      await rename(`${this.path}.partial`, this.path);
    }
    return this.hash.digest("hex");
  }

  async abort(): Promise<void> {
    const stream = this.stream;
    if (stream) await new Promise<void>((done) => stream.end(() => done()));
  }
}

async function readArchiveHeader(path: string): Promise<ArchiveScanEntry> {
  const text = await readJsonText(path);
  if (text.startsWith(CANONICAL_ENVELOPE_PREFIX) && !TRAILING_OVERRIDE_KEY.test(text.slice(-TRAILING_KEY_WINDOW))) {
    const boundary = text.indexOf(CANONICAL_TIMELINE_KEY, CANONICAL_ENVELOPE_PREFIX.length);
    if (boundary > 0) {
      const head = parseJsonOrNull(`${text.slice(0, boundary)}}`) as { match?: DatasetMatch } | null;
      if (head?.match?.info?.participants && typeof head.match.metadata?.matchId === "string" && head.match.metadata.matchId) {
        return { key: path, match: head.match };
      }
    }
  }
  const archive = asArchive(JSON.parse(text));
  return archive ? headerOf(path, archive) : { key: path, unreadable: "not a match archive" };
}

function headerOf(key: string, archive: OfflineArchiveRecord): ArchiveHeader {
  return {
    key,
    match: archive.match,
    timelineMatchId: typeof archive.timeline.metadata?.matchId === "string" ? archive.timeline.metadata.matchId : undefined,
    patch: archive.patch,
    samplingRegime: archive.samplingRegime,
  };
}

function headerMatchId(header: ArchiveHeader): string | null {
  const matchId = typeof header.match.metadata?.matchId === "string" ? header.match.metadata.matchId : "";
  const timelineId = header.timelineMatchId ?? "";
  if (matchId && timelineId && matchId !== timelineId) throw new Error("Match/timeline identity mismatch");
  return matchId || timelineId || null;
}

function sourceMatchId(match: DatasetMatch, timeline: TimelineV5): string | null {
  return headerMatchId({
    key: "",
    match,
    timelineMatchId: typeof timeline.metadata?.matchId === "string" ? timeline.metadata.matchId : undefined,
  });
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
 * selection in extractMinuteStateFrames (earliest qualifying non-terminal frame per
 * minute within the ±5s tolerance, prefix-stable). Minute labels can jitter across
 * decision timestamps, so lagged-state selection must use these actual timestamps.
 */
function timelineFrameTimestampMsByMinute(timeline: TimelineV5): Map<number, number> {
  const frames = [...(timeline.info?.frames ?? [])].sort((left, right) => left.timestamp - right.timestamp);
  const byMinute = new Map<number, number>();
  for (const frame of frames.slice(0, -1)) {
    const minute = Math.round(frame.timestamp / MINUTE_MS);
    const offset = Math.abs(frame.timestamp - minute * MINUTE_MS);
    if (!Number.isFinite(offset) || minute < 2 || offset > MINUTE_TOLERANCE_MS) continue;
    if (!byMinute.has(minute)) byMinute.set(minute, frame.timestamp);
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

function nextMatchWinFor(history: readonly PlayerMatch[] | undefined, gameCreation: number): 0 | 1 | null {
  if (!history) return null;
  const later = history.find((row) => row.gameCreation > gameCreation);
  return later?.win ?? null;
}

function majorityPatch(matches: ReadonlyArray<{ patch: string }>): string {
  const counts = new Map<string, number>();
  for (const match of matches) {
    if (!match.patch) continue;
    counts.set(match.patch, (counts.get(match.patch) ?? 0) + 1);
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

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
  return value;
}

function unknownExtractFlags(args: readonly string[]): boolean {
  const known = new Set(["--archives", "--items", "--forks", "--out", "--rank-polls", "--patch", "--samples", "--exclude-regime",
    "--workers", "--scan-shard", "--extract-shard", "--plan", "--shard-out"]);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) continue;
    if (!known.has(token)) return true;
    index += 1;
  }
  return false;
}

async function readItems(path: string): Promise<Map<number, StaticItemShape>> {
  const itemsJson = JSON.parse(await readJsonText(path)) as unknown;
  if (!Array.isArray(itemsJson)) throw new Error("Static items must be an array of StaticItemShape records");
  return new Map((itemsJson as StaticItemShape[]).map((item) => [item.id, item]));
}

async function readForks(path: string): Promise<DatasetForkConfig[]> {
  const forksJson = JSON.parse(await readJsonText(path)) as unknown;
  return (Array.isArray(forksJson) ? forksJson : [forksJson]) as DatasetForkConfig[];
}

async function listJsonFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((left, right) => compareText(left.name, right.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await listJsonFiles(path));
    else if (entry.name.endsWith(".json") || entry.name.endsWith(".json.gz")) files.push(path);
  }
  return files;
}

async function readJsonText(path: string): Promise<string> {
  const bytes = await readFile(path);
  return (basename(path).endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8");
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  runExtractDatasetCli(process.argv.slice(2).filter((token) => token !== "--")).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
