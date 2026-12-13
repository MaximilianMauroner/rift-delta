import { matchesUpcomingContestState, ratingContestStateVersion as tournamentEventStateVersion } from '../../rankings/evidence.ts'
import type { ModelInfo, PublicRankingShard, PublicTeamStanding } from '../../rankings/types.ts'
import {
  DEFAULT_BLUE_SIDE_RATING_EDGE, estimatePublicMatchup, ratingScaleFromUnknown, seriesSwingStateProbability,
  type PublicMatchupSideAssumption,
} from '../../rankings/read.ts'
import { normalizeStatus, type TournamentSeries, type TournamentFeedSource } from './tournamentFeed.ts'
import { compareCodeUnits } from '../../../shared/codeUnitOrder.mjs'

export { tournamentEventStateVersion }

const OFFICIAL_SOURCE = 'lolesports-persisted-site-api' as const

/** An explicit, reviewed crosswalk. Source names and display codes are never join keys. */
export type TournamentTeamIdentityMap = {
  version: 1
  source: typeof OFFICIAL_SOURCE
  revision: string
  mappings: Array<{ sourceTeamId: string; teamId: string }>
}

export type ForecastBasis = {
  snapshotId: string
  ratingDataAsOf: string
  ratingPublishedAt: string
  dataMode: 'scheduled-public-data' | 'seeded-sample' | 'no-data'
  model: ModelInfo
  snapshot: PublicRankingShard
  identityMap: TournamentTeamIdentityMap
}

export type ForecastUnavailableReason =
  | 'unsupported-source' | 'unsupported-format' | 'missing-team-id' | 'unmapped-team' | 'ambiguous-identity'
  | 'missing-rating' | 'missing-model' | 'missing-rating-scale' | 'stale-model-basis'
  | 'not-upcoming' | 'already-started' | 'invalid-time' | 'invalid-score' | 'no-prestart-receipt'

export type ForecastUnavailable = { status: 'unavailable'; reason: ForecastUnavailableReason; detail: string }
export type ForecastReady = {
  status: 'ready'
  matchId: string
  eventId: string
  bestOf: 1 | 3 | 5
  sideAssumption: PublicMatchupSideAssumption
  sideBasis: string
  blueSideRatingEdge: number
  teams: [ForecastTeamInput, ForecastTeamInput]
  homeGameWinProbability: number
  awayGameWinProbability: number
  homeSeriesWinProbability: number
  awaySeriesWinProbability: number
  modelVersion: string
  modelConfigHash: string
  snapshotId: string
  ratingDataAsOf: string
  ratingPublishedAt: string
  identityRevision: string
  dataMode: ForecastBasis['dataMode']
  warnings: string[]
}
export type ForecastTeamInput = {
  sourceTeamId: string
  teamId: string
  name: string
  rating: number
  uncertainty: number
  predictiveRating?: number
  predictiveUncertainty?: number
  rosterBasis: PublicTeamStanding['rosterBasis']
}
export type TournamentForecast = ForecastReady | ForecastUnavailable

export function isTournamentTeamIdentityMap(value: unknown): value is TournamentTeamIdentityMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const map = value as Partial<TournamentTeamIdentityMap>
  return map.version === 1 && map.source === OFFICIAL_SOURCE
    && typeof map.revision === 'string' && map.revision.length > 0
    && Array.isArray(map.mappings) && map.mappings.every((entry) =>
      Boolean(entry && typeof entry.sourceTeamId === 'string' && entry.sourceTeamId.length
        && typeof entry.teamId === 'string' && entry.teamId.length))
    && new Set(map.mappings.map((entry) => entry.sourceTeamId)).size === map.mappings.length
}

export type ForecastOptions = {
  seriesSource: TournamentFeedSource
  sideAssumption?: PublicMatchupSideAssumption
  sideBasis?: string
  blueSideRatingEdge?: number
}
export type WorldsForecastInput = { seriesSource: TournamentFeedSource; basis: ForecastBasis | null }

export function forecastSourceUnavailable(seriesSource: TournamentFeedSource): ForecastUnavailable | null {
  return seriesSource === OFFICIAL_SOURCE ? null : unavailable('unsupported-source', 'Forecasts are unavailable for this schedule source. A reviewed source-specific identity map and rules are required.')
}

export function forecastTournamentSeries(
  series: TournamentSeries,
  basis: ForecastBasis | null,
  options: ForecastOptions,
): TournamentForecast {
  const sourceError = forecastSourceUnavailable(options?.seriesSource)
  if (sourceError) return sourceError
  if (!basis) return unavailable('stale-model-basis', 'Current ratings are unavailable.')
  if (series.status !== 'upcoming' || normalizeStatus(series.sourceState) !== 'upcoming') return unavailable('not-upcoming', 'Only a source-upcoming series can receive a new pre-match forecast.')
  if (!noCompletedGameEvidence(series)) return unavailable('already-started', 'The upcoming source row already contains played-game or result evidence.')
  if (series.bestOf !== 1 && series.bestOf !== 3 && series.bestOf !== 5) return unavailable('unsupported-format', 'Only decisive Bo1, Bo3 and Bo5 are supported; tie-capable or unknown formats need reviewed rules.')
  const homeId = series.teams[0]?.id
  const awayId = series.teams[1]?.id
  if (series.teams.length !== 2 || !homeId || !awayId) return unavailable('missing-team-id', 'Both source team IDs must be known.')
  if (!isTournamentTeamIdentityMap(basis.identityMap)) return unavailable('ambiguous-identity', 'A valid, explicit source-to-ranking team ID crosswalk is required.')
  if (!basis.model?.version || !basis.model.configHash || basis.model.version.startsWith('unknown') || basis.model.configHash.startsWith('unknown')) return unavailable('missing-model', 'The published model version and configuration hash are required.')
  const parameters = basis.model.parameters
  if (!isRecord(parameters)
    || !positive(parameters.winProbabilityEloScale) || !positive(parameters.winProbabilityUncertaintyScale)
    || !probability(parameters.winProbabilityUncertaintyFloor)) {
    return unavailable('missing-model', 'The published probability calibration parameters are required.')
  }
  const modelScale = ratingScaleFromUnknown(basis.model.ratingScale)
  const snapshotScale = ratingScaleFromUnknown(basis.snapshot.ratingScale)
  if (!modelScale || !snapshotScale) return unavailable('missing-rating-scale', 'The published rating scale is required.')
  if (basis.snapshot.modelVersion !== basis.model.version || basis.snapshot.modelConfigHash !== basis.model.configHash
    || JSON.stringify(snapshotScale) !== JSON.stringify(modelScale)) {
    return unavailable('stale-model-basis', 'The chosen snapshot and model metadata disagree.')
  }
  if (!basis.snapshotId || !validTime(basis.ratingDataAsOf) || !validTime(basis.ratingPublishedAt)) return unavailable('stale-model-basis', 'A dated, identified current rating snapshot is required.')
  const sideAssumption = options.sideAssumption ?? 'neutral'
  if (sideAssumption !== 'neutral' && (series.bestOf !== 1 || !options.sideBasis)) return unavailable('unsupported-format', 'Sourced side selection is supported for Bo1 only; series side rotation is unknown.')
  const posterior = basis.model.version === 'p1-state-space-v1'
  if (posterior && (typeof parameters.edge !== 'number' || !Number.isFinite(parameters.edge)
    || !isRecord(parameters.teams) || !Array.isArray(parameters.meta) || parameters.meta.length !== 3
    || !parameters.meta.every(Number.isFinite) || !Array.isArray(parameters.quadrature) || !parameters.quadrature.length)) {
    return unavailable('missing-model', 'The Pro posterior calibration is incomplete.')
  }
  const blueSideRatingEdge = posterior
    ? Math.abs(Number(parameters.edge)) * parameters.winProbabilityEloScale / Math.LN10
    : options.blueSideRatingEdge ?? DEFAULT_BLUE_SIDE_RATING_EDGE
  if (!Number.isFinite(blueSideRatingEdge) || blueSideRatingEdge < 0) return unavailable('missing-model', 'A valid side rating edge is required.')
  const homeTeam = basis.identityMap.mappings.find(entry => entry.sourceTeamId === homeId)?.teamId
  const awayTeam = basis.identityMap.mappings.find(entry => entry.sourceTeamId === awayId)?.teamId
  if (!homeTeam || !awayTeam) return unavailable('unmapped-team', 'A source team ID has no verified ranking identity mapping.')
  if (homeTeam === awayTeam) return unavailable('ambiguous-identity', 'Both source slots map to the same ranking team.')
  const home = uniqueStanding(basis.snapshot.standings, homeTeam)
  const away = uniqueStanding(basis.snapshot.standings, awayTeam)
  if (!home || !away) return unavailable('ambiguous-identity', 'Each mapped team must have exactly one row in the chosen current snapshot.')
  if ([home, away].some((standing) => !Number.isFinite(standing.rating) || !Number.isFinite(standing.uncertainty)
    || standing.uncertainty < 0 || !standing.rosterBasis
    || (standing.predictiveRating !== undefined && !Number.isFinite(standing.predictiveRating))
    || (standing.predictiveUncertainty !== undefined && (!Number.isFinite(standing.predictiveUncertainty) || standing.predictiveUncertainty < 0)))) {
    return unavailable('missing-rating', 'Published ratings, uncertainty and roster basis are required for both teams.')
  }
  if (posterior && isRecord(parameters.teams)) {
    for (const standing of [home, away]) {
      const row = parameters.teams[standing.team]
      if (!isRecord(row) || !Number.isFinite(standing.predictiveRating) || !Number.isFinite(standing.predictiveUncertainty)
        || row.predictiveRating !== standing.predictiveRating || row.predictiveUncertainty !== standing.predictiveUncertainty) {
        return unavailable('stale-model-basis', 'Team posterior does not match the published snapshot.')
      }
    }
  }
  const estimate = estimatePublicMatchup(home, away, basis.model, { bestOf: series.bestOf, sideAssumption, blueSideRatingEdge })
  const warnings: string[] = []
  if (basis.dataMode !== 'scheduled-public-data') warnings.push('Ratings are seeded or unavailable sample data, not official LoL Esports rankings.')
  for (const standing of [home, away]) {
    if (!standing.eligibility?.eligible || standing.wins + standing.losses < 10) warnings.push(`${standing.team} has sparse or provisional model evidence.`)
  }
  return {
    status: 'ready', matchId: series.id, eventId: series.eventId, bestOf: series.bestOf,
    sideAssumption, sideBasis: options.sideBasis ?? 'Neutral side; no sourced side-selection policy.', blueSideRatingEdge,
    teams: [forecastTeam(homeId, home), forecastTeam(awayId, away)],
    homeGameWinProbability: estimate.homeGameWinProbability, awayGameWinProbability: estimate.awayGameWinProbability,
    homeSeriesWinProbability: estimate.homeSeriesWinProbability, awaySeriesWinProbability: estimate.awaySeriesWinProbability,
    modelVersion: basis.model.version, modelConfigHash: basis.model.configHash,
    snapshotId: basis.snapshotId, ratingDataAsOf: basis.ratingDataAsOf, ratingPublishedAt: basis.ratingPublishedAt,
    identityRevision: basis.identityMap.revision, dataMode: basis.dataMode, warnings,
  }
}

function uniqueStanding(standings: PublicTeamStanding[], teamId: string) {
  let found: PublicTeamStanding | undefined
  for (const row of standings) {
    if (row.teamId !== teamId) continue
    if (found) return
    found = row
  }
  return found
}

function forecastTeam(sourceTeamId: string, standing: PublicTeamStanding): ForecastTeamInput {
  return {
    sourceTeamId, teamId: standing.teamId, name: standing.team,
    rating: standing.rating, uncertainty: standing.uncertainty, rosterBasis: standing.rosterBasis,
    ...(typeof standing.predictiveRating === 'number' && Number.isFinite(standing.predictiveRating)
      ? { predictiveRating: standing.predictiveRating } : {}),
    ...(typeof standing.predictiveUncertainty === 'number' && Number.isFinite(standing.predictiveUncertainty)
      ? { predictiveUncertainty: standing.predictiveUncertainty } : {}),
  }
}

export type ForecastReceipt = Readonly<ForecastReady & {
  receiptKey: string
  eventStateVersion: string
  forecastRevision: string
  generatedAt: string
  publishedAt: string
  sourceObservedAt: string
  scheduledStartAt: string
  evaluationEligible: boolean
}>
export type ForecastLedger = Readonly<{
  version: 1
  receipts: Readonly<Record<string, ForecastReceipt>>
  pinned: Readonly<Record<string, string>>
}>
export const emptyForecastLedger: ForecastLedger = { version: 1, receipts: {}, pinned: {} }

function timestamp(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) : NaN
}

type ReceiptTimes = Pick<ForecastReceipt, 'generatedAt' | 'publishedAt' | 'sourceObservedAt' | 'scheduledStartAt' | 'ratingPublishedAt' | 'ratingDataAsOf'>

function receiptTimeError(times: Partial<ReceiptTimes>) {
  const generated = timestamp(times.generatedAt)
  const published = timestamp(times.publishedAt)
  const start = timestamp(times.scheduledStartAt)
  const latestInput = Math.max(timestamp(times.sourceObservedAt), timestamp(times.ratingPublishedAt), timestamp(times.ratingDataAsOf))
  if (![latestInput, generated, published, start].every(Number.isFinite)) {
    return unavailable('invalid-time', 'A valid scheduled start, observation, generation and publication time are required.')
  }
  if (latestInput > generated || generated > published || published >= start) {
    return unavailable('already-started', 'Only a genuinely published, source-upcoming forecast before the scheduled start is eligible as pre-match.')
  }
  return null
}

function complementary(home: unknown, away: unknown) {
  return probability(home) && probability(away) && Math.abs(home + away - 1) <= 0.0002
}

export function hasValidForecastProbabilities(forecast: Partial<ForecastReady>) {
  return complementary(forecast.homeGameWinProbability, forecast.awayGameWinProbability)
    && complementary(forecast.homeSeriesWinProbability, forecast.awaySeriesWinProbability)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isForecastTeam(team: unknown): team is ForecastTeamInput {
  return isRecord(team) && nonemptyString(team.sourceTeamId) && nonemptyString(team.teamId)
    && typeof team.name === 'string' && typeof team.rosterBasis === 'string'
    && Number.isFinite(team.rating) && typeof team.uncertainty === 'number'
    && Number.isFinite(team.uncertainty) && team.uncertainty >= 0
    && (team.predictiveRating === undefined || (typeof team.predictiveRating === 'number' && Number.isFinite(team.predictiveRating)))
    && (team.predictiveUncertainty === undefined || (typeof team.predictiveUncertainty === 'number' && Number.isFinite(team.predictiveUncertainty) && team.predictiveUncertainty >= 0))
}

export function isPreMatchReceiptEvaluationEligible(receipt: Partial<ForecastReceipt>): boolean {
  return receipt.status === 'ready'
    && receipt.dataMode === 'scheduled-public-data'
    && nonemptyString(receipt.modelVersion) && !receipt.modelVersion.startsWith('unknown')
    && nonemptyString(receipt.modelConfigHash) && !receipt.modelConfigHash.startsWith('unknown')
    && Array.isArray(receipt.teams) && receipt.teams.length === 2 && receipt.teams.every(isForecastTeam)
    && receiptTimeError(receipt) === null
    && hasValidForecastProbabilities(receipt)
}

export function isForecastReceipt(value: unknown): value is ForecastReceipt {
  if (!isRecord(value)) return false
  const receipt: Partial<ForecastReceipt> = value
  const { bestOf, sideAssumption, dataMode, blueSideRatingEdge } = receipt
  if (receipt.status !== 'ready' || typeof receipt.evaluationEligible !== 'boolean'
    || (receipt.evaluationEligible && !isPreMatchReceiptEvaluationEligible(receipt))
    || !nonemptyString(receipt.modelVersion) || !nonemptyString(receipt.modelConfigHash)
    || !nonemptyString(receipt.snapshotId) || !nonemptyString(receipt.identityRevision)
    || !dataMode || !['scheduled-public-data', 'seeded-sample', 'no-data'].includes(dataMode)
    || !Array.isArray(receipt.warnings) || !receipt.warnings.every(warning => typeof warning === 'string')) return false
  if (typeof receipt.sideBasis !== 'string' || typeof blueSideRatingEdge !== 'number'
    || !Number.isFinite(blueSideRatingEdge) || blueSideRatingEdge < 0) return false
  if (sideAssumption !== 'neutral' && (bestOf !== 1 || (sideAssumption !== 'home-blue' && sideAssumption !== 'home-red'))) return false
  return receiptTimeError(receipt) === null && hasValidForecastProbabilities(receipt) && receiptSourceStateMatches(receipt)
}

export function isForecastLedger(value: unknown): value is ForecastLedger {
  if (!isRecord(value) || value.version !== 1) return false
  const { receipts, pinned } = value
  if (!isRecord(receipts) || !isRecord(pinned)) return false
  for (const [key, receipt] of Object.entries(receipts)) {
    if (!isForecastReceipt(receipt) || receipt.receiptKey !== key) return false
  }
  return Object.entries(pinned).every(([matchId, key]) => {
    if (typeof key !== 'string') return false
    const receipt = receipts[key]
    return isRecord(receipt) && receipt.matchId === matchId
  })
}

export function createPreMatchReceipt(input: {
  series: TournamentSeries; basis: ForecastBasis; options: ForecastOptions; forecastRevision: string
  generatedAt: string; publishedAt: string; observedAt: string
}): ForecastReceipt | ForecastUnavailable {
  const { series, basis, options, forecastRevision, generatedAt, publishedAt, observedAt } = input
  const forecast = forecastTournamentSeries(series, basis, options)
  if (forecast.status !== 'ready') return forecast
  if (!forecastRevision) return unavailable('stale-model-basis', 'A forecast revision is required.')
  const scheduledStartAt = series.startTime ?? ''
  const timeError = receiptTimeError({ ...forecast, scheduledStartAt, generatedAt, publishedAt, sourceObservedAt: observedAt })
  if (timeError) return timeError
  const eventStateVersion = tournamentEventStateVersion(series)
  const receiptKey = JSON.stringify([series.id, eventStateVersion, forecastRevision])
  const draft = {
    ...forecast, receiptKey, eventStateVersion, forecastRevision, generatedAt, publishedAt, sourceObservedAt: observedAt,
    scheduledStartAt,
  }
  return structuredClone({ ...draft, evaluationEligible: isPreMatchReceiptEvaluationEligible(draft) })
}

export function appendForecastReceipt(ledger: ForecastLedger, receipt: ForecastReceipt): ForecastLedger {
  const prior = ledger.receipts[receipt.receiptKey]
  if (prior) {
    if (JSON.stringify(prior) !== JSON.stringify(receipt)) throw new Error('Forecast receipt key already exists with different content')
    return ledger
  }
  return { ...ledger, receipts: { ...ledger.receipts, [receipt.receiptKey]: structuredClone(receipt) } }
}

/** Pin once when a source series leaves upcoming; later rating or source corrections cannot rewrite history. */
export function pinPreMatchReceipt(ledger: ForecastLedger, series: TournamentSeries, seriesSource: TournamentFeedSource, firstStartedObservedAt: string): ForecastLedger {
  if (forecastSourceUnavailable(seriesSource)) return ledger
  const sourceStatus = normalizeStatus(series.sourceState)
  if (ledger.pinned[series.id] || (series.status !== 'live' && series.status !== 'completed')
    || (sourceStatus !== 'live' && sourceStatus !== 'completed') || !validTime(firstStartedObservedAt)) return ledger
  const started = Date.parse(firstStartedObservedAt)
  let latest: ForecastReceipt | undefined
  for (const receipt of Object.values(ledger.receipts)) {
    if (!sameSeriesBasis(receipt, series)) continue
    const published = Date.parse(receipt.publishedAt)
    if (!(published < started && published < Date.parse(receipt.scheduledStartAt))) continue
    if (!latest || comparePublication(receipt, latest) > 0) latest = receipt
  }
  return latest ? { ...ledger, pinned: { ...ledger.pinned, [series.id]: latest.receiptKey } } : ledger
}

function comparePublication(a: ForecastReceipt, b: ForecastReceipt) {
  return Date.parse(a.publishedAt) - Date.parse(b.publishedAt)
    || compareCodeUnits(a.forecastRevision, b.forecastRevision)
    || compareCodeUnits(a.receiptKey, b.receiptKey)
}

export function pinnedForecast(ledger: ForecastLedger, series: TournamentSeries, seriesSource: TournamentFeedSource): ForecastReceipt | ForecastUnavailable {
  const sourceError = forecastSourceUnavailable(seriesSource)
  if (sourceError) return sourceError
  const key = ledger.pinned[series.id]
  const receipt = key && ledger.receipts[key]
  if (!receipt) return unavailable('no-prestart-receipt', 'No published pre-start forecast receipt exists for this series.')
  return sameSeriesBasis(receipt, series) ? receipt
    : unavailable('stale-model-basis', 'The source participants, event or format changed after the pre-match receipt was pinned.')
}

export function scoreConditionedSeriesOdds(receipt: ForecastReceipt, series: TournamentSeries, seriesSource: TournamentFeedSource):
  | { status: 'ready'; homeSeriesWinProbability: number; awaySeriesWinProbability: number; label: 'score-conditioned' }
  | ForecastUnavailable {
  const sourceError = forecastSourceUnavailable(seriesSource)
  if (sourceError) return sourceError
  if (!sameSeriesBasis(receipt, series)) {
    return unavailable('stale-model-basis', 'The live series identity or format differs from the pinned pre-series basis.')
  }
  if (series.status !== 'live' && series.status !== 'completed') return unavailable('not-upcoming', 'Score-conditioned odds require live or completed source state.')
  const [homeWins, awayWins] = series.teams.map((team) => team.gameWins)
  if (homeWins === null || awayWins === null || homeWins === undefined || awayWins === undefined) return unavailable('invalid-score', 'A validated completed-game score is required.')
  const outcomes = series.teams.map((team) => team.outcome?.trim().toLowerCase() ?? '')
  if (outcomes.some(Boolean)) {
    const winsNeeded = Math.floor(receipt.bestOf / 2) + 1
    const winner = homeWins >= winsNeeded ? 0 : awayWins >= winsNeeded ? 1 : null
    if (winner === null || outcomes[winner] !== 'win' || outcomes[1 - winner] !== 'loss') {
      return unavailable('invalid-score', 'Source outcome and completed-game score disagree.')
    }
  }
  try {
    if (receipt.bestOf === 1) {
      if (!Number.isInteger(homeWins) || !Number.isInteger(awayWins)
        || !((homeWins === 1 && awayWins === 0) || (homeWins === 0 && awayWins === 1))) throw new Error('Invalid Bo1 score')
      return { status: 'ready', homeSeriesWinProbability: homeWins, awaySeriesWinProbability: awayWins, label: 'score-conditioned' }
    }
    const odds = seriesSwingStateProbability({ bestOf: receipt.bestOf, teamAWins: homeWins, teamBWins: awayWins,
      teamAGameWinProbability: receipt.homeGameWinProbability })
    if (series.status === 'completed' && !odds.terminal) throw new Error('Incomplete completed series')
    return { status: 'ready', homeSeriesWinProbability: odds.teamASeriesWinProbability,
      awaySeriesWinProbability: odds.teamBSeriesWinProbability, label: 'score-conditioned' }
  } catch {
    return unavailable('invalid-score', 'The source score is impossible for the frozen decisive series format.')
  }
}

function validTime(value: string | null | undefined): value is string { return Number.isFinite(timestamp(value)) }
function positive(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value > 0 }
function probability(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 }
function nonemptyString(value: unknown): value is string { return typeof value === 'string' && value.length > 0 }
function sameSeriesBasis(receipt: ForecastReceipt, series: TournamentSeries) {
  return receipt.matchId === series.id && receipt.eventId === series.eventId && receipt.bestOf === series.bestOf
    && series.teams.length === 2 && series.teams[0]?.id === receipt.teams[0].sourceTeamId
    && series.teams[1]?.id === receipt.teams[1].sourceTeamId
    && validTime(series.startTime) && Date.parse(receipt.publishedAt) < Date.parse(series.startTime)
}
function noCompletedGameEvidence(series: TournamentSeries) {
  return series.teams.every((team) => (team.gameWins === null || team.gameWins === 0)
    && (team.outcome === null || team.outcome.trim() === ''))
}
function receiptSourceStateMatches(receipt: Partial<ForecastReceipt>) {
  const { teams, bestOf } = receipt
  if (!nonemptyString(receipt.receiptKey) || !nonemptyString(receipt.eventStateVersion)
    || !nonemptyString(receipt.forecastRevision) || !nonemptyString(receipt.matchId)
    || !nonemptyString(receipt.eventId) || !nonemptyString(receipt.scheduledStartAt)
    || !Array.isArray(teams) || teams.length !== 2 || !teams.every(isForecastTeam)
    || (bestOf !== 1 && bestOf !== 3 && bestOf !== 5)) return false
  try {
    const key: unknown = JSON.parse(receipt.receiptKey)
    if (!Array.isArray(key) || key.length !== 3) return false
    const [matchId, state, revision] = key
    return matchId === receipt.matchId && state === receipt.eventStateVersion && revision === receipt.forecastRevision
      && matchesUpcomingContestState(JSON.parse(state), {
        id: receipt.matchId, eventId: receipt.eventId, startTime: receipt.scheduledStartAt, bestOf,
        teamIds: [teams[0].sourceTeamId, teams[1].sourceTeamId],
      })
  } catch { return false }
}
function unavailable(reason: ForecastUnavailableReason, detail: string): ForecastUnavailable { return { status: 'unavailable', reason, detail } }
