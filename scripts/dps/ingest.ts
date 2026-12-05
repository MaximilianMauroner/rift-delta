import { randomUUID } from "node:crypto";
import { APEX_TIERS } from "./ingestion/rank-snapshots.ts";
import { classifyDpsMatch } from "./ingestion/match-classification.ts";
import { discoverMatches, rotateSeeds, samplingRegimeForMatch, type SeedCandidates } from "./ingestion/seed-sampling.ts";
import { acquireRiotBudget, checkPostgresSize } from "./ingestion/riot-budget.ts";
import { database, hasDatabase } from "./db/client.ts";
import {
  buildCompactProjection,
  estimateCompactProjectionBytes,
} from "./ingestion/compact-projection.ts";
import type { StaticItemShape } from "../../src/domains/dps/observed-items.ts";
import type { RiotTimeline } from "../../src/domains/dps/observation-types.ts";
import { persistArchivedMatch } from "./ingestion/persist.ts";
import { nextBatchBoundary, type IngestionCeilings } from "./ingestion/limits.ts";
import { runArchiveFirst } from "./storage/archive-workflow.ts";
import {
  archiveEnabled,
  archiveObjectKey,
  buildMatchArchive,
  compressArchive,
  DATASET_VERSION,
  EXTRACTOR_VERSION,
  putVerifiedArchive,
  SOURCE_SCHEMA_VERSION,
} from "./storage/archive.ts";
import {
  createPendingArchiveIntent,
  markArchiveFailed,
  markArchiveUploadAttempt,
  type ArchiveManifestRow,
} from "./storage/manifest.ts";

type AnyRecord = Record<string, any>;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function ceiling(value: string | undefined, fallback: number, label: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed < 0)
    throw new Error(`${label} must be a non-negative number`);
  return Math.floor(parsed);
}

const patch = process.env.LOL_PATCH ?? "26.18";
const apiKey = process.env.RIOT_API_KEY;
const platform = arg("--region") ?? "EUW1";
const routing = arg("--routing") ?? "EUROPE";
const tiers = (arg("--tiers") ?? "CHALLENGER,GRANDMASTER,MASTER").split(",");
const allowLegacyEnriched = process.argv.includes("--allow-legacy-enriched");
if (tiers.some((tier) => !APEX_TIERS.some((apex) => apex === tier) &&
    !(allowLegacyEnriched && tier === "ENRICHED_YUNARA"))) {
  throw new Error("Only Apex tiers are supported; ENRICHED_YUNARA requires --allow-legacy-enriched");
}
const samplingRegime = allowLegacyEnriched ? "legacy_enriched" : "apex_full_ladder";
const seedRotation = arg("--seed") ?? `${patch}:${platform}:${new Date().toISOString().slice(0, 10)}`;
const perSeedCap = Math.min(100, ceiling(arg("--per-seed-cap"), 20, "per-seed cap"));
const maxPlayers = ceiling(arg("--players") ?? process.env.INGEST_MAX_PLAYERS, 100, "players");
const requestedMatches = ceiling(
  arg("--matches") ?? process.env.INGEST_MAX_MATCHES,
  200,
  "matches",
);
const maxMatches = Math.min(1000, requestedMatches);
const maxAcceptedMatches = Math.min(
  maxMatches,
  ceiling(
    arg("--max-accepted") ?? process.env.INGEST_MAX_ACCEPTED_MATCHES,
    maxMatches,
    "accepted matches",
  ),
);
const candidateLimit = Math.min(
  4000,
  ceiling(arg("--candidates") ?? process.env.INGEST_CANDIDATES, maxMatches, "candidates"),
);
const candidateOffset = Math.max(
  0,
  ceiling(arg("--candidate-offset") ?? process.env.INGEST_CANDIDATE_OFFSET, 0, "candidate offset"),
);
const configuredMaxRequests = Math.min(
  5000,
  ceiling(arg("--max-requests") ?? process.env.INGEST_MAX_REQUESTS, 5000, "requests"),
);
const maxBucketBytes = ceiling(
  arg("--max-bucket-bytes") ?? process.env.INGEST_MAX_BUCKET_BYTES,
  256 * 1024 * 1024,
  "bucket bytes",
);
const maxProjectedPgBytes = ceiling(
  arg("--max-pg-hot-bytes") ?? process.env.INGEST_MAX_PROJECTED_PG_BYTES,
  64 * 1024 * 1024,
  "projected Postgres bytes",
);
const maxPgBytes = ceiling(
  arg("--max-pg-bytes") ?? process.env.INGEST_MAX_PG_BYTES,
  512 * 1024 * 1024,
  "Postgres bytes",
);
const scenarioMinute = Number(process.env.SCENARIO_MINUTE ?? 25);
const scenarioMinuteTolerance = Number(process.env.SCENARIO_MINUTE_TOLERANCE ?? 2);
const gameVersionPrefix = process.env.DDRAGON_VERSION?.replace(/\.1$/, "") ?? "16.18";
const patchStartUnix = ceiling(process.env.PATCH_START_UNIX, 1788912000, "PATCH_START_UNIX");
const patchEndUnix = ceiling(
  process.env.PATCH_END_UNIX,
  Math.floor(Date.now() / 1000) + 3600,
  "PATCH_END_UNIX",
);
if (
  !Number.isSafeInteger(patchStartUnix) ||
  !Number.isSafeInteger(patchEndUnix) ||
  patchStartUnix > patchEndUnix
) {
  throw new Error("PATCH_START_UNIX and PATCH_END_UNIX must be finite safe integers with start <= end");
}
const untrackedRequestReserve = ceiling(process.env.GLOBAL_REQUEST_RESERVE, 500, "global request reserve");
const riotRequestTimeoutMs = ceiling(
  process.env.RIOT_REQUEST_TIMEOUT_MS,
  20_000,
  "Riot request timeout",
);
const batchCeilings: IngestionCeilings = {
  acceptedMatches: maxAcceptedMatches,
  requests: configuredMaxRequests,
  bucketBytes: maxBucketBytes,
  projectedPgBytes: maxProjectedPgBytes,
};

if (!hasDatabase())
  throw new Error(
    "DATABASE_URL is required for ingestion. Run db:migrate after binding the intended Railway Postgres service.",
  );
if (!apiKey)
  throw new Error(
    "RIOT_API_KEY is not configured. Copy .env.example, add the key locally, then rerun ingestion.",
  );
if (process.env.ARCHIVE_REQUIRED === "false")
  throw new Error("ARCHIVE_REQUIRED=false is unsupported: archive-first ingestion is mandatory.");
if (!archiveEnabled())
  throw new Error(
    "DPS archive variables are required for ingestion. Configure DPS_ARCHIVE_BUCKET, DPS_ARCHIVE_ENDPOINT, DPS_ARCHIVE_REGION, DPS_ARCHIVE_ACCESS_KEY_ID, and DPS_ARCHIVE_SECRET_ACCESS_KEY.",
  );

const platformHost = `${platform.toLowerCase()}.api.riotgames.com`;
const routingHost = `${routing.toLowerCase()}.api.riotgames.com`;
const headers = { "X-Riot-Token": apiKey };
let lastRequestAt = 0;
let requestCount = 0;
let maxRequests = configuredMaxRequests;

async function riotJson<T>(url: string): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (requestCount >= maxRequests)
      throw new Error(`Riot request ceiling reached (${maxRequests}).`);
    requestCount = await budget.recordRequest("ingestion", runId);
    const wait = Math.max(0, 110 - (Date.now() - lastRequestAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), riotRequestTimeoutMs);
    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      if (response.ok) return (await response.json()) as T;
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get("retry-after") ?? 1);
        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(retryAfter * 1000, 500 * 2 ** attempt)),
        );
        continue;
      }
      throw new Error(`Riot API request failed with status ${response.status}.`);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith("Riot API request failed") ||
          error.message.startsWith("Riot request ceiling"))
      )
        throw error;
      if (attempt === 4) throw new Error("Riot API request timed out or failed.", { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error("Riot API retry budget exhausted.");
}

const itemRows = await database().query<AnyRecord>(
  `SELECT item_id, name, tags, gold_total, purchasable, from_ids, into_ids, maps
     FROM lol_dps.items WHERE patch = $1`,
  [patch],
);
const staticItems = new Map<number, StaticItemShape>(
  itemRows.rows.map((row) => [
    Number(row.item_id),
    {
      id: Number(row.item_id),
      name: row.name,
      tags: row.tags ?? [],
      goldTotal: Number(row.gold_total),
      purchasable: row.purchasable,
      fromIds: (row.from_ids ?? []).map(Number),
      intoIds: (row.into_ids ?? []).map(Number),
      maps: row.maps ?? {},
    },
  ]),
);
const championRows = await database().query<AnyRecord>(
  `SELECT champion_id, stats FROM lol_dps.champions WHERE patch = $1`,
  [patch],
);
const championStats = new Map<number, AnyRecord>(
  championRows.rows.map((row) => [Number(row.champion_id), row.stats]),
);
const budget = await acquireRiotBudget(configuredMaxRequests, untrackedRequestReserve);
maxRequests = budget.maxRequests;
batchCeilings.requests = maxRequests;
const runId = randomUUID();
try {
  await database().query(
    `INSERT INTO lol_dps.ingestion_runs (run_id,patch,platform_region,routing_region,tiers,status,cursor)
     VALUES ($1,$2,$3,$4,$5,'running',$6)`,
    [runId, patch, platform, routing, tiers, { requestCount, patchStartUnix, patchEndUnix, samplingRegime, seedRotation, perSeedCap }],
  );
  const enrichedSeeds: Array<{ puuid: string; tier: string }> = [];
  if (allowLegacyEnriched) {
    const enrichedRows = await database().query<{ puuid: string }>(
      `SELECT DISTINCT p.puuid FROM lol_dps.participants p
         JOIN lol_dps.matches m ON m.match_id=p.match_id
        WHERE p.puuid IS NOT NULL AND p.champion_id=804 AND m.patch=$1 ORDER BY p.puuid LIMIT $2`,
      [patch, Math.min(50, maxPlayers)],
    );
    enrichedSeeds.push(...enrichedRows.rows.map((row) => ({ puuid: row.puuid, tier: "ENRICHED_YUNARA" })));
  }
  const ladderEntries: Array<{ puuid?: string; summonerId?: string; tier: string }> = [];
  for (const tier of tiers.filter((tier) => tier !== "ENRICHED_YUNARA")) {
    const path = tier === "CHALLENGER" ? "challengerleagues" : tier === "GRANDMASTER" ? "grandmasterleagues" : "masterleagues";
    const league = await riotJson<AnyRecord>(
      `https://${platformHost}/lol/league/v4/${path}/by-queue/RANKED_SOLO_5x5`,
    );
    for (const entry of league.entries ?? []) ladderEntries.push({ ...entry, tier });
  }
  const regularSeeds: Array<{ puuid: string; tier: string }> = [];
  const orderedEntries = ladderEntries.sort((a, b) => {
    const left = a.puuid ?? a.summonerId ?? "";
    const right = b.puuid ?? b.summonerId ?? "";
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const entry of rotateSeeds(orderedEntries, seedRotation).slice(0, maxPlayers)) {
    let puuid = entry.puuid;
    if (!puuid && entry.summonerId) {
      const summoner = await riotJson<AnyRecord>(
        `https://${platformHost}/lol/summoner/v4/summoners/${encodeURIComponent(entry.summonerId)}`,
      );
      puuid = summoner.puuid;
    }
    if (puuid) regularSeeds.push({ puuid, tier: entry.tier });
  }
  const seeds = [...new Map([...enrichedSeeds, ...regularSeeds].map((seed) => [seed.puuid, seed])).values()];
  const seedKinds = new Map<string, { enriched: boolean; apex: boolean }>();
  for (const seed of enrichedSeeds) {
    const kinds = seedKinds.get(seed.puuid) ?? { enriched: false, apex: false };
    kinds.enriched = true;
    seedKinds.set(seed.puuid, kinds);
  }
  for (const seed of regularSeeds) {
    const kinds = seedKinds.get(seed.puuid) ?? { enriched: false, apex: false };
    kinds.apex = true;
    seedKinds.set(seed.puuid, kinds);
  }
  const knownMatchRows = await database().query<{ match_id: string }>(
    `SELECT match_id FROM lol_dps.matches`,
  );
  const knownMatchIds = new Set(knownMatchRows.rows.map((row) => row.match_id));
  const seedCandidates: SeedCandidates[] = [];
  const enrichedMatchIds = new Set<string>();
  const apexMatchIds = new Set<string>();
  let emptySeeds = 0;
  for (const [index, seed] of seeds.entries()) {
    const ids = await riotJson<string[]>(
      `https://${routingHost}/lol/match/v5/matches/by-puuid/${encodeURIComponent(seed.puuid)}/ids?queue=420&startTime=${patchStartUnix}&endTime=${patchEndUnix}&start=0&count=${Math.max(1, perSeedCap)}`,
    );
    if (ids.length === 0) emptySeeds += 1;
    seedCandidates.push({ seedRank: index + 1, matchIds: ids });
    const cappedIds = [...new Set(ids)].slice(0, perSeedCap);
    const kinds = seedKinds.get(seed.puuid);
    if (kinds?.enriched) for (const id of cappedIds) enrichedMatchIds.add(id);
    if (kinds?.apex) for (const id of cappedIds) apexMatchIds.add(id);
  }
  const discovered = discoverMatches(seedCandidates, perSeedCap).filter((row) => !knownMatchIds.has(row.matchId));
  const provenanceByMatch = new Map(discovered.map((row) => [row.matchId, row]));
  const selected = discovered.slice(candidateOffset, candidateOffset + candidateLimit).map((row) => row.matchId);
  const tierByPuuid = new Map(seeds.map((seed) => [seed.puuid, seed.tier]));
  await database().query(
    `UPDATE lol_dps.ingestion_runs SET players_seen=$2,matches_seen=$3 WHERE run_id=$1`,
    [runId, seeds.length, selected.length],
  );
  let ingested = 0;
  let projectedBucketBytes = 0;
  let projectedPgBytes = 0;
  let stopReason: string | null = null;
  const skipped = { existing: 0, short: 0, malformed: 0, patch: 0, outsideWindow: 0 };
  for (const matchId of selected) {
    if (ingested >= maxAcceptedMatches) {
      stopReason = "accepted-match-ceiling";
      break;
    }
    const exists = await database().query(`SELECT 1 FROM lol_dps.matches WHERE match_id=$1`, [
      matchId,
    ]);
    if (exists.rowCount) {
      skipped.existing += 1;
      continue;
    }
    const match = await riotJson<AnyRecord>(
      `https://${routingHost}/lol/match/v5/matches/${matchId}`,
    );
    const info = match.info as AnyRecord;
    const classification = classifyDpsMatch(info);
    if (classification !== "eligible") {
      if (classification === "excluded-short") skipped.short += 1;
      else skipped.malformed += 1;
      continue;
    }
    const gameVersion = String(info.gameVersion ?? "");
    const gameStartUnix = Math.floor(Number(info.gameStartTimestamp ?? 0) / 1000);
    if (
      !Number.isFinite(gameStartUnix) ||
      gameStartUnix < patchStartUnix ||
      gameStartUnix > patchEndUnix
    ) {
      skipped.outsideWindow += 1;
      continue;
    }
    if (!gameVersion.startsWith(gameVersionPrefix)) {
      skipped.patch += 1;
      continue;
    }
    const timeline = await riotJson<RiotTimeline>(
      `https://${routingHost}/lol/match/v5/matches/${matchId}/timeline`,
    );
    const archive = compressArchive(buildMatchArchive(match, timeline));
    const projection = buildCompactProjection({
      participants: info.participants,
      timeline,
      championStats,
      staticItems,
      scenarioMinute,
      scenarioMinuteTolerance,
    });
    const estimatedPgBytes = estimateCompactProjectionBytes(projection);
    const boundary = nextBatchBoundary(
      {
        acceptedMatches: ingested,
        requests: requestCount,
        bucketBytes: projectedBucketBytes,
        projectedPgBytes,
      },
      {
        acceptedMatches: ingested + 1,
        requests: requestCount,
        bucketBytes: projectedBucketBytes + archive.compressedBytes,
        projectedPgBytes: projectedPgBytes + estimatedPgBytes,
      },
      batchCeilings,
    );
    if (boundary) {
      stopReason = boundary;
      break;
    }
    await checkPostgresSize(maxPgBytes, estimatedPgBytes);
    const archiveIntent = {
      objectKind: "match-source",
      sourceMatchId: matchId,
      sourceIdentity: `match:${matchId}`,
      patch,
      platformRegion: platform,
      objectKey: archiveObjectKey(patch, platform, archive.sha256),
      sha256: archive.sha256,
      compressedBytes: archive.compressedBytes,
      uncompressedBytes: archive.uncompressedBytes,
      sourceSchemaVersion: SOURCE_SCHEMA_VERSION,
      extractorVersion: EXTRACTOR_VERSION,
      datasetVersion: DATASET_VERSION,
    } as const;
    await runArchiveFirst<ArchiveManifestRow, Awaited<ReturnType<typeof putVerifiedArchive>>>({
      createPendingIntent: () => createPendingArchiveIntent(archiveIntent),
      markUploadAttempt: (pending) => markArchiveUploadAttempt(pending.archive_object_id),
      uploadAndVerify: () => putVerifiedArchive(archive, { patch, region: platform }),
      markUploadFailed: (pending, error) => markArchiveFailed(pending.archive_object_id, error),
      finalizeTransactionally: (pending, archiveObject) =>
        persistArchivedMatch({
          matchId,
          match,
          patch,
          platformRegion: platform,
          routingRegion: routing,
          gameVersion,
          tierByPuuid,
          samplingRegime: samplingRegimeForMatch(enrichedMatchIds.has(matchId), apexMatchIds.has(matchId)),
          discoverySeedRank: provenanceByMatch.get(matchId)?.discoverySeedRank,
          discoveryInclusionCount: provenanceByMatch.get(matchId)?.discoveryInclusionCount,
          archiveObjectId: pending.archive_object_id,
          archiveObject,
          projection,
        }),
    });
    ingested += 1;
    projectedBucketBytes += archive.compressedBytes;
    projectedPgBytes += estimatedPgBytes;
    await database().query(
      `UPDATE lol_dps.ingestion_runs SET matches_ingested=$2,cursor=$3 WHERE run_id=$1`,
      [
        runId,
        ingested,
        {
          requestCount,
          seedRotation,
          perSeedCap,
          samplingRegime,
          candidateOffset,
          patchStartUnix,
          patchEndUnix,
          projectedBucketBytes,
          projectedPgBytes,
        },
      ],
    );
    console.log(`Ingested ${ingested}/${selected.length} accepted match(es).`);
  }
  const status = stopReason ? "stopped" : "complete";
  await database().query(
    `UPDATE lol_dps.ingestion_runs SET status=$2,finished_at=now(),cursor=$3 WHERE run_id=$1`,
    [
      runId,
      status,
      {
        requestCount,
        seedRotation,
        perSeedCap,
        samplingRegime,
        candidateOffset,
        patchStartUnix,
        patchEndUnix,
        projectedBucketBytes,
        projectedPgBytes,
        stopReason,
      },
    ],
  );
  console.log(
    `Ingestion ${status}: ${ingested} new ${patch} match(es); bucket=${projectedBucketBytes} B, projected-pg=${projectedPgBytes} B, requests=${requestCount}.`,
  );
  console.log(
    `Discovery seeds=${seeds.length}, empty=${emptySeeds}, selected=${selected.length}; skipped existing=${skipped.existing}, short=${skipped.short}, malformed=${skipped.malformed}, outside-window=${skipped.outsideWindow}, other-patch=${skipped.patch}; stop=${stopReason ?? "none"}.`,
  );
} catch (error) {
  await database().query(
    `UPDATE lol_dps.ingestion_runs SET status='failed',error=$2,finished_at=now(),cursor=$3 WHERE run_id=$1`,
    [
      runId,
      String(error).slice(0, 1000),
      { requestCount, candidateOffset, patchStartUnix, patchEndUnix, seedRotation, perSeedCap, samplingRegime },
    ],
  );
  throw error;
} finally {
  try { await budget.release(); } finally { await database().end(); }
}
