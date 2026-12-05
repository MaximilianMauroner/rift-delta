import { randomUUID } from "node:crypto";
import { database, hasDatabase, transaction } from "./db/client.ts";
import {
  APEX_TIERS, changedRankSnapshots, normalizeRankPollPage, rankPruneCutoff,
  rankSnapshotsFromPages, type RankPollPage, type RankSnapshot,
} from "./ingestion/rank-snapshots.ts";
import { acquireRiotBudget, checkPostgresSize } from "./ingestion/riot-budget.ts";
import { runArchiveFirst } from "./storage/archive-workflow.ts";
import {
  archiveEnabled, buildRankPollArchive, compressRankPollArchive, DATASET_VERSION,
  EXTRACTOR_VERSION, putVerifiedRankPollArchive, rankPollArchiveObjectKey,
} from "./storage/archive.ts";
import {
  createPendingArchiveIntent, markArchiveFailed, markArchiveUploadAttempt, markArchiveVerified,
} from "./storage/manifest.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function limit(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Limits must be non-negative integers");
  return parsed;
}

const platform = (arg("--region") ?? "EUW1").toUpperCase();
const queueType = "RANKED_SOLO_5x5";
const regime = "apex_full_ladder";
const patch = process.env.LOL_PATCH ?? "26.18";
const apiKey = process.env.RIOT_API_KEY;
const pgCeiling = limit(arg("--max-pg-bytes") ?? process.env.RANK_POLL_MAX_PG_BYTES, 512 * 1024 * 1024);
const retentionMs = limit(arg("--retention-hours"), 24 * 7) * 3600_000;
const maxBucketBytes = limit(arg("--max-bucket-bytes"), 32 * 1024 * 1024);
if (!/^[A-Z0-9]+$/.test(platform)) throw new Error("Invalid platform region");
if (!hasDatabase() || !apiKey || !archiveEnabled()) {
  throw new Error("Rank polling requires DATABASE_URL, RIOT_API_KEY, and DPS archive configuration");
}

const budget = await acquireRiotBudget(
  limit(arg("--max-requests"), 15), limit(process.env.GLOBAL_REQUEST_RESERVE, 500),
);
const pollRunId = randomUUID();
let requestCount = 0;
let insertedSnapshots = 0;
let started = false;
const pages: RankPollPage[] = [];
try {
  await checkPostgresSize(pgCeiling, 8192);
  await database().query(
    `INSERT INTO lol_dps.rank_poll_runs (poll_run_id,platform_region,queue_type,regime,status)
     VALUES ($1,$2,$3,$4,'running')`, [pollRunId, platform, queueType, regime],
  );
  started = true;
  for (const tier of APEX_TIERS) {
    const path = { CHALLENGER: "challengerleagues", GRANDMASTER: "grandmasterleagues", MASTER: "masterleagues" }[tier];
    let received = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (requestCount >= budget.maxRequests) throw new Error("Rank poll Riot request ceiling reached");
      await checkPostgresSize(pgCeiling, 8192);
      requestCount = await budget.recordRequest("rank-poll", pollRunId);
      const response = await fetch(
        `https://${platform.toLowerCase()}.api.riotgames.com/lol/league/v4/${path}/by-queue/${queueType}`,
        { headers: { "X-Riot-Token": apiKey }, signal: AbortSignal.timeout(20_000) },
      );
      const body = await response.text();
      const receivedAt = Date.now();
      if (response.ok) {
        pages.push(normalizeRankPollPage(tier, JSON.parse(body), receivedAt));
        received = true;
        await database().query("UPDATE lol_dps.rank_poll_runs SET pages_fetched=$2 WHERE poll_run_id=$1", [pollRunId, pages.length]);
        break;
      }
      if (response.status !== 429 && response.status < 500) {
        throw new Error(`Riot rank poll failed with status ${response.status}`);
      }
      const retryAfter = Number(response.headers.get("retry-after") ?? 1);
      await new Promise((resolve) => setTimeout(resolve, Number.isFinite(retryAfter) ? Math.max(1000, retryAfter * 1000) : 1000));
    }
    if (!received) throw new Error("Rank poll retry budget exhausted");
    await new Promise((resolve) => setTimeout(resolve, 110));
  }
  const archive = compressRankPollArchive(buildRankPollArchive({ pollRunId, platformRegion: platform, queueType, regime, pages }));
  if (archive.compressedBytes > maxBucketBytes) throw new Error("Rank poll archive exceeds bucket byte ceiling");
  await checkPostgresSize(pgCeiling, archive.uncompressedBytes + 65536);
  await runArchiveFirst({
    createPendingIntent: () => createPendingArchiveIntent({
      objectKind: "rank-poll-source", sourceIdentity: `rank-poll:${pollRunId}`, patch, platformRegion: platform,
      objectKey: rankPollArchiveObjectKey(platform, archive.sha256), sha256: archive.sha256,
      compressedBytes: archive.compressedBytes, uncompressedBytes: archive.uncompressedBytes,
      sourceSchemaVersion: archive.source.schemaVersion, extractorVersion: EXTRACTOR_VERSION, datasetVersion: DATASET_VERSION,
    }),
    markUploadAttempt: (intent) => markArchiveUploadAttempt(intent.archive_object_id),
    uploadAndVerify: () => putVerifiedRankPollArchive(archive),
    markUploadFailed: (intent, error) => markArchiveFailed(intent.archive_object_id, error),
    finalizeTransactionally: async (intent, object) => {
      const snapshots = rankSnapshotsFromPages(pages, queueType);
      await checkPostgresSize(pgCeiling, snapshots.length * 2048 + 65536);
      await transaction(async (client) => {
        for (const snapshot of snapshots) {
          await client.query(
            `INSERT INTO lol_dps.players (platform_region,puuid) VALUES ($1,$2)
             ON CONFLICT (platform_region,puuid) DO NOTHING`, [platform, snapshot.puuid],
          );
          const player = await client.query<{ player_id: number }>(
            `SELECT player_id FROM lol_dps.players WHERE platform_region=$1 AND puuid=$2 FOR UPDATE`,
            [platform, snapshot.puuid],
          );
          const playerId = player.rows[0]!.player_id;
          const previous = await client.query<RankSnapshot>(
            `SELECT tier,division,lp,wins,losses,
                    to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "capturedAt",
                    $2::text AS puuid,queue_type AS "queueType"
               FROM lol_dps.player_rank_snapshots WHERE player_id=$1 AND queue_type=$3
              ORDER BY captured_at DESC LIMIT 1`, [playerId, snapshot.puuid, queueType],
          );
          if (!changedRankSnapshots(previous.rows, [snapshot]).length) continue;
          const inserted = await client.query(
            `INSERT INTO lol_dps.player_rank_snapshots (player_id,queue_type,tier,division,lp,wins,losses,captured_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
            [playerId, queueType, snapshot.tier, snapshot.division, snapshot.lp, snapshot.wins, snapshot.losses, snapshot.capturedAt],
          );
          insertedSnapshots += inserted.rowCount ?? 0;
        }
        const watermarks = await client.query<{ watermark: string | null }>(
          `SELECT cursor->>'patchStartUnix' AS watermark FROM lol_dps.ingestion_runs`,
        );
        const cutoff = watermarks.rows.some((row) => row.watermark === null)
          ? null : rankPruneCutoff(watermarks.rows.map((row) => Number(row.watermark) * 1000), retentionMs);
        if (cutoff) {
          await client.query(
            `DELETE FROM lol_dps.player_rank_snapshots old WHERE old.captured_at < $1
               AND EXISTS (SELECT 1 FROM lol_dps.player_rank_snapshots newer
                 WHERE newer.player_id=old.player_id AND newer.queue_type=old.queue_type
                   AND newer.captured_at > old.captured_at AND newer.captured_at < $1)`, [cutoff],
          );
        }
        await markArchiveVerified(client, intent.archive_object_id, {
          objectKey: object.key, sha256: object.sha256, compressedBytes: object.compressedBytes, uncompressedBytes: object.uncompressedBytes,
        });
        await client.query(
          `UPDATE lol_dps.rank_poll_runs SET status='complete',unique_puuids=$2,inserted_snapshots=$3,
                  archive_object_key=$4,finished_at=now() WHERE poll_run_id=$1`,
          [pollRunId, snapshots.length, insertedSnapshots, object.key],
        );
      });
    },
  });
  console.log(`Rank poll complete: pages=${pages.length}, requests=${requestCount}, inserted_snapshots=${insertedSnapshots}.`);
} catch (error) {
  if (started) await database().query(
    `UPDATE lol_dps.rank_poll_runs SET status='failed',error=$2,finished_at=now() WHERE poll_run_id=$1`,
    [pollRunId, String(error).slice(0, 1000)],
  );
  throw error;
} finally {
  try { await budget.release(); } finally { await database().end(); }
}
