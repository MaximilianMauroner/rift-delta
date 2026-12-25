import assert from 'node:assert/strict'
import test from 'node:test'
import type { PersonalHistory, PersonalMatch } from '../src/domains/champions/personal'
import { analyzeProfile, sessionResults, suggestPool } from '../src/domains/champions/pool'
import { counted } from '../src/views/pool/count'
import { poolKey, readChampionPool, saveChampionPool } from '../src/views/pool/storage'

function match(minutes: number, won: boolean, deaths: number): PersonalMatch {
  return {
    matchId: String(minutes), startedAt: new Date(minutes * 60000).toISOString(), durationSeconds: 1200,
    patch: minutes < 80 ? '16.23' : '16.24', winnerTeamId: won ? 100 : 200, selfIndex: 0,
    participants: [
      { championId: 98, teamId: 100, role: 'TOP', won, deaths },
      { championId: 64, teamId: 100, role: 'JUNGLE', won, playerKey: 'partner', duo: true },
      { championId: 103, teamId: 100, role: 'MIDDLE', won, playerKey: 'teammate' },
      { championId: 86, teamId: 200, role: 'TOP', won: !won },
    ],
  }
}

const matches = [match(110, true, 1), match(0, false, 8), match(30, false, 7)]

test('sessions use a one-hour break after the prior game and only confirmed duos count as partners', () => {
  assert.deepEqual(sessionResults(matches), [{ game: 1, games: 2, wins: 1 }, { game: 2, games: 1, wins: 0 }])
  const report = analyzeProfile(matches, [98], 'KR')
  assert.deepEqual(report.partners, [{ key: 'partner', games: 3, wins: 1 }])
  assert.equal(report.combos.length, 2)
  assert.equal(report.bans[0].championId, 86)
  assert.equal(report.mistakes[0].improved, 1)
  assert.equal(report.patches.length, 2)
  assert.equal(report.strength[0].aboveExpected, null)
  assert.equal(report.observations[0].laneOpponent, '86')
  assert.deepEqual(suggestPool(matches), [98])
})

test('pool edits round-trip in Draft format, keep pins separate and isolate accounts', t => {
  const storage = new Map<string, string>()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value),
  } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const history = { matches, account: { gameName: 'Test', tagLine: 'KR1', platform: 'KR' } } as PersonalHistory
  const key = poolKey(history)
  assert.equal(key, '["coach.pool","KR","Test#KR1","Solo"]')
  const rows = [{ championId: 98, pinned: true }, { championId: 1, pinned: false }]
  assert.ok(saveChampionPool(key, rows))
  assert.deepEqual(readChampionPool(key), rows)
  assert.deepEqual(JSON.parse(storage.get(key)!), [98, 1])
  assert.deepEqual(readChampionPool(key + 'other'), [])
  assert.equal(saveChampionPool(key, [...rows, rows[0]]), false)
  assert.ok(saveChampionPool(key, []))
  assert.deepEqual(readChampionPool(key), [])
})

test('counts use the singular for one only', () => {
  assert.deepEqual([0, 1, 1204].map(n => counted(n, 'game')), ['0 games', '1 game', '1,204 games'])
  assert.equal(counted(1, 'game in another queue', 'games in other queues'), '1 game in another queue')
  assert.equal(counted(2, 'game in another queue', 'games in other queues'), '2 games in other queues')
})
