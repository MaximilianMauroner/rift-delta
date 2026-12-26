import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalSeriesForMatches, resolveCanonicalSeries } from '../src/domains/rankings/internal/evidence/seriesResolver.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'

test('canonical resolver represents a trusted Bo2 tie as a completed neutral series', () => {
  const series = resolveCanonicalSeries([
    fixture({ id: 'bo2-game-2', sourceGameId: 'bo2_game_2', winner: 'Beta', bestOf: 2, bestOfBasis: 'provider' }),
    fixture({ id: 'bo2-game-1', sourceGameId: 'bo2_game_1', winner: 'Alpha', bestOf: 2, bestOfBasis: 'provider' }),
  ])[0]

  assert.ok(series)
  assert.equal(series.format, 2)
  assert.equal(series.formatBasis, 'provider')
  assert.equal(series.outcomeA, 0.5)
  assert.equal(series.state, 'completed')
  assert.deepEqual(series.games.map((match) => match.id), ['bo2-game-1', 'bo2-game-2'])
})

test('score inference overrides an untrusted playoff Bo5 fallback', () => {
  for (const winners of [['Alpha', 'Alpha'], ['Alpha', 'Beta', 'Alpha']]) {
    const series = resolveCanonicalSeries(winners.map((winner, index) => fixture({
      id: `fallback-${winners.length}-${index + 1}`,
      sourceGameId: `fallback-${winners.length}_game_${index + 1}`,
      winner,
      bestOf: 5,
      bestOfBasis: 'fallback',
    })))[0]
    assert.equal(series?.format, 3)
    assert.equal(series?.formatBasis, 'score-inferred')
    assert.equal(series?.state, 'completed')
  }
})

test('fallback Bo1 rows stay grouped so source scores can prove a series format', () => {
  const series = resolveCanonicalSeries([
    fixture({ id: 'fallback-bo1-2', sourceGameId: 'opaque-b', winner: 'Beta', bestOf: 1, bestOfBasis: 'fallback' }),
    fixture({ id: 'fallback-bo1-1', sourceGameId: 'opaque-a', winner: 'Alpha', bestOf: 1, bestOfBasis: 'fallback' }),
    fixture({ id: 'fallback-bo1-3', sourceGameId: 'opaque-c', winner: 'Alpha', bestOf: 1, bestOfBasis: 'fallback' }),
  ])[0]

  assert.equal(series?.format, 3)
  assert.equal(series?.formatBasis, 'score-inferred')
  assert.equal(series?.state, 'completed')
})

test('an ambiguous fallback 1-1 group is not treated as a completed Bo2', () => {
  const series = resolveCanonicalSeries([
    fixture({ id: 'fallback-tie-a', sourceGameId: 'opaque-tie-a', winner: 'Alpha', bestOf: 1, bestOfBasis: 'fallback' }),
    fixture({ id: 'fallback-tie-b', sourceGameId: 'opaque-tie-b', winner: 'Beta', bestOf: 1, bestOfBasis: 'fallback' }),
  ])[0]

  assert.equal(series?.format, 1)
  assert.equal(series?.formatBasis, 'fallback')
  assert.equal(series?.state, 'unknown')
})

test('a fallback 2-2 prefix cannot become a completed Bo3', () => {
  const series = resolveCanonicalSeries(['Alpha', 'Beta', 'Alpha', 'Beta'].map((winner, index) => fixture({
    id: `prefix-${index}`, sourceGameId: `prefix_game_${index + 1}`, winner, bestOf: 1, bestOfBasis: 'fallback',
  })))[0]
  assert.equal(series.format, 5)
  assert.equal(series.state, 'ongoing')
})

test('a trusted format with an impossible winning score stays unknown', () => {
  for (const basis of ['official', 'provider'] as const) {
    for (const entry of [
      { bestOf: 3, winners: ['Alpha', 'Alpha', 'Alpha'] },
      { bestOf: 2, winners: ['Alpha', 'Beta', 'Alpha'] },
      { bestOf: 5, winners: ['Alpha', 'Alpha', 'Alpha', 'Alpha'] },
    ]) {
      const series = resolveCanonicalSeries(entry.winners.map((winner, index) => fixture({
        id: `invalid-${index}`, sourceGameId: `invalid_game_${index + 1}`, winner, bestOf: entry.bestOf, bestOfBasis: basis,
      })))[0]
      assert.equal(series.format, entry.bestOf)
      assert.equal(series.formatBasis, basis)
      assert.equal(series.formatConfidence, 'high')
      assert.equal(series.state, 'unknown')
    }
  }
})

test('canonical resolver distinguishes completed Bo3 and Bo5 scores from incomplete series', () => {
  const cases = [
    { id: 'bo3-2-1', bestOf: 3, winners: ['Alpha', 'Beta', 'Alpha'], state: 'completed' },
    { id: 'bo5-3-0', bestOf: 5, winners: ['Alpha', 'Alpha', 'Alpha'], state: 'completed' },
    { id: 'bo5-3-2', bestOf: 5, winners: ['Alpha', 'Beta', 'Alpha', 'Beta', 'Alpha'], state: 'completed' },
    { id: 'bo3-1-1', bestOf: 3, winners: ['Alpha', 'Beta'], state: 'ongoing' },
  ] as const

  for (const entry of cases) {
    const series = resolveCanonicalSeries(entry.winners.map((winner, index) => fixture({
      id: `${entry.id}-${index + 1}`,
      sourceGameId: `${entry.id}_game_${index + 1}`,
      winner,
      bestOf: entry.bestOf,
      bestOfBasis: 'provider',
    })))[0]
    assert.equal(series?.format, entry.bestOf)
    assert.equal(series?.state, entry.state)
  }
})

test('official ids separate same-team same-day series and orientation swaps stay canonical', () => {
  const matches = [
    fixture({ id: 'official-a', officialMatchId: 'series-a', winner: 'Alpha' }),
    fixture({ id: 'official-b', officialMatchId: 'series-b', teamA: 'Beta', teamB: 'Alpha', winner: 'Beta' }),
  ]
  const resolved = resolveCanonicalSeries(matches)

  assert.equal(resolved.length, 2)
  assert.deepEqual(resolved.map((series) => [series.teamA, series.teamB]), [['Alpha', 'Beta'], ['Alpha', 'Beta']])
  assert.notEqual(resolved[0]?.id, resolved[1]?.id)
})

test('one canonical series tolerates swapped raw sides and known team aliases', () => {
  const series = resolveCanonicalSeries([
    fixture({ id: 'swapped-1', officialMatchId: 'swapped-series', teamA: 'LYON (2024 American Team)', teamB: 'Beta', winner: 'LYON (2024 American Team)', bestOf: 3 }),
    fixture({ id: 'swapped-2', officialMatchId: 'swapped-series', teamA: 'Beta', teamB: 'LYON', winner: 'Beta', bestOf: 3 }),
    fixture({ id: 'swapped-3', officialMatchId: 'swapped-series', teamA: 'LYON', teamB: 'Beta', winner: 'LYON', bestOf: 3 }),
  ])[0]

  assert.ok(series)
  assert.equal(series.games.length, 3)
  assert.deepEqual([series.winsA, series.winsB].sort(), [1, 2])
  assert.equal(series.state, 'completed')
})

test('interleaved provider rows and every row permutation resolve identically', () => {
  const matches = [
    fixture({ id: 'a-2', sourceGameId: 'a_game_2', winner: 'Beta', bestOf: 3 }),
    fixture({ id: 'b-1', sourceGameId: 'b_game_1', teamA: 'Gamma', teamB: 'Delta', winner: 'Gamma', bestOf: 3 }),
    fixture({ id: 'a-1', sourceGameId: 'a_game_1', winner: 'Alpha', bestOf: 3 }),
    fixture({ id: 'b-2', sourceGameId: 'b_game_2', teamA: 'Gamma', teamB: 'Delta', winner: 'Gamma', bestOf: 3 }),
    fixture({ id: 'a-3', sourceGameId: 'a_game_3', winner: 'Alpha', bestOf: 3 }),
  ]
  const expected = JSON.stringify(resolveCanonicalSeries(matches))

  for (const permutation of permutations(matches)) {
    assert.equal(JSON.stringify(resolveCanonicalSeries(permutation)), expected)
  }
  assert.equal(canonicalSeriesForMatches(matches).size, matches.length)
})

const lateGame = (gameNumber: number | undefined, datetimeUtc: string, winner = 'Alpha') => fixture({
  id: `late-${datetimeUtc}`, sourceGameId: `opaque-${datetimeUtc}`, date: datetimeUtc.slice(0, 10),
  datetimeUtc, gameNumber, winner, bestOf: 5, bestOfBasis: 'fallback',
})

test('consecutive game numbers keep an unlinked series whole across UTC midnight', () => {
  const games = [
    lateGame(1, '2026-07-01T22:04:00Z', 'Beta'), lateGame(2, '2026-07-01T22:53:00Z'), lateGame(3, '2026-07-01T23:44:00Z'),
    lateGame(4, '2026-07-02T00:40:00Z', 'Beta'), lateGame(5, '2026-07-02T01:32:00Z'),
  ]
  for (const input of [games, games.toReversed()]) {
    const series = resolveCanonicalSeries(input)
    assert.deepEqual(series.map(({ date, winsA, winsB, state }) => ({ date, winsA, winsB, state })),
      [{ date: '2026-07-01', winsA: 3, winsB: 2, state: 'completed' }])
  }
})

test('an unlinked game after midnight stays separate without a direct continuation', () => {
  const first = [lateGame(1, '2026-07-01T22:00:00Z'), lateGame(2, '2026-07-01T23:00:00Z')]
  for (const [label, next] of [
    ['restarted numbers', lateGame(1, '2026-07-02T00:10:00Z')],
    ['skipped number', lateGame(4, '2026-07-02T00:10:00Z')],
    ['missing number', lateGame(undefined, '2026-07-02T00:10:00Z')],
    ['long gap', lateGame(3, '2026-07-02T02:00:01Z')],
  ] as const) {
    assert.deepEqual(resolveCanonicalSeries([...first, next]).map((entry) => entry.games.length), [2, 1], label)
  }
  const rematch = [1, 2, 3].map((number) => lateGame(number, `2026-07-02T1${number}:00:00Z`))
  assert.deepEqual(resolveCanonicalSeries([...first, lateGame(3, '2026-07-02T00:10:00Z'), ...rematch])
    .map((entry) => entry.games.length), [3, 3])
})

test('a game is not added to a series that has ended, to another phase or between two different series', () => {
  const game = (gameNumber: number, datetimeUtc: string, overrides: Partial<MatchRecord> = {}) =>
    ({ ...lateGame(gameNumber, datetimeUtc), ...overrides })
  const bo3 = { bestOf: 3, bestOfBasis: 'provider' } as const
  const linkedA = { sourceMatchId: 'series-a-game-1' }, linkedB = { sourceMatchId: 'series-b-game-3' }
  for (const [label, games, expected] of [
    ['decided best-of-three', [game(1, '2026-07-01T22:30:00Z', bo3), game(2, '2026-07-01T23:25:00Z', bo3),
      game(3, '2026-07-02T00:15:00Z', { winner: 'Beta' })], [2, 1]],
    ['decided by the format of the next game', [game(1, '2026-07-01T22:30:00Z'), game(2, '2026-07-01T23:25:00Z'),
      game(3, '2026-07-02T00:15:00Z', { ...bo3, winner: 'Beta' })], [2, 1]],
    ['other phase', [game(1, '2026-07-01T22:30:00Z', { phase: 'Group Stage' }), game(2, '2026-07-01T23:25:00Z', { phase: 'Group Stage' }),
      game(3, '2026-07-02T00:15:00Z', { phase: 'Finals' })], [2, 1]],
    ['regular season and a final', [game(1, '2026-07-01T23:25:00Z', { phase: 'Regular season' }),
      game(2, '2026-07-02T00:15:00Z', { phase: 'Finals' })], [1, 1]],
    ['source flag and detailed phase', [game(1, '2026-07-01T23:25:00Z', { phase: 'Playoffs' }),
      game(2, '2026-07-02T00:15:00Z', { phase: 'Semifinals' })], [2]],
    ['between two series IDs', [game(1, '2026-07-01T20:00:00Z', linkedA), game(2, '2026-07-01T21:00:00Z'),
      game(3, '2026-07-01T22:00:00Z', linkedB)], [1, 1, 1]],
    ['undecided best-of-three', [game(1, '2026-07-01T22:30:00Z', bo3), game(2, '2026-07-01T23:25:00Z', { ...bo3, winner: 'Beta' }),
      game(3, '2026-07-02T00:15:00Z', bo3)], [3]],
  ] as const) {
    for (const input of [games, games.toReversed()]) {
      assert.deepEqual(resolveCanonicalSeries(input).map((entry) => entry.games.length), expected, label)
    }
  }
})

test('Leaguepedia match IDs keep a Bo1-guessed series whole across UTC midnight and rematches apart', () => {
  const game = (id: string, datetimeUtc: string) => fixture({
    id: `leaguepedia-${id}`, sourceProvider: 'leaguepedia-cargo', sourceGameId: id,
    date: datetimeUtc.slice(0, 10), datetimeUtc, bestOf: 1, bestOfBasis: 'fallback',
  })
  const series = resolveCanonicalSeries([
    game('LCS/2026 Season/Summer Season_Week 3_2_1', '2026-08-08T23:25:00Z'),
    game('LCS/2026 Season/Summer Season_Week 3_2_2', '2026-08-09T00:22:00Z'),
    game('LCS/2026 Season/Summer Season_Week 3_5_1', '2026-08-09T03:00:00Z'),
  ])
  assert.deepEqual(series.map(({ date, format, state, games }) => ({ date, format, state, games: games.length })), [
    { date: '2026-08-08', format: 3, state: 'completed', games: 2 },
    { date: '2026-08-09', format: 1, state: 'completed', games: 1 },
  ])
})

function fixture(overrides: Partial<MatchRecord>): MatchRecord {
  return {
    id: 'game-1',
    sourceProvider: 'oracles-elixir',
    sourceGameId: 'series_game_1',
    date: '2026-07-01',
    season: 2026,
    event: 'Fixture',
    phase: 'Playoffs',
    region: 'LCK',
    league: 'LCK',
    patch: '26.13',
    bestOf: 1,
    bestOfBasis: 'provider',
    tier: 'regional-regular',
    teamA: 'Alpha',
    teamB: 'Beta',
    winner: 'Alpha',
    teamAKills: 10,
    teamBKills: 5,
    teamAGold: 50000,
    teamBGold: 45000,
    ...overrides,
  }
}

function permutations<T>(values: T[]): T[][] {
  if (values.length <= 1) return [values]
  return values.flatMap((value, index) => permutations([
    ...values.slice(0, index),
    ...values.slice(index + 1),
  ]).map((rest) => [value, ...rest]))
}
