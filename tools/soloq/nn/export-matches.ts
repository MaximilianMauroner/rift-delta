/**
 * Match records for the timeline Transformer (tools/soloq/nn/README.md).
 *
 * Reads the archives named by a match-ID allow-list and writes one JSON record per match, grouped
 * by UTC game day. Every frame row is a minute frame of the v5 game-state dataset
 * (extractMinuteStateFrames), so predictions join 1:1 on (matchId, minute). Values are raw and in
 * blue perspective: no normalisation, no side swap, no split. The export stops on any mismatch
 * with the v5 per-player block.
 *
 * pnpm exec tsx tools/soloq/nn/export-matches.ts --archives <dir with <matchId>.json.gz> \
 *   --ids <match-ID list> --items <items-<version>.json> --platform EUW1 --patch 16.23 \
 *   --out <dir> [--workers 8]
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createGzip, type Gzip } from 'node:zlib'
import { replayParticipantInventory } from '../../../scripts/dps/ingestion/inventory.ts'
import type { RiotItemEvent } from '../../../src/domains/dps/observation-types.ts'
import type { StaticItemShape } from '../../../src/domains/dps/observed-items.ts'
import { majorMinorPatch } from '../../analytics/dataset-schema.ts'
import { directoryArchiveSource, gameStateEligibility, type OfflineArchiveRecord } from '../../analytics/extract-dataset.ts'
import { buildLiveTimeline, PER_PLAYER_FIELDS, SOUL_NAMES, type LiveEvent } from '../../analytics/live-state.ts'
import {
  blueWon, classifyWardType, DEFAULT_WARD_WINDOW_MS, extractMinuteStateFrames, extractParticipantRunes,
  extractPerLaneStructures, extractRichDraft, extractWardTypeCounts, normalizeRole, ROLE_ORDER,
  type MatchV5, type MatchV5Participant, type ParticipantRunePage, type PerLaneStructures,
  type TimelineV5Event, type TimelineV5Frame, type WardTypeCounts,
} from '../../analytics/state-features.ts'
import { MINUTE_STATE_FEATURE_NAMES, vectorizeMinuteStateFrame } from '../../analytics/train-state-model.ts'

export const MATCH_RECORD_SCHEMA = 'rift-delta-nn-match-v2'
export const EXPORTER_VERSION = 'nn-match-exporter-v2'

/** No game-state input may be built from these until the named check has run. */
export const GAME_STATE_EMBARGOES = [
  { platform: 'EUW1', patch: '16.24', until: 'the pre-registered v5 check is recorded in docs/soloq/evaluation/registry.md' },
] as const

const BLUE_TEAM = 100
const RED_TEAM = 200
const MINUTE_MS = 60_000
/** state-features.ts keeps a frame within this distance of a whole minute. */
const MINUTE_TOLERANCE_MS = 5_000
/** Unified ward rolling window shared with tools/analytics/state-features.ts. */
export const WARD_WINDOW_MS = DEFAULT_WARD_WINDOW_MS
export const ITEM_SLOTS = 7
/**
 * World Atlas and its two upgrades. The quest swaps them without a purchase event, which the
 * replay reports for nearly every support (80 of 89 reports in a 40-match sample). The bag is
 * still right, so these reports do not mark an inventory as ambiguous.
 */
const SUPPORT_QUEST_ITEM_IDS: ReadonlySet<number> = new Set([3865, 3866, 3867])

/** One row per player and minute frame, in this order, followed by ITEM_SLOTS item IDs (0 = empty). */
export const PLAYER_FIELDS = [
  'x', 'y', 'level', 'xp', 'totalGold', 'currentGold', 'minionsKilled', 'jungleMinionsKilled',
  'damageDealt', 'damageTaken', 'timeEnemySpentControlled', 'health', 'healthMax', 'attackDamage',
  'abilityPower', 'armor', 'magicResist', 'abilityHaste', 'kills', 'deaths', 'assists', 'dead',
  'respawnMs', 'wardsPlaced', 'wardsKilled',
] as const
/** Additive rich per-player combat/damage-split/ward-type fields exposed in `richFrames`. */
export const RICH_PLAYER_FIELDS = [
  'physicalDamageToChamps', 'magicDamageToChamps', 'trueDamageToChamps',
  'attackSpeed', 'crit', 'armorPen', 'armorPenPercent', 'magicPen', 'magicPenPercent',
  'lifesteal', 'omnivamp', 'movementSpeed', 'power', 'powerMax',
  'controlWardsPlaced', 'controlWardsKilled', 'stealthWardsPlaced', 'stealthWardsKilled',
  'blueTrinketPlaced',
] as const
/** v5 minute-frame fields that exist once per team (`<name>Blue`, `<name>Red`). */
export const TEAM_FIELDS = [
  'platesTaken', 'outerTurrets', 'innerTurrets', 'inhibTurrets', 'nexusTurrets', 'inhibsDown',
  'dragonKills', 'soulPoints', 'voidgrubs', 'herald', 'baron', 'elder', 'dead', 'respawnSeconds',
  'baronBuffPlayers', 'baronBuffSeconds', 'elderBuffPlayers', 'elderBuffSeconds', 'heraldEye',
  'heraldSummoned', 'inhibRespawnSeconds', 'objectiveBounty',
] as const
/** +1 when blue holds the soul, -1 when red does. */
export const SOUL_FIELDS = SOUL_NAMES.map((name) => `soul${name}` as const)
export const EVENT_FIELDS = ['timestampMs', 'type', 'team', 'actor', 'target', 'assistMask', 'x', 'y', 'arg', 'arg2'] as const
export const EVENT_TYPES = {
  CHAMPION_KILL: 1, ELITE_MONSTER_KILL: 2, BUILDING_KILL: 3, TURRET_PLATE_DESTROYED: 4,
  DRAGON_SOUL_GIVEN: 5, ITEM_PURCHASED: 6, ITEM_SOLD: 7, ITEM_PURCHASE_UNDONE: 8,
} as const
export const MONSTER_CODES: Record<string, number> = {
  HORDE: 1, RIFTHERALD: 2, BARON_NASHOR: 3, AIR_DRAGON: 4, EARTH_DRAGON: 5, FIRE_DRAGON: 6,
  WATER_DRAGON: 7, HEXTECH_DRAGON: 8, CHEMTECH_DRAGON: 9, ELDER_DRAGON: 10, ATAKHAN: 11,
}
export const BUILDING_CODES: Record<string, number> = {
  OUTER_TURRET: 1, INNER_TURRET: 2, BASE_TURRET: 3, NEXUS_TURRET: 4, INHIBITOR_BUILDING: 5,
}
export const LANE_CODES: Record<string, number> = { TOP_LANE: 1, MID_LANE: 2, BOT_LANE: 3 }

type StaticItems = ReadonlyMap<number, StaticItemShape>

interface RawEvent extends TimelineV5Event {
  position?: { x?: number; y?: number }
  bounty?: number
  shutdownBounty?: number
  beforeId?: number
  afterId?: number
}

/** The only match-record fields the exporter reads besides the result: the rest is end-of-game state. */
interface DraftParticipant {
  participantId: number
  teamId?: number
  championId?: number
  teamPosition?: string
  individualPosition?: string
  lane?: string
  summoner1Id?: number
  summoner2Id?: number
  perks?: {
    statPerks?: { offense?: number; flex?: number; defense?: number }
    styles?: Array<{ style?: number; description?: string; selections?: Array<{ perk?: number }> }>
  }
}

export interface RichDraftRecord {
  bans: { blue: number[]; red: number[] }
  slots: Array<{
    participantId: number
    championId: number
    spells: [number, number]
    runes: ParticipantRunePage
  }>
}

export interface RichFinalSnapshot {
  timestampMs: number
  minuteFloat: number
  players: number[][]
  richPlayers: number[][]
  wardTypes: { blue: WardTypeCounts; red: WardTypeCounts }
  laneStructures: { blue: PerLaneStructures; red: PerLaneStructures }
  atakhan: [number, number]
}

export interface RichMatchFrames {
  playerFields: readonly string[]
  players: number[][][]
  wardTypes: Array<{ blue: WardTypeCounts; red: WardTypeCounts }>
  laneStructures: Array<{ blue: PerLaneStructures; red: PerLaneStructures }>
  atakhan: Array<[number, number]>
  finalSnapshot: RichFinalSnapshot | null
}

export interface MatchRecord {
  schema: typeof MATCH_RECORD_SCHEMA
  matchId: string
  platform: string
  patch: string
  gameCreation: number
  gameDurationS: number
  blueWin: 0 | 1
  /** Blue TOP..UTILITY, then red TOP..UTILITY; a player without a role fills the first empty slot (v5 rule). */
  slots: Array<{ participantId: number; championId: number; keystone: number; spells: [number, number]; hasRole: 0 | 1 }>
  /** 1 when the item replay of that slot met an event it could not resolve; its bags may be wrong after that. Support quest swaps do not count. */
  inventoryAmbiguous: number[]
  frames: {
    minute: number[]
    timestampMs: number[]
    /** [frame][slot][PLAYER_FIELDS..., ITEM_SLOTS item IDs] */
    players: number[][][]
    /** [frame][blue, red][TEAM_FIELDS] */
    team: number[][][]
    /** [frame][SOUL_FIELDS] */
    soul: number[][]
    /** [frame][MINUTE_STATE_FEATURE_NAMES]: the v5 model's input row */
    v5: number[][]
  }
  /** Rows of EVENT_FIELDS, sorted by time. Slots are 0-9, teams 0 (blue) and 1 (red), -1 = none. */
  events: number[][]
  /** Additive rich draft info: all 10 bans, both summoner spells, full 6 runes + 3 stat shards. */
  richDraft?: RichDraftRecord
  /** Additive rich per-frame combat/damage-split/ward-type/per-lane-structure state + final partial-minute snapshot. */
  richFrames?: RichMatchFrames
}

export class ExportError extends Error {}

const embargoOn = (platform: string, patch: string) =>
  GAME_STATE_EMBARGOES.find((row) => row.platform === platform && row.patch === majorMinorPatch(patch))

/** Refuses an export whose scope is under embargo. */
export function assertNotEmbargoed(platform: string, patch: string): void {
  const hold = embargoOn(platform, patch)
  if (hold) throw new ExportError(`${hold.platform} ${hold.patch} is embargoed until ${hold.until}`)
}

/** Completed items and upgraded boots get an event token; components and consumables do not. */
export function isTokenItem(item: StaticItemShape | undefined): boolean {
  if (!item) return false
  if (item.tags.includes('Boots')) return item.goldTotal >= 900
  return item.goldTotal >= 1000 && item.intoIds.length === 0 && !item.tags.includes('Consumable') && !item.tags.includes('Trinket')
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

function slotParticipants(participants: readonly DraftParticipant[]): Array<{ participant: DraftParticipant; hasRole: 0 | 1 }> {
  const out: Array<{ participant: DraftParticipant; hasRole: 0 | 1 }> = []
  for (const teamId of [BLUE_TEAM, RED_TEAM]) {
    const team = participants.filter((row) => row.teamId === teamId).sort((left, right) => left.participantId - right.participantId)
    const role = (row: DraftParticipant) => normalizeRole(row.teamPosition || row.individualPosition || row.lane)
    const byRole = ROLE_ORDER.map((name) => team.find((row) => role(row) === name))
    const spare = team.filter((row) => !byRole.includes(row))
    for (const picked of byRole) {
      const participant = picked ?? spare.shift()
      if (!participant) throw new ExportError(`team ${teamId} has fewer than five players`)
      out.push({ participant, hasRole: picked ? 1 : 0 })
    }
  }
  return out
}

function bagAt(replay: ReturnType<typeof replayParticipantInventory> | null, timestampMs: number, items: StaticItems): number[] {
  if (!replay) return []
  let bag: number[] = []
  for (const snapshot of replay.timeline) {
    if (snapshot.timestampMs > timestampMs) break
    bag = snapshot.inventory
  }
  return bag
    .filter((id) => {
      const item = items.get(id)
      return !item || !(item.tags.includes('Consumable') || item.tags.includes('Trinket'))
    })
    .sort((left, right) => (items.get(right)?.goldTotal ?? 0) - (items.get(left)?.goldTotal ?? 0) || left - right)
    .slice(0, ITEM_SLOTS)
}

/**
 * One record, or the reason the match is not exported. An embargoed match on the allow-list (the
 * v5 list holds eleven) is read as far as its patch and skipped. Throws ExportError when the scope
 * is embargoed or the record would not match v5.
 */
export function buildMatchRecord(
  archive: OfflineArchiveRecord,
  scope: { platform: string; patch: string },
  items: StaticItems,
): MatchRecord | { skipped: 'ineligible' | 'other_platform' | 'embargoed' | 'other_patch' | 'no_frames' } {
  assertNotEmbargoed(scope.platform, scope.patch)
  const info = archive.match.info as OfflineArchiveRecord['match']['info'] & { platformId?: unknown }
  const matchId = archive.match.metadata?.matchId ?? ''
  if (gameStateEligibility(info) !== 'eligible') return { skipped: 'ineligible' }
  if (info.platformId !== scope.platform || !matchId.startsWith(`${scope.platform}_`)) return { skipped: 'other_platform' }
  const patch = majorMinorPatch(typeof info.gameVersion === 'string' ? info.gameVersion : '')
  if (embargoOn(scope.platform, patch)) return { skipped: 'embargoed' }
  if (patch !== majorMinorPatch(scope.patch)) return { skipped: 'other_patch' }

  const match = archive.match as MatchV5
  const v5Frames = extractMinuteStateFrames(match, archive.timeline)
  if (v5Frames.length === 0) return { skipped: 'no_frames' }

  const slots = slotParticipants(info.participants as unknown as DraftParticipant[])
  const slotOf = new Map(slots.map((row, index) => [row.participant.participantId, index]))
  const teamOf = new Map<number, number>(slots.map((row) => [row.participant.participantId, row.participant.teamId ?? 0]))
  const slot = (participantId: number | undefined) => (participantId ? slotOf.get(participantId) ?? -1 : -1)
  const side = (teamId: number | undefined) => (teamId === BLUE_TEAM ? 0 : teamId === RED_TEAM ? 1 : -1)
  const opponent = (teamId: number | undefined) => (teamId === BLUE_TEAM ? 1 : teamId === RED_TEAM ? 0 : -1)

  const timelineFrames = [...archive.timeline.info.frames].sort((left, right) => left.timestamp - right.timestamp) as TimelineV5Frame[]
  const byMinute = new Map<number, TimelineV5Frame>()
  for (const frame of timelineFrames.slice(0, -1)) {
    const minute = Math.round(frame.timestamp / MINUTE_MS)
    if (minute < 2 || Math.abs(frame.timestamp - minute * MINUTE_MS) > MINUTE_TOLERANCE_MS) continue
    if (!byMinute.has(minute)) byMinute.set(minute, frame)
  }
  if (v5Frames.length !== byMinute.size || v5Frames.some((frame) => !byMinute.has(frame.minute))) {
    throw new ExportError(`${matchId}: minute frames differ from the v5 extractor`)
  }

  const events = timelineFrames.flatMap((frame) => (frame.events ?? []) as RawEvent[]).sort((left, right) => left.timestamp - right.timestamp)
  const live = buildLiveTimeline(events as LiveEvent[], teamOf)
  const replays = slots.map(({ participant }) => {
    const own = events.filter((event) => event.participantId === participant.participantId) as RiotItemEvent[]
    try {
      return replayParticipantInventory(own, items)
    } catch {
      return null
    }
  })

  const frames: MatchRecord['frames'] = { minute: [], timestampMs: [], players: [], team: [], soul: [], v5: [] }
  const richFrames: RichMatchFrames = {
    playerFields: RICH_PLAYER_FIELDS,
    players: [],
    wardTypes: [],
    laneStructures: [],
    atakhan: [],
    finalSnapshot: null,
  }
  const kda = slots.map(() => ({ kills: 0, deaths: 0, assists: 0 }))
  let cursor = 0

  const extractSlotRowsAt = (
    frame: TimelineV5Frame,
    at: number,
    v5Check: (typeof v5Frames)[number] | null,
  ): { players: number[][]; richPlayers: number[][] } => {
    for (; cursor < events.length && events[cursor]!.timestamp <= at; cursor += 1) {
      const event = events[cursor]!
      if (event.type !== 'CHAMPION_KILL') continue
      const killer = slot(event.killerId)
      const victim = slot(event.victimId)
      if (killer >= 0) kda[killer]!.kills += 1
      if (victim >= 0) kda[victim]!.deaths += 1
      for (const id of event.assistingParticipantIds ?? []) if (slot(id) >= 0) kda[slot(id)]!.assists += 1
    }
    const wards = slots.map(() => ({
      placed: 0, killed: 0,
      controlPlaced: 0, controlKilled: 0,
      stealthPlaced: 0, stealthKilled: 0,
      blueTrinketPlaced: 0,
    }))
    for (const event of events) {
      if (event.timestamp > at) break
      if (event.timestamp <= at - WARD_WINDOW_MS) continue
      const wardKind = classifyWardType(event.wardType)
      if (event.type === 'WARD_PLACED' && slot(event.creatorId) >= 0) {
        const target = wards[slot(event.creatorId)]!
        target.placed += 1
        if (wardKind === 'control') target.controlPlaced += 1
        else if (wardKind === 'stealth' || wardKind === 'yellow_trinket') target.stealthPlaced += 1
        else if (wardKind === 'blue_trinket') target.blueTrinketPlaced += 1
      }
      if (event.type === 'WARD_KILL' && slot(event.killerId) >= 0) {
        const target = wards[slot(event.killerId)]!
        target.killed += 1
        if (wardKind === 'control') target.controlKilled += 1
        else if (wardKind === 'stealth' || wardKind === 'yellow_trinket') target.stealthKilled += 1
      }
    }
    const players: number[][] = []
    const richPlayers: number[][] = []
    slots.forEach(({ participant }, index) => {
      const raw = (frame.participantFrames?.[String(participant.participantId)] ?? {}) as unknown as Record<string, unknown> & {
        position?: { x?: number; y?: number }
        damageStats?: {
          totalDamageDoneToChampions?: number
          physicalDamageDoneToChampions?: number
          magicDamageDoneToChampions?: number
          trueDamageDoneToChampions?: number
          totalDamageTaken?: number
        }
        championStats?: Record<string, number | undefined>
      }
      const stats = raw.championStats ?? {}
      const death = live.deaths.findLast((row) => row.participantId === participant.participantId && row.at <= at)
      const respawnMs = death && at < death.until ? Math.round(death.until - at) : 0
      const values: Record<(typeof PLAYER_FIELDS)[number], number> = {
        x: num(raw.position?.x), y: num(raw.position?.y), level: num(raw.level), xp: num(raw.xp),
        totalGold: num(raw.totalGold), currentGold: num(raw.currentGold),
        minionsKilled: num(raw.minionsKilled), jungleMinionsKilled: num(raw.jungleMinionsKilled),
        damageDealt: num(raw.damageStats?.totalDamageDoneToChampions), damageTaken: num(raw.damageStats?.totalDamageTaken),
        timeEnemySpentControlled: num(raw.timeEnemySpentControlled),
        health: num(stats.health), healthMax: num(stats.healthMax), attackDamage: num(stats.attackDamage),
        abilityPower: num(stats.abilityPower), armor: num(stats.armor), magicResist: num(stats.magicResist),
        abilityHaste: num(stats.abilityHaste ?? stats.cooldownReduction),
        kills: kda[index]!.kills, deaths: kda[index]!.deaths, assists: kda[index]!.assists,
        dead: respawnMs > 0 ? 1 : 0, respawnMs,
        wardsPlaced: wards[index]!.placed, wardsKilled: wards[index]!.killed,
      }
      if (v5Check) {
        PER_PLAYER_FIELDS.forEach((field, offset) => {
          const expected = v5Check.perPlayer[index * PER_PLAYER_FIELDS.length + offset]
          if (values[field] !== expected) {
            throw new ExportError(`${matchId} minute ${v5Check.minute} slot ${index}: ${field} is ${values[field]}, v5 has ${expected}`)
          }
        })
      }
      const bag = bagAt(replays[index] ?? null, at, items)
      players.push([...PLAYER_FIELDS.map((field) => values[field]), ...Array.from({ length: ITEM_SLOTS }, (_, position) => bag[position] ?? 0)])
      const richValues: Record<(typeof RICH_PLAYER_FIELDS)[number], number> = {
        physicalDamageToChamps: num(raw.damageStats?.physicalDamageDoneToChampions),
        magicDamageToChamps: num(raw.damageStats?.magicDamageDoneToChampions),
        trueDamageToChamps: num(raw.damageStats?.trueDamageDoneToChampions),
        attackSpeed: num(stats.attackSpeed),
        crit: num(stats.crit ?? stats.critChance),
        armorPen: num(stats.armorPen),
        armorPenPercent: num(stats.armorPenPercent) + num(stats.bonusArmorPenPercent),
        magicPen: num(stats.magicPen),
        magicPenPercent: num(stats.magicPenPercent) + num(stats.bonusMagicPenPercent),
        lifesteal: num(stats.lifesteal),
        omnivamp: num(stats.omnivamp),
        movementSpeed: num(stats.movementSpeed),
        power: num(stats.power),
        powerMax: num(stats.powerMax),
        controlWardsPlaced: wards[index]!.controlPlaced,
        controlWardsKilled: wards[index]!.controlKilled,
        stealthWardsPlaced: wards[index]!.stealthPlaced,
        stealthWardsKilled: wards[index]!.stealthKilled,
        blueTrinketPlaced: wards[index]!.blueTrinketPlaced,
      }
      richPlayers.push(RICH_PLAYER_FIELDS.map((field) => richValues[field]))
    })
    return { players, richPlayers }
  }

  const atakhanAt = (at: number): [number, number] => {
    let blue = 0
    let red = 0
    for (const event of events) {
      if (event.timestamp > at) break
      if (event.type !== 'ELITE_MONSTER_KILL') continue
      if (event.monsterType !== 'ATAKHAN' && event.monsterSubType !== 'ATAKHAN') continue
      const team = event.killerTeamId === BLUE_TEAM || event.killerTeamId === RED_TEAM
        ? event.killerTeamId
        : teamOf.get(event.killerId ?? 0)
      if (team === BLUE_TEAM) blue += 1
      else if (team === RED_TEAM) red += 1
    }
    return [blue, red]
  }

  for (const v5 of v5Frames) {
    const frame = byMinute.get(v5.minute)!
    const at = frame.timestamp
    const { players, richPlayers } = extractSlotRowsAt(frame, at, v5)
    const value = (name: string) => num((v5 as unknown as Record<string, unknown>)[name])
    frames.minute.push(v5.minute)
    frames.timestampMs.push(at)
    frames.players.push(players)
    frames.team.push(['Blue', 'Red'].map((suffix) => TEAM_FIELDS.map((field) => value(field + suffix))))
    frames.soul.push(SOUL_FIELDS.map((field) => value(field)))
    frames.v5.push(vectorizeMinuteStateFrame(v5))
    richFrames.players.push(richPlayers)
    richFrames.wardTypes.push(extractWardTypeCounts(events, at, WARD_WINDOW_MS, teamOf))
    richFrames.laneStructures.push(extractPerLaneStructures(events, at))
    richFrames.atakhan.push(atakhanAt(at))
  }

  const terminalFrame = timelineFrames[timelineFrames.length - 1]
  if (terminalFrame) {
    const terminalAt = terminalFrame.timestamp
    const { players, richPlayers } = extractSlotRowsAt(terminalFrame, terminalAt, null)
    richFrames.finalSnapshot = {
      timestampMs: terminalAt,
      minuteFloat: terminalAt / MINUTE_MS,
      players,
      richPlayers,
      wardTypes: extractWardTypeCounts(events, terminalAt, WARD_WINDOW_MS, teamOf),
      laneStructures: extractPerLaneStructures(events, terminalAt),
      atakhan: atakhanAt(terminalAt),
    }
  }

  const richDraftInfo = extractRichDraft(match)
  const richDraft: RichDraftRecord = {
    bans: richDraftInfo.bans,
    slots: slots.map(({ participant }) => ({
      participantId: participant.participantId,
      championId: num(participant.championId),
      spells: [num(participant.summoner1Id), num(participant.summoner2Id)],
      runes: extractParticipantRunes(participant as MatchV5Participant),
    })),
  }

  const positionOf = (event: RawEvent) => [Math.round(num(event.position?.x)), Math.round(num(event.position?.y))] as const
  const assistMask = (event: RawEvent) => (event.assistingParticipantIds ?? []).reduce((mask, id) => (slot(id) >= 0 ? mask | (1 << slot(id)) : mask), 0)
  const rows: number[][] = []
  for (const event of events) {
    const [x, y] = positionOf(event)
    const row = (type: number, team: number, actor: number, target: number, mask: number, arg: number, arg2: number) =>
      rows.push([event.timestamp, type, team, actor, target, mask, x, y, arg, arg2])
    switch (event.type) {
      case 'CHAMPION_KILL': {
        const victim = slot(event.victimId)
        if (victim < 0) break
        row(EVENT_TYPES.CHAMPION_KILL, victim < 5 ? 1 : 0, slot(event.killerId), victim, assistMask(event), num(event.bounty), num(event.shutdownBounty))
        break
      }
      case 'ELITE_MONSTER_KILL': {
        const team = side(event.killerTeamId) >= 0 ? side(event.killerTeamId) : side(teamOf.get(event.killerId ?? 0))
        const code = MONSTER_CODES[event.monsterSubType ?? ''] ?? MONSTER_CODES[event.monsterType ?? ''] ?? 0
        row(EVENT_TYPES.ELITE_MONSTER_KILL, team, slot(event.killerId), -1, assistMask(event), code, 0)
        break
      }
      case 'BUILDING_KILL': {
        const code = BUILDING_CODES[event.towerType ?? ''] ?? BUILDING_CODES[event.buildingType ?? ''] ?? 0
        // teamId is the owner of the building; the token's team is the side that destroyed it.
        row(EVENT_TYPES.BUILDING_KILL, opponent(event.teamId), slot(event.killerId), -1, assistMask(event), code, LANE_CODES[event.laneType ?? ''] ?? 0)
        break
      }
      case 'TURRET_PLATE_DESTROYED':
        row(EVENT_TYPES.TURRET_PLATE_DESTROYED, opponent(event.teamId), slot(event.killerId), -1, 0, 0, LANE_CODES[event.laneType ?? ''] ?? 0)
        break
      case 'DRAGON_SOUL_GIVEN':
        row(EVENT_TYPES.DRAGON_SOUL_GIVEN, side(event.teamId), -1, -1, 0, SOUL_NAMES.indexOf(event.name as (typeof SOUL_NAMES)[number]) + 1, 0)
        break
      case 'ITEM_PURCHASED':
      case 'ITEM_SOLD': {
        const actor = slot(event.participantId)
        if (actor >= 0 && isTokenItem(items.get(event.itemId ?? 0))) {
          row(event.type === 'ITEM_SOLD' ? EVENT_TYPES.ITEM_SOLD : EVENT_TYPES.ITEM_PURCHASED, actor < 5 ? 0 : 1, actor, -1, 0, event.itemId ?? 0, 0)
        }
        break
      }
      case 'ITEM_UNDO': {
        const actor = slot(event.participantId)
        if (actor < 0) break
        // An undo takes back a purchase (beforeId leaves the bag) or a sale (afterId returns).
        if (isTokenItem(items.get(event.beforeId ?? 0))) row(EVENT_TYPES.ITEM_PURCHASE_UNDONE, actor < 5 ? 0 : 1, actor, -1, 0, event.beforeId ?? 0, 0)
        else if (isTokenItem(items.get(event.afterId ?? 0))) row(EVENT_TYPES.ITEM_PURCHASED, actor < 5 ? 0 : 1, actor, -1, 0, event.afterId ?? 0, 0)
        break
      }
      default:
        break
    }
  }

  return {
    schema: MATCH_RECORD_SCHEMA,
    matchId,
    platform: scope.platform,
    patch,
    gameCreation: num(info.gameCreation),
    gameDurationS: num(info.gameDuration),
    blueWin: blueWon(match) === 1 ? 1 : 0,
    slots: slots.map(({ participant, hasRole }) => ({
      participantId: participant.participantId,
      championId: num(participant.championId),
      keystone: num(participant.perks?.styles?.[0]?.selections?.[0]?.perk),
      spells: [Math.min(num(participant.summoner1Id), num(participant.summoner2Id)), Math.max(num(participant.summoner1Id), num(participant.summoner2Id))],
      hasRole,
    })),
    inventoryAmbiguous: replays.map((replay) => (replay === null || replay.ambiguities.some((row) => !SUPPORT_QUEST_ITEM_IDS.has(row.itemId ?? 0)) ? 1 : 0)),
    frames,
    events: rows,
    richDraft,
    richFrames,
  }
}

export interface ExportManifest {
  schema: typeof MATCH_RECORD_SCHEMA
  exporterVersion: typeof EXPORTER_VERSION
  platform: string
  patch: string
  allowList: { sha256: string; ids: number }
  itemsSha256: string
  playerFields: readonly string[]
  itemSlots: number
  teamFields: readonly string[]
  soulFields: readonly string[]
  eventFields: readonly string[]
  eventTypes: Record<string, number>
  v5Features: readonly string[]
  counts: { matches: number; frames: number; events: number; ambiguousInventories: number; skipped: Record<string, number> }
  parts: Array<{ file: string; matches: number; sha256: string }>
}

export interface ExportOptions {
  archives: string
  ids: string
  items: string
  platform: string
  patch: string
  out: string
  shard?: { index: number; count: number }
}

const sha256Of = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

interface DataDragonItem {
  name?: string
  tags?: string[]
  gold?: { total?: number; sell?: number; purchasable?: boolean }
  from?: string[]
  into?: string[]
  maps?: Record<string, boolean>
}

/** Item shapes from a collector items-<version>.json list, or from a Data Dragon item.json as the collector converts it. */
export function staticItemShapes(parsed: unknown): StaticItemShape[] {
  if (Array.isArray(parsed)) return parsed as StaticItemShape[]
  const data = (parsed as { data?: Record<string, DataDragonItem> }).data
  if (!data) throw new ExportError('The items file is neither a list of item shapes nor a Data Dragon item.json')
  return Object.entries(data).map(([id, item]) => ({
    id: Number(id),
    name: item.name ?? '',
    tags: item.tags ?? [],
    goldTotal: item.gold?.total ?? 0,
    goldSell: item.gold?.sell ?? 0,
    purchasable: item.gold?.purchasable ?? false,
    fromIds: (item.from ?? []).map(Number),
    intoIds: (item.into ?? []).map(Number),
    maps: item.maps ?? {},
  }))
}

const gameDay = (gameCreation: number) => new Date(gameCreation).toISOString().slice(0, 10).replaceAll('-', '')

/** Export one shard (or everything) into <out>/<platform>/<patch>/. */
export async function exportMatches(options: ExportOptions): Promise<ExportManifest> {
  assertNotEmbargoed(options.platform, options.patch)
  const idsText = await readFile(options.ids, 'utf8')
  const itemsText = await readFile(options.items, 'utf8')
  const items: StaticItems = new Map(staticItemShapes(JSON.parse(itemsText)).map((item) => [item.id, item]))
  const allIds = [...new Set(idsText.split('\n').map((line) => line.trim()).filter(Boolean))].sort()
  const shard = options.shard
  const ids = shard ? allIds.filter((_, position) => position % shard.count === shard.index) : allIds
  const dir = join(options.out, options.platform, majorMinorPatch(options.patch))
  await mkdir(dir, { recursive: true })
  const suffix = shard ? `.${shard.index}of${shard.count}` : ''
  const source = directoryArchiveSource(options.archives)
  const parts = new Map<string, { gzip: Gzip; file: WriteStream; matches: number }>()
  const counts: ExportManifest['counts'] = { matches: 0, frames: 0, events: 0, ambiguousInventories: 0, skipped: {} }

  for (const id of ids) {
    const archive = await source.load(join(options.archives, `${id}.json.gz`))
    if ((archive.match.metadata?.matchId ?? '') !== id) throw new ExportError(`${id}.json.gz holds match ${archive.match.metadata?.matchId ?? '(none)'}`)
    const record = buildMatchRecord(archive, options, items)
    if ('skipped' in record) {
      counts.skipped[record.skipped] = (counts.skipped[record.skipped] ?? 0) + 1
      continue
    }
    const name = `matches-${gameDay(record.gameCreation)}${suffix}.ndjson.gz`
    let part = parts.get(name)
    if (!part) {
      const gzip = createGzip({ level: 6 })
      const file = createWriteStream(join(dir, name))
      gzip.pipe(file)
      part = { gzip, file, matches: 0 }
      parts.set(name, part)
    }
    if (!part.gzip.write(`${JSON.stringify(record)}\n`)) await new Promise((done) => part.gzip.once('drain', done))
    part.matches += 1
    counts.matches += 1
    counts.frames += record.frames.minute.length
    counts.events += record.events.length
    counts.ambiguousInventories += record.inventoryAmbiguous.reduce((sum, flag) => sum + flag, 0)
  }

  const written: ExportManifest['parts'] = []
  for (const [name, part] of [...parts].sort(([left], [right]) => (left < right ? -1 : 1))) {
    part.gzip.end()
    await finished(part.file)
    written.push({ file: name, matches: part.matches, sha256: await sha256File(join(dir, name)) })
  }
  const manifest: ExportManifest = {
    schema: MATCH_RECORD_SCHEMA,
    exporterVersion: EXPORTER_VERSION,
    platform: options.platform,
    patch: majorMinorPatch(options.patch),
    allowList: { sha256: sha256Of(idsText), ids: allIds.length },
    itemsSha256: sha256Of(itemsText),
    playerFields: PLAYER_FIELDS,
    itemSlots: ITEM_SLOTS,
    teamFields: TEAM_FIELDS,
    soulFields: SOUL_FIELDS,
    eventFields: EVENT_FIELDS,
    eventTypes: EVENT_TYPES,
    v5Features: MINUTE_STATE_FEATURE_NAMES,
    counts,
    parts: written,
  }
  await writeFile(join(dir, `export-manifest${suffix}.json`), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

/** Run `workers` shards as child processes and merge their manifests into one. */
async function exportWithWorkers(options: ExportOptions, workers: number, argv: readonly string[]): Promise<ExportManifest> {
  const script = resolve(process.argv[1]!)
  await Promise.all(Array.from({ length: workers }, (_, index) => new Promise<void>((done, fail) => {
    const child = spawn(process.execPath, [...process.execArgv, script, ...argv, '--shard', `${index}/${workers}`], { stdio: ['ignore', 'inherit', 'inherit'] })
    child.on('error', fail)
    child.on('close', (code) => (code === 0 ? done() : fail(new Error(`export shard ${index}/${workers} exited ${code}`))))
  })))
  const dir = join(options.out, options.platform, majorMinorPatch(options.patch))
  let merged: ExportManifest | undefined
  for (let index = 0; index < workers; index += 1) {
    const path = join(dir, `export-manifest.${index}of${workers}.json`)
    const shard = JSON.parse(await readFile(path, 'utf8')) as ExportManifest
    await rm(path)
    if (!merged) {
      merged = shard
      continue
    }
    merged.parts.push(...shard.parts)
    for (const key of ['matches', 'frames', 'events', 'ambiguousInventories'] as const) merged.counts[key] += shard.counts[key]
    for (const [reason, count] of Object.entries(shard.counts.skipped)) merged.counts.skipped[reason] = (merged.counts.skipped[reason] ?? 0) + count
  }
  merged!.parts.sort((left, right) => (left.file < right.file ? -1 : 1))
  await writeFile(join(dir, 'export-manifest.json'), `${JSON.stringify(merged, null, 2)}\n`)
  return merged!
}

export async function runExportCli(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      archives: { type: 'string' }, ids: { type: 'string' }, items: { type: 'string' }, platform: { type: 'string' },
      patch: { type: 'string' }, out: { type: 'string' }, workers: { type: 'string', default: '1' }, shard: { type: 'string' },
    },
    strict: true,
  })
  const { archives, ids, items, platform, patch, out } = values
  if (!archives || !ids || !items || !platform || !patch || !out) {
    throw new ExportError('Usage: pnpm exec tsx tools/soloq/nn/export-matches.ts --archives <dir> --ids <match-ID list> --items <items.json> --platform EUW1 --patch 16.23 --out <dir> [--workers 8]')
  }
  const options: ExportOptions = { archives, ids, items, platform, patch, out }
  const workers = Number(values.workers)
  if (!Number.isInteger(workers) || workers < 1) throw new ExportError('--workers must be a whole number of at least 1')
  if (values.shard) {
    const [index, count] = values.shard.split('/').map(Number)
    if (!Number.isInteger(index) || !Number.isInteger(count) || index! < 0 || index! >= count!) throw new ExportError('--shard must be <index>/<count>')
    await exportMatches({ ...options, shard: { index: index!, count: count! } })
    return
  }
  const manifest = workers > 1
    ? await exportWithWorkers(options, workers, argv.filter((token, position) => token !== '--workers' && argv[position - 1] !== '--workers'))
    : await exportMatches(options)
  console.log(JSON.stringify({ ...manifest.counts, parts: manifest.parts.length }))
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  runExportCli(process.argv.slice(2).filter((token) => token !== '--')).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
