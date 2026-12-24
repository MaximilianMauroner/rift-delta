import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { mergeIndexes } from '../src/browser/champions/mergeIndexes.ts'
import type { ChampionMatch } from '../src/domains/champions/types.ts'
import { ROLES } from '../src/domains/champions/types.ts'
import { addQuestions, Experience, measureLane, PlayerHistory, shrinkage } from '../tools/champions/questions.ts'

/** Repeatable uniform numbers. */
function random(seed: number) {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647
}
const noise = (next: () => number) => Array.from({ length: 12 }, next).reduce((a, b) => a + b, -6)

/** One game where every role `r` holds champion `r * 100 + pick`. */
function game(i: number, picks: number[], won: 100 | 200, players: string[]): ChampionMatch {
  return {
    matchId: `T_${i}`, scope: { patch: '16.24', queueId: 420, platform: 'EUW1', population: 'solo-queue' }, startedAt: new Date(i).toISOString(),
    durationSeconds: 1800, winnerTeamId: won,
    participants: picks.map((pick, p) => ({
      participantId: String(p + 1), teamId: p < 5 ? 100 : 200, championId: (p % 5) * 100 + pick, role: ROLES[p % 5]!, won: (p < 5 ? 100 : 200) === won, playerKey: players[p]!,
    })),
  }
}

function laneHistory(effect: (role: number, pick: number) => number, games = 3000) {
  const next = random(11), history = new PlayerHistory()
  for (let i = 0; i < games; i++) {
    const picks = Array.from({ length: 10 }, () => 1 + Math.floor(next() * 10))
    for (let r = 0; r < 5; r++) if (picks[r] === picks[r + 5]) picks[r + 5] = picks[r]! % 10 + 1
    const at14 = Object.fromEntries(picks.map((pick, p) => [p + 1, [5000 + effect(p % 5, pick) + 500 * noise(next), 6000] as [number, number]]))
    history.add(`T_${i}`, i, game(i, picks, next() < .5 ? 100 : 200, picks.map((_, p) => `p${(i * 10 + p) % 7000}`)), at14)
  }
  return history.finish()
}
const everything = (history: PlayerHistory) => new Set(history.games.map(g => g.id))

test('lane leads recover planted advantages, use the pair for supports and never rank noise', () => {
  const history = laneHistory((role, pick) => role === 0 || role === 3 ? (pick - 5.5) * 80 : 0)
  const lanes = measureLane(history, everything(history))
  const lead = (key: string) => lanes[key]!.lane14!
  assert.ok(lead('TOP:10').gold > 250 && lead('TOP:1').gold < -250, 'the strongest and weakest top champions separate')
  assert.ok(lead('TOP:10').games > 400)
  assert.equal(Object.keys(lanes).filter(key => /JUNGLE|MIDDLE|UTILITY/.test(key)).length, 0, 'roles without a real difference stay empty')
  assert.deepEqual(measureLane(history, new Set()), {})
  const weights = new Map([...everything(history)].slice(0, 100).map(id => [id, 1]))
  assert.deepEqual(measureLane(history, everything(history), weights), {}, 'games without a weight do not count')

  const support = laneHistory((role, pick) => role === 4 ? (pick - 5.5) * 120 : 0)
  const pair = measureLane(support, everything(support))
  assert.ok(pair['UTILITY:410']!.lane14!.gold > 300)
  assert.equal(Object.keys(pair).some(key => key.startsWith('BOTTOM')), false)
})

test('shrinkage pulls uncertain champions toward the center and rejects pure noise', () => {
  const next = random(5)
  let ranked = 0
  for (let run = 0; run < 400; run++) if (shrinkage(Array.from({ length: 40 }, () => ({ mean: noise(next), variance: 1 })))) ranked++
  assert.ok(ranked <= 12, `noise ranked ${ranked} of 400 times`)
  const fit = shrinkage(Array.from({ length: 40 }, (_, i) => ({ mean: i / 4, variance: 1 })))!
  assert.ok(Math.abs(fit.center - 4.875) < .1)
  assert.ok(fit.keep(1) > .8 && fit.keep(100) < .2)
})

test('experience counts only earlier games and pools platforms', () => {
  const next = random(3), experience = new Experience()
  for (const platform of ['EUW1', 'KR']) {
    const history = new PlayerHistory()
    let i = 0
    // Every player plays 25 games on champion 10 of their role, then one first game on a new champion.
    for (let group = 0; group < 80; group++) {
      const players = Array.from({ length: 10 }, (_, p) => `${platform}-${group}-${p}`)
      const pick = 1 + group % 8
      for (let g = 0; g < 26; g++) {
        const picks = players.map((_, p) => g < 25 ? 10 : p < 5 ? pick : 9)
        // The left team's new champion wins more the higher its number.
        const won = next() < (g < 25 ? .5 : pick / 9) ? 100 : 200
        history.add(`${platform}_${i}`, i, game(i, picks, won, players), undefined)
        i++
      }
    }
    // Stored out of order: the counts must follow time.
    history.games.reverse()
    history.finish()
    const last = history.games.find(g => g.slots[0]!.champion !== 10)!
    assert.deepEqual([last.slots[0]!.prior, last.slots[0]!.seen], [0, 25])
    experience.add(history, 0)
  }
  // Twenty first games per champion are too few to list, and one champion cannot be ranked among mains.
  assert.deepEqual(experience.results(), {})
})

test('results join the index without touching the cached copy, and regions merge', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'champion-questions-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cached = join(dir, 'cached.json'), live = join(dir, 'index.json')
  await writeFile(cached, JSON.stringify({ tierRows: [{ role: 'TOP', championId: 1 }, { role: 'TOP', championId: 2 }] }))
  await link(cached, live)
  await addQuestions(live, { 'TOP:1': { lane14: { gold: 10, xp: 5, games: 60 } } }, { 'TOP:1': { mains: { winRate: .5, games: 60, players: 20 } } })
  assert.deepEqual(JSON.parse(await readFile(live, 'utf8')).tierRows, [
    { role: 'TOP', championId: 1, lane14: { gold: 10, xp: 5, games: 60 }, mains: { winRate: .5, games: 60, players: 20 } }, { role: 'TOP', championId: 2 }])
  assert.doesNotMatch(await readFile(cached, 'utf8'), /lane14/)

  const region = (gold: number, games: number) => ({
    version: 6, champions: {}, detailBaseUrl: '', roles: [], meta: { scope: { platform: 'EUW1' }, source: {}, methods: {}, thresholds: {}, coverage: { distinctGames: 100, gamesWithBans: 0 } },
    tierRows: [{ role: 'TOP', championId: 1, distinctGames: 100, wins: 50, winRate: .5, pickShare: 1, pickRate: 1, banRate: null, presence: 1, effectiveGames: 100, lane14: { gold, xp: 0, games }, mains: { winRate: .52, games: 80, players: 30 } }],
  })
  const set = { platform: 'ALL', patches: ['16.24'], firstStart: '2026-12-01T00:00:00Z', lastStart: '2026-12-20T00:00:00Z', eligibleGames: 200, heldOutGames: 0 }
  const [row] = mergeIndexes([region(100, 300), region(-100, 100)] as never, set as never).tierRows
  assert.deepEqual(row!.lane14, { gold: 50, xp: 0, games: 400 })
  assert.deepEqual(row!.mains, { winRate: .52, games: 80, players: 30 })
})
