import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  BUILD_EVIDENCE_SCHEMA_VERSION,
  YUNARA_CHAMPION_ID,
  publishBuildEvidenceBundle,
  verifyBuildEvidenceBundle,
  type BuildEvidenceBundle,
  type DecisionCheckpointInput,
  type EvaluateBuildOptions,
  type ForkSpec,
  type MinuteParityPointInput,
} from "./evaluate-builds.ts";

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

export interface PipelineSmokeReceipt {
  outPath: string;
  bundle: BuildEvidenceBundle;
  verified: boolean;
  status: string;
  methodBadge: string;
  artifactSha256: string;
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

export async function runPipelineSmoke(outDir = defaultOutDir()): Promise<PipelineSmokeReceipt> {
  const dataset = generateSyntheticBuildDataset();
  const bundle = publishBuildEvidenceBundle(dataset.forks, {
    ...SMOKE_EVALUATE_OPTIONS,
    checkpoints: dataset.checkpoints,
    minuteFrames: dataset.minuteFrames,
  });
  const verified = verifyBuildEvidenceBundle(bundle);
  if (!verified) throw new Error("Smoke bundle failed SHA-256 or schema verification");
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, "build-evidence-bundle.json");
  await writeFile(outPath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  await writeFile(join(outDir, "checkpoints.ndjson"), `${dataset.checkpoints.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
  await writeFile(join(outDir, "frames.ndjson"), `${dataset.minuteFrames.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
  await writeFile(join(outDir, "forks.json"), `${JSON.stringify(dataset.forks, null, 2)}\n`, "utf8");
  const first = bundle.artifacts[0];
  const receipt: PipelineSmokeReceipt = {
    outPath,
    bundle,
    verified,
    status: first?.status ?? "insufficient-evidence",
    methodBadge: first?.methodBadge ?? "observed-association",
    artifactSha256: bundle.artifactSha256,
  };
  console.log(formatReceipt(receipt));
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

function formatReceipt(receipt: PipelineSmokeReceipt): string {
  const artifact = receipt.bundle.artifacts[0];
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
    `out=${receipt.outPath}`,
    `verified=${receipt.verified}`,
    `status=${receipt.status}`,
    `methodBadge=${receipt.methodBadge}`,
    `artifactSha256=${receipt.artifactSha256}`,
    `nEligible=${artifact?.targetPopulation.nEligible ?? 0}`,
    `nEffTreated=${artifact?.targetPopulation.nEffTreated.toFixed(1) ?? "0"}`,
    `maxAbsWeightedSmd=${artifact?.targetPopulation.maxAbsWeightedSmd.toFixed(4) ?? "na"}`,
    gates,
  ].join("\n");
}

function defaultOutDir(): string {
  return join(tmpdir(), "rift-delta-build-evidence-smoke");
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
    args: process.argv.slice(2),
    options: { out: { type: "string" } },
    strict: true,
  });
  runPipelineSmoke(values.out ? resolve(values.out) : defaultOutDir()).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
