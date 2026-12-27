import assert from 'node:assert/strict'
import test from 'node:test'
import { CompetitionEvidence } from '../src/views/tournaments/CompetitionEvidence'
import { posteriorOdds } from '../src/domains/rankings/internal/projections/proPosterior.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { appendForecastReceipt, createPreMatchReceipt, emptyForecastLedger, pinPreMatchReceipt } from '../src/domains/tournaments/forecast'
import type { TournamentSeries } from '../src/domains/tournaments/read'
import type { GameRow } from '../src/domains/scouting/report'
import { draftRequest, previewDraft, readDraftGrade, recordedDraft, upsetAlert, type DraftGame } from '../src/views/matches/draft'
import { SeriesList } from '../src/views/matches/SeriesLedger'
import { ProDraftGradePanel } from '../src/views/matches/ProDraftGradePanel'
import { TeamDependencies } from '../src/views/rankings/TeamDossier'
import { laneVariation, targetedBanDepletion } from '../src/views/scouting/performance'
import { forecastAccuracy, matchImportance, scheduleDifficulty } from '../src/views/tournaments/competitionEvidenceModel'
import { swissOutlook } from '../src/views/tournaments/swissOutlookModel'
import { worldsBasis, worldsEvent, worldsFixture } from './fixtures/worldsFixtures'

const source = 'lolesports-persisted-site-api'
const now = Date.parse('2026-10-19T12:00:00Z')
function fixture(home = 'LCK1', away = 'LPL1'): TournamentSeries {
  return {
    id: home + away, eventId: 'event', startTime: '2026-10-20T12:00:00Z', stage: 'Round 1', bestOf: 3,
    status: 'upcoming', sourceState: 'unstarted', vodUrls: [],
    teams: [home, away].map(id => ({ id, name: id, code: id, gameWins: null, outcome: null })),
  }
}
function game(champion: string, won = false, gd15?: number, date = '2026-04-01'): GameRow {
  return { date, champion, won, opponent: 'Peer', against: 'Gnar', values: { gd15 } }
}

test('bans use all recent repeat picks, break ties by wins, and exclude the cutoff and future', () => {
  const games = [
    game('A'), game('B'), game('C'), game('C'), game('B', true), game('A'), game('A'),
    game('D'), game('D', false, 0, '2026-01-01'), game('D', false, 0, '2026-04-02'),
  ]
  const rows = targetedBanDepletion(games, '2026-04-01')
  assert.deepEqual(rows.map(row => row.banned.map(entry => entry.champion)), [['A'], ['A', 'B'], ['A', 'B', 'C']])
  assert.deepEqual(rows.map(row => row.remaining.length), [2, 1, 0])
  assert.deepEqual(rows[0].remaining[0], { champion: 'B', games: 2, wins: 1 })
  assert.deepEqual(targetedBanDepletion([game('A')], '2026-04-01'), [])
  assert.equal(targetedBanDepletion(Array.from({ length: 20 }, (_, i) => game(String(i % 10))), '2026-04-01')[2].remaining.length, 7)
})

test('lane variation keeps zero, excludes absent lane data and distinguishes a single sample', () => {
  assert.equal(laneVariation([game('A')]), null)
  assert.equal(laneVariation([game('A', false, 0)])?.deviation, null)
  assert.deepEqual(laneVariation([game('A'), game('A', false, 0), game('B', true, 600)]),
    { games: 2, peak: 600, median: 300, deviation: 300, nearPeak: 1 })
})

test('side residuals use only games with valid expectations and count selection separately', () => {
  const team = worldsBasis().snapshot.standings[0]
  const html = renderToStaticMarkup(createElement(TeamDependencies, { team: { ...team, dependencies: { through: '2026-01-01', sideGames: [
    { side: 'blue', won: true, expected: 0.75, choseSide: true },
    { side: 'blue', won: false, expected: 0.5 }, { side: 'red', won: true, expected: 0.75, choseSide: false },
    { side: 'red', won: false, expected: NaN },
  ] } } }))
  assert.match(html, /Blue minus red after opponent adjustment · −37.5 pp/)
  assert.match(html, /1\/2 wins .* · −12.5 pp/)
  assert.match(html, /1\/1 wins .* · \+25.0 pp/)
  assert.match(html, /Team chose this side in 1 of 1 games/)
  assert.match(html, /Team chose this side in 0 of 1 games/)
  assert.doesNotMatch(renderToStaticMarkup(createElement(TeamDependencies, { team })), /Blue minus red/)
})

test('dossier leaves old snapshots unestimated and discloses simultaneous transfers and replacement uncertainty', () => {
  const team = worldsBasis().snapshot.standings[0]
  assert.match(renderToStaticMarkup(createElement(TeamDependencies, { team })), /No replacement estimates/)
  const html = renderToStaticMarkup(createElement(TeamDependencies, { team: { ...team, dependencies: {
    through: '2026-10-01', transfer: { before: ['A', 'B'], after: ['C', 'D'], comparisons: [{ opponent: 'E', before: 0.4, after: 0.45 }] },
    replacements: [{ player: 'C', role: 'Mid', games: 25, estimate: { drop: 0.08, credible95: [-0.01, 0.15] } }],
  } } }))
  assert.match(html, /2 simultaneous changes/)
  assert.match(html, /\+5.0 pp/)
  assert.match(html, /95% credible interval −1.0 pp to \+15.0 pp/)
})

test('alerts require five percentage points for the strength underdog on the same snapshot before play', () => {
  const matchupAdjustment = { snapshotId: 's', homeSeriesWinProbability: 0.35, reason: 'Strong early pressure', games: 16, asOf: '2026-10-18' }
  const match = { ...fixture(), matchupAdjustment }
  assert.equal(upsetAlert(match, 0.3, 's', now)?.name, 'LCK1')
  assert.equal(upsetAlert(match, 0.32, 's', now), null)
  assert.equal(upsetAlert(match, 0.5, 's', now), null)
  assert.equal(upsetAlert(match, 0.3, 'other', now), null)
  assert.equal(upsetAlert(match, 0.3, 's', Date.parse(match.startTime!)), null)
  assert.equal(upsetAlert(fixture(), 0.3, 's', now), null)
  assert.equal(upsetAlert({ ...match, matchupAdjustment: { ...matchupAdjustment, games: 0 } }, 0.3, 's', now), null)
  const away = upsetAlert(match, 0.7, 's', now)
  assert.equal(away?.name, 'LPL1')
  assert.equal(away?.adjusted, 0.65)
})

test('reference-team difficulty compares equal schedules equally regardless of focal strength and separates missing coverage', () => {
  const basis = worldsBasis()
  basis.snapshot.standings.find(row => row.code === 'LCK1')!.rating = 2100
  basis.snapshot.standings.find(row => row.code === 'LCS1')!.rating = 1500
  const series: TournamentSeries[] = [fixture(), fixture('LCS1'), { ...fixture('LCK1', 'LCS1'), status: 'completed' }, fixture('LCK1', 'unmapped')]
  const rows = scheduleDifficulty(series, basis, source)!
  const strong = rows.find(row => row.name === 'LCK1')!
  const weak = rows.find(row => row.name === 'LCS1')!
  assert.equal(strong.upcoming, weak.upcoming)
  assert.ok(strong.completed! < weak.completed!)
  assert.equal(strong.missing, 1)
  assert.equal(strong.remaining, 1)
  assert.equal(scheduleDifficulty(series, null, source), null)
  assert.equal(scheduleDifficulty(series, basis, 'leaguepedia-cargo'), null)
})

test('leverage sorts absolute conditional differences including third parties and zeroes', () => {
  const result = matchImportance([
    { teams: ['A', 'B'], outcomes: [{ A: 0.8 }, { A: 0.75 }] },
    { teams: ['C', 'D'], outcomes: [{ A: 0 }, { A: 0.75 }] },
    { teams: ['E', 'F'], outcomes: [{ A: 0.2 }, {}] },
  ], 'A')
  assert.equal(result.length, 2)
  assert.deepEqual(result[0], { teams: ['C', 'D'], first: 0, second: 0.75, swing: 75 })
})

test('every Swiss round reaches exactly eight qualifiers while respecting existing results', () => {
  for (let round = 1; round <= 5; round++) {
    const swiss = worldsFixture().swiss!
    swiss.rounds.length = round
    swiss.rounds[round - 1].results = []
    const { result, fixtures } = swissOutlook({ swiss, forecast: { basis: worldsBasis(), seriesSource: source } }, 12, 4)
    assert.equal(result.drawModel, 'uniform-legal-v1')
    assert.equal(result.modelledDraws, 5 - round)
    assert.equal(result.teams.reduce((sum, team) => sum + team.advanceCount, 0), 8 * result.trials)
    assert.equal(fixtures.length, swiss.rounds.at(-1)!.pairs.length)
    if (round === 5) assert.equal(matchImportance(fixtures, 'LCK2')[0].swing, 100)
  }
})

test('accuracy counts only pinned pre-play receipts and retains missing months', () => {
  const match = fixture()
  const date = '2026-10-19T12:00:00Z'
  const receipt = createPreMatchReceipt({ series: match, basis: worldsBasis(), options: { seriesSource: source },
    forecastRevision: 'one', generatedAt: date, publishedAt: date, observedAt: date })
  assert.equal(receipt.status, 'ready')
  const complete: TournamentSeries = { ...match, status: 'completed', sourceState: 'completed',
    teams: match.teams.map((team, i) => ({ ...team, outcome: i ? 'loss' : 'win' })) }
  const ledger = appendForecastReceipt(emptyForecastLedger, receipt)
  assert.equal(forecastAccuracy([complete], ledger, source)[0].accuracy, null)
  const pinned = pinPreMatchReceipt(ledger, complete, source, match.startTime!)
  const [missing, scored] = forecastAccuracy([complete, { ...complete, id: 'later', startTime: '2026-11-02' }, match], pinned, source)
  assert.equal(missing.missing.length, 1)
  assert.equal(missing.calibration, null)
  assert.equal(scored.total, 1)
  assert.equal(scored.accuracy, 0.5)
  assert.equal(scored.logLoss, Math.log(2))
  assert.equal(scored.calibration, 0.5)
})

function ledgerRow(id: string, bestOf: number): DraftGame {
  return {
    id, seriesId: id, date: '2026-03-01', event: 'MSI 2026', league: 'MSI',
    bestOf, gameNumber: 1, seriesState: 'completed', seriesWinsA: Math.ceil(bestOf / 2), seriesWinsB: 0, winnerId: 'a',
    teamA: { id: 'a', name: 'Alpha', code: 'A' }, teamB: { id: 'b', name: 'Beta', code: 'B' },
    impact: { unit: 'series-applied', teamA: 3, teamB: -3, expectedTeamA: 0.6, expectedTeamB: 0.4 }, source: { provider: 'seed' },
  } as DraftGame
}

function renderLedger(...rows: DraftGame[]) {
  return renderToStaticMarkup(createElement(SeriesList, {
    series: rows.map(summary => ({ id: summary.id, summary, games: [summary] })),
    stateSpace: true, expanded: new Set<string>(), onToggle() {}, publication: 'fixture',
  }))
}

test('the visible list explains missing chances once and omits an empty Chance column', () => {
  const single = ledgerRow('single', 1)
  const multi = ledgerRow('multi', 3)
  const stored = renderLedger(single, multi, ledgerRow('long', 5))
  assert.equal(stored.match(/Pre-match chances are unavailable/g)?.length, 1)
  assert.doesNotMatch(stored, />Chance<|sl-team-chance|data-upset|60%/)
  assert.match(stored, />Power</)

  single.impact = { unit: 'series-applied', teamA: 3, teamB: -3, expectedTeamA: 0.6, expectedTeamB: 0.4, chanceSource: 'p1-pregame' }
  const duplicate = renderToStaticMarkup(createElement(SeriesList, {
    series: [{ id: single.id, summary: single, games: [single, single] }],
    stateSpace: true, expanded: new Set<string>(), onToggle() {}, publication: 'fixture',
  }))
  assert.doesNotMatch(duplicate, />Chance<|60%/)
  const mixed = renderLedger(single, multi)
  assert.match(mixed, />Chance</)
  assert.match(mixed, /60%/)
  assert.equal(mixed.match(/>Pre-match chances are unavailable for some series\.</g)?.length, 1)
  assert.equal(mixed.match(/title="Pre-match chance unavailable for this series\."><span aria-hidden="true">–<[/]span><span class="sr-only">Pre-match chance unavailable for this series\./g)?.length, 2)
  assert.doesNotMatch(renderLedger(single), /unavailable/)
})

test('Power explains a series win with a displayed loss on either side', () => {
  const match = ledgerRow('split', 5)
  const note = /Power counts every game\. A favourite can win the series and still lose Power\./
  match.seriesWinsB = 2
  assert.doesNotMatch(renderLedger(match), note)
  match.impact = { unit: 'series-applied', teamA: -49, teamB: 48 }
  assert.match(renderLedger(match), note)
  match.impact = { unit: 'series-applied', teamA: -0.2, teamB: 0.2 }
  assert.doesNotMatch(renderLedger(match), note)
  match.seriesWinsA = 2
  match.seriesWinsB = 3
  match.winnerId = 'b'
  match.impact = { unit: 'series-applied', teamA: 5, teamB: -6 }
  assert.match(renderLedger(match), note)
  match.seriesWinsB = 2
  assert.doesNotMatch(renderLedger(match), note)
})

test('draft grading preserves sides and restrictions, excludes results and refuses mismatched turns', () => {
  const match: DraftGame = {
    id: 'g', date: '2026-01-01', event: 'event', phase: 'phase', league: 'LCK', region: 'LCK', patch: '26.1',
    bestOf: 3, gameNumber: 2, seriesId: 's', seriesState: 'completed', seriesWinsA: 2, seriesWinsB: 0, winnerId: 'a',
    teamA: { id: 'a', name: 'Alpha', code: 'A' }, teamB: { id: 'b', name: 'Beta', code: 'B' },
    impact: { unit: 'held' }, source: { provider: 'leaguepedia-cargo' },
  }
  const single = { ...match, bestOf: 1, gameNumber: 1, seriesWinsA: 1 }
  for (const layout of [SeriesList]) {
    const props = { series: [{ id: 's', games: [single], summary: single }], onToggle() {}, publication: 'fixture' }
    assert.match(renderToStaticMarkup(createElement(layout, { ...props, expanded: new Set<string>() })), /Show games in Alpha versus Beta/)
    assert.match(renderToStaticMarkup(createElement(layout, { ...props, expanded: new Set(['s']) })), /forecast comparison/)
  }
  assert.equal(recordedDraft(match), null)
  assert.equal(previewDraft(match, 'a', [], true), null)
  assert.match(renderToStaticMarkup(createElement(ProDraftGradePanel, { game: match, series: [match] })), /Grading needs/)
  const board = recordedDraft({ ...match, draft: { blueTeamId: 'b', fearlessRestricted: ['Ornn'],
    turns: [{ action: 'ban', side: 'blue', champion: 'Azir' }, { action: 'pick', side: 'red', champion: 'Ahri' }] } })!
  const body = draftRequest(match, board)
  assert.equal(body.blueTeam.id, 'b')
  assert.equal(body.picks[0].turn, 2)
  assert.equal('winnerId' in body, false)
  const result = { preDraftWinProbability: 0.5, postDraftWinProbability: 0.55,
    draftGrades: board.turns.map((row, i) => ({ ...row, alternative: i ? 'Azir' : 'Ornn', grade: 'B', deltaPp: 2.5 })) }
  assert.deepEqual(readDraftGrade(board, result)?.draftGrades.map(row => row.alternative), [null, null])
  assert.equal(readDraftGrade(board, { ...result, draftGrades: result.draftGrades.toReversed() }), null)
  assert.equal(readDraftGrade(board, { ...result, postDraftWinProbability: 1.1 }), null)
})

test('draft previews respect chosen sides, full series exclusions and missing role picks', () => {
  const match: DraftGame = {
    id: 'g2', date: '2026-01-02', event: 'event', phase: 'phase', league: 'LCK', region: 'LCK', patch: '26.1',
    bestOf: 3, gameNumber: 2, seriesId: 's', seriesState: 'completed', seriesWinsA: 2, seriesWinsB: 0, winnerId: 'a',
    teamA: { id: 'a', name: 'Alpha', code: 'A' }, teamB: { id: 'b', name: 'Beta', code: 'B' },
    impact: { unit: 'held' }, source: { provider: 'leaguepedia-cargo' },
    picks: { teamA: ['Shen', 'Vi', 'Lux', 'Jinx', 'Thresh'], teamB: ['Fiora', 'Lee Sin', 'Ahri', 'Ashe', 'Nami'] },
  }
  assert.equal(previewDraft(match, 'b', [match], true), null)
  const preview = previewDraft(match, 'b', [], false)!
  assert.equal(preview.turns[0].champion, 'Fiora')
  assert.equal(preview.turns[1].champion, 'Shen')
  assert.equal(preview.turns.length, 10)
  match.picks!.teamB[3] = null
  assert.equal(previewDraft(match, 'b', [], false), null)
})

test('Swiss outlook refuses future ratings and unreviewed sources', () => {
  const swiss = worldsFixture().swiss!
  const basis = worldsBasis()
  assert.throws(() => swissOutlook({ swiss, forecast: { basis, seriesSource: 'leaguepedia-cargo' } }), /unavailable/)
  basis.ratingPublishedAt = '2027-01-01'
  assert.throws(() => swissOutlook({ swiss, forecast: { basis, seriesSource: source } }), /cutoff/)
})

test('schedule difficulty uses the average predictive team independent of field order and league', () => {
  const basis = worldsBasis()
  const ratings = [1850, 1750, 1300]
  const field = ['LCK1', 'LPL1', 'LCS1'].map((code, index) => ({
    ...basis.snapshot.standings.find(row => row.code === code)!,
    rating: ratings[index], predictiveRating: ratings[index], predictiveUncertainty: 60 + index * 10,
  }))
  basis.snapshot.standings = field
  const series = [{ ...fixture(), bestOf: 1 }]
  const difficulty = () => scheduleDifficulty(series, basis, source)!.find(row => row.name === 'LCK1')!.upcoming!
  const teams = Object.fromEntries(field.map(row => [row.team, {
    predictiveRating: row.predictiveRating, predictiveUncertainty: row.predictiveUncertainty,
    league: row.code === 'LCS1' ? 'Other' : 'Shared', leagueVariance: 0.3, rawLogit: 0,
  }]))
  const params = { teams, meta: [0, 0, 0], edge: 0, quadrature: [[0, 1]] as [number, number][] }
  basis.model = { ...basis.model, version: 'p1-state-space-v1', parameters: params }
  const expected = posteriorOdds(teams[field[1].team], {
    predictiveRating: 4900 / 3, predictiveUncertainty: 70, league: '', leagueVariance: 0, rawLogit: 0,
  }, params, 1, 0).series
  assert.ok(expected > 0.5)
  assert.equal(difficulty(), expected)
  basis.snapshot.standings = field.toReversed()
  assert.equal(difficulty(), expected)
  basis.model = worldsBasis().model
  assert.ok(difficulty() > 0.5)
  basis.snapshot.standings = field
  assert.ok(difficulty() > 0.5)
})

test('schedule difficulty explains the opponent comparison in plain language', () => {
  const html = renderToStaticMarkup(createElement(CompetitionEvidence, {
    event: { ...worldsEvent(), series: [fixture()] }, source, now, timezone: 'UTC', forecasts: { basis: worldsBasis(), ledger: emptyForecastLedger },
  }))
  assert.match(html, /Schedule difficulty · Against the average team/)
  assert.match(html, /opponents would beat a team of average strength/)
})
