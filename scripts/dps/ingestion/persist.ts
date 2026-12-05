import { rankAsOf, timestampMs, type RankSnapshot } from "./rank-snapshots.ts";
import { classifyDpsMatch } from "./match-classification.ts";
import { transaction } from "../db/client.ts";
import { compactProjectionChecksum } from "./compact-projection.ts";
import { DATASET_VERSION, EXTRACTOR_VERSION, SOURCE_SCHEMA_VERSION } from "../storage/archive.ts";
import { markArchiveVerified } from "../storage/manifest.ts";
import type { CompactProjection } from "./compact-projection.ts";

type RecordValue = Record<string, any>;

export interface PersistArchiveObject {
  key: string;
  sha256: string;
  compressedBytes: number;
  uncompressedBytes: number;
}

export interface PersistMatchInput {
  matchId: string;
  match: RecordValue;
  patch: string;
  platformRegion: string;
  routingRegion: string;
  gameVersion: string;
  tierByPuuid: Map<string, string>;
  archiveObjectId: string;
  archiveObject: PersistArchiveObject;
  projection: CompactProjection;
  samplingRegime?: "legacy_enriched" | "apex_full_ladder" | "legacy_mixed";
  discoverySeedRank?: number;
  discoveryInclusionCount?: number;
  preMatchRanks?: ReadonlyMap<string, RankSnapshot>;
}

function participantRole(participant: RecordValue): string | null {
  return participant.teamPosition || participant.individualPosition || null;
}

/**
 * Publish the verified manifest, accepted match metadata, participants, and compact hot rows in
 * one transaction. It never writes the old all-frame tables or a full source JSON value.
 */
export async function persistArchivedMatch(input: PersistMatchInput): Promise<void> {
  const info = input.match.info as RecordValue;
  if (classifyDpsMatch(info) !== "eligible") throw new Error("Match is not an eligible ranked solo Summoner's Rift game");
  const participants = info.participants as RecordValue[];
  const gameCreation = timestampMs(info.gameCreation);
  const projectionChecksum = compactProjectionChecksum(input.projection);
  await transaction(async (client) => {
    const existing = await client.query<{ archive_status: string }>(
      `SELECT archive_status FROM lol_dps.matches WHERE match_id=$1 FOR UPDATE`,
      [input.matchId],
    );
    if (existing.rows[0]?.archive_status === "legacy") {
      throw new Error("Refusing to replace a legacy match source row");
    }

    const preMatchRanks = new Map<string, RankSnapshot>();
    const puuids = participants.map((participant) => participant.puuid).filter((value): value is string => typeof value === "string");
    const retainedRows = (await client.query<RankSnapshot>(
      `SELECT puuid, 'RANKED_SOLO_5x5' AS "queueType",
              pre_match_tier AS tier, pre_match_division AS division, pre_match_lp AS lp,
              pre_match_wins AS wins, pre_match_losses AS losses,
              to_char(pre_match_captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "capturedAt"
         FROM lol_dps.participants
        WHERE match_id=$1 AND puuid IS NOT NULL AND pre_match_captured_at IS NOT NULL`,
      [input.matchId],
    )).rows;
    const incomingRows = input.preMatchRanks ? [...input.preMatchRanks.values()] : (await client.query<RankSnapshot>(
      `SELECT DISTINCT ON (p.puuid) p.puuid,s.queue_type AS "queueType",s.tier,s.division,s.lp,s.wins,s.losses,
              to_char(s.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "capturedAt"
         FROM lol_dps.players p JOIN lol_dps.player_rank_snapshots s ON s.player_id=p.player_id
        WHERE p.platform_region=$1 AND p.puuid=ANY($2::text[]) AND s.queue_type='RANKED_SOLO_5x5'
          AND s.captured_at < to_timestamp($3/1000.0)
        ORDER BY p.puuid,s.captured_at DESC`, [input.platformRegion, puuids, gameCreation],
    )).rows;
    const rows = [...incomingRows, ...retainedRows];
    for (const puuid of puuids) {
      const rank = rankAsOf(rows.filter((row) => row.puuid === puuid && row.queueType === "RANKED_SOLO_5x5"), gameCreation);
      if (rank) preMatchRanks.set(puuid, rank);
    }
    const staleness = [...preMatchRanks.values()].map((rank) => Math.ceil((gameCreation - timestampMs(rank.capturedAt)) / 1000));
    const earlySurrender = participants.some((participant) => participant.gameEndedInEarlySurrender === true);
    const surrender = participants.some((participant) => participant.gameEndedInSurrender === true);

    await markArchiveVerified(client, input.archiveObjectId, {
      objectKey: input.archiveObject.key,
      sha256: input.archiveObject.sha256,
      compressedBytes: input.archiveObject.compressedBytes,
      uncompressedBytes: input.archiveObject.uncompressedBytes,
    });

    const pointer = {
      archiveObjectKey: input.archiveObject.key,
      archiveSha256: input.archiveObject.sha256,
      archiveCompressedBytes: input.archiveObject.compressedBytes,
      archiveUncompressedBytes: input.archiveObject.uncompressedBytes,
    };
    await client.query(
      `INSERT INTO lol_dps.matches
        (match_id,patch,game_version,platform_region,routing_region,queue_id,game_start,duration_seconds,raw,
         raw_storage_kind,hot_projection_checksum,archive_status,source_schema_version,extractor_version,dataset_version,
         game_version_major_minor,sampling_regime,early_surrender,surrender,lobby_rank_coverage,
         lobby_rank_max_staleness_sec,discovery_seed_rank,discovery_inclusion_count)
       VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7/1000.0),$8,$9,'archive-pointer',$10,'verified',$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       ON CONFLICT (match_id) DO UPDATE SET
         patch=EXCLUDED.patch,game_version=EXCLUDED.game_version,platform_region=EXCLUDED.platform_region,
         routing_region=EXCLUDED.routing_region,queue_id=EXCLUDED.queue_id,game_start=EXCLUDED.game_start,
         duration_seconds=EXCLUDED.duration_seconds,raw=EXCLUDED.raw,raw_storage_kind='archive-pointer',
         hot_projection_checksum=EXCLUDED.hot_projection_checksum,archive_status='verified',source_schema_version=EXCLUDED.source_schema_version,
         extractor_version=EXCLUDED.extractor_version,dataset_version=EXCLUDED.dataset_version,
         game_version_major_minor=EXCLUDED.game_version_major_minor,
         sampling_regime=COALESCE(lol_dps.matches.sampling_regime,EXCLUDED.sampling_regime),
         early_surrender=EXCLUDED.early_surrender,surrender=EXCLUDED.surrender,
         lobby_rank_coverage=COALESCE(EXCLUDED.lobby_rank_coverage,lol_dps.matches.lobby_rank_coverage),
         lobby_rank_max_staleness_sec=COALESCE(EXCLUDED.lobby_rank_max_staleness_sec,lol_dps.matches.lobby_rank_max_staleness_sec),
         discovery_seed_rank=COALESCE(lol_dps.matches.discovery_seed_rank,EXCLUDED.discovery_seed_rank),
         discovery_inclusion_count=COALESCE(lol_dps.matches.discovery_inclusion_count,EXCLUDED.discovery_inclusion_count)`,
      [
        input.matchId,
        input.patch,
        input.gameVersion,
        input.platformRegion,
        input.routingRegion,
        info.queueId,
        info.gameStartTimestamp ?? null,
        Number(info.gameDuration ?? 0),
        pointer,
        projectionChecksum,
        SOURCE_SCHEMA_VERSION,
        EXTRACTOR_VERSION,
        DATASET_VERSION,
        input.gameVersion.split(".").slice(0, 2).join("."),
        input.samplingRegime ?? "legacy_mixed",
        earlySurrender,
        surrender,
        preMatchRanks.size === 0 ? null : preMatchRanks.size,
        staleness.length ? Math.max(...staleness) : null,
        input.discoverySeedRank ?? null,
        input.discoveryInclusionCount ?? null,
      ],
    );

    for (const participant of participants) {
      const participantId = Number(participant.participantId);
      const rank = preMatchRanks.get(participant.puuid);
      await client.query(
        `INSERT INTO lol_dps.participants
          (match_id,participant_id,puuid,champion_id,champion_name,team_id,role,lane,tier,
           pre_match_tier,pre_match_division,pre_match_lp,pre_match_wins,pre_match_losses,pre_match_captured_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (match_id,participant_id) DO UPDATE SET
           puuid=EXCLUDED.puuid,champion_id=EXCLUDED.champion_id,champion_name=EXCLUDED.champion_name,
           team_id=EXCLUDED.team_id,role=EXCLUDED.role,lane=EXCLUDED.lane,
           tier=COALESCE(EXCLUDED.tier,lol_dps.participants.tier),
           pre_match_tier=COALESCE(EXCLUDED.pre_match_tier,lol_dps.participants.pre_match_tier),
           pre_match_division=COALESCE(EXCLUDED.pre_match_division,lol_dps.participants.pre_match_division),
           pre_match_lp=COALESCE(EXCLUDED.pre_match_lp,lol_dps.participants.pre_match_lp),
           pre_match_wins=COALESCE(EXCLUDED.pre_match_wins,lol_dps.participants.pre_match_wins),
           pre_match_losses=COALESCE(EXCLUDED.pre_match_losses,lol_dps.participants.pre_match_losses),
           pre_match_captured_at=COALESCE(EXCLUDED.pre_match_captured_at,lol_dps.participants.pre_match_captured_at)`,
        [
          input.matchId,
          participantId,
          participant.puuid ?? null,
          Number(participant.championId),
          String(participant.championName ?? ""),
          Number(participant.teamId),
          participantRole(participant),
          participant.lane || null,
          input.tierByPuuid.get(participant.puuid) ?? null,
          rank?.tier ?? null,
          rank?.division ?? null,
          rank?.lp ?? null,
          rank?.wins ?? null,
          rank?.losses ?? null,
          rank?.capturedAt ?? null,
        ],
      );
    }

    const observationIds = new Map<string, string>();
    for (const observation of input.projection.levelObservations) {
      const result = await client.query<{ level_observation_id: string }>(
        `INSERT INTO lol_dps.level_observations
          (match_id,participant_id,level,timestamp_ms,minute,total_gold,current_gold,health_max,armor,
           magic_resist,attack_damage,attack_speed,ability_power,bonus_health_estimate,bonus_health_status,item_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (match_id,participant_id,level) DO UPDATE SET
           timestamp_ms=EXCLUDED.timestamp_ms,minute=EXCLUDED.minute,total_gold=EXCLUDED.total_gold,
           current_gold=EXCLUDED.current_gold,health_max=EXCLUDED.health_max,armor=EXCLUDED.armor,
           magic_resist=EXCLUDED.magic_resist,attack_damage=EXCLUDED.attack_damage,
           attack_speed=EXCLUDED.attack_speed,ability_power=EXCLUDED.ability_power,
           bonus_health_estimate=EXCLUDED.bonus_health_estimate,bonus_health_status=EXCLUDED.bonus_health_status,
           item_ids=EXCLUDED.item_ids
         RETURNING level_observation_id`,
        [
          input.matchId,
          observation.participantId,
          observation.level,
          observation.timestampMs,
          observation.minute,
          observation.totalGold,
          observation.currentGold,
          observation.healthMax,
          observation.armor,
          observation.magicResist,
          observation.attackDamage,
          observation.attackSpeed,
          observation.abilityPower,
          observation.bonusHealthEstimate,
          observation.bonusHealthStatus,
          observation.itemIds,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Level observation upsert returned no identity");
      observationIds.set(
        `${observation.participantId}:${observation.level}`,
        row.level_observation_id,
      );
    }

    for (const target of input.projection.levelTargets) {
      const observationId = observationIds.get(
        `${target.observationParticipantId}:${target.observationLevel}`,
      );
      if (!observationId) continue;
      await client.query(
        `INSERT INTO lol_dps.level_targets
          (level_observation_id,target_participant_id,target_level,health_max,armor,magic_resist,
           attack_damage,attack_speed,ability_power,bonus_health_estimate,bonus_health_status,minute,item_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (level_observation_id,target_participant_id) DO UPDATE SET
           target_level=EXCLUDED.target_level,health_max=EXCLUDED.health_max,armor=EXCLUDED.armor,
           magic_resist=EXCLUDED.magic_resist,attack_damage=EXCLUDED.attack_damage,
           attack_speed=EXCLUDED.attack_speed,ability_power=EXCLUDED.ability_power,
           bonus_health_estimate=EXCLUDED.bonus_health_estimate,
           bonus_health_status=EXCLUDED.bonus_health_status,minute=EXCLUDED.minute,item_ids=EXCLUDED.item_ids`,
        [
          observationId,
          target.targetParticipantId,
          target.level,
          target.healthMax,
          target.armor,
          target.magicResist,
          target.attackDamage,
          target.attackSpeed,
          target.abilityPower,
          target.bonusHealthEstimate,
          target.bonusHealthStatus,
          target.minute,
          target.itemIds,
        ],
      );
    }

    for (const sample of input.projection.scenarioSamples) {
      await client.query(
        `INSERT INTO lol_dps.hot_scenario_samples
          (patch,platform_region,phase,fallback_level,anchor_match_id,anchor_participant_id,
           anchor_timestamp_ms,anchor_event_timestamp_ms,anchor_frame_distance_ms,anchor_level,anchor_item_ids,
           target_participant_id,target_timestamp_ms,target_level,target_health_max,target_armor,target_magic_resist,
           target_attack_damage,target_attack_speed,target_ability_power,target_bonus_health_estimate,
           target_bonus_health_status,target_minute,target_item_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$7,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
         ON CONFLICT (phase,anchor_match_id,anchor_participant_id,anchor_timestamp_ms,target_participant_id)
         DO UPDATE SET
           fallback_level=EXCLUDED.fallback_level,anchor_event_timestamp_ms=EXCLUDED.anchor_event_timestamp_ms,
           anchor_frame_distance_ms=EXCLUDED.anchor_frame_distance_ms,anchor_level=EXCLUDED.anchor_level,
           anchor_item_ids=EXCLUDED.anchor_item_ids,target_timestamp_ms=EXCLUDED.target_timestamp_ms,
           target_level=EXCLUDED.target_level,target_health_max=EXCLUDED.target_health_max,
           target_armor=EXCLUDED.target_armor,target_magic_resist=EXCLUDED.target_magic_resist,
           target_attack_damage=EXCLUDED.target_attack_damage,target_attack_speed=EXCLUDED.target_attack_speed,
           target_ability_power=EXCLUDED.target_ability_power,
           target_bonus_health_estimate=EXCLUDED.target_bonus_health_estimate,
           target_bonus_health_status=EXCLUDED.target_bonus_health_status,target_minute=EXCLUDED.target_minute,
           target_item_ids=EXCLUDED.target_item_ids`,
        [
          input.patch,
          input.platformRegion,
          sample.phase,
          sample.fallbackLevel,
          input.matchId,
          sample.anchorParticipantId,
          sample.anchorTimestampMs,
          sample.anchorEventTimestampMs,
          sample.anchorFrameDistanceMs,
          sample.anchorLevel,
          sample.anchorItemIds,
          sample.targetParticipantId,
          sample.target.level,
          sample.target.healthMax,
          sample.target.armor,
          sample.target.magicResist,
          sample.target.attackDamage,
          sample.target.attackSpeed,
          sample.target.abilityPower,
          sample.target.bonusHealthEstimate,
          sample.target.bonusHealthStatus,
          sample.target.minute,
          sample.target.itemIds,
        ],
      );
    }
  });
}
