import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createRatingReplayContext, materializeRankingModel, replayRatingDates } from '../src/domains/rankings/build.ts'
import { mergeCommunityMatchSources } from '../src/domains/rankings/internal/evidence/communitySources.ts'
import { resolveCanonicalSeries } from '../src/domains/rankings/internal/evidence/seriesResolver.ts'
import type { MatchRecord } from '../src/domains/rankings/types.ts'
import {
  compareSeriesPassResponse, encodeSeriesPassRequest, MAX_BATCH_BYTES, numberBits, readBounded, runSeriesPassShadow,
  seriesPassDateResponseBytes, sha256,
} from '../tools/audit/series-pass-shadow.ts'
import {
  game, observe, preparedDates, profiles, roster, rosterContinuityDate, seedRosterContinuityContext, sparseDate, variedGames,
} from './seriesPassFixtures.ts'
import { crossMidnightReviewCases, crossMidnightTeams } from './fixtures/crossMidnightReviewCases.ts'
import { retentionHistory, supportedRetentionDate } from './supportedRosterRetentionFixtures.ts'

const binary = process.env.RANKING_COMPUTE_TEST_BINARY
const artifactRoot = resolve('.agents/artifacts/series-pass-tests')
async function temporary() {
  await mkdir(artifactRoot, { recursive: true })
  return mkdtemp(join(artifactRoot, 'run-'))
}
function responseFor(captures: ReturnType<typeof observe>['captures'], request: Buffer) {
  const encode = (value: unknown, indexes = false): unknown => {
    if (typeof value === 'number') return indexes ? value : numberBits(value)
    if (Array.isArray(value)) return value.map((item) => encode(item, indexes))
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value)
      const source = entries.length === 1 && entries[0][0] === 'member'
      return Object.fromEntries(entries.map(([key, child]) => [key, encode(child, indexes || source || key === 'inserted')]))
    }
    return value
  }
  return {
    schema: 'series-pass-response-v2', requestSha256: sha256(request), model: JSON.parse(request.toString()).model,
    dates: captures.map((capture) => encode(capture.expected)),
  }
}

test('native matches proven upgrade preservation and unproven or weaker lineup shrink', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    for (const [name, history] of [['upgrade', retentionHistory()], ['weaker', retentionHistory(0.1)],
      ['equal', retentionHistory(0.5)], ['missing', []]] as const) {
      const { capture } = supportedRetentionDate([...history])
      assert.equal(capture.expected.series[0].continuity[1].rating, name === 'upgrade' ? 1900 : 1720)
      const result = await runSeriesPassShadow({ captures: [capture], binaryPath: binary!, outputDir: join(root, name) })
      assert.equal(result.mismatches, 0)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native agrees on roster-retained result expectations without same-day result leakage', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    for (const [winner, unchanged, prepare] of [['Alpha', false], ['Beta', false], ['Alpha', true], ['Alpha', false, seedRosterContinuityContext]] as const) {
      const { capture } = rosterContinuityDate(winner, unchanged, prepare)
      const result = await runSeriesPassShadow({ captures: [capture], binaryPath: binary!,
        outputDir: join(root, `${winner}-${unchanged}-${Boolean(prepare)}`) })
      assert.equal(result.series, 5)
      assert.equal(result.mismatches, 0)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the real date observer is detached and leaves checkpoints and materialized rankings unchanged', () => {
  const matches = variedGames()
  const context = createRatingReplayContext(structuredClone(matches), structuredClone(profiles))
  const baseline = replayRatingDates({ context, replayMatches: context.authoritativeMatches })
  const observed = observe(matches)
  assert.deepStrictEqual(observed.state, baseline)
  assert.deepStrictEqual(materializeRankingModel(observed), materializeRankingModel({ context, state: baseline }))
  const { captures } = observed
  assert.equal(captures.length, 7)
  const date = captures[1]
  assert.equal(date.frame.series.length, 2)
  assert.equal(date.expected.series[1].continuity[0].rosterContinuity, 0)
  assert.notEqual(date.expected.series[0].members[0].sides[0].localExecutionRating,
    date.expected.series[1].members[0].sides[0].localExecutionBefore)
  assert.equal(date.expected.series[0].members[0].sides[0].snapshotRating,
    date.expected.series[1].members[0].sides[0].snapshotRating)
  const emptyPatch = date.expected.series[1].members[0].sideSamples
  assert.deepEqual(emptyPatch.map(([key]) => key), ['all', 'all'])
  assert.equal(emptyPatch[1][1].total, emptyPatch[0][1].total + 1)
  assert.equal(captures[3].expected.series[0].outcomeA, 0.5)
  assert.equal(captures[3].expected.series[0].members.at(-1)!.leagueHistory.length, 0)
  assert.equal(captures[4].expected.series[0].state, 'ongoing')
  assert.equal(captures[5].expected.teams[0].lastRoster, 'prior')
  assert.equal(captures[6].expected.series[0].state, 'unknown')
  assert.throws(() => { (date.frame.teams[0] as { rating: number }).rating = 999 })
  assert.throws(() => { (date.expected.series[0].members as unknown[]).push({}) })
  observed.state.ratings.set('Alpha', 999)
  assert.notEqual(date.expected.teams[0].rating, 999)
  assert.throws(() => replayRatingDates({ context, replayMatches: [matches[1]] }), /complete authoritative UTC date/)
})

test('the comparator checks every member and final state field, bits, presence and order', () => {
  const { captures } = observe(variedGames())
  const request = encodeSeriesPassRequest(captures.map((capture) => capture.frame))
  assert(!request.includes('"expected":') && !request.includes('executionDelta') && !request.includes('components'))
  const result = compareSeriesPassResponse(responseFor(captures, request), captures, request)
  assert.equal(result.members, variedGames().length)
  assert(result.memberNumericFields > result.members * 100)
  assert(result.stateNumericFields > 0)
  const original = JSON.stringify(responseFor(captures, request))
  const mutations = [
    (value: ReturnType<typeof JSON.parse>) => { value.dates.pop() },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[1].series.reverse() },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[1].series[0].members[0].sides[0].executionDelta = numberBits(-0) },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[1].series[0].members[0].sides[0].previousComponents.momentum = 'NaN' },
    (value: ReturnType<typeof JSON.parse>) => { delete value.dates[1].teams[0].lastPatch },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[0].leagues[0].lastEvent = '' },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[1].series[0].members[0].sides[0].wins = 1 },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[1].series[1].members[0].sideSamples.reverse() },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[2].inserted.leagues.lastEvents.reverse() },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[0].teams[0].latestRatingUpdate.member.side = 1 },
    (value: ReturnType<typeof JSON.parse>) => { value.dates[1].extra = true },
    (value: ReturnType<typeof JSON.parse>) => { value.model.configHash = 'wrong' },
    (value: ReturnType<typeof JSON.parse>) => { value.requestSha256 = 'wrong' },
  ]
  for (const mutate of mutations) {
    const response = JSON.parse(original)
    mutate(response)
    assert.throws(() => compareSeriesPassResponse(response, captures, request))
  }
})

test('native series pass matches actual replay calculations, state and inserted map order', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const { captures } = observe(variedGames(), (state) => {
      state.ratings.set('Alpha', 1651.25)
      state.executionRatings.set('Alpha', 1400.125)
      state.momentums.set('Alpha', -0)
      state.wins.set('Alpha', 4)
      state.losses.set('Alpha', 15)
      state.factorSums.delete('Alpha')
      state.factorCounts.delete('Alpha')
      state.lastRosterByTeam.set('Alpha', roster('Alpha'))
    })
    const result = await runSeriesPassShadow({ captures, binaryPath: binary!, outputDir: join(root, 'parity') })
    assert.equal(result.members, variedGames().length)
    assert.equal(result.seriesResultFields, result.series * 24)
    assert.equal(result.mismatches, 0)
    assert.deepEqual(captures[0].expected.inserted.teams.factorSums, [0])
    console.log(JSON.stringify({ synthetic: true, ...result, batches: result.batches.length }))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native series IDs may repeat across UTC midnight and signed zero survives a skipped write', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const matches = ['2026-01-01T23:50:00Z', '2026-01-02T00:30:00Z'].map((datetimeUtc, index) => game(`midnight_game_${index + 1}`, {
      sourceMatchId: 'midnight', date: datetimeUtc.slice(0, 10), datetimeUtc, bestOf: 3,
      teamARoster: undefined, teamBRoster: undefined, teamAKills: 0, teamBKills: 0, teamAGold: 0, teamBGold: 0,
      winner: 'Beta',
    }))
    const { captures } = observe(matches, (state) => state.executionRatings.set('Alpha', 1184))
    assert.equal(captures[0].frame.series[0].seriesId, captures[1].frame.series[0].seriesId)
    assert(Object.is(captures[0].expected.series[0].members[0].sides[0].executionDelta, -0))
    assert.equal(captures[0].expected.teams[0].executionRating, 1184)
    assert.equal(captures[0].expected.series[0].members[0].sides[0].seriesDelta, 0)
    await runSeriesPassShadow({ captures, binaryPath: binary!, outputDir: join(root, 'midnight') })
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const merged of [false, true]) {
  test(`native CLI preserves real replay parity for ${merged ? 'a merged' : 'an unmerged'} series crossing UTC midnight`, { skip: !binary }, async () => {
    const teams = crossMidnightTeams
    const matches: MatchRecord[] = ['2026-01-01T23:50:00Z', '2026-01-02T00:30:00Z'].map((datetimeUtc, index) => ({
      id: `series_game_${index + 1}`, sourceGameId: `series_game_${index + 1}`,
      sourceProvider: 'oracles-elixir', dataCompleteness: 'scoreboard-game-stats',
      date: datetimeUtc.slice(0, 10), datetimeUtc, season: 2026,
      event: 'LCK 2026 Spring', phase: 'Regular season', region: 'LCK', league: 'LCK', patch: '26.1', bestOf: 3,
      tier: 'regional-regular', teamA: 'Alpha', teamB: 'Beta', winner: 'Alpha', teamAKills: 20, teamBKills: 12,
      teamAGold: 65000, teamBGold: 59000,
    }))
    const replayMatches = merged ? mergeCommunityMatchSources({ oracleMatches: matches, leaguepediaMatches: [] }) : matches
    const baselineContext = createRatingReplayContext(structuredClone(replayMatches), structuredClone(teams))
    const baseline = replayRatingDates({ context: baselineContext, replayMatches: baselineContext.authoritativeMatches })
    const { context, state, captures } = observe(replayMatches, undefined, teams)
    const seriesId = 'source-game-series\u0000oracles-elixir\u0000series'
    assert.deepEqual(captures.map(({ frame: date }) => ({
      utcDate: date.utcDate, authoritativeMatchIds: date.authoritativeMatchIds,
      series: date.series.map(({ seriesId, members }) => ({ seriesId, matchIds: members.map(({ matchId }) => matchId) })),
    })), merged ? [
      { utcDate: '2026-01-01', authoritativeMatchIds: ['series_game_1', 'series_game_2'], series: [{ seriesId, matchIds: ['series_game_1', 'series_game_2'] }] },
    ] : [
      { utcDate: '2026-01-01', authoritativeMatchIds: ['series_game_1'], series: [{ seriesId, matchIds: ['series_game_1'] }] },
      { utcDate: '2026-01-02', authoritativeMatchIds: ['series_game_2'], series: [{ seriesId, matchIds: ['series_game_2'] }] },
    ])
    const root = await temporary()
    try {
      const result = await runSeriesPassShadow({ captures, binaryPath: binary!, outputDir: join(root, 'midnight') })
      assert.equal(result.dates, merged ? 1 : 2)
      assert.equal(result.series, merged ? 1 : 2)
      assert.equal(result.seriesResultFields, merged ? 24 : 48)
      assert.equal(result.mismatches, 0)
      assert.deepStrictEqual(state, baseline)
      assert.deepStrictEqual(materializeRankingModel({ context, state }), materializeRankingModel({ context: baselineContext, state: baseline }))
      if (merged) assert.ok(materializeRankingModel({ context, state }).standings.find(({ team }) => team === 'Alpha')!.baseRating > 1500)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}

for (const scenario of crossMidnightReviewCases()) {
  test(`native replay and season history preserve ${scenario.name}`, { skip: !binary }, async () => {
    const matches = mergeCommunityMatchSources(structuredClone(scenario.complete))
    const sameDateMatches = mergeCommunityMatchSources(structuredClone(scenario.sameDate))
    const scoped = matches.filter((match) => match.season === scenario.season && match.date.startsWith(`${scenario.season}-`))
    assert.equal(scoped.length, scenario.seriesGameCounts.reduce((sum, count) => sum + count, 0))
    const resolved = resolveCanonicalSeries(matches)
    assert.deepEqual(resolved.map(({ date }) => date), scenario.seriesDates)
    assert.deepEqual(resolved.map(({ games }) => games.length), scenario.seriesGameCounts)
    assert.ok(resolved.every(({ state }) => state === 'completed'))
    const root = await temporary()
    try {
      for (const [scope, games] of [['global', matches], ['season', scoped]] as const) {
        const { context, state, captures } = observe(games, undefined, crossMidnightTeams)
        const result = await runSeriesPassShadow({ captures, binaryPath: binary!, outputDir: join(root, scope) })
        assert.equal(result.members, games.length)
        assert.equal(result.series, scenario.seriesGameCounts.length)
        assert.equal(result.seriesResultFields, scenario.seriesGameCounts.length * 24)
        assert.equal(result.mismatches, 0)
        const model = materializeRankingModel({ context, state })
        const unobservedContext = createRatingReplayContext(structuredClone(games), structuredClone(crossMidnightTeams))
        const unobservedState = replayRatingDates({ context: unobservedContext, replayMatches: unobservedContext.authoritativeMatches })
        assert.deepStrictEqual(state, unobservedState)
        assert.deepStrictEqual(model, materializeRankingModel({ context: unobservedContext, state: unobservedState }))
        const baselineContext = createRatingReplayContext(sameDateMatches, structuredClone(crossMidnightTeams))
        const baselineState = replayRatingDates({ context: baselineContext, replayMatches: baselineContext.authoritativeMatches })
        const baseline = materializeRankingModel({ context: baselineContext, state: baselineState })
        assert.deepEqual(model.standings, baseline.standings)
        for (const standing of model.standings) {
          const updates = standing.history.filter((point) => point.ratingUpdate.updateUnit === 'series-atomic')
          assert.equal(updates.length, scenario.seriesGameCounts.length)
          assert.ok(updates.every((point) => point.delta !== 0))
          if (scenario.name === 'ordinal-rematch') {
            assert.deepEqual(updates.map((point) => point.source.officialMatchId),
              ['synthetic-official-round-1', 'synthetic-official-round-2'])
          }
        }
        console.log(JSON.stringify({ scenario: scenario.name, scope, ...result }))
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}

test('a normalized series can start with an untimed source member before its timestamped members', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const matches = mergeCommunityMatchSources({ oracleMatches: [
      game('untimed-1', { sourceMatchId: 'untimed', bestOf: 3, gameNumber: 1, datetimeUtc: undefined }),
      game('untimed-2', { sourceMatchId: 'untimed', bestOf: 3, gameNumber: 2,
        date: '2026-01-02', datetimeUtc: '2026-01-02T00:30:00Z' }),
    ], leaguepediaMatches: [] })
    const { captures } = observe(matches)
    assert.equal(captures.length, 1)
    assert.equal(captures[0].frame.utcDate, '2026-01-01')
    assert.deepEqual(captures[0].frame.series[0].members.map(({ ordering }) => ordering.datetimeUtc), ['2026-01-02T00:30:00Z', null])
    const result = await runSeriesPassShadow({ captures, binaryPath: binary!, outputDir: join(root, 'untimed') })
    assert.equal(result.members, 2)
    assert.equal(result.mismatches, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const fixtureUrl = new URL('./fixtures/rankingComputeSeriesPass.json', import.meta.url)

test('the native unit fixture is the Node observation of a series start and three date starts', async () => {
  const captures = [sparseDate(), ...preparedDates()]
  const request = encodeSeriesPassRequest(captures.map((capture) => capture.frame))
  const observed = {
    source: 'synthetic Node series pass, not official LoL Esports data',
    request: JSON.parse(request.toString()),
    expectedDates: responseFor(captures, request).dates,
  }
  if (process.env.RANKING_COMPUTE_FIXTURE_WRITE === '1') await writeFile(fixtureUrl, JSON.stringify(observed) + '\n')
  assert.deepEqual(JSON.parse(await readFile(fixtureUrl, 'utf8')), observed,
    'The native fixture differs from Node; rerun with RANKING_COMPUTE_FIXTURE_WRITE=1')
})

test('date preparation decays, resets and creates entities before the series pass and commits the date', () => {
  const [opening, patchChange, breakDate] = preparedDates()
  const start = ({ frame }: typeof opening) => {
    assert('date' in frame.start)
    return frame.start.date
  }
  assert.equal(start(opening).processedThroughUtcDate, null)
  assert.equal(start(patchChange).processedThroughUtcDate, '2026-01-02')
  const prepared = (capture: typeof opening, team: string) => {
    const index = capture.frame.teams.findIndex((before) => before.team === team)
    return { before: capture.frame.teams[index], context: start(capture).teams[index], after: capture.expected.prepared!.teams[index] }
  }
  const alphaPatch = prepared(patchChange, 'Alpha')
  assert.equal(alphaPatch.context.lastRatedDate, '2026-01-02')
  assert.notEqual(alphaPatch.after.rating, alphaPatch.before.rating)
  assert.equal(alphaPatch.after.lastRatedDate, '2026-01-03')
  assert.equal(prepared(breakDate, 'Alpha').after.momentum, 0)
  assert.equal(prepared(breakDate, 'Alpha').after.lastSplit, '2027:split-1')
  assert.equal(prepared(breakDate, 'Gamma').after.lastSplit, '2026:spring')
  const newcomer = prepared(breakDate, 'Newcomer')
  assert.equal(newcomer.before.rating, null)
  assert.equal(newcomer.after.latestRatingUpdate, 'initial')
  assert.equal(newcomer.after.lastSplit, '2027:split-1')
  assert(breakDate.expected.inserted.leagues.scores.length > 0)
  assert.deepEqual(breakDate.expected.commit, {
    utcDate: '2026-02-03', matchIds: ['season-start', 'split-break'], previousMatchId: breakDate.frame.series.at(-1)!.members.at(-1)!.id,
  })
  assert.notEqual(breakDate.expected.prepared!.sideAdjustments.length, 0)
})

test('sparse maps preserve absence and ordered insertions while local execution advances on a skipped live delta', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const capture = sparseDate()
    assert(Object.is(capture.expected.series[0].members[0].sides[0].executionDelta, -0))
    assert.equal(capture.expected.teams[0].rating, null)
    assert.equal(capture.expected.teams[0].executionRating, null)
    assert.equal(capture.expected.series[0].members[0].sides[0].localExecutionRating, 1500)
    assert.deepEqual(capture.expected.inserted.teams.ratings, [])
    assert.deepEqual(capture.expected.inserted.teams.executionRatings, [])
    assert.deepEqual(capture.expected.inserted.teams.previousDisplayRatings, [0, 1])
    assert.equal(capture.expected.leagues[0].score, null)
    assert.equal(capture.expected.prepared, null)
    await runSeriesPassShadow({ captures: [capture, ...preparedDates()], binaryPath: binary!, outputDir: join(root, 'sparse') })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('response byte counts match native serialization of nulls, UTF-8, bits and integer references', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const captures = [sparseDate(), ...observe([game('utf8', {
      date: '2026-01-02', datetimeUtc: undefined, patch: '26.é', event: 'LCK 春 "é"\n\\',
      teamARoster: roster('春'),
    })], (state) => state.momentums.set('Alpha', -0)).captures]
    const result = await runSeriesPassShadow({ captures, binaryPath: binary!, outputDir: join(root, 'serialization') })
    assert.equal(result.batches.length, 1)
    const response = await readFile(result.batches[0].outputPath)
    const { dates, ...envelope } = JSON.parse(response.toString())
    assert.equal(dates[0].teams[0].rating, null)
    assert.equal(dates[0].series[0].members[0].sides[0].executionDelta, '8000000000000000')
    assert.deepEqual(dates[0].inserted.teams.previousDisplayRatings, [0, 1])
    assert.deepEqual(dates[1].teams[0].latestRatingUpdate, { member: { series: 0, member: 0, side: 0 } })
    assert.equal(dates[1].teams[0].lastPatch, '26.é')
    for (const [index, capture] of captures.entries()) {
      assert.equal(seriesPassDateResponseBytes(capture.expected), Buffer.byteLength(JSON.stringify(dates[index])))
    }
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ ...envelope, dates: [] }))
    assert.equal(response.length, envelopeBytes + captures.reduce((sum, capture) => sum + seriesPassDateResponseBytes(capture.expected), 0) + 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native preserves league priors, caps and tier transfers through the real replay', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const captures = []
    const leagues = ['LCK', 'LEC', 'CBLOL', 'Unknown', '', '\ufeff lck \ufeff', '\u0085LCK\u0085',
      'academy', 'éacademyé', '_academy', 'Kacademy', 'Division\ufeff2', 'Division\u00852', 'Nationalſ']
    for (const [index, league] of leagues.entries()) {
      for (const international of [false, true]) {
        const teams = structuredClone(profiles)
        teams.Alpha.league = league
        const matches = [game(`tier-${index}-${international}`, {
          date: `2026-02-${String(index + 1).padStart(2, '0')}`, datetimeUtc: undefined,
          teamARoster: undefined, teamBRoster: undefined,
          event: international ? 'MSI 2026' : 'LCK Spring', region: international ? 'International' : 'LCK',
        })]
        const observed = observe(matches, (state) => {
          state.leagueScores.set(league, 1600.125)
          state.leagueMatchCounts.set(league, 7)
          state.ratings.set('Alpha', 1637.25)
          state.rosterPriorOffsets.set('Alpha', 31.35)
          state.wins.set('Alpha', 5)
          state.losses.set('Alpha', 11)
        }, teams)
        captures.push(...observed.captures)
      }
    }
    for (const [index, capture] of captures.entries()) {
      await runSeriesPassShadow({ captures: [capture], binaryPath: binary!, outputDir: join(root, String(index)) })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native rejects malformed frames, impossible membership and overflowing counts without an output', { skip: !binary }, async () => {
  const root = await temporary()
  try {
    const { captures } = observe(variedGames())
    const original = JSON.parse(encodeSeriesPassRequest(captures.map((capture) => capture.frame)).toString())
    const mutations = [
      (v: typeof original) => { v.schema = 'wrong' },
      (v: typeof original) => { v.model.configHash = 'wrong' },
      (v: typeof original) => { v.extra = true },
      (v: typeof original) => { delete v.dates[0].teams[0].rating },
      (v: typeof original) => { v.dates[0].teams[0].rating = '7ff0000000000000' },
      (v: typeof original) => { v.dates[0].teams[0].rating = '7FF0000000000000' },
      (v: typeof original) => { v.dates[0].teams[0].rating = 'x' },
      (v: typeof original) => { v.dates[0].teams[0].rating = 1500 },
      (v: typeof original) => { v.dates[0].teams[0].rating = numberBits(1e308); v.dates[0].teams[0].momentum = numberBits(1e308) },
      (v: typeof original) => { v.dates[0].utcDate = '2026-02-30' },
      (v: typeof original) => { v.dates[0].utcDate = '2026-1-1' },
      (v: typeof original) => { v.dates[0].lastDate = '2025-01-01' },
      (v: typeof original) => { v.dates.reverse() },
      (v: typeof original) => { v.dates[1].authoritativeMatchIds.push('missing') },
      (v: typeof original) => { v.dates[1].authoritativeMatchIds.reverse() },
      (v: typeof original) => { v.dates[1].series[1].seriesId = v.dates[1].series[0].seriesId },
      (v: typeof original) => { v.dates[1].series.reverse() },
      (v: typeof original) => { v.dates[2].series[0].members.reverse() },
      (v: typeof original) => { v.dates[0].series[0].teams[0] = 999 },
      (v: typeof original) => { v.dates[0].series[0].leagues[0] = 999 },
      (v: typeof original) => { v.dates[0].series[0].bestOf = 4 },
      (v: typeof original) => { v.dates[0].series[0].wins[0] = 0 },
      (v: typeof original) => { v.dates[0].series[0].state = 'completed' },
      (v: typeof original) => { v.dates[0].series[0].members[0].ordering.datetimeUtc = '2026-01-02T00:00:00Z' },
      (v: typeof original) => { for (const member of v.dates[2].series[0].members) {
        member.ordering.datetimeUtc = member.ordering.datetimeUtc.replace('2026-01-02', '2026-01-03')
      } },
      (v: typeof original) => { v.dates[2].series[0].members[0].ordering.datetimeUtc = '2026-01-01T23:50:00Z' },
      (v: typeof original) => { v.dates[0].series[0].members[0].ordering.datetimeUtc = '2025-12-31T12:00:00+01:00' },
      (v: typeof original) => { v.dates[0].series[0].members[0].ordering.datetimeUtc = '2025-02-30T12:00:00Z' },
      (v: typeof original) => { v.dates[0].series[0].members[0].ordering.datetimeUtc = 'bad' },
      (v: typeof original) => { v.dates[0].series[0].members[0].ordering.gameNumber = numberBits(0.5) },
      (v: typeof original) => { v.dates[0].series[0].members[0].winner = 2 },
      (v: typeof original) => { v.dates[1].series[0].members[0].sides[0].team = 2 },
      (v: typeof original) => { v.dates[0].series[0].members[0].sides[0].colour = 'red' },
      (v: typeof original) => { v.dates[0].series[0].members[0].sides[0].roster.players[0].role = 'ADC' },
      (v: typeof original) => { v.dates[0].series[0].members[0].sides[0].roster.players[0].role = 'Top' },
      (v: typeof original) => { v.dates[0].series[0].members[0].sides[0].roster.players.pop() },
      (v: typeof original) => { v.dates[0].series[0].members[0].sides[0].roster.players[0].id = '' },
      (v: typeof original) => { v.dates[0].series[0].members[0].sides[0].gold = numberBits(-1) },
      (v: typeof original) => { v.dates[0].series[0].members[0].matchId = 'other' },
      (v: typeof original) => { v.dates[0].series[0].members[0].event = 'x'.repeat(4097) },
      (v: typeof original) => { v.dates[0].processedMatchCount = numberBits(Number.MAX_SAFE_INTEGER) },
      (v: typeof original) => { v.dates[0].teams[0].wins = numberBits(-1) },
      (v: typeof original) => { v.dates[0].sideSamples = [['all', { blueWins: numberBits(2), total: numberBits(1) }]] },
      (v: typeof original) => { v.dates[0].leagues[0].lastUpdated = '2026-02-30' },
      (v: typeof original) => { v.dates[1].start.date.processedThroughUtcDate = v.dates[1].utcDate },
      (v: typeof original) => { v.dates[1].start.date.teams.pop() },
      (v: typeof original) => { v.dates[1].start.date.teams[0].lastRatedDate = v.dates[1].utcDate },
      (v: typeof original) => { v.dates[1].start.date.leagues[0].lastSplit = 'x'.repeat(4097) },
      (v: typeof original) => { v.dates[1].start = { series: { sideAdjustments: [['all', numberBits(1)], ['all', numberBits(2)]] } } },
      (v: typeof original) => { v.dates[0].series[0].members[0].ordering.recordedGameNumber = numberBits(0.5) },
    ]
    const inputPath = join(root, 'input.json')
    for (const [index, mutate] of mutations.entries()) {
      const value = structuredClone(original)
      mutate(value)
      await writeFile(inputPath, JSON.stringify(value))
      const output = join(root, `rejected-${index}.json`)
      const result = spawnSync(binary!, ['series-pass', inputPath, output], { encoding: 'utf8', timeout: 10000, maxBuffer: 65536 })
      assert.equal(result.status, 1, `mutation ${index}: ${result.stderr}`)
      await assert.rejects(readFile(output), { code: 'ENOENT' })
    }
    for (const bytes of ['{', JSON.stringify(original).slice(0, -1), JSON.stringify(original) + 'null',
      JSON.stringify(original).replace('{', '{"schema":"series-pass-batch-v2",')]) {
      await writeFile(inputPath, bytes)
      assert.equal(spawnSync(binary!, ['series-pass', inputPath, join(root, 'truncated.json')], { timeout: 10000 }).status, 1)
    }
    await writeFile(inputPath, '')
    await truncate(inputPath, MAX_BATCH_BYTES + 1)
    assert.equal(spawnSync(binary!, ['series-pass', inputPath, join(root, 'oversized.json')], { timeout: 10000 }).status, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Node enforces native process deadlines, byte limits, truncated output and exit status', async () => {
  const root = await temporary()
  try {
    const { captures } = observe([game('boundary')])
    for (const [name, body, message] of [
      ['deadline', 'setInterval(() => {}, 1000)', /deadline/],
      ['stdout', 'process.stdout.write("x".repeat(70000))', /stdout exceeds/],
      ['stderr', 'process.stderr.write("x".repeat(70000))', /stderr exceeds/],
      ['nonzero', 'process.exit(2)', /exited 2/],
      ['truncated', 'require("node:fs").writeFileSync(process.argv[4], "{")', /JSON/],
      ['missing', '', /JSON/],
      ['large-file', `require("node:fs").truncateSync(process.argv[4], ${MAX_BATCH_BYTES + 1})`, /byte limit/],
    ] as const) {
      const executable = join(root, `${name}.cjs`)
      await writeFile(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o755 })
      await assert.rejects(runSeriesPassShadow({ captures, binaryPath: executable,
        outputDir: join(root, name), deadlineMs: name === 'deadline' ? 100 : 10000 }), message)
    }
    const oversized = join(root, 'oversized')
    await writeFile(oversized, '')
    await truncate(oversized, 32)
    await assert.rejects(readBounded(oversized, 16), /byte limit/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('fake transport splits small inputs when complete-date responses exceed 64 MiB together', async () => {
  const root = await temporary()
  try {
    const original = observe(variedGames()).captures.slice(1, 3).map((capture) => ({ ...capture, expected: { ...capture.expected,
      teams: capture.expected.teams.map((team, index) => index === 0 ? { ...team, lastPatch: '' } : team),
    } }))
    const request = encodeSeriesPassRequest(original.map((capture) => capture.frame))
    assert(request.length < 16 << 10)
    const template = join(root, 'template.json')
    const base = JSON.stringify(responseFor(original, request))
    await writeFile(template, base)
    const extraBytes = MAX_BATCH_BYTES + 1 - Buffer.byteLength(base)
    const repeat = Math.floor(extraBytes / 4)
    const padding = 'é'.repeat(repeat)
    const suffix = 'x'.repeat(extraBytes % 4)
    const captures = original.map((capture, dateIndex) => ({ ...capture, expected: { ...capture.expected,
      teams: capture.expected.teams.map((team, index) => index === 0
        ? { ...team, lastPatch: padding + (dateIndex === 1 ? suffix : '') } : team),
    } }))
    const executable = join(root, 'response.cjs')
    await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs')
const crypto = require('node:crypto')
const request = fs.readFileSync(process.argv[3])
const input = JSON.parse(request)
const response = JSON.parse(fs.readFileSync(${JSON.stringify(template)}, 'utf8'))
response.requestSha256 = crypto.createHash('sha256').update(request).digest('hex')
response.dates = input.dates.map(frame => response.dates.find(date => date.utcDate === frame.utcDate))
for (const date of response.dates) date.teams[0].lastPatch = 'é'.repeat(${repeat}) + (date.utcDate === ${JSON.stringify(captures[1].frame.utcDate)} ? ${JSON.stringify(suffix)} : '')
const bytes = JSON.stringify(response)
if (Buffer.byteLength(bytes) > ${MAX_BATCH_BYTES}) {
  process.stderr.write('series-pass: response exceeds 64 MiB')
  process.exit(1)
}
fs.writeFileSync(process.argv[4], bytes)
`, { mode: 0o755 })
    const result = await runSeriesPassShadow({ captures, binaryPath: executable, outputDir: join(root, 'split') })
    assert.equal(result.batches.length, 2)
    assert.equal(result.dates, 2)
    assert.equal(result.series, 3)
    assert.equal(result.members, 4)
    const counts = compareSeriesPassResponse(responseFor(captures, request), captures, request)
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) assert.equal(result[key], counts[key], key)
    for (const [index, batch] of result.batches.entries()) {
      const input = await readFile(batch.inputPath)
      assert.deepEqual(input, encodeSeriesPassRequest([captures[index].frame]))
      assert.equal(batch.requestSha256, sha256(input))
      const output = await readFile(batch.outputPath)
      assert(output.length <= MAX_BATCH_BYTES)
      assert.equal(batch.responseSha256, sha256(output))
      assert.deepEqual(JSON.parse(output.toString()).dates, responseFor([captures[index]], input).dates)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('an oversized complete-date response fails with its date and limit before spawn', async () => {
  const root = await temporary()
  try {
    const original = observe([game('oversized-response')]).captures.map((capture) => ({ ...capture, expected: { ...capture.expected,
      teams: capture.expected.teams.map((team, index) => index === 0 ? { ...team, lastPatch: '' } : team),
    } }))
    const request = encodeSeriesPassRequest(original.map((capture) => capture.frame))
    const extraBytes = MAX_BATCH_BYTES + 1 - Buffer.byteLength(JSON.stringify(responseFor(original, request)))
    const padding = 'é'.repeat(Math.floor(extraBytes / 2)) + 'x'.repeat(extraBytes % 2)
    const captures = original.map((capture) => ({ ...capture, expected: { ...capture.expected,
      teams: capture.expected.teams.map((team, index) => index === 0 ? { ...team, lastPatch: padding } : team),
    } }))
    const marker = join(root, 'spawned')
    const executable = join(root, 'must-not-spawn.cjs')
    await writeFile(executable, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')
process.exit(2)
`, { mode: 0o755 })
    await assert.rejects(runSeriesPassShadow({ captures, binaryPath: executable, outputDir: join(root, 'oversized') }),
      /2026-01-01.*response.*64 MiB/)
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
    await assert.rejects(readFile(join(root, 'oversized', 'batch-0', 'request.json')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})
