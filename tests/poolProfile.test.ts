import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { PersonalHistory, PersonalMatch } from '../src/domains/champions/personal'
import { analyzeProfile, sessionResults, suggestPool } from '../src/domains/champions/pool'
import { counted } from '../src/views/pool/count'
import { addChampion, carryFlexPool, hasSavedPool, pinChampion, poolKey, readChampionPool, removeChampion, saveChampionPool } from '../src/views/pool/storage'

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

function fakeStorage(t: TestContext) {
  const storage = new Map<string, string>()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value),
  } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  return storage
}

test('pools saved before My pool and Draft shared one are joined, and old lists stay in storage', t => {
  const storage = fakeStorage(t)
  const account = ['coach.pool', 'KR', 'Test#KR1', 'Both']
  const key = JSON.stringify(account), role = (name: string) => JSON.stringify([...account, name])
  const ids = (played?: Parameters<typeof readChampionPool>[1]) => readChampionPool(key, played).map(row => row.championId)
  const played = (name: string) => name === 'TOP' ? [98] : name === 'JUNGLE' ? [64] : []

  assert.equal(hasSavedPool(key), false)
  assert.deepEqual(ids(), [])
  assert.deepEqual(ids(played), [98, 64])

  // Only Draft saved: its role list replaces that role's games, and the other roles keep theirs.
  storage.set(role('TOP'), '[86]')
  assert.equal(hasSavedPool(key), true)
  assert.deepEqual(ids(played), [86, 64])

  // Both saved: nothing from either is lost, and games no longer add to it.
  storage.set(key, '[103,86]')
  storage.set(key + '.pins', '[103]')
  storage.set(role('MIDDLE'), '[1,103]')
  assert.deepEqual(readChampionPool(key, played), [
    { championId: 103, pinned: true }, { championId: 86, pinned: false }, { championId: 1, pinned: false }])

  // Removed champions stay removed although the old role lists still hold them.
  assert.ok(saveChampionPool(key, readChampionPool(key, played).filter(row => row.championId !== 86)))
  assert.deepEqual(ids(played), [103, 1])
  assert.equal(storage.get(role('TOP')), '[86]')
  assert.equal(storage.get(role('MIDDLE')), '[1,103]')

  assert.ok(saveChampionPool(key, [...readChampionPool(key), { championId: 86, pinned: false }]))
  assert.deepEqual(ids(played), [103, 1, 86])
  assert.ok(saveChampionPool(key, []))
  assert.deepEqual(ids(played), [])
  // A damaged account list falls back to what else is saved.
  storage.set(key, '{')
  assert.deepEqual(ids(), [86, 1, 103])
})

test('pool edits round-trip in Draft format, keep pins separate and isolate accounts', t => {
  const storage = fakeStorage(t)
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

test('a pool edit names its champion, so it keeps what another tab changed meanwhile', () => {
  const shown = [{ championId: 98, pinned: false }, { championId: 1, pinned: false }]
  const changedElsewhere = addChampion(64)(shown)
  assert.deepEqual(pinChampion(1, true)(changedElsewhere), [
    { championId: 1, pinned: true }, { championId: 98, pinned: false }, { championId: 64, pinned: false }])
  assert.deepEqual(removeChampion(98)(changedElsewhere).map(row => row.championId), [1, 64])
  // Done in both tabs, or on a champion the other tab removed.
  assert.deepEqual(addChampion(64)(changedElsewhere), changedElsewhere)
  assert.deepEqual(pinChampion(5, true)(shown), shown)
})

test('a pool saved for Flex games comes along to both queues, but never replaces one saved there', t => {
  fakeStorage(t)
  const history = { matches, queue: 'Both', account: { gameName: 'Test', tagLine: 'KR1', platform: 'KR' } } as PersonalHistory
  const flex = poolKey({ ...history, queue: 'Flex' }), both = poolKey(history)
  carryFlexPool(history)
  assert.equal(hasSavedPool(both), false)
  const rows = [{ championId: 98, pinned: true }, { championId: 1, pinned: false }]
  saveChampionPool(flex, rows)
  carryFlexPool(history)
  assert.deepEqual(readChampionPool(both), rows)
  assert.deepEqual(readChampionPool(flex), rows)
  saveChampionPool(both, [])
  carryFlexPool(history)
  assert.deepEqual(readChampionPool(both), [])
})

test('counts use the singular for one only', () => {
  assert.deepEqual([0, 1, 1204].map(n => counted(n, 'game')), ['0 games', '1 game', '1,204 games'])
  assert.equal(counted(1, 'game in another queue', 'games in other queues'), '1 game in another queue')
  assert.equal(counted(2, 'game in another queue', 'games in other queues'), '2 games in other queues')
})
