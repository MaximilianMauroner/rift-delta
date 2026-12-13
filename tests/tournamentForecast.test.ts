import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publishPreMatchReceiptOffline, pinPreMatchReceiptOffline, readForecastLedgerOffline, recordForecastDeliveryOffline } from '../scripts/tournament-forecast-receipts'
import { observeForecastDelivery } from '../scripts/tournament-forecast-delivery'
import { publishedRatingScale } from '../src/domains/rankings/internal/policy/modelConfig'
import { estimatePublicMatchup } from '../src/domains/rankings/internal/queries/publicMatchup'
import { loadTournamentForecastLedger } from '../src/browser/tournaments/tournamentForecastArtifacts'
import type { PublicRankingShard, PublicTeamStanding } from '../src/domains/rankings/internal/published/schema'
import type { TournamentSeries } from '../src/domains/tournaments/internal/tournamentFeed'
import {
  appendForecastReceipt, createPreMatchReceipt, emptyForecastLedger, forecastTournamentSeries, isForecastLedger,
  pinPreMatchReceipt, pinnedForecast, scoreConditionedSeriesOdds, type ForecastBasis, type ForecastReceipt,
} from '../src/domains/tournaments/internal/tournamentForecast'

const start = '2026-09-27T13:00:00.000Z'
const before = '2026-09-27T12:00:00.000Z'
const after = '2026-09-27T13:01:00.000Z'
const customScale = { ...publishedRatingScale, version: 'fixture-scale', spreadMultiplier: 2.4 }
const model = { name: 'fixture model', version: 'fixture-v1', configHash: 'fixture-hash', ratingScale: customScale,
  parameters: { winProbabilityEloScale: 400, winProbabilityUncertaintyScale: 400, winProbabilityUncertaintyFloor: 0.2 } }

function standing(teamId: string, team: string, rating: number): PublicTeamStanding {
  return { teamId, team, code: team.slice(0, 3), rating, uncertainty: 120, rosterBasis: 'current-roster',
    wins: 20, losses: 10, eligibility: { eligible: true, reasons: [] } } as unknown as PublicTeamStanding
}
function series(bestOf: number | null = 5): TournamentSeries {
  return { id: 'official-match-1', eventId: 'worlds:2026', startTime: start, stage: 'Knockout', status: 'upcoming', sourceState: 'unstarted', bestOf,
    teams: [{ id: 'source-a', name: 'Alias A', code: 'A', gameWins: null, outcome: null },
      { id: 'source-b', name: 'Alias B', code: 'B', gameWins: null, outcome: null }], vodUrls: [] }
}
function basis(): ForecastBasis {
  return { snapshotId: 'run-1/default', ratingDataAsOf: '2026-09-26T23:00:00.000Z', ratingPublishedAt: before,
    dataMode: 'scheduled-public-data', model: structuredClone(model),
    identityMap: { version: 1, source: 'lolesports-persisted-site-api', revision: 'reviewed-fixture-1', mappings: [
      { sourceTeamId: 'source-a', teamId: 'team:alpha' }, { sourceTeamId: 'source-b', teamId: 'team:beta' },
    ] },
    snapshot: { modelVersion: model.version, modelConfigHash: model.configHash, ratingScale: customScale,
      standings: [standing('team:alpha', 'Alpha', 2000), standing('team:beta', 'Beta', 1800)] } as PublicRankingShard,
  }
}
function receipt(forecastBasis = basis(), currentSeries = series(), publishedAt = before) {
  return createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: currentSeries, basis: forecastBasis, forecastRevision: 'rev-1',
    generatedAt: before, publishedAt, observedAt: before })
}

test('forecast matches public model for decisive formats, swapped teams and an explicit published scale', () => {
  for (const bestOf of [1, 3, 5]) {
    const input = series(bestOf)
    const chosen = basis()
    const result = forecastTournamentSeries(input, chosen, { seriesSource: 'lolesports-persisted-site-api' })
    assert.equal(result.status, 'ready')
    if (result.status !== 'ready') continue
    const expected = estimatePublicMatchup(chosen.snapshot.standings[0]!, chosen.snapshot.standings[1]!, model, { bestOf, sideAssumption: 'neutral' })
    assert.equal(result.homeGameWinProbability, expected.homeGameWinProbability)
    assert.equal(result.homeSeriesWinProbability, expected.homeSeriesWinProbability)
    assert.equal(result.awaySeriesWinProbability, expected.awaySeriesWinProbability)
    const swapped = { ...input, teams: [input.teams[1]!, input.teams[0]!] }
    const reverse = forecastTournamentSeries(swapped, chosen, { seriesSource: 'lolesports-persisted-site-api' })
    assert.equal(reverse.status, 'ready')
    if (reverse.status === 'ready') assert.equal(reverse.homeSeriesWinProbability, result.awaySeriesWinProbability)
  }
  const blue = forecastTournamentSeries(series(1), basis(), { seriesSource: 'lolesports-persisted-site-api', sideAssumption: 'home-blue', sideBasis: 'fixture side assignment', blueSideRatingEdge: 50 })
  const red = forecastTournamentSeries(series(1), basis(), { seriesSource: 'lolesports-persisted-site-api', sideAssumption: 'home-red', sideBasis: 'fixture side assignment', blueSideRatingEdge: 50 })
  assert.equal(blue.status, 'ready')
  assert.equal(red.status, 'ready')
  if (blue.status === 'ready' && red.status === 'ready') {
    assert.ok(blue.homeGameWinProbability > red.homeGameWinProbability)
    assert.equal(blue.homeGameWinProbability, estimatePublicMatchup(basis().snapshot.standings[0]!, basis().snapshot.standings[1]!, model,
      { bestOf: 1, sideAssumption: 'home-blue', blueSideRatingEdge: 50 }).homeGameWinProbability)
  }
  assert.equal(forecastTournamentSeries(series(5), basis(), { seriesSource: 'lolesports-persisted-site-api', sideAssumption: 'home-blue', sideBasis: 'fixture side assignment' }).status, 'unavailable')
})

test('forecast accepts equal rating scales in different field order but rejects changed values', () => {
  const chosen = basis()
  chosen.model.ratingScale = Object.fromEntries(Object.entries(customScale).reverse()) as typeof customScale
  assert.equal(forecastTournamentSeries(series(), chosen, { seriesSource: 'lolesports-persisted-site-api' }).status, 'ready')
  chosen.model.ratingScale.spreadMultiplier *= 2
  const result = forecastTournamentSeries(series(), chosen, { seriesSource: 'lolesports-persisted-site-api' })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.status === 'unavailable' && result.reason, 'stale-model-basis')
})

test('unknown and tie-capable formats, absent source IDs and unmapped aliases fail closed', () => {
  for (const bestOf of [null, 0, 2, 4, 7]) {
    const result = forecastTournamentSeries(series(bestOf), basis(), { seriesSource: 'lolesports-persisted-site-api' })
    assert.deepEqual(result.status === 'unavailable' && result.reason, 'unsupported-format')
  }
  const missingId = series()
  missingId.teams[0]!.id = null
  assert.equal(forecastTournamentSeries(missingId, basis(), { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')
  assert.equal(forecastTournamentSeries({ ...series(), sourceState: 'inProgress' }, basis(), { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')
  const renamed = series()
  renamed.teams[0]!.name = 'Alpha'
  const noMapping = basis()
  noMapping.identityMap.mappings = noMapping.identityMap.mappings.slice(1)
  const result = forecastTournamentSeries(renamed, noMapping, { seriesSource: 'lolesports-persisted-site-api' })
  assert.deepEqual(result.status === 'unavailable' && result.reason, 'unmapped-team')
  const noScale = basis()
  noScale.model.ratingScale = undefined
  assert.deepEqual(forecastTournamentSeries(series(), noScale, { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')
  const noCalibration = basis()
  noCalibration.model.parameters = {}
  assert.deepEqual(forecastTournamentSeries(series(), noCalibration, { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')
})

test('receipt is pinned before play, remains frozen across model revisions and rejects post-start publication', () => {
  const first = receipt()
  assert.equal(first.status, 'ready')
  if (first.status !== 'ready') return
  let ledger = appendForecastReceipt(emptyForecastLedger, first)
  assert.equal(appendForecastReceipt(ledger, first), ledger)
  assert.throws(() => appendForecastReceipt(ledger, { ...first, modelVersion: 'tampered' }), /different content/)
  const live = { ...series(), status: 'live' as const, sourceState: 'inProgress', teams: series().teams.map((team, index) => ({ ...team, gameWins: index === 0 ? 1 : 0 })) }
  ledger = pinPreMatchReceipt(ledger, live, 'lolesports-persisted-site-api', after)
  const pinned = pinnedForecast(ledger, live, 'lolesports-persisted-site-api')
  assert.equal(pinned.status, 'ready')
  const revised = basis()
  revised.snapshot.standings[0]!.rating = 1100
  revised.model.version = 'fixture-v2'
  assert.deepEqual(pinnedForecast(ledger, live, 'lolesports-persisted-site-api'), pinned)
  assert.equal(createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: live, basis: basis(), forecastRevision: 'late',
    generatedAt: after, publishedAt: after, observedAt: after }).status, 'unavailable')
  assert.equal(receipt(basis(), series(), after).status, 'unavailable')
  const afterPin = pinPreMatchReceipt(ledger, { ...live, status: 'completed' }, 'lolesports-persisted-site-api', '2026-09-27T15:00:00.000Z')
  assert.deepEqual(afterPin.pinned, ledger.pinned)
})

test('pinning waits for source-reported play and chooses the latest actual publication instant', () => {
  const earlier = receipt()
  const current = series()
  const later = createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: current, basis: basis(),
    forecastRevision: 'offset-newer', generatedAt: before, publishedAt: '2026-09-27T11:30:00-01:00', observedAt: before })
  assert.equal(earlier.status, 'ready')
  assert.equal(later.status, 'ready')
  if (earlier.status !== 'ready' || later.status !== 'ready') return
  const ledger = appendForecastReceipt(appendForecastReceipt(emptyForecastLedger, earlier), later)
  const live = { ...current, status: 'live' as const, sourceState: 'inProgress' }
  assert.deepEqual(pinPreMatchReceipt(ledger, { ...live, sourceState: 'unstarted' }, 'lolesports-persisted-site-api', after).pinned, {})
  assert.deepEqual(pinPreMatchReceipt(ledger, { ...live, sourceState: 'unknown' }, 'lolesports-persisted-site-api', after).pinned, {})
  assert.equal(pinPreMatchReceipt(ledger, live, 'lolesports-persisted-site-api', after).pinned[current.id], later.receiptKey)
})

test('publication ties use the revision regardless of receipt order', () => {
  const options = { seriesSource: 'lolesports-persisted-site-api' as const }
  const input = { series: series(), basis: basis(), generatedAt: before, observedAt: before, publishedAt: before, options }
  const a = createPreMatchReceipt({ ...input, forecastRevision: 'rev-a' })
  const b = createPreMatchReceipt({ ...input, forecastRevision: 'rev-b' })
  assert.equal(a.status, 'ready')
  assert.equal(b.status, 'ready')
  const live = { ...input.series, status: 'live' as const, sourceState: 'inProgress' }
  for (const receipts of [[a, b], [b, a]]) {
    const ledger = receipts.reduce(appendForecastReceipt, emptyForecastLedger)
    const pinned = pinPreMatchReceipt(ledger, live, options.seriesSource, after)
    assert.equal(pinned.pinned[live.id], b.receiptKey)
    assert.deepEqual(ledger.pinned, {})
  }
})

test('a stalled optional forecast ledger read times out', async () => {
  const stalledFetch: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    assert.ok(signal)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  await assert.rejects(loadTournamentForecastLedger(stalledFetch, 10), { name: 'TimeoutError' })
})

test('score-conditioned odds use frozen game probability and reject impossible or changed series', () => {
  const created = receipt()
  assert.equal(created.status, 'ready')
  if (created.status !== 'ready') return
  const frozen = created as ForecastReceipt
  const live = { ...series(), status: 'live' as const, sourceState: 'inProgress', teams: series().teams.map((team, index) => ({ ...team, gameWins: index === 0 ? 1 : 0 })) }
  const atOneZero = scoreConditionedSeriesOdds(frozen, live, 'lolesports-persisted-site-api')
  assert.equal(atOneZero.status, 'ready')
  if (atOneZero.status === 'ready') assert.ok(atOneZero.homeSeriesWinProbability > frozen.homeSeriesWinProbability)
  live.teams[0]!.gameWins = 2
  live.teams[1]!.gameWins = 1
  assert.equal(scoreConditionedSeriesOdds(frozen, live, 'lolesports-persisted-site-api').status, 'ready')
  live.teams[0]!.gameWins = 3
  const terminal = scoreConditionedSeriesOdds(frozen, live, 'lolesports-persisted-site-api')
  assert.equal(terminal.status, 'ready')
  if (terminal.status === 'ready') assert.equal(terminal.homeSeriesWinProbability, 1)
  live.teams[1]!.gameWins = 3
  assert.deepEqual(scoreConditionedSeriesOdds(frozen, live, 'lolesports-persisted-site-api').status, 'unavailable')
  assert.deepEqual(scoreConditionedSeriesOdds(frozen, { ...live, bestOf: 3 }, 'lolesports-persisted-site-api').status, 'unavailable')
  assert.deepEqual(scoreConditionedSeriesOdds(frozen, { ...live, eventId: 'worlds:2027' }, 'lolesports-persisted-site-api').status, 'unavailable')
  const contradictory = { ...live, status: 'completed' as const, teams: [
    { ...live.teams[0]!, gameWins: 3, outcome: 'loss' }, { ...live.teams[1]!, gameWins: 1, outcome: 'win' },
  ] }
  assert.deepEqual(scoreConditionedSeriesOdds(frozen, contradictory, 'lolesports-persisted-site-api').status, 'unavailable')
})

test('participant and event corrections cannot relabel a pinned forecast', () => {
  const created = receipt()
  assert.equal(created.status, 'ready')
  if (created.status !== 'ready') return
  const initial = appendForecastReceipt(emptyForecastLedger, created)
  const live = { ...series(), status: 'live' as const, sourceState: 'inProgress' }
  const corrected = { ...live, teams: [{ ...live.teams[0]!, id: 'source-c' }, live.teams[1]!] }
  assert.equal(pinnedForecast(pinPreMatchReceipt(initial, corrected, 'lolesports-persisted-site-api', after), corrected, 'lolesports-persisted-site-api').status, 'unavailable')
  const pinned = pinPreMatchReceipt(initial, live, 'lolesports-persisted-site-api', after)
  assert.equal(pinnedForecast(pinned, live, 'lolesports-persisted-site-api').status, 'ready')
  assert.deepEqual(pinnedForecast(pinned, corrected, 'lolesports-persisted-site-api').status, 'unavailable')
  assert.deepEqual(pinnedForecast(pinned, { ...live, eventId: 'worlds:2027' }, 'lolesports-persisted-site-api').status, 'unavailable')
  assert.deepEqual(pinnedForecast(pinned, { ...live, bestOf: 3 }, 'lolesports-persisted-site-api').status, 'unavailable')
  assert.deepEqual(createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: { ...series(), teams: corrected.teams }, basis: basis(),
    forecastRevision: 'unmapped-team', generatedAt: before, publishedAt: before, observedAt: before }).status, 'unavailable')
  assert.deepEqual(createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: series(2), basis: basis(),
    forecastRevision: 'unsupported-format', generatedAt: before, publishedAt: before, observedAt: before }).status, 'unavailable')
})

test('played-game evidence and corrected earlier start prevent pre-match labeling', () => {
  const played = series()
  played.teams[0]!.gameWins = 1
  assert.deepEqual(forecastTournamentSeries(played, basis(), { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')
  assert.deepEqual(createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: played, basis: basis(), forecastRevision: 'played',
    generatedAt: before, publishedAt: before, observedAt: before }).status, 'unavailable')
  const outcome = series()
  outcome.teams[0]!.outcome = 'win'
  assert.deepEqual(forecastTournamentSeries(outcome, basis(), { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')

  const originallyLater = { ...series(), startTime: '2026-09-27T14:00:00.000Z' }
  const created = createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: originallyLater, basis: basis(),
    forecastRevision: 'before-original-start', generatedAt: '2026-09-27T13:30:00.000Z',
    publishedAt: '2026-09-27T13:30:00.000Z', observedAt: before })
  assert.equal(created.status, 'ready')
  if (created.status !== 'ready') return
  const ledger = appendForecastReceipt(emptyForecastLedger, created)
  const correctedLive = { ...originallyLater, startTime: start, status: 'live' as const, sourceState: 'inProgress' }
  assert.equal(pinnedForecast(pinPreMatchReceipt(ledger, correctedLive, 'lolesports-persisted-site-api', '2026-09-27T13:40:00.000Z'), correctedLive, 'lolesports-persisted-site-api').status, 'unavailable')
  const pinnedBeforeCorrection = pinPreMatchReceipt(ledger, { ...correctedLive, startTime: originallyLater.startTime }, 'lolesports-persisted-site-api', '2026-09-27T13:40:00.000Z')
  assert.equal(pinnedForecast(pinnedBeforeCorrection, correctedLive, 'lolesports-persisted-site-api').status, 'unavailable')
})

test('receipt parser rejects backdated, mismatched and non-upcoming persisted artifacts', () => {
  const created = receipt()
  assert.equal(created.status, 'ready')
  if (created.status !== 'ready') return
  const wrapped = (candidate: ForecastReceipt) => ({ version: 1, receipts: { [candidate.receiptKey]: candidate }, pinned: { [candidate.matchId]: candidate.receiptKey } })
  assert.equal(isForecastLedger(wrapped(created)), true)
  assert.equal(isForecastLedger(wrapped({ ...created, generatedAt: after })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, ratingPublishedAt: after })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, sourceObservedAt: after })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, warnings: undefined as unknown as string[] })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, generatedAt: '2026-09-27T11:59:00.000Z' })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, eventStateVersion: JSON.stringify([created.matchId, created.eventId, start, 'live', 'inProgress', 5,
    [['source-a', 1, null], ['source-b', 0, null]]]) })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, eventStateVersion: JSON.stringify([created.matchId, created.eventId, start, 'upcoming', 'inProgress', 5,
    [['source-a', null, null], ['source-b', null, null]]]) })), false)
  assert.equal(isForecastLedger(wrapped({ ...created, eventStateVersion: JSON.stringify([created.matchId, created.eventId, start, 'upcoming', 'unstarted', 5,
    [['source-a', 1, null], ['source-b', 0, null]]]) })), false)
  assert.equal(createPreMatchReceipt({ options: { seriesSource: 'lolesports-persisted-site-api' }, series: series(), basis: basis(), forecastRevision: 'impossible-time',
    generatedAt: '2026-09-27T11:59:00.000Z', publishedAt: before, observedAt: before }).status, 'unavailable')
})

test('matching receipt keys cannot hide a changed source state', () => {
  const saved = receipt()
  assert.equal(saved.status, 'ready')
  const state: unknown[] = JSON.parse(saved.eventStateVersion)
  for (const [index, value] of [
    [0, 'another-match'], [1, 'another-event'], [2, after], [3, 'live'], [4, 'inProgress'], [5, 3],
    [6, [['source-b', null, null], ['source-a', null, null]]],
    [6, [['source-a', 1, null], ['source-b', 0, null]]],
  ] as const) {
    const eventStateVersion = JSON.stringify(state.with(index, value))
    const receiptKey = JSON.stringify([saved.matchId, eventStateVersion, saved.forecastRevision])
    const changed: ForecastReceipt = { ...saved, eventStateVersion, receiptKey }
    assert.equal(isForecastLedger(appendForecastReceipt(emptyForecastLedger, changed)), false, eventStateVersion)
  }
})

test('offline ledgers reject a malformed receipt and a pin for another match', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forecast-files-'))
  try {
    const options = { seriesSource: 'lolesports-persisted-site-api' as const }
    const input = { series: series(), basis: basis(), forecastRevision: 'rev-1', generatedAt: before, observedAt: before, options }
    const saved = await publishPreMatchReceiptOffline(root, input, new Date(before))
    assert.equal(saved.status, 'ready')
    const second = { ...input.series, id: 'second-match' }
    const other = await publishPreMatchReceiptOffline(root, { ...input, series: second }, new Date(before))
    assert.equal(other.status, 'ready')
    const live = { ...second, status: 'live' as const, sourceState: 'inProgress' }
    const ledger = await pinPreMatchReceiptOffline(root, live, options.seriesSource, after)
    assert.deepEqual(ledger.receipts, { [saved.receiptKey]: saved, [other.receiptKey]: other })
    assert.deepEqual(ledger.pinned, { [second.id]: other.receiptKey })
    const [pin] = await readdir(join(root, 'pins'))
    await writeFile(join(root, 'pins', pin), JSON.stringify({ matchId: second.id, receiptKey: saved.receiptKey }))
    await assert.rejects(readForecastLedgerOffline(root), /Invalid offline forecast pin/)
    const [file] = await readdir(join(root, 'receipts'))
    const path = join(root, 'receipts', file)
    const original = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({ ...original, awayGameWinProbability: 0 }))
    await assert.rejects(readForecastLedgerOffline(root), /Invalid offline forecast receipt/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Bo1 score conditioning requires one integer completed-game win', () => {
  const created = receipt(basis(), series(1))
  assert.equal(created.status, 'ready')
  if (created.status !== 'ready') return
  const live = { ...series(1), status: 'live' as const, sourceState: 'inProgress', teams: [
    { ...series(1).teams[0]!, gameWins: 0.5 }, { ...series(1).teams[1]!, gameWins: 0.5 },
  ] }
  assert.deepEqual(scoreConditionedSeriesOdds(created, live, 'lolesports-persisted-site-api').status, 'unavailable')
  live.teams[0]!.gameWins = 1
  live.teams[1]!.gameWins = 0
  const terminal = scoreConditionedSeriesOdds(created, live, 'lolesports-persisted-site-api')
  assert.equal(terminal.status, 'ready')
  if (terminal.status === 'ready') assert.equal(terminal.homeSeriesWinProbability, 1)
})

test('offline store writes each receipt and pin once without overwriting a revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forecast-receipts-'))
  try {
    const current = series()
    const input = { options: { seriesSource: 'lolesports-persisted-site-api' as const }, series: current, basis: basis(), forecastRevision: 'rev-1', generatedAt: before, observedAt: before }
    const saved = await publishPreMatchReceiptOffline(root, input, new Date(before))
    assert.equal(saved.status, 'ready')
    assert.deepEqual(await publishPreMatchReceiptOffline(root, input, new Date(before)), saved)
    const callerInput = {
      ...input, forecast: { ...saved, homeGameWinProbability: 0.99, awayGameWinProbability: 0.01 },
    }
    assert.deepEqual(await publishPreMatchReceiptOffline(root, callerInput, new Date(before)), saved)
    const changedBasis = basis()
    changedBasis.snapshot.standings[0]!.rating = 1100
    await assert.rejects(publishPreMatchReceiptOffline(root, { ...input, basis: changedBasis }, new Date(before)), /Immutable forecast artifact/)
    const live = { ...current, status: 'live' as const, sourceState: 'inProgress' }
    const ledger = await pinPreMatchReceiptOffline(root, live, 'lolesports-persisted-site-api', after)
    assert.equal(pinnedForecast(ledger, live, 'lolesports-persisted-site-api').status, 'ready')
    await writeFile(join(root, 'receipts', 'interrupted-write.tmp'), '{')
    assert.deepEqual(await readForecastLedgerOffline(root), ledger)
    assert.equal((await publishPreMatchReceiptOffline(root, input, new Date(after))).status, 'unavailable')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('public delivery observer proves exact pre-schedule bytes without certifying actual play', async () => {
  const expected = receipt()
  assert.equal(expected.status, 'ready')
  const ledger = appendForecastReceipt(emptyForecastLedger, expected)
  const clock = new Date('2026-09-27T12:30:00.000Z')
  const input = { ledgerUrl: 'https://example.invalid/tournament-data/forecasts/ledger.json', receipt: expected,
    now: () => clock, fetcher: async () => new Response(JSON.stringify(ledger), { headers: { etag: '"fixture-ledger"', date: before } }) }
  const evidence = await observeForecastDelivery(input)
  assert.equal(evidence.observedAt, clock.toISOString(), 'The origin Date header cannot backdate delivery')
  assert.equal(evidence.evaluationEligible, false)
  assert.equal(evidence.certification, 'pending-source-approval-and-actual-play-evidence')
  assert.equal(evidence.etag, '"fixture-ledger"')
  assert.equal(evidence.matchId, expected.matchId)
  const root = await mkdtemp(join(tmpdir(), 'forecast-delivery-'))
  try {
    assert.deepEqual(await recordForecastDeliveryOffline(root, input), evidence)
    assert.deepEqual(await recordForecastDeliveryOffline(root, input), evidence, 'Same observation remains write-once')
  } finally { await rm(root, { recursive: true, force: true }) }
  await assert.rejects(observeForecastDelivery({ ...input, now: () => new Date(start) }), /not observed before/)
  await assert.rejects(observeForecastDelivery({ ...input, fetcher: async () => new Response('{}', { status: 404 }) }), /HTTP 404/)
  await assert.rejects(observeForecastDelivery({ ...input, fetcher: async () => new Response(JSON.stringify(emptyForecastLedger)) }), /not publicly delivered/)
  const altered = { ...expected, teams: expected.teams.map((team, index) => ({ ...team, rating: team.rating + index + 1 })) }
  await assert.rejects(observeForecastDelivery({ ...input, fetcher: async () => new Response(JSON.stringify({ ...ledger, receipts: { [expected.receiptKey]: altered } })) }), /not publicly delivered/)
  await assert.rejects(observeForecastDelivery({ ...input, ledgerUrl: 'https://example.invalid/ledger?token=secret' }), /public HTTPS URL/)
  await assert.rejects(observeForecastDelivery({ ...input, fetcher: async () => new Response(' '.repeat(8 * 1024 * 1024 + 1)) }), /exceeds observation budget/)
})

test('official Bo1/3/5 and side outputs retain exact pilot bytes and version1 keys', () => {
  const options = { seriesSource: 'lolesports-persisted-site-api' as const }
  const outputs = [1, 3, 5].map((bestOf) => ({ forecast: forecastTournamentSeries(series(bestOf), basis(), options), receipt: receipt(basis(), series(bestOf)) }))
  const sides = (['home-blue', 'home-red'] as const).map((sideAssumption) => forecastTournamentSeries(series(1), basis(), { ...options, sideAssumption, sideBasis: 'fixture side assignment', blueSideRatingEdge: 50 }))
  assert.equal(createHash('sha256').update(JSON.stringify({ outputs, sides })).digest('hex'), 'ef795ff31f180d6b861175816be97a674091ae53d766e92205fc8ab3ed8f0e06')
  const frozen = receipt()
  assert.equal(frozen.status, 'ready')
  if (frozen.status !== 'ready') return
  assert.equal(frozen.evaluationEligible, true)
  const state = '["official-match-1","worlds:2026","2026-09-27T13:00:00.000Z","upcoming","unstarted",5,[["source-a",null,null],["source-b",null,null]]]'
  assert.equal(frozen.eventStateVersion, state)
  assert.equal(frozen.receiptKey, JSON.stringify(['official-match-1', state, 'rev-1']))
  const bytes = JSON.stringify(appendForecastReceipt(emptyForecastLedger, frozen))
  assert.ok(isForecastLedger(JSON.parse(bytes)))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '2b8bab7ab994edfa12365bc54deadf1a2743a928ffc2e8c58f28961fb79728a2')
})

test('live pre-play receipts mark evaluationEligible true while seeded-sample receipts stay false and reject forged eligibility', () => {
  const liveReceipt = receipt()
  assert.equal(liveReceipt.status, 'ready')
  if (liveReceipt.status !== 'ready') return
  assert.equal(liveReceipt.evaluationEligible, true)
  assert.equal(isForecastLedger(appendForecastReceipt(emptyForecastLedger, liveReceipt)), true)

  const seededBasis = basis()
  seededBasis.dataMode = 'seeded-sample'
  const seededReceipt = receipt(seededBasis)
  assert.equal(seededReceipt.status, 'ready')
  if (seededReceipt.status !== 'ready') return
  assert.equal(seededReceipt.evaluationEligible, false)
  assert.equal(isForecastLedger(appendForecastReceipt(emptyForecastLedger, seededReceipt)), true)
  const forgedSeeded = { ...seededReceipt, evaluationEligible: true }
  assert.equal(isForecastLedger(appendForecastReceipt(emptyForecastLedger, forgedSeeded)), false)
})

test('tournament forecast uses uncompressed internal predictiveRating when present instead of compressed published rating', () => {
  const exactBasis = basis()
  exactBasis.snapshot.standings[0] = { ...exactBasis.snapshot.standings[0]!, rating: 2050, predictiveRating: 1680, predictiveUncertainty: 30 }
  exactBasis.snapshot.standings[1] = { ...exactBasis.snapshot.standings[1]!, rating: 2020, predictiveRating: 1560, predictiveUncertainty: 30 }
  const exactForecast = forecastTournamentSeries(series(1), exactBasis, { seriesSource: 'lolesports-persisted-site-api' })
  assert.equal(exactForecast.status, 'ready')
  if (exactForecast.status !== 'ready') return

  const legacyBasis = basis()
  legacyBasis.snapshot.standings[0] = { ...legacyBasis.snapshot.standings[0]!, rating: 2050 }
  legacyBasis.snapshot.standings[1] = { ...legacyBasis.snapshot.standings[1]!, rating: 2020 }
  const legacyForecast = forecastTournamentSeries(series(1), legacyBasis, { seriesSource: 'lolesports-persisted-site-api' })
  assert.equal(legacyForecast.status, 'ready')
  if (legacyForecast.status !== 'ready') return

  assert.ok(exactForecast.homeGameWinProbability > legacyForecast.homeGameWinProbability + 0.1)
  assert.equal(exactForecast.teams[0].predictiveRating, 1680)
  assert.equal(exactForecast.teams[1].predictiveRating, 1560)
})

test('colliding namespaces and missing runtime source cannot calculate, create or consume receipts', () => {
  const official = 'lolesports-persisted-site-api'
  const created = receipt()
  assert.equal(created.status, 'ready')
  if (created.status !== 'ready') return
  const ledger = appendForecastReceipt(emptyForecastLedger, created)
  const live = { ...series(), status: 'live' as const, sourceState: 'inProgress', teams: series().teams.map((team, index) => ({ ...team, gameWins: index === 0 ? 1 : 0 })) }
  const pinned = pinPreMatchReceipt(ledger, live, official, after)
  const bytes = JSON.stringify(pinned)
  for (const source of ['leaguepedia-cargo', undefined, 'unknown-provider']) {
    const forecast = Reflect.apply(forecastTournamentSeries, null, [series(), null, { seriesSource: source }])
    assert.equal(forecast.reason, 'unsupported-source')
    assert.equal(Reflect.apply(forecastTournamentSeries, null, [series(), basis(), { seriesSource: source }]).reason, 'unsupported-source')
    assert.equal(Reflect.apply(createPreMatchReceipt, null, [{ series: series(), basis: basis(), options: { seriesSource: source }, forecastRevision: 'collision', generatedAt: before, publishedAt: before, observedAt: before }]).reason, 'unsupported-source')
    assert.equal(Reflect.apply(pinPreMatchReceipt, null, [ledger, live, source, after]), ledger)
    assert.equal(Reflect.apply(pinPreMatchReceipt, null, [pinned, live, source, after]), pinned)
    assert.equal(Reflect.apply(pinnedForecast, null, [pinned, live, source]).reason, 'unsupported-source')
    assert.equal(Reflect.apply(scoreConditionedSeriesOdds, null, [created, live, source]).reason, 'unsupported-source')
  }
  assert.equal(Reflect.apply(forecastTournamentSeries, null, [series(), null]).reason, 'unsupported-source')
  assert.equal(JSON.stringify(pinned), bytes)
})

test('unsupported offline provenance writes no receipt or pin with an existing official ledger', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forecast-source-'))
  const options = { seriesSource: 'lolesports-persisted-site-api' as const }
  const input = { series: series(), basis: basis(), options, forecastRevision: 'rev-1', generatedAt: before, observedAt: before }
  try {
    await publishPreMatchReceiptOffline(root, input, new Date(before))
    const files = await readdir(root, { recursive: true })
    const receiptPath = files.find((path) => path.endsWith('.json'))
    assert.ok(receiptPath)
    const originalBytes = await readFile(join(root, receiptPath), 'utf8')
    const result = await publishPreMatchReceiptOffline(root, { ...input, options: { seriesSource: 'leaguepedia-cargo' } }, new Date(before))
    assert.equal(result.status === 'unavailable' && result.reason, 'unsupported-source')
    const live = { ...series(), status: 'live' as const, sourceState: 'inProgress' }
    const ledger = await pinPreMatchReceiptOffline(root, live, 'leaguepedia-cargo', after)
    assert.deepEqual(ledger.pinned, {})
    assert.deepEqual(await readdir(root, { recursive: true }), files)
    assert.equal(await readFile(join(root, receiptPath), 'utf8'), originalBytes)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Pro posteriors drive both Compare and tournament receipts and reject mixed snapshots', () => {
  const b = basis()
  b.model.version = b.snapshot.modelVersion = 'p1-state-space-v1'
  const [a, c] = b.snapshot.standings
  const teams = Object.fromEntries([a, c].map((row, i) => {
    row.predictiveRating = 1530 - 60 * i
    row.predictiveUncertainty = 40
    return [row.team, { predictiveRating: row.predictiveRating, predictiveUncertainty: 40, league: 'LCK', leagueVariance: 0.1, rawLogit: 0 }]
  }))
  b.model.parameters = { winProbabilityEloScale: 130, winProbabilityUncertaintyScale: 130, winProbabilityUncertaintyFloor: 0,
    teams, meta: [0, 0, 0], edge: 0, quadrature: [[0, 1]] }
  const comparison = estimatePublicMatchup(a, c, b.model, { bestOf: 3 })
  const p = 1 / (1 + Math.exp(-60 * Math.LN10 / 130 / Math.sqrt(1 + Math.PI / 8 * (2 * (40 * Math.LN10 / 130) ** 2 - 0.2))))
  assert.ok(Math.abs(comparison.homeSeriesWinProbability - p * p * (3 - 2 * p)) < 1e-10)
  const frozen = receipt(b, series(3))
  assert.equal(frozen.status, 'ready')
  assert.equal(frozen.homeSeriesWinProbability, comparison.homeSeriesWinProbability)
  assert.equal(frozen.evaluationEligible, true)
  a.predictiveRating = 1400
  assert.equal(forecastTournamentSeries(series(), b, { seriesSource: 'lolesports-persisted-site-api' }).status, 'unavailable')
})

test('archived Compare rows use their own replay calibration under a P1 manifest', () => {
  const b = basis()
  const [a, c] = b.snapshot.standings
  const expected = estimatePublicMatchup(a, c, { version: 'archive', configHash: 'old', ratingScale: customScale })
  a.replayModel = c.replayModel = { version: 'archive', configHash: 'old' }
  const estimate = estimatePublicMatchup(a, c, { ...b.model, version: 'p1-state-space-v1' })
  assert.equal(estimate.modelVersion, 'archive')
  assert.equal(estimate.homeGameWinProbability, expected.homeGameWinProbability)
  delete c.replayModel
  assert.throws(() => estimatePublicMatchup(a, c), /different model snapshots/)
})
