import assert from 'node:assert/strict'
import test from 'node:test'
import { importOraclesElixirCsv } from '../scripts/rankings/providers/oraclesElixir.ts'
import { importLeaguepediaSnapshot } from '../scripts/rankings/providers/leaguepedia.ts'
import { mergeCommunityMatchSources } from '../src/domains/rankings/internal/evidence/communitySources.ts'
import { resolveCanonicalSeries } from '../src/domains/rankings/internal/evidence/seriesResolver.ts'
import { createMatchHistoryArtifacts, createStaticRankingData, createTeamHistoryArtifacts, snapshotKey } from '../src/domains/rankings/internal/projections/snapshot.ts'

const oracleCsv = [
  'gameid,date,year,league,split,playoffs,game,patch,position,side,teamname,result,kills,totalgold,gamelength',
  'LOLTMNT03_336244,2026-01-15 08:05:23,2026,LCK,Cup,0,1,16.01,team,Blue,Kiwoom DRX,0,7,52005,1783',
  'LOLTMNT03_336244,2026-01-15 08:05:23,2026,LCK,Cup,0,1,16.01,team,Red,Gen.G,1,16,60101,1783',
  'LOLTMNT03_336246,2026-01-15 08:56:47,2026,LCK,Cup,0,2,16.01,team,Blue,Gen.G,1,34,57965,1469',
  'LOLTMNT03_336246,2026-01-15 08:56:47,2026,LCK,Cup,0,2,16.01,team,Red,Kiwoom DRX,0,5,39238,1469',
].join('\n')

const leaguepediaGames = [
  { id: 'LCK/2026 Season/Cup_Week 1_3_1', date: '2026-01-15', datetimeUtc: '2026-01-15 08:05:00',
    event: 'LCK/2026 Season/Cup', patch: '26.01', teamA: 'DRX', teamB: 'Gen.G', winner: 'Gen.G',
    teamAKills: 7, teamBKills: 16, teamAGold: 52005, teamBGold: 60101 },
  { id: 'LCK/2026 Season/Cup_Week 1_3_2', date: '2026-01-15', datetimeUtc: '2026-01-15 08:56:00',
    event: 'LCK/2026 Season/Cup', patch: '26.01', teamA: 'Gen.G', teamB: 'DRX', winner: 'Gen.G',
    teamAKills: 34, teamBKills: 5, teamAGold: 57965, teamBGold: 39238 },
]

function importedSources(csv = oracleCsv) {
  return {
    oracleMatches: importOraclesElixirCsv(csv).matches,
    leaguepediaMatches: importLeaguepediaSnapshot({ matches: leaguepediaGames }).matches,
  }
}

for (const revised of [false, true]) {
  test(`source excerpts resolve to one 2-0 series with synthetic gold revision ${revised}`, () => {
    const sources = importedSources(revised ? oracleCsv.replace('57965', '57966') : oracleCsv)
    const merged = mergeCommunityMatchSources(sources)
    assert.equal(merged.length, 2)
    assert.ok(merged.every((match) => match.sourceProvider === 'oracles-elixir'))
    assert.deepEqual(merged.map((match) => match.sourceMatchId), leaguepediaGames.map((game) => game.id))
    assert.equal(merged[1].teamAGold, revised ? 57966 : 57965)
    const series = resolveCanonicalSeries(merged)
    assert.equal(series.length, 1)
    assert.equal(series[0].games.length, 2)
    assert.equal(series[0].format, 3)
    assert.equal(series[0].state, 'completed')
    assert.equal(series[0].teamA, 'Gen.G')
    assert.deepEqual([series[0].winsA, series[0].winsB], [2, 0])
  })
}

test('Oracle imports only integer game slots from one through five', () => {
  for (const raw of ['1', '2', '3', '4', '5', '', '0', '6', '1.5', 'NaN']) {
    const csv = oracleCsv.replaceAll(',0,1,16.01,', `,0,${raw},16.01,`)
    const [match] = importOraclesElixirCsv(csv).matches
    assert.equal(match.gameNumber, /^[1-5]$/.test(raw) ? Number(raw) : undefined, raw)
  }
})

test('public history preserves the declared Oracle game number for an unlinked game', () => {
  const imported = importOraclesElixirCsv(oracleCsv)
  const data = createStaticRankingData({
    matches: imported.matches.slice(1), teams: imported.teams, rosters: {},
    dataMode: 'scheduled-public-data', generatedAt: '2026-01-16T00:00:00.000Z',
  })
  const pages = Object.values(createMatchHistoryArtifacts(data).pages[data.defaultSnapshotKey])
  assert.equal(pages.flatMap((page) => page.matches)[0]?.gameNumber, 2)
})

test('declared slots require unique candidates in both source directions', () => {
  for (const ambiguousProvider of ['oracle', 'leaguepedia']) {
    const sources = importedSources(oracleCsv.replace('57965', '57966'))
    if (ambiguousProvider === 'oracle') {
      sources.oracleMatches.push(...importOraclesElixirCsv(oracleCsv
        .replaceAll('LOLTMNT03_336246', 'opaque-rematch')
        .replace('57965', '57967')).matches.slice(1))
    } else {
      sources.leaguepediaMatches.push(...importLeaguepediaSnapshot({ matches: [
        { ...leaguepediaGames[1], id: 'LCK/2026 Season/Cup_Rematch_2' },
      ] }).matches)
    }
    const merged = mergeCommunityMatchSources(sources)
    assert.equal(merged.length, 4, ambiguousProvider)
    assert.ok(merged.filter((match) => match.sourceProvider === 'oracles-elixir' && match.sourceGameId !== 'LOLTMNT03_336244')
      .every((match) => match.sourceMatchId === undefined))
  }
})

test('slot links preserve exact-stat reservations in either input order', () => {
  const sources = importedSources()
  const [exact] = importOraclesElixirCsv(oracleCsv.replaceAll('LOLTMNT03_336246', 'opaque-extra')
    .replace('57965', '57966')).matches.slice(1)
  for (const oracleMatches of [[exact, ...sources.oracleMatches], [...sources.oracleMatches, exact]]) {
    for (const leaguepediaMatches of [sources.leaguepediaMatches, [...sources.leaguepediaMatches].reverse()]) {
      const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches })
      assert.equal(merged.length, 3)
      assert.equal(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, leaguepediaGames[1].id)
      assert.equal(merged.find((match) => match.sourceGameId === 'opaque-extra')?.sourceMatchId, undefined)
    }
  }
})

test('different winners, competitions, missing slots, and distant clocks do not establish slot links', () => {
  for (const mismatch of ['winner', 'competition', 'oracle-slot', 'leaguepedia-slot', 'clock']) {
    const sources = importedSources(oracleCsv.replace('57965', '57966'))
    if (mismatch === 'winner') sources.leaguepediaMatches[1].winner = 'DRX'
    if (mismatch === 'competition') sources.leaguepediaMatches[1].league = 'LPL'
    if (mismatch === 'oracle-slot') sources.oracleMatches[1].gameNumber = undefined
    if (mismatch === 'leaguepedia-slot') sources.leaguepediaMatches[1].sourceGameId = 'opaque-leaguepedia'
    if (mismatch === 'clock') sources.leaguepediaMatches[1].datetimeUtc = '2026-01-15T16:00:00Z'
    const merged = mergeCommunityMatchSources(sources)
    assert.equal(merged.length, 3, mismatch)
    assert.equal(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, undefined, mismatch)
  }
})

test('a result-only row without a known duration cannot supply a slot-based series identity', () => {
  const sources = importedSources(oracleCsv.replace('57965', '57966'))
  sources.leaguepediaMatches[1] = importLeaguepediaSnapshot({ matches: [{ ...leaguepediaGames[1],
    teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0,
  }] }).matches[0]
  const merged = mergeCommunityMatchSources(sources)
  assert.equal(merged.length, 2)
  assert.equal(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, undefined)
})

function resultOnlySources() {
  const sources = importedSources(oracleCsv.replace('57965', '57966'))
  sources.leaguepediaMatches[1] = {
    ...sources.leaguepediaMatches[1], dataCompleteness: 'match-result-only',
    teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0, gameLengthSeconds: 1469,
  }
  return sources
}

for (const datetimeUtc of ['2026-01-15T08:56:00Z', '2026-01-15T09:01:47Z']) {
  test(`a unique result-only slot with known duration supplies identity at ${datetimeUtc}`, () => {
    const sources = resultOnlySources()
    sources.leaguepediaMatches[1].datetimeUtc = datetimeUtc
    const original = structuredClone(sources)
    const merged = mergeCommunityMatchSources(sources)
    assert.equal(merged.length, 2)
    const retained = merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')
    assert.deepEqual(retained, { ...original.oracleMatches[1], sourceMatchId: leaguepediaGames[1].id })
    const series = resolveCanonicalSeries(merged)
    assert.equal(series.length, 1)
    assert.equal(series[0].games.length, 2)
    assert.deepEqual([series[0].winsA, series[0].winsB], [2, 0])
    assert.equal(series[0].state, 'completed')
    assert.deepEqual(sources, original)
  })
}

for (const [label, oracleOverrides, leaguepediaOverrides] of [
  ['missing Oracle duration', { gameLengthSeconds: undefined }, {}],
  ['missing Leaguepedia duration', {}, { gameLengthSeconds: undefined }],
  ['missing both durations', { gameLengthSeconds: undefined }, { gameLengthSeconds: undefined }],
  ['different durations', {}, { gameLengthSeconds: 1470 }],
  ['zero durations', { gameLengthSeconds: 0 }, { gameLengthSeconds: 0 }],
  ['negative durations', { gameLengthSeconds: -1 }, { gameLengthSeconds: -1 }],
  ['infinite durations', { gameLengthSeconds: Infinity }, { gameLengthSeconds: Infinity }],
  ['NaN durations', { gameLengthSeconds: NaN }, { gameLengthSeconds: NaN }],
  ['missing Oracle slot', { gameNumber: undefined }, {}],
  ['missing Leaguepedia slot', {}, { sourceGameId: 'opaque-leaguepedia' }],
  ['missing Oracle clock', { datetimeUtc: undefined }, {}],
  ['missing Leaguepedia clock', {}, { datetimeUtc: undefined }],
  ['invalid Oracle clock', { datetimeUtc: 'invalid' }, {}],
  ['invalid Leaguepedia clock', {}, { datetimeUtc: 'invalid' }],
  ['later clock beyond five minutes', {}, { datetimeUtc: '2026-01-15T09:01:47.001Z' }],
  ['earlier clock beyond five minutes', {}, { datetimeUtc: '2026-01-15T08:51:46.999Z' }],
  ['different winner', {}, { winner: 'DRX' }],
  ['different teams', {}, { teamB: 'T1' }],
  ['different league', {}, { league: 'LPL' }],
  ['different season', {}, { season: 2025 }],
  ['different date', {}, { date: '2026-01-16' }],
] as const) {
  test(`a result-only slot cannot supply identity with ${label}`, () => {
    const sources = resultOnlySources()
    sources.oracleMatches[1] = { ...sources.oracleMatches[1], ...oracleOverrides }
    sources.leaguepediaMatches[1] = { ...sources.leaguepediaMatches[1], ...leaguepediaOverrides }
    const merged = mergeCommunityMatchSources(sources)
    const retained = merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')
    assert.deepEqual(retained, sources.oracleMatches[1])
  })
}

test('scored slot links still allow either or both durations to be missing', () => {
  for (const missing of ['oracle', 'leaguepedia', 'both']) {
    const sources = importedSources(oracleCsv.replace('57965', '57966'))
    sources.leaguepediaMatches[1].gameLengthSeconds = 1469
    if (missing !== 'leaguepedia') sources.oracleMatches[1].gameLengthSeconds = undefined
    if (missing !== 'oracle') sources.leaguepediaMatches[1].gameLengthSeconds = undefined
    const merged = mergeCommunityMatchSources(sources)
    assert.equal(merged.length, 2)
    assert.equal(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, leaguepediaGames[1].id)
  }
})

test('result-only Oracle rows cannot anchor a scored Leaguepedia identity', () => {
  const sources = importedSources()
  sources.oracleMatches[1].dataCompleteness = 'match-result-only'
  sources.leaguepediaMatches[1].gameLengthSeconds = 1469
  const merged = mergeCommunityMatchSources(sources)
  assert.equal(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, undefined)
})

test('the result-only marker prevents exact-stat identity without known duration', () => {
  const sources = importedSources()
  sources.leaguepediaMatches[1].dataCompleteness = 'match-result-only'
  const merged = mergeCommunityMatchSources(sources)
  assert.deepEqual(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246'), sources.oracleMatches[1])
})

test('result-only slot links require unique candidates in both directions and input orders', () => {
  for (const ambiguousProvider of ['oracle', 'leaguepedia']) {
    const sources = resultOnlySources()
    if (ambiguousProvider === 'oracle') {
      sources.oracleMatches.push({ ...sources.oracleMatches[1], id: 'oracle-rematch', sourceGameId: 'opaque-rematch', teamAGold: 57967 })
    } else {
      sources.leaguepediaMatches.push({ ...sources.leaguepediaMatches[1], id: 'leaguepedia-rematch', sourceGameId: 'LCK/2026 Season/Cup_Rematch_2' })
    }
    for (const oracleMatches of [sources.oracleMatches, [...sources.oracleMatches].reverse()]) {
      for (const leaguepediaMatches of [sources.leaguepediaMatches, [...sources.leaguepediaMatches].reverse()]) {
        const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches })
        for (const oracle of oracleMatches.filter((match) => match.gameNumber === 2)) {
          assert.deepEqual(merged.find((match) => match.sourceGameId === oracle.sourceGameId), oracle, ambiguousProvider)
        }
      }
    }
  }
})

test('duplicate physical identities with overlapping clocks stay ambiguous in every input order', () => {
  const sources = resultOnlySources()
  const first = { ...sources.oracleMatches[1], datetimeUtc: '2026-01-15T08:56:00Z' }
  const second = { ...first, id: 'later-oracle', sourceGameId: 'later-oracle', datetimeUtc: '2026-01-15T09:04:00Z' }
  const early = { ...sources.leaguepediaMatches[1], datetimeUtc: first.datetimeUtc }
  const overlap = { ...early, datetimeUtc: '2026-01-15T09:00:00Z' }
  for (const oracleMatches of [[first, second], [second, first]]) {
    for (const leaguepediaMatches of [[early, overlap], [overlap, early]]) {
      const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches })
      for (const oracle of oracleMatches) {
        assert.deepEqual(merged.find(match => match.sourceGameId === oracle.sourceGameId), oracle)
      }
    }
  }
})

test('result-only slot links respect exact-stat reservations in both input orders', () => {
  const sources = importedSources()
  sources.oracleMatches.push({ ...sources.oracleMatches[1], id: 'oracle-extra', sourceGameId: 'opaque-extra', teamAGold: 57966 })
  const resultOnly = { ...resultOnlySources().leaguepediaMatches[1], id: 'leaguepedia-extra', sourceGameId: 'LCK/2026 Season/Cup_Extra_2' }
  sources.leaguepediaMatches.push(resultOnly)
  for (const oracleMatches of [sources.oracleMatches, [...sources.oracleMatches].reverse()]) {
    for (const leaguepediaMatches of [sources.leaguepediaMatches, [...sources.leaguepediaMatches].reverse()]) {
      const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches })
      assert.equal(merged.length, 3)
      assert.equal(merged.find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, leaguepediaGames[1].id)
      assert.deepEqual(merged.find((match) => match.sourceGameId === 'opaque-extra'), {
        ...sources.oracleMatches[2], sourceMatchId: resultOnly.sourceGameId,
      })
    }
  }
})

function midnightSweep(firstDate: string, nextDate: string, seriesId = '2026Worlds_PlayIn_Round1_1') {
  return importLeaguepediaSnapshot({ matches: [1, 2, 3].map((game) => ({
    id: `${seriesId}_${game}`,
    date: game === 1 ? firstDate : nextDate,
    datetimeUtc: `${game === 1 ? firstDate : nextDate} ${game === 1 ? '23:30' : game === 2 ? '00:30' : '01:30'}:00`,
    event: 'Worlds 2026 Play-In',
    bestOf: 5,
    teamA: game === 2 ? 'MGN Vikings Esports' : 'FURIA',
    teamB: game === 2 ? 'FURIA' : 'MGN Vikings Esports',
    winner: 'MGN Vikings Esports',
    teamAKills: 10 + game,
    teamBKills: 20 + game,
    teamAGold: 50000 + game,
    teamBGold: 60000 + game,
  })) }).matches.map((match) => ({ ...match, sourceMatchId: match.sourceGameId }))
}

for (const [firstDate, nextDate] of [['2026-10-15', '2026-10-16'], ['2026-12-31', '2027-01-01']]) {
  test(`result-only identities preserve scored games in one series across ${firstDate} and ${nextDate}`, () => {
    const games = midnightSweep(firstDate, nextDate)
    const oracleMatches = games.map((match, index) => ({
      ...match, sourceProvider: 'oracles-elixir' as const, sourceMatchId: undefined,
      sourceGameId: `opaque-midnight-${index}`, gameNumber: index + 1, gameLengthSeconds: 1800 + index,
    }))
    const leaguepediaMatches = games.map((match, index) => ({
      ...match, sourceMatchId: undefined, dataCompleteness: 'match-result-only' as const,
      teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0, gameLengthSeconds: 1800 + index,
    }))
    const original = structuredClone({ oracleMatches, leaguepediaMatches })
    for (const ordered of [leaguepediaMatches, [...leaguepediaMatches].reverse()]) {
      const merged = mergeCommunityMatchSources({ oracleMatches, leaguepediaMatches: ordered })
      assert.equal(merged.length, 3)
      for (const [index, oracle] of oracleMatches.entries()) {
        assert.deepEqual(merged.find((match) => match.sourceGameId === oracle.sourceGameId), {
          ...oracle, sourceMatchId: games[index].sourceGameId, date: firstDate, season: Number(firstDate.slice(0, 4)),
        })
      }
      const series = resolveCanonicalSeries(merged)
      assert.equal(series.length, 1)
      assert.equal(series[0].date, firstDate)
      assert.equal(series[0].games.length, 3)
      assert.deepEqual([series[0].winsA, series[0].winsB], [0, 3])
      assert.equal(series[0].state, 'completed')
    }
    assert.deepEqual({ oracleMatches, leaguepediaMatches }, original)
  })

  test(`explicit source series remains one 0-3 sweep across ${firstDate} and ${nextDate}`, () => {
    const games = midnightSweep(firstDate, nextDate)
    for (const ordered of [games, [...games].reverse()]) {
      const series = resolveCanonicalSeries(ordered)
      assert.equal(series.length, 1)
      assert.equal(series[0].date, firstDate)
      assert.equal(series[0].teamA, 'FURIA')
      assert.equal(series[0].games.length, 3)
      assert.deepEqual([series[0].winsA, series[0].winsB], [0, 3])
      assert.equal(series[0].state, 'completed')
    }
  })
}

test('distinct explicit series IDs keep rematches and seasons separate', () => {
  const games = [
    ...midnightSweep('2026-10-15', '2026-10-16'),
    ...midnightSweep('2026-10-15', '2026-10-16', '2026Worlds_PlayIn_Round1_2'),
    ...midnightSweep('2025-10-15', '2025-10-16', '2025Worlds_PlayIn_Round1_1'),
  ]
  const series = resolveCanonicalSeries(games)
  assert.equal(series.length, 3)
  assert.ok(series.every((item) => item.games.length === 3 && item.winsA === 0 && item.winsB === 3))
})

test('an exact scoreboard in the same slot links games whose start times disagree by up to an hour', () => {
  for (const [datetimeUtc, linked] of [
    ['2026-01-15T09:43:47Z', true], ['2026-01-15T08:20:00Z', true], ['2026-01-15T09:56:48Z', false],
  ] as const) {
    const sources = importedSources()
    sources.leaguepediaMatches[1].datetimeUtc = datetimeUtc
    const merged = mergeCommunityMatchSources(sources)
    assert.equal(merged.find((match) => match.gameNumber === 2)?.sourceMatchId,
      linked ? leaguepediaGames[1].id : undefined, datetimeUtc)
  }
  const revised = importedSources(oracleCsv.replace('57965', '57966'))
  revised.leaguepediaMatches[1].datetimeUtc = '2026-01-15T09:43:47Z'
  assert.equal(mergeCommunityMatchSources(revised)
    .find((match) => match.sourceGameId === 'LOLTMNT03_336246')?.sourceMatchId, undefined)
})

test('an exact scoreboard links one game that the sources date on either side of UTC midnight', () => {
  for (const [oracleTime, leaguepediaTime, games] of [
    ['23:59:00', '2026-01-16T00:01:00Z', 1], ['23:59:00', '2026-01-15T23:57:00Z', 1],
    ['23:30:00', '2026-01-16T00:31:00Z', 2], ['23:59:00', undefined, 2],
  ] as const) {
    const sources = importedSources()
    const oracle = { ...sources.oracleMatches.find((match) => match.gameNumber === 2)!, date: '2026-01-15', datetimeUtc: `2026-01-15T${oracleTime}Z` }
    const leaguepedia = { ...sources.leaguepediaMatches[1], date: leaguepediaTime?.slice(0, 10) ?? '2026-01-16', datetimeUtc: leaguepediaTime }
    const merged = mergeCommunityMatchSources({ oracleMatches: [oracle], leaguepediaMatches: [leaguepedia] })
    assert.equal(merged.length, games, `${oracleTime} and ${leaguepediaTime}`)
  }
})

test('one linked game keeps its unlinked neighbours in the same series', () => {
  for (const linked of [0, 1]) {
    const sources = importedSources()
    sources.leaguepediaMatches = [sources.leaguepediaMatches[linked]]
    for (const oracleMatches of [sources.oracleMatches, sources.oracleMatches.toReversed()]) {
      const merged = mergeCommunityMatchSources({ ...sources, oracleMatches })
      assert.equal(merged.filter((match) => match.sourceMatchId).length, 1)
      assert.deepEqual(resolveCanonicalSeries(merged).map((entry) => [entry.games.length, entry.state]), [[2, 'completed']])
    }
  }
})

test('only a finished group stage of single games replaces the best-of-five guess from a playoffs flag', () => {
  const event = 'Esports World Cup 2026'
  const row = (id: string, index: number, datetimeUtc: string) =>
    ({ ...leaguepediaGames[index], id: `${event}_${id}`, event, datetimeUtc, date: datetimeUtc.slice(0, 10) })
  const opener = row('Group Stage_1_1', 0, leaguepediaGames[0].datetimeUtc)
  const secondGame = row('Group Stage_1_2', 1, leaguepediaGames[1].datetimeUtc)
  const otherLonger = { ...row('Group Stage_2_2', 1, '2026-01-15 12:00:00'), teamA: 'T1', winner: 'T1' }
  const untimed = { ...otherLonger, id: `${event}_Group Stage_2_1`, datetimeUtc: '' }
  const semifinal = { ...row('Semifinals_1_1', 1, '2026-01-16 12:00:00'), teamA: 'T1', winner: 'T1' }
  for (const [label, rows, format, state] of [
    ['finished stage', [opener, semifinal], 1, 'completed'],
    ['running stage', [opener], 5, 'ongoing'],
    ['another match went longer', [opener, otherLonger, semifinal], 5, 'ongoing'],
    ['another match went longer at an unknown time', [opener, { ...otherLonger, datetimeUtc: '' }, semifinal], 5, 'ongoing'],
    ['the stage may still run on the day of the next one', [opener, { ...otherLonger, id: `${event}_Group Stage_2_1`, datetimeUtc: '', date: '2026-01-16' }, semifinal], 5, 'ongoing'],
    ['the next stage has no known time', [opener, { ...semifinal, datetimeUtc: '', date: '2026-01-15' }], 5, 'ongoing'],
    ['the next stage starts at midnight after a day without times', [opener, untimed, { ...semifinal, datetimeUtc: '2026-01-16 00:00:00' }], 1, 'completed'],
    ['the next stage names only the day after a day without times', [opener, untimed, { ...semifinal, datetimeUtc: '', date: '2026-01-16' }], 1, 'completed'],
    ['this match went longer', [opener, secondGame, semifinal], 3, 'completed'],
    ['knockout', [{ ...opener, id: `${event}_Quarterfinals_1_1` }, semifinal], 5, 'ongoing'],
  ] as const) {
    const games = (rows as readonly { id: string }[]).includes(secondGame) ? 5 : 3
    const csv = oracleCsv.split('\n').slice(0, games).join('\n').replaceAll(',LCK,Cup,0,', ',EWC,,1,')
    const series = resolveCanonicalSeries(mergeCommunityMatchSources({
      oracleMatches: importOraclesElixirCsv(csv).matches,
      leaguepediaMatches: importLeaguepediaSnapshot({ matches: [...rows] }).matches,
    })).find((entry) => entry.games.some((match) => match.sourceGameId === 'LOLTMNT03_336244'))
    assert.deepEqual([series?.format, series?.state], [format, state], label)
  }
})

test('games without source IDs retain fallback date grouping', () => {
  const games = midnightSweep('2026-10-15', '2026-10-16')
    .map((match) => ({ ...match, sourceMatchId: undefined, sourceGameId: undefined }))
  const series = resolveCanonicalSeries(games)
  assert.deepEqual(series.map((item) => item.date), ['2026-10-15', '2026-10-16'])
  assert.deepEqual(series.map((item) => item.games.length), [1, 2])
})

test('matching game ID stems across midnight do not establish an uncorroborated provider alias', () => {
  const games = midnightSweep('2026-10-15', '2026-10-16')
    .map((match) => ({ ...match, sourceMatchId: undefined }))
  const merged = mergeCommunityMatchSources({
    oracleMatches: [{ ...games[0], sourceProvider: 'oracles-elixir' }],
    leaguepediaMatches: games.slice(1),
  })
  assert.equal(merged.length, 3)
  const series = resolveCanonicalSeries(merged)
  assert.deepEqual(series.map(({ date, games }) => ({ date, games: games.length })), [
    { date: '2026-10-15', games: 1 }, { date: '2026-10-16', games: 2 },
  ])
})

test('explicit series identifiers ending in a hyphen and number remain distinct across dates', () => {
  const games = midnightSweep('2026-10-15', '2026-10-16').map((match, index) => ({
    ...match, sourceMatchId: `series-${index + 1}`, bestOf: 1, bestOfBasis: 'provider' as const,
  }))
  const series = resolveCanonicalSeries(games)
  assert.equal(series.length, 3)
  assert.ok(series.every((entry) => entry.games.length === 1))
})

test('Leaguepedia series-level identifiers keep the match number', () => {
  const games = midnightSweep('2026-10-15', '2026-10-16').map((match, index) => ({
    ...match, sourceMatchId: `LCK/2026 Season/Cup_Week 1_${index + 1}`,
    bestOf: 1, bestOfBasis: 'provider' as const,
  }))
  const series = resolveCanonicalSeries(games)
  assert.equal(series.length, 3)
  assert.ok(series.every((entry) => entry.games.length === 1))
})

function mixedOfficialSourceSweep() {
  const gameIds = ['LOLTMNT02_478715', 'LOLTMNT02_478718', 'LOLTMNT02_478726']
  const times = ['2026-10-15T23:00:00Z', '2026-10-16T00:06:03.000Z', '2026-10-16T01:01:24.000Z']
  return midnightSweep('2026-10-15', '2026-10-16', '2026 Season World Championship/Play-In_Round 1_2')
    .map((match, index) => ({
      ...match,
      id: gameIds[index],
      sourceProvider: 'oracles-elixir' as const,
      sourceGameId: gameIds[index],
      datetimeUtc: times[index],
      teamA: 'FURIA',
      teamB: 'MVK Esports',
      winner: 'MVK Esports',
      bestOf: index === 0 ? 5 : 3,
      officialMatchId: index === 0 ? '115660588583040710' : undefined,
    }))
}

test('mixed official and full source series identities resolve the pinned FURIA sweep as one 0-3', () => {
  const games = mixedOfficialSourceSweep()
  const original = structuredClone(games)
  for (const ordered of [games, [...games].reverse()]) {
    const series = resolveCanonicalSeries(ordered)
    assert.equal(series.length, 1)
    assert.equal(series[0].id, 'official-match\u0000115660588583040710')
    assert.equal(series[0].date, '2026-10-15')
    assert.equal(series[0].teamA, 'FURIA')
    assert.equal(series[0].teamB, 'MVK Esports')
    assert.equal(series[0].games.length, 3)
    assert.deepEqual([series[0].winsA, series[0].winsB], [0, 3])
    assert.equal(series[0].format, 5)
    assert.equal(series[0].state, 'completed')
    assert.deepEqual(games, original)
  }
})

test('conflicting official identities do not absorb source-only games or join official matches', () => {
  const games = mixedOfficialSourceSweep()
  games[1].officialMatchId = 'different-official-match'
  for (const ordered of [games, [...games].reverse(), [games[1], games[2], games[0]]]) {
    const series = resolveCanonicalSeries(ordered)
    assert.equal(series.length, 3)
    assert.ok(series.every((item) => item.games.length === 1))
    assert.equal(series.find((item) => item.games[0].id === games[2].id)?.id,
      'source-match\u00002026 Season World Championship/Play-In_Round 1_2\u0000FURIA\u0000MVK Esports')
    assert.equal(games[2].officialMatchId, undefined)
  }
})

test('official identity inheritance stays within the source series and canonical team pair', () => {
  const games = mixedOfficialSourceSweep()
  const otherSeries = { ...games[1], id: 'other-series', sourceMatchId: '2026 Season World Championship/Play-In_Round 1_3_2' }
  const otherTeams = { ...games[2], id: 'other-teams', teamA: 'Gen.G' }
  const series = resolveCanonicalSeries([...games, otherSeries, otherTeams])
  assert.equal(series.length, 3)
  assert.equal(series.find((item) => item.id === 'official-match\u0000115660588583040710')?.games.length, 3)
  assert.ok(series.filter((item) => item.id !== 'official-match\u0000115660588583040710')
    .every((item) => item.games.length === 1 && item.id.startsWith('source-match\u0000')))
})

function calendarRolloverSource(lastDatetimeUtc = '2026-01-01T00:30:00Z') {
  return importLeaguepediaSnapshot({ source: 'synthetic calendar rollover fixture', matches: [
    '2025-12-31T23:30:00Z', lastDatetimeUtc,
  ].map((datetimeUtc, index) => ({
    id: `2025 Season World Championship_Bracket_1_${index + 1}`,
    date: datetimeUtc.slice(0, 10), datetimeUtc, event: '2025 Season World Championship',
    teamA: 'T1', teamB: 'Gen.G', winner: 'T1', matchBestOf: 3,
    teamAKills: 20 + index, teamBKills: 10, teamAGold: 60000 + index, teamBGold: 55000,
  })) })
}

test('a New Year series retains every game in its start-year season and checkpoint artifacts', () => {
  const imported = calendarRolloverSource()
  const original = structuredClone(imported.matches)
  const merged = mergeCommunityMatchSources({ oracleMatches: [], leaguepediaMatches: imported.matches })
  const data = createStaticRankingData({ matches: merged, teams: imported.teams, rosters: {}, generatedAt: '2026-01-02T00:00:00Z' })
  const sameDate = calendarRolloverSource('2025-12-31T23:55:00Z')
  const baseline = createStaticRankingData({
    matches: mergeCommunityMatchSources({ oracleMatches: [], leaguepediaMatches: sameDate.matches }),
    teams: sameDate.teams, rosters: {}, generatedAt: '2026-01-02T00:00:00Z',
  })
  const history = createMatchHistoryArtifacts(data)
  const teamHistory = createTeamHistoryArtifacts(data)
  const keys = [data.defaultSnapshotKey,
    snapshotKey({ season: '2025', event: 'All', region: 'All' }),
    snapshotKey({ season: '2025', event: 'All', region: 'All', checkpoint: 'split-3' }),
  ]
  for (const key of keys) {
    const snapshot = data.snapshots[key]
    assert.equal(snapshot.matchCount, 2, key)
    assert.equal(history.index.scopeIndex[key].gameCount, 2, key)
    const games = Object.values(history.pages[key]).flatMap((page) => page.matches)
    assert.deepEqual(games.map((game) => game.id).sort(), original.map((game) => game.sourceGameId).sort(), key)
    assert.equal(new Set(games.map((game) => game.id)).size, 2)
    const standing = snapshot.standings.find(({ team }) => team === 'T1')!
    assert.deepEqual(standing.history.map((point) => point.ratingUpdate.updateUnit), ['series-member-no-team-update', 'series-atomic'])
    assert.ok(standing.history.at(-1)!.delta > 0)
    assert.deepEqual(snapshot.standings.map(({ team, baseRating, rating }) => ({ team, baseRating, rating })),
      baseline.snapshots[key].standings.map(({ team, baseRating, rating }) => ({ team, baseRating, rating })))
    assert.deepEqual(teamHistory.shards[key], createTeamHistoryArtifacts(baseline).shards[key])
  }
  assert.deepEqual(data.filterOptions.seasons, ['All', '2025'])
  assert.deepEqual(merged.map(({ date, season }) => ({ date, season })), [
    { date: '2025-12-31', season: 2025 }, { date: '2025-12-31', season: 2025 },
  ])
  assert.deepEqual(merged.map(({ datetimeUtc, sourceGameId, sourceUrl, sourceProvider }) => ({ datetimeUtc, sourceGameId, sourceUrl, sourceProvider })),
    original.map(({ datetimeUtc, sourceGameId, sourceUrl, sourceProvider }) => ({ datetimeUtc, sourceGameId, sourceUrl, sourceProvider })))
  assert.deepEqual(imported.matches, original)
})

test('New Year normalization preserves a provider competition season that was not calendar-aligned', () => {
  const imported = calendarRolloverSource()
  for (const season of [2024, 2026]) {
    const games = imported.matches.map((match) => ({ ...match, sourceProvider: 'oracles-elixir' as const, season }))
    const merged = mergeCommunityMatchSources({ oracleMatches: games, leaguepediaMatches: [] })
    assert.deepEqual(merged.map((match) => match.season), [season, season])
    assert.deepEqual(merged.map((match) => match.date), ['2025-12-31', '2025-12-31'])
  }
})
