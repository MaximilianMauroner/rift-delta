import assert from 'node:assert/strict'
import test from 'node:test'
import { ROLES } from '../src/domains/champions/types'
import { fullOrder, skillCell, skillOrdersSchema, skillPlan, type SkillCell } from '../src/domains/coach/skillOrders'
import { abilityNames, evolutionSteps, maxOrder, readArchived, skillOrderCounter, skillPoints, usualPath } from '../tools/champions/skill-orders'

const [Q, W, E, R] = [1, 2, 3, 4]
const QEW = [Q, E, W, Q, Q, R, Q, E, Q, E, R, E, E, W, W, R, W, W]
const WQE = [W, Q, E, W, W, R, W, Q, W, Q, R, Q, Q, E, E, R, E, E]

const slots = (timeline: unknown) => skillPoints(timeline).get(1)?.map(point => point.slot)

/**
 * An archived match: participant 1 is Ahri mid and levels `levels`, everyone
 * else levels Q first. One level a minute; `bonusAt` is a point without a level.
 */
function archived(id: number, levels: number[], blueWins: boolean, patch = '16.23', { championId = 103, bonusAt = [] as number[], unlogged = 0 } = {}) {
  const start = Date.parse('2026-12-01T00:00:00Z') + id * 3_600_000
  const events = Array.from({ length: 10 }, (_, i) => (i ? QEW : levels).map((skillSlot, level) =>
    ({ type: 'SKILL_LEVEL_UP', levelUpType: 'NORMAL', participantId: i + 1, skillSlot, timestamp: level * 60_000 + i })).slice(i ? 0 : unlogged)).flat()
  const levelUps = Array.from({ length: 10 }, (_, i) => (i ? QEW : levels).flatMap((_, at) => at && !(i === 0 && bonusAt.includes(at)) ? [at] : [])
    .map((at, k) => ({ type: 'LEVEL_UP', level: k + 2, participantId: i + 1, timestamp: at * 60_000 + i }))).flat()
  return {
    match: {
      metadata: { matchId: `EUW1_${id}` },
      info: {
        gameVersion: `${patch}.1.1`, queueId: 420, mapId: 11, platformId: 'EUW1', endOfGameResult: 'GameComplete',
        gameStartTimestamp: start, gameEndTimestamp: start + 1_800_000, gameDuration: 1800,
        participants: Array.from({ length: 10 }, (_, i) => ({
          participantId: i + 1, teamId: i < 5 ? 100 : 200, championId: i ? i : championId, win: i < 5 === blueWins,
          teamPosition: ROLES[(i + 2) % 5], puuid: `secret-${id}-${i}`,
        })),
      },
    },
    // Out of order on purpose: frames are sorted by event time.
    timeline: { info: { frames: [{ events: [...events, ...levelUps].toReversed() }, { events: [
      { type: 'SKILL_LEVEL_UP', levelUpType: 'EVOLVE', participantId: 1, skillSlot: R, timestamp: 1 },
      { type: 'WARD_PLACED', participantId: 1, timestamp: 2 },
    ] }] } },
  }
}

test('skill points follow event time and skip evolutions', () => {
  assert.deepEqual(skillPoints(archived(1, WQE, true).timeline).get(1), WQE.map((slot, i) => ({ slot, level: i + 1 })))
  assert.equal(skillPoints(undefined).size, 0)
  assert.deepEqual(maxOrder(QEW), [Q, E, W])
  assert.deepEqual(maxOrder(QEW.slice(0, 8)), [])
  assert.deepEqual([fullOrder([W, Q]), fullOrder([R, W])], [[W, Q, E], [R, W]])
})

test('the fast reader finds the same skill points as a full parse', () => {
  const doc = { schemaVersion: 'riot-match-timeline-v1', ...archived(1, WQE, true) }
  const timelineFirst = { timeline: doc.timeline, match: doc.match }
  for (const text of [JSON.stringify(doc), JSON.stringify(doc, null, 2), JSON.stringify(timelineFirst)]) {
    const read = readArchived(text) as typeof doc
    assert.deepEqual(read.match, doc.match)
    assert.deepEqual(skillPoints(read.timeline), skillPoints(doc.timeline))
  }
  assert.throws(() => readArchived('{"match":'))
})

test('the usual path stays legal when games disagree', () => {
  assert.deepEqual(usualPath([QEW, QEW, WQE]), QEW)
  const mixed = usualPath([QEW, WQE, [E, Q, W, Q, Q, R, Q, W, Q, W, R, W, W, E, E, R, E, E]])
  assert.deepEqual([Q, W, E, R].map(slot => mixed.filter(s => s === slot).length), [5, 5, 5, 3])
  // R is never taken before a game took it at that level.
  assert.ok(mixed.indexOf(R) === 5)
})

test('the counter keeps one patch, one copy of each match and no player identity', () => {
  const counter = skillOrderCounter('EUW1', '16.23')
  const outcomes = [archived(1, QEW, true), archived(2, QEW, false), archived(3, WQE, true), archived(3, WQE, true),
    archived(4, QEW, true, '16.22'), { ...archived(5, QEW, true), timeline: null }, null].map(doc => counter.add(doc))
  assert.deepEqual(outcomes, ['kept', 'kept', 'kept', 'duplicate', 'wrongPatch', 'noSkillEvents', 'malformed'])
  const result = skillOrdersSchema.parse(JSON.parse(JSON.stringify(counter.build(3, 1))))
  const ahri = skillCell(result, 103, 'MIDDLE')
  assert.equal(ahri?.games, 3)
  assert.deepEqual(ahri?.maxed, [{ order: [Q, E], games: 2, wins: 1 }, { order: [W, Q], games: 1, wins: 1 }])
  assert.deepEqual(ahri?.starts[0], { order: [Q, E, W], games: 2, wins: 1 })
  assert.deepEqual(ahri?.path, QEW)
  assert.equal(JSON.stringify(result).includes('secret'), false)
  assert.deepEqual(counter.build(3, 4).champions, {})
})

test('level columns leave out games with an extra skill point and Aphelios\'s free R', () => {
  // Triple Tonic: a tenth point at level 9 moves R from point 11 to point 12.
  const tonic = [Q, E, W, Q, Q, R, Q, E, Q, E, E, R, E, W, W, W, R, W]
  const counter = skillOrderCounter('EUW1', '16.23')
  for (const [id, levels, bonusAt] of [[1, tonic, [9]], [2, tonic, [9]], [3, QEW, []]] as const) counter.add(archived(id, [...levels], true, '16.23', { bonusAt: [...bonusAt] }))
  const ahri = skillCell(counter.build(3, 1), 103, 'MIDDLE')
  assert.equal(ahri?.maxed[0].games, 3)
  assert.deepEqual(ahri?.path, QEW)

  const stats = [Q, Q, Q, E, Q, R, E, Q, E, Q, E, R, E, E, W, W, W, W]
  const aphelios = skillOrderCounter('EUW1', '16.23')
  const doc = archived(1, stats, true, '16.23', { championId: 523, bonusAt: [6, 12] })
  assert.deepEqual(slots(doc.timeline), stats)
  aphelios.add(doc)
  assert.deepEqual(skillCell(aphelios.build(1, 1), 523, 'MIDDLE')?.path, stats.filter(slot => slot !== R))
})

test('Zeri gets the first Q that the timeline does not log', () => {
  const counter = skillOrderCounter('EUW1', '16.23')
  counter.add(archived(1, QEW, true, '16.23', { championId: 221, unlogged: 1 }))
  const zeri = skillCell(counter.build(1, 1), 221, 'MIDDLE')
  assert.deepEqual([zeri?.starts[0].order, zeri?.maxed[0].order, zeri?.path], [[Q, E, W], [Q, E], QEW])
})

test('ability names leave out Aphelios, whose points raise stats', () => {
  const spells = ['Q', 'W', 'E', 'R'].map(key => ({ name: 'Spell ' + key, image: { full: `Test${key}.png` } }))
  assert.deepEqual(abilityNames({ data: { Ahri: { key: '103', spells }, Aphelios: { key: '523', spells } } }),
    { 103: ['Q', 'W', 'E', 'R'].map(key => ({ name: 'Spell ' + key, icon: `Test${key}.png` })) })
})

test('Kha\'Zix evolutions are counted per earlier choice, and other champions have none', () => {
  const at = (...slots: number[]) => slots.map((slot, i) => ({ slot, level: [6, 11, 16][i] }))
  // A repeated evolution counts once.
  assert.deepEqual(evolutionSteps([at(Q, W, E), at(Q, W), at(Q, R), at(R, E, Q), at(Q, Q, W)]), [
    { after: [], games: 5, level: 6, options: [{ slot: Q, games: 4 }, { slot: R, games: 1 }] },
    { after: [Q], games: 4, level: 11, options: [{ slot: W, games: 3 }, { slot: R, games: 1 }] },
    { after: [R], games: 1, level: 11, options: [{ slot: E, games: 1 }] },
    { after: [Q, W], games: 1, level: 16, options: [{ slot: E, games: 1 }] },
    { after: [R, E], games: 1, level: 16, options: [{ slot: Q, games: 1 }] },
  ])
  const counter = skillOrderCounter('EUW1', '16.23')
  counter.add(archived(1, QEW, true, '16.23', { championId: 121 }))
  counter.add(archived(2, QEW, true))
  const built = counter.build(2, 1)
  assert.deepEqual(skillCell(built, 121, 'MIDDLE')?.evolutions, [{ after: [], games: 1, level: 1, options: [{ slot: R, games: 1 }] }])
  assert.equal(skillCell(built, 103, 'MIDDLE')?.evolutions, undefined)
})

test('the held-out patch cannot be counted', () => {
  assert.throws(() => skillOrderCounter('EUW1', '16.24'), /held out/)
})

const planOf = (cell: Partial<SkillCell>) => skillPlan({
  games: 100, startGames: 100, maxedGames: 100, path: QEW,
  starts: [{ order: [Q, E, W], games: 80, wins: 0 }], maxed: [{ order: [Q, E], games: 90, wins: 0 }], ...cell,
})

test('a skill plan reads the max order, ultimate levels and common alternatives', () => {
  const plan = planOf({
    starts: [{ order: [Q, E, W], games: 60, wins: 0 }, { order: [E, Q, W], games: 15, wins: 0 }],
    maxed: [{ order: [Q, E], games: 70, wins: 0 }, { order: [Q, W], games: 30, wins: 0 }],
  })
  assert.deepEqual(plan.max, [{ slot: Q, level: 9, full: true }, { slot: E, level: 13, full: true }, { slot: W, level: 18, full: true }])
  assert.deepEqual(plan.ultimate, [6, 11, 16])
  assert.deepEqual(plan.otherStart, { order: [E, Q, W], share: .15 })
  assert.deepEqual(plan.otherMax, { from: 1, order: [Q, W, E], share: .3, usualShare: .7 })
  assert.equal(planOf({}).otherStart, undefined)
  assert.equal(planOf({}).otherMax, undefined)
  // Another first skill leaves the usual order at the start.
  assert.equal(planOf({ maxed: [{ order: [Q, E], games: 60, wins: 0 }, { order: [W, Q], games: 40, wins: 0 }] }).otherMax?.from, 0)
})

test('a skill plan handles champions without a normal ultimate and short games', () => {
  // Udyr: one point in R, and W stops a rank short.
  const udyr = planOf({ path: [Q, R, W, E, Q, Q, Q, E, Q, E, Q, E, E, E, W, W, W, W] })
  assert.deepEqual(udyr.max, [{ slot: Q, level: 11, full: true }, { slot: E, level: 14, full: true }, { slot: W, level: 18, full: false }])
  assert.deepEqual([udyr.ultimate, udyr.minor], [[], [{ slot: R, points: 1, level: 2 }]])
  // A path that ends early keeps the order and gives no level it did not see.
  const short = planOf({ path: [Q, E, W, Q, Q, R, E, W] })
  assert.deepEqual(short.max, [Q, E, W].map(slot => ({ slot, full: true })))
  assert.deepEqual([short.minor, planOf({ path: [], maxed: [] }).max], [[], []])
})

test('evolutions keep ties, leave out thin steps and join two that swap', () => {
  const step = (after: number[], level: number, ...options: [number, number][]) =>
    ({ after, level, games: options.reduce((sum, [, count]) => sum + count, 0), options: options.map(([slot, count]) => ({ slot, games: count })) })
  const steps = [step([], 6, [Q, 88], [R, 12]), step([Q], 11, [W, 50], [R, 41], [E, 9]), step([Q, W], 16, [R, 53], [E, 47]), step([Q, R], 16, [W, 76], [E, 24])]
  const evolve = planOf({ evolutions: steps }).evolve!
  assert.deepEqual(evolve.first, { slots: [Q], shares: [.88], level: 6 })
  assert.deepEqual(evolve.branches.map(({ second, third }) => [second.slots, second.shares, third?.slots]), [[[W], [.5], [R, E]], [[R], [.41], [W]]])
  assert.equal(evolve.eitherOrder, true)
  const thin = planOf({ evolutions: [steps[0], step([Q], 11, [W, 30], [R, 5]), step([Q, W], 16, [E, 9])] }).evolve!
  assert.deepEqual([thin.branches.length, thin.branches[0].third, thin.eitherOrder], [1, undefined, false])
  assert.equal(planOf({}).evolve, undefined)
})
