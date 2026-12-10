import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { OfflineArchiveRecord } from '../tools/analytics/extract-dataset.ts'
import {
  buildMatchRecord, EVENT_TYPES, ExportError, exportMatches, ITEM_SLOTS, PLAYER_FIELDS, staticItemShapes, TEAM_FIELDS,
  type MatchRecord,
} from '../tools/soloq/nn/export-matches.ts'
import { extractMinuteStateFrames, type MatchV5 } from '../tools/analytics/state-features.ts'
import { MINUTE_STATE_FEATURE_NAMES, vectorizeMinuteStateFrame } from '../tools/analytics/train-state-model.ts'

const ROLES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']
const ITEMS = [
  { id: 1001, name: 'Boots', tags: ['Boots'], goldTotal: 300, purchasable: true, fromIds: [], intoIds: [3006], maps: { '11': true } },
  { id: 3006, name: "Berserker's Greaves", tags: ['Boots'], goldTotal: 1100, purchasable: true, fromIds: [1001], intoIds: [], maps: { '11': true } },
]
const ITEM_MAP = new Map(ITEMS.map((item) => [item.id, item]))
const SCOPE = { platform: 'EUW1', patch: '16.23' }
const field = (name: (typeof PLAYER_FIELDS)[number]) => PLAYER_FIELDS.indexOf(name)

function archive(matchId: string, overrides: Record<string, unknown> = {}): OfflineArchiveRecord {
  const participantFrames = (timestamp: number) => Object.fromEntries(Array.from({ length: 10 }, (_, index) => [String(index + 1), {
    participantId: index + 1,
    level: 1 + Math.floor(timestamp / 120_000),
    xp: timestamp / 100 + index,
    totalGold: 500 + timestamp / 50 + index * 10,
    currentGold: 100 + index,
    minionsKilled: Math.floor(timestamp / 10_000),
    jungleMinionsKilled: index % 5 === 1 ? 4 : 0,
    timeEnemySpentControlled: index * 100,
    position: { x: 1000 + index * 1000, y: 2000 + index * 500 },
    damageStats: { totalDamageDoneToChampions: timestamp / 100, totalDamageTaken: timestamp / 200 },
    championStats: { health: 600, healthMax: 700, armor: 30, magicResist: 32, attackDamage: 60, abilityPower: 0, abilityHaste: 5 },
  }]))
  const events = [
    { type: 'ITEM_PURCHASED', timestamp: 5_000, participantId: 1, itemId: 1001 },
    { type: 'CHAMPION_KILL', timestamp: 130_000, killerId: 6, victimId: 1, assistingParticipantIds: [7], position: { x: 3000, y: 12000 }, bounty: 300, shutdownBounty: 0 },
    { type: 'WARD_PLACED', timestamp: 150_000, creatorId: 5, wardType: 'YELLOW_TRINKET' },
    { type: 'ITEM_PURCHASED', timestamp: 170_000, participantId: 6, itemId: 3006 },
    { type: 'CHAMPION_KILL', timestamp: 178_000, killerId: 1, victimId: 7, position: { x: 7000, y: 7000 }, bounty: 300, shutdownBounty: 0 },
    { type: 'ELITE_MONSTER_KILL', timestamp: 200_000, killerId: 2, killerTeamId: 100, monsterType: 'DRAGON', monsterSubType: 'FIRE_DRAGON', position: { x: 9866, y: 4414 } },
    { type: 'BUILDING_KILL', timestamp: 250_000, teamId: 200, killerId: 4, buildingType: 'TOWER_BUILDING', towerType: 'OUTER_TURRET', laneType: 'BOT_LANE', position: { x: 13866, y: 4505 } },
    { type: 'CHAMPION_KILL', timestamp: 310_000, killerId: 2, victimId: 8, position: { x: 100, y: 100 }, bounty: 300, shutdownBounty: 0 },
    { type: 'GAME_END', timestamp: 330_400, winningTeam: 100 },
  ]
  const timestamps = [0, 60_012, 120_020, 180_031, 240_027, 300_040, 330_500]
  return {
    match: {
      metadata: { matchId },
      info: {
        queueId: 420, mapId: 11, gameDuration: 330, gameCreation: Date.UTC(2026, 10, 30, 12), gameVersion: '16.23.1.1',
        platformId: 'EUW1', endOfGameResult: 'Abort_AntiCheatExit',
        teams: [{ teamId: 100, win: true }, { teamId: 200, win: false }],
        participants: Array.from({ length: 10 }, (_, index) => ({
          participantId: index + 1, teamId: index < 5 ? 100 : 200, championId: 100 + index,
          // Riot left participant 7 without a position: it takes the empty red JUNGLE slot.
          teamPosition: index === 6 ? '' : ROLES[index % 5],
          summoner1Id: 14, summoner2Id: 4, perks: { styles: [{ selections: [{ perk: 8000 + index }] }] }, win: index < 5,
        })),
        ...overrides,
      },
    },
    timeline: {
      metadata: { matchId },
      info: {
        frameInterval: 60_000,
        frames: timestamps.map((timestamp, index) => ({
          timestamp,
          participantFrames: participantFrames(timestamp),
          events: events.filter((event) => event.timestamp <= timestamp && event.timestamp > (timestamps[index - 1] ?? -1)),
        })),
      },
    },
  } as unknown as OfflineArchiveRecord
}

function record(source = archive('EUW1_7000001')): MatchRecord {
  const built = buildMatchRecord(source, SCOPE, ITEM_MAP)
  assert.ok(!('skipped' in built), JSON.stringify(built))
  return built
}

test('a match record holds the v5 minute frames in v5 slot order', () => {
  const built = record()
  assert.deepEqual(built.frames.minute, [2, 3, 4, 5])
  assert.deepEqual(built.frames.timestampMs, [120_020, 180_031, 240_027, 300_040])
  assert.deepEqual(built.slots.map((slot) => slot.participantId), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(built.slots.map((slot) => slot.hasRole), [1, 1, 1, 1, 1, 1, 0, 1, 1, 1])
  assert.deepEqual(built.slots[0], { participantId: 1, championId: 100, keystone: 8000, spells: [4, 14], hasRole: 1 })
  assert.equal(built.blueWin, 1)
  assert.equal(built.frames.players[0]!.length, 10)
  assert.equal(built.frames.players[0]![0]!.length, PLAYER_FIELDS.length + ITEM_SLOTS)
  assert.equal(built.frames.team[0]![0]!.length, TEAM_FIELDS.length)
})

test('each minute frame carries the v5 model input row', () => {
  const source = archive('EUW1_7000001')
  const built = record()
  const expected = extractMinuteStateFrames(source.match as MatchV5, source.timeline).map(vectorizeMinuteStateFrame)
  assert.deepEqual(built.frames.v5, expected)
  assert.equal(built.frames.v5[0]!.length, MINUTE_STATE_FEATURE_NAMES.length)
})

test('a Data Dragon item.json gives the same item shapes as the collector file', () => {
  const ddragon = { data: { 3006: { name: "Berserker's Greaves", tags: ['Boots'], gold: { total: 1100, sell: 770, purchasable: true }, from: ['1001'], maps: { 11: true } } } }
  assert.deepEqual(staticItemShapes(ddragon), [{
    id: 3006, name: "Berserker's Greaves", tags: ['Boots'], goldTotal: 1100, goldSell: 770, purchasable: true,
    fromIds: [1001], intoIds: [], maps: { 11: true },
  }])
  assert.equal(staticItemShapes(ITEMS), ITEMS)
  assert.throws(() => staticItemShapes({ items: [] }), ExportError)
})

test('a match record keeps a game that did not end with GameComplete, as the v5 filter does', () => {
  assert.equal(record().matchId, 'EUW1_7000001')
})

test('player rows carry state at the frame time and nothing later', () => {
  const built = record()
  const [minute2, minute3, minute4] = built.frames.players
  assert.equal(minute2![0]![field('deaths')], 0)
  assert.equal(minute3![0]![field('deaths')], 1)
  assert.equal(minute3![0]![field('kills')], 1)
  assert.equal(minute3![5]![field('kills')], 1)
  assert.equal(minute3![6]![field('assists')], 1)
  // Participant 7 died at 178.000 s at level 1: 10 s respawn, so 7.969 s remain at 180.031 s.
  assert.equal(minute3![6]![field('dead')], 1)
  assert.equal(minute3![6]![field('respawnMs')], 7_969)
  assert.equal(minute4![6]![field('dead')], 0)
  assert.equal(minute3![4]![field('wardsPlaced')], 1)
  assert.equal(minute4![4]![field('wardsPlaced')], 0)
  assert.deepEqual(minute2![0]!.slice(PLAYER_FIELDS.length), [1001, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(minute2![5]!.slice(PLAYER_FIELDS.length), [0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(minute3![5]!.slice(PLAYER_FIELDS.length), [3006, 0, 0, 0, 0, 0, 0])
  assert.equal(built.frames.team[3]![0]![TEAM_FIELDS.indexOf('dragonKills')], 1)
  assert.equal(built.frames.team[3]![0]![TEAM_FIELDS.indexOf('outerTurrets')], 1)
})

test('event rows cover kills, objectives and completed items, in time order, without the game end', () => {
  const rows = record().events
  assert.deepEqual(rows.map((row) => [row[0], row[1]]), [
    [130_000, EVENT_TYPES.CHAMPION_KILL], [170_000, EVENT_TYPES.ITEM_PURCHASED], [178_000, EVENT_TYPES.CHAMPION_KILL],
    [200_000, EVENT_TYPES.ELITE_MONSTER_KILL], [250_000, EVENT_TYPES.BUILDING_KILL], [310_000, EVENT_TYPES.CHAMPION_KILL],
  ])
  // timestampMs, type, team, actor, target, assistMask, x, y, arg, arg2
  assert.deepEqual(rows[0], [130_000, 1, 1, 5, 0, 1 << 6, 3000, 12000, 300, 0])
  assert.deepEqual(rows[1], [170_000, 6, 1, 5, -1, 0, 0, 0, 3006, 0])
  assert.deepEqual(rows[3], [200_000, 2, 0, 1, -1, 0, 9866, 4414, 6, 0])
  assert.deepEqual(rows[4], [250_000, 3, 0, 3, -1, 0, 13866, 4505, 1, 3])
})

test('the exporter refuses an embargoed scope and skips embargoed games and games outside its scope', () => {
  const embargoed = archive('EUW1_7000002', { gameVersion: '16.24.1.1' })
  assert.throws(() => buildMatchRecord(embargoed, { platform: 'EUW1', patch: '16.24' }, ITEM_MAP), ExportError)
  assert.deepEqual(buildMatchRecord(embargoed, SCOPE, ITEM_MAP), { skipped: 'embargoed' })
  assert.deepEqual(buildMatchRecord(archive('EUW1_7000003', { gameVersion: '16.22.1.1' }), SCOPE, ITEM_MAP), { skipped: 'other_patch' })
  assert.deepEqual(buildMatchRecord(archive('EUW1_7000004', { gameDuration: 200 }), SCOPE, ITEM_MAP), { skipped: 'ineligible' })
  assert.deepEqual(buildMatchRecord(archive('EUW1_7000005', { platformId: 'NA1' }), SCOPE, ITEM_MAP), { skipped: 'other_platform' })
})

test('exportMatches writes only the matches on the allow-list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nn-export-'))
  try {
    for (const [id, overrides] of [['EUW1_7000001', {}], ['EUW1_7000002', { gameVersion: '16.24.1.1' }], ['EUW1_7000009', {}]] as const) {
      await writeFile(join(dir, `${id}.json.gz`), gzipSync(JSON.stringify({ schemaVersion: 'riot-match-timeline-v1', ...archive(id, overrides) })))
    }
    await writeFile(join(dir, 'ids.txt'), 'EUW1_7000001\nEUW1_7000002\n')
    await writeFile(join(dir, 'items.json'), JSON.stringify(ITEMS))
    const options = { archives: dir, ids: join(dir, 'ids.txt'), items: join(dir, 'items.json'), platform: 'EUW1', out: join(dir, 'out') }
    const manifest = await exportMatches({ ...options, patch: '16.23' })
    assert.deepEqual(manifest.counts, { matches: 1, frames: 4, events: 6, ambiguousInventories: 0, skipped: { embargoed: 1 } })
    assert.deepEqual(manifest.parts.map((part) => [part.file, part.matches]), [['matches-20261130.ndjson.gz', 1]])
    const lines = gunzipSync(await readFile(join(dir, 'out', 'EUW1', '16.23', 'matches-20261130.ndjson.gz'))).toString().trim().split('\n')
    assert.deepEqual(lines.map((line) => (JSON.parse(line) as MatchRecord).matchId), ['EUW1_7000001'])
    await assert.rejects(exportMatches({ ...options, patch: '16.24' }), ExportError)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
