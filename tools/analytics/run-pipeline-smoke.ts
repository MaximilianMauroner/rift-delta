import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { RankSnapshot } from "../../scripts/dps/ingestion/rank-snapshots.ts";
import { parseBuildEvidenceArtifact } from "../../src/domains/dps/evidence-contract.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";
import type { RiotItemEvent, TimelineFrame } from "../../src/domains/dps/observation-types.ts";
import { DATASET_EXTRACTOR_VERSION, DATASET_SCHEMA_VERSION } from "./dataset-schema.ts";
import {
  extractOfflineDataset,
  type DatasetForkConfig,
  type DatasetMatch,
  type OfflineArchiveRecord,
} from "./extract-dataset.ts";
import {
  BUILD_EVIDENCE_SCHEMA_VERSION,
  YUNARA_CHAMPION_ID,
  evaluateFromExtractedDataset,
  verifyBuildEvidenceBundle,
  type BuildEvidenceBundle,
  type DecisionCheckpointInput,
  type EvaluateBuildOptions,
  type ForkSpec,
  type MinuteParityPointInput,
} from "./evaluate-builds.ts";
import { swapTeamPerspective } from "./state-features.ts";
import { scoreStateModel, trainStateModel } from "./train-state-model.ts";

const ROLES = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"] as const;
const CREATION_BASE = Date.parse("2026-09-11T00:00:00.000Z");
const FORK_PURCHASE_MS = 15 * 60_000;
const LAST_MINUTE = 16;
const GAME_DURATION_SEC = 1200;

export const SMOKE_FORK: ForkSpec = {
  forkId: "yunara-bot-third-ie-vs-ldr",
  championId: YUNARA_CHAMPION_ID,
  championName: "Yunara",
  role: "BOTTOM",
  slot: "third",
  defaultCoreItemId: 3031,
  candidateItemId: 3036,
  frozenFromPatch: "26.18",
};

export const PIPELINE_FORK: DatasetForkConfig & ForkSpec = {
  forkId: "yunara-bot-second-20-vs-21",
  championId: YUNARA_CHAMPION_ID,
  championName: "Yunara",
  role: "BOTTOM",
  slot: "second",
  itemA: 20,
  itemB: 21,
  defaultCoreItemId: 20,
  candidateItemId: 21,
  defaultCoreName: "Synthetic 20",
  candidateName: "Synthetic 21",
  frozenFromPatch: "16.23",
};

export const PIPELINE_ITEMS = new Map([
  item(1, 350),
  item(2, 350),
  item(4, 0),
  item(9, 300),
  item(10, 2500, [9]),
  item(20, 2500, [1, 1, 2]),
  item(21, 3000, [1, 2, 2]),
  item(30, 2400, [9]),
].map((row) => [row.id, row]));

export interface SyntheticDatasetOptions {
  n?: number;
  seed?: number;
  fork?: ForkSpec;
  effect?: number;
  playerSkillConfounder?: boolean;
  trajectoryConfounder?: boolean;
}

export interface SyntheticBuildDataset {
  checkpoints: DecisionCheckpointInput[];
  minuteFrames: MinuteParityPointInput[];
  forks: ForkSpec[];
}

export interface SyntheticOfflinePipelineOptions {
  inPatch?: number;
  outOfPatch?: number;
}

export interface SyntheticOfflinePipeline {
  archives: OfflineArchiveRecord[];
  items: Map<number, StaticItemShape>;
  forks: Array<DatasetForkConfig & ForkSpec>;
  rankSnapshotsByPuuid: Map<string, RankSnapshot[]>;
  patch: string;
}

export interface PipelineSmokeReceipt {
  outPath: string;
  bundle: BuildEvidenceBundle;
  verified: boolean;
  parsed: boolean;
  status: string;
  methodBadge: string;
  artifactSha256: string;
  truncationInvariancePassed: boolean | null;
  maxAntisymmetryError: number;
  laggedAdjustmentNco: string;
  nextMatchNco: string;
}

export const SMOKE_EVALUATE_OPTIONS: EvaluateBuildOptions = {
  seed: 8,
  kFolds: 5,
  permutations: 12,
  plantedTau: 0.04,
  costDelayGold: 400,
  outcomeModel: "ridge",
  futureTruncationPassed: true,
  evaluatedAt: "2026-12-05T00:00:00.000Z",
  samplingRegime: "synthetic-offline-smoke",
  extractorVersion: "evaluate-builds-v1",
  datasetSchemaVersion: "rift-delta-decision-checkpoint-v1",
  patch: "26.18",
};

export const PIPELINE_EVALUATE_OPTIONS: EvaluateBuildOptions = {
  seed: 8,
  kFolds: 5,
  permutations: 12,
  plantedTau: 0.04,
  costDelayGold: 400,
  outcomeModel: "ridge",
  evaluatedAt: "2026-12-05T00:00:00.000Z",
};

export function generateSyntheticBuildDataset(options: SyntheticDatasetOptions = {}): SyntheticBuildDataset {
  const n = options.n ?? 1600;
  const seed = options.seed ?? 21;
  const fork = options.fork ?? SMOKE_FORK;
  const effect = options.effect ?? 0.04;
  const playerSkill = options.playerSkillConfounder === true;
  const trajectory = options.trajectoryConfounder === true;
  const rng = createRng(seed);
  const nPlayers = Math.max(80, Math.floor(n / 8));
  const skill = Array.from({ length: nPlayers }, () => gaussian(rng));
  const checkpoints: DecisionCheckpointInput[] = [];

  for (let index = 0; index < n; index++) {
    const player = index % nPlayers;
    const puuid = `u${player}`;
    const x1 = gaussian(rng);
    const x2 = gaussian(rng);
    const uSkill = skill[player]!;
    const slope = trajectory ? gaussian(rng) : 0;
    const assignmentScore = 1.15 * x1
      + (playerSkill ? 2.4 * uSkill : 0)
      + (trajectory ? 2.4 * slope : 0);
    const propensity = 1 / (1 + Math.exp(-assignmentScore));
    const treatment = (rng() < propensity ? 1 : 0) as 0 | 1;
    const outcome = clamp(
      0.5 + 0.13 * x1 + effect * treatment + 0.03 * gaussian(rng) + (playerSkill ? 0.16 * uSkill : 0),
      0.02,
      0.98,
    );
    const valueLagged10 = 0.5 + 0.08 * x1;
    const valueAtDecision = valueLagged10 + 0.02 * gaussian(rng) + (trajectory ? 0.28 * slope : 0);
    const rank = 2000 + 40 * x2;
    const nextMatchWin = playerSkill
      ? (rng() < 1 / (1 + Math.exp(-2.2 * uSkill)) ? 1 : 0)
      : (rng() < 1 / (1 + Math.exp(-0.15 * x2)) ? 1 : 0);
    const gold = 800 + (index % 7) * 50;
    checkpoints.push({
      matchId: `m${Math.floor(index / 2)}`,
      puuid,
      championId: fork.championId,
      championName: fork.championName,
      role: fork.role,
      slot: fork.slot,
      patch: fork.frozenFromPatch,
      timestampMs: 12 * 60_000,
      minute: 12,
      treatment,
      chosenItemId: treatment === 1 ? fork.candidateItemId : fork.defaultCoreItemId,
      outcome,
      win: outcome >= 0.5 ? 1 : 0,
      covariates: { x1, x2 },
      laggedCovariates: { x1, x2 },
      valueAtDecision,
      valueLagged10,
      nextMatchWin,
      nextMatchCovariates: { rank },
      preMatchRank: rank,
      gold,
      futureGold: gold + 500 * outcome,
      stratum: `patch-${fork.frozenFromPatch}`,
      eligible: true,
      futureTruncationPassed: true,
      lobbyRankCoverage: 1,
    });
  }

  return {
    checkpoints,
    minuteFrames: minuteFramesFor(checkpoints, rng),
    forks: [fork],
  };
}

export function generateSyntheticOfflinePipeline(
  options: SyntheticOfflinePipelineOptions = {},
): SyntheticOfflinePipeline {
  const inPatch = options.inPatch ?? 20;
  const outOfPatch = options.outOfPatch ?? 4;
  const archives = Array.from({ length: inPatch + outOfPatch }, (_, index) => {
    const out = index >= inPatch;
    const matchId = `EUW1_${String(index).padStart(3, "0")}`;
    const blueWins = index % 2 === 0;
    const choice = index % 2 === 0 ? "A" : "B";
    return {
      match: rankedMatch(matchId, index, blueWins, out),
      timeline: timelineFor(matchId, blueWins, choice),
      patch: out ? "16.24" : "16.23",
      samplingRegime: "apex_full_ladder" as const,
    };
  });
  return {
    archives,
    items: PIPELINE_ITEMS,
    forks: [PIPELINE_FORK],
    rankSnapshotsByPuuid: lobbyRanks(archives),
    patch: "16.23",
  };
}

export async function runPipelineSmoke(outDir = defaultOutDir()): Promise<PipelineSmokeReceipt> {
  const pipeline = generateSyntheticOfflinePipeline();
  const archivesDir = join(outDir, "archives");
  const pollsDir = join(outDir, "rank-polls");
  const datasetDir = join(outDir, "dataset");
  const modelPath = join(outDir, "state-model.json");
  const outPath = join(outDir, "build-evidence-bundle.json");
  await mkdir(archivesDir, { recursive: true });
  await mkdir(pollsDir, { recursive: true });
  for (const [index, archive] of pipeline.archives.entries()) {
    await writeFile(join(archivesDir, `match-${String(index).padStart(3, "0")}.json`), `${JSON.stringify({
      schemaVersion: "riot-match-timeline-v1",
      match: archive.match,
      timeline: archive.timeline,
      patch: archive.patch,
      samplingRegime: archive.samplingRegime,
    }, null, 2)}\n`);
  }
  await writeFile(join(pollsDir, "snapshots.json"), `${JSON.stringify(
    [...pipeline.rankSnapshotsByPuuid.values()].flat(),
    null,
    2,
  )}\n`);
  await writeFile(join(outDir, "items.json"), `${JSON.stringify([...pipeline.items.values()], null, 2)}\n`);
  await writeFile(join(outDir, "forks.json"), `${JSON.stringify(pipeline.forks, null, 2)}\n`);

  const dataset = await extractOfflineDataset(
    {
      archives: pipeline.archives,
      items: pipeline.items,
      forks: pipeline.forks,
      rankSnapshotsByPuuid: pipeline.rankSnapshotsByPuuid,
    },
    {
      outDir: datasetDir,
      targetPatch: pipeline.patch,
      patch: pipeline.patch,
      createdAt: "2026-12-05T00:00:00.000Z",
    },
  );
  const model = trainStateModel(dataset.frames, { trainedPatch: pipeline.patch });
  await mkdir(outDir, { recursive: true });
  await writeFile(modelPath, `${JSON.stringify(model, null, 2)}\n`);

  const bundle = await evaluateFromExtractedDataset(datasetDir, modelPath, pipeline.forks, {
    ...PIPELINE_EVALUATE_OPTIONS,
  });
  const verified = verifyBuildEvidenceBundle(bundle);
  if (!verified) throw new Error("Smoke bundle failed SHA-256 or schema verification");
  const published = bundle.published.map((artifact) => parseBuildEvidenceArtifact(artifact));
  if (published.length === 0) throw new Error("Smoke bundle published no artifacts");

  const frame = dataset.frames.find((row) => row.split === "test") ?? dataset.frames[0];
  if (!frame) throw new Error("Extracted dataset has no minute frames");
  const maxAntisymmetryError = Math.abs(
    scoreStateModel(model, frame) + scoreStateModel(model, swapTeamPerspective(frame)) - 1,
  );

  await writeFile(outPath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  const first = bundle.artifacts[0];
  const publishedFirst = published[0]!;
  const receipt: PipelineSmokeReceipt = {
    outPath,
    bundle,
    verified,
    parsed: true,
    status: first?.status ?? publishedFirst.status,
    methodBadge: first?.methodBadge ?? publishedFirst.methodBadge,
    artifactSha256: bundle.artifactSha256,
    truncationInvariancePassed: dataset.manifest.truncationInvariancePassed,
    maxAntisymmetryError,
    laggedAdjustmentNco: first?.falsification.laggedAdjustmentNco.status ?? "unavailable",
    nextMatchNco: first?.falsification.nextMatchNco.status ?? "unavailable",
  };
  console.log(formatReceipt(receipt, dataset.manifest.frameCount, dataset.manifest.checkpointCount));
  return receipt;
}

function minuteFramesFor(checkpoints: DecisionCheckpointInput[], rng: () => number): MinuteParityPointInput[] {
  const matches = new Map<string, { y: number; duration: number }>();
  for (const row of checkpoints) {
    if (matches.has(row.matchId)) continue;
    matches.set(row.matchId, {
      y: row.win ?? (row.outcome !== undefined && row.outcome >= 0.5 ? 1 : 0),
      duration: 12 + Math.floor(rng() * 16),
    });
  }
  const frames: MinuteParityPointInput[] = [];
  for (const [matchId, match] of [...matches.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    for (let minute = 2; minute <= match.duration; minute++) {
      const teamGoldDiff = Math.round((rng() - 0.45) * 2400);
      frames.push({
        matchId,
        minute,
        y: match.y,
        teamGoldDiff,
        gameDurationMinutes: match.duration,
        inParityBand: Math.abs(teamGoldDiff) <= 500,
      });
    }
  }
  return frames;
}

function formatReceipt(receipt: PipelineSmokeReceipt, frameCount: number, checkpointCount: number): string {
  const artifact = receipt.bundle.artifacts[0];
  const published = receipt.bundle.published[0];
  const falsification = artifact?.falsification;
  const gates = falsification
    ? [
      `futureTruncation=${falsification.futureTruncation.status}`,
      `laggedAdjustmentNco=${falsification.laggedAdjustmentNco.status}`,
      `nextMatchNco=${falsification.nextMatchNco.status}`,
      `labelPermutation=${falsification.labelPermutation.status}`,
      `plantedEffect=${falsification.plantedEffect.status}`,
      `costDelayNull=${falsification.costDelayNull.status}`,
    ].join(" ")
    : "none";
  return [
    `schemaVersion=${BUILD_EVIDENCE_SCHEMA_VERSION}`,
    `datasetSchema=${DATASET_SCHEMA_VERSION}`,
    `extractor=${DATASET_EXTRACTOR_VERSION}`,
    `out=${receipt.outPath}`,
    `verified=${receipt.verified}`,
    `parsed=${receipt.parsed}`,
    `status=${receipt.status}`,
    `methodBadge=${receipt.methodBadge}`,
    `artifactSha256=${receipt.artifactSha256}`,
    `frames=${frameCount}`,
    `checkpoints=${checkpointCount}`,
    `truncationInvariancePassed=${receipt.truncationInvariancePassed}`,
    `maxAntisymmetryError=${receipt.maxAntisymmetryError}`,
    `nEligible=${artifact?.targetPopulation.nEligible ?? 0}`,
    `nEffTreated=${artifact?.targetPopulation.nEffTreated.toFixed(1) ?? "0"}`,
    `maxAbsWeightedSmd=${Number.isFinite(artifact?.targetPopulation.maxAbsWeightedSmd)
      ? artifact?.targetPopulation.maxAbsWeightedSmd.toFixed(4)
      : "na"}`,
    `uncertaintyAvailable=${published?.estimate.uncertaintyAvailable ?? false}`,
    `patch=${published?.provenance.patch ?? ""}`,
    `modelConfigHash=${published?.provenance.modelConfigHash ?? ""}`,
    gates,
  ].join("\n");
}

function rankedMatch(matchId: string, index: number, blueWins: boolean, outOfPatch: boolean): DatasetMatch {
  return {
    metadata: { matchId },
    info: {
      queueId: 420,
      mapId: 11,
      gameDuration: GAME_DURATION_SEC,
      gameCreation: CREATION_BASE + index * 3_600_000,
      gameVersion: outOfPatch ? "16.24.1.1" : "16.23.1.1",
      gameEndedInEarlySurrender: false,
      participants: [
        ...ROLES.map((role, offset) => participant(offset + 1, 100, role, blueWins, offset === 3 ? 804 : 100 + offset)),
        ...ROLES.map((role, offset) => participant(offset + 6, 200, role, !blueWins, 200 + offset)),
      ],
      teams: [
        { teamId: 100, win: blueWins, earlySurrender: false },
        { teamId: 200, win: !blueWins, earlySurrender: false },
      ],
    },
  };
}

function participant(id: number, teamId: number, role: string, win: boolean, championId: number) {
  return {
    participantId: id,
    puuid: `puuid-${id}`,
    teamId,
    teamPosition: role,
    championId,
    win,
    gameEndedInEarlySurrender: false,
  };
}

function timelineFor(matchId: string, blueWins: boolean, choice: "A" | "B") {
  const firstPrice = choice === "A" ? 1800 : 2300;
  const events: RiotItemEvent[] = [
    event("ITEM_PURCHASED", 10_000, 10, 4),
    event("ITEM_PURCHASED", 20_000, 1, 4),
    event("ITEM_PURCHASED", 20_000, 2, 4),
    event("ITEM_DESTROYED", FORK_PURCHASE_MS, 1, 4),
    event("ITEM_DESTROYED", FORK_PURCHASE_MS, 2, 4),
    event("ITEM_PURCHASED", FORK_PURCHASE_MS, choice === "A" ? 20 : 21, 4),
  ];
  const timestamps = [
    ...Array.from({ length: LAST_MINUTE + 1 }, (_, minute) => minute * 60_000),
    LAST_MINUTE * 60_000 + 10_000,
  ];
  return {
    metadata: { matchId },
    info: {
      frameInterval: 60_000,
      frames: timestamps.map((timestamp): TimelineFrame => ({
        timestamp,
        events: events.filter((row) => row.timestamp > timestamp - 60_000 && row.timestamp <= timestamp),
        participantFrames: Object.fromEntries(
          Array.from({ length: 10 }, (_, offset) => {
            const id = offset + 1;
            const blue = id <= 5;
            const lead = blue === blueWins;
            if (id === 4) {
              const budget = 2600;
              const earned = timestamp === 0 ? 500 : 3200 + budget + (timestamp >= 180_000 ? 1000 : 0);
              const spent = timestamp === 0 ? 0 : 3200 + (timestamp >= FORK_PURCHASE_MS ? firstPrice : 0);
              return [String(id), {
                participantId: id,
                level: 10,
                xp: 6000,
                totalGold: earned,
                currentGold: earned - spent,
                minionsKilled: 80,
                jungleMinionsKilled: 0,
                position: { x: 1200, y: 1200 },
                championStats: { healthMax: 1600, armor: 60, magicResist: 40, attackDamage: 90, abilityPower: 10, abilityHaste: 10 },
              }];
            }
            return [String(id), {
              participantId: id,
              level: lead ? 9 : 7,
              xp: lead ? 5000 : 3000,
              totalGold: lead ? 4200 : 1600,
              currentGold: 300,
              minionsKilled: lead ? 70 : 40,
              jungleMinionsKilled: 0,
              position: { x: blue ? 800 : 14000, y: blue ? 800 : 14000 },
              championStats: {
                healthMax: lead ? 1600 : 1400,
                armor: 50,
                magicResist: 32,
                attackDamage: lead ? 90 : 70,
                abilityPower: 20,
                abilityHaste: 10,
              },
            }];
          }),
        ),
      })),
    },
  };
}

function event(type: string, timestamp: number, itemId: number, participantId: number): RiotItemEvent {
  return { type, timestamp, itemId, participantId };
}

function item(id: number, goldTotal: number, fromIds: number[] = []): StaticItemShape {
  return {
    id,
    name: `Synthetic ${id}`,
    goldTotal,
    fromIds,
    intoIds: [],
    tags: [],
    purchasable: true,
    maps: { "11": true },
  };
}

function rankSnapshot(puuid: string, tier: string, division: string, lp: number, capturedAt: string): RankSnapshot {
  return {
    puuid,
    queueType: "RANKED_SOLO_5x5",
    tier,
    division,
    lp,
    wins: 10,
    losses: 5,
    capturedAt,
  };
}

function lobbyRanks(archives: OfflineArchiveRecord[]): Map<string, RankSnapshot[]> {
  const snapshots = new Map<string, RankSnapshot[]>();
  const firstCreation = Math.min(...archives.map((archive) => Number(archive.match.info.gameCreation)));
  for (let id = 1; id <= 10; id += 1) {
    snapshots.set(`puuid-${id}`, [
      rankSnapshot(`puuid-${id}`, "GOLD", "II", 40 + id, new Date(firstCreation - 3_600_000).toISOString()),
    ]);
  }
  return snapshots;
}

function defaultOutDir(): string {
  return join(tmpdir(), "agent-scratch", "rift-delta", "analytics-smoke");
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((token) => token !== "--"),
    options: { out: { type: "string" } },
    strict: true,
  });
  runPipelineSmoke(values.out ? resolve(values.out) : defaultOutDir()).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
