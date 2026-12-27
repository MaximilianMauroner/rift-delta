import type { PublicMatchHistoryEntry } from '../../domains/rankings/types'
import { hasConsistentImpactDirection } from '../../domains/rankings/read'
import { UPSET_CHANCE, upsetChanceLabel } from '../rankings/upset'

export type SeriesSide = 'A' | 'B'


/** Rating changes at or above this size draw a full-width bar. */
export const DELTA_BAR_CAP = 50

export type SeriesRatingChange =
  | { kind: 'held' }
  | { kind: 'missing' }
  | {
    kind: 'applied'
    teamA: number
    teamB: number
    /** Pre-match chance of the team named in `chanceSide`, on a 0-1 scale. */
    chance?: number
    chanceSide: SeriesSide
    eventWeight?: number
    upset: boolean
  }

type SeriesScore = Pick<PublicMatchHistoryEntry, 'bestOf' | 'seriesWinsA' | 'seriesWinsB'>

/** The side with the majority its format asks for. A lead short of that has not won: the series may still be running. */
export function seriesWinner(match: SeriesScore): SeriesSide | undefined {
  if (Math.max(match.seriesWinsA, match.seriesWinsB) <= match.bestOf / 2 || match.seriesWinsA === match.seriesWinsB) return undefined
  return match.seriesWinsA > match.seriesWinsB ? 'A' : 'B'
}

/**
 * The score neither decides its format nor fills it with a draw. That can be a
 * live series, a missing game or a wrong stored format. The score cannot tell
 * which, so it is shown without a winner. Wrong formats are put right in the source.
 */
export function isUnresolvedSeries(match: SeriesScore) {
  return !seriesFormat(match.bestOf, match.seriesWinsA, match.seriesWinsB)
}

/** "Bo5", or nothing when the score neither reaches its majority nor fills it, because the stored format may be wrong. */
export function seriesFormat(bestOf: number, winsA: number, winsB: number) {
  const fits = winsA === winsB ? winsA + winsB === bestOf : Math.max(winsA, winsB) > bestOf / 2
  return fits ? `Bo${bestOf}` : undefined
}

/**
 * Reads the series-level rating change from the summary game. The pre-match
 * chance is reported for the winner, because that is the number an upset is
 * judged by. Series whose deltas do not reconcile report `missing`, and show no
 * chance or upset, because their inputs are not trustworthy.
 */
export function seriesRatingChange(match: PublicMatchHistoryEntry, stateSpace = false, gameCount = 1): SeriesRatingChange {
  if (match.impact.unit === 'held') return { kind: 'held' }
  const { teamA, teamB, expectedTeamA, expectedTeamB, eventWeight } = match.impact
  if (!hasConsistentImpactDirection(match) || typeof teamA !== 'number' || typeof teamB !== 'number') return { kind: 'missing' }
  const winner = seriesWinner(match)
  const chanceSide = winner ?? 'A'
  const expected = chanceSide === 'A' ? expectedTeamA : expectedTeamB
  // The model version alone cannot distinguish a replay chance in an older P1 file.
  const verifiedBo1 = match.bestOf === 1 && match.seriesState === 'completed'
    && gameCount === 1 && match.gameNumber === 1 && match.seriesWinsA + match.seriesWinsB === 1
    && match.impact.chanceSource === 'p1-pregame'
  const verifiedSeries = (match.bestOf === 3 || match.bestOf === 5) && match.seriesState === 'completed'
    && Math.max(match.seriesWinsA, match.seriesWinsB) === Math.ceil(match.bestOf / 2)
    && match.seriesWinsA !== match.seriesWinsB
    && match.impact.chanceSource === 'p1-pregame-series'
  const verified = !stateSpace || verifiedBo1 || verifiedSeries
  const chance = verified && typeof expected === 'number' && expected >= 0 && expected <= 1 ? expected : undefined
  return {
    kind: 'applied',
    teamA,
    teamB,
    chance,
    chanceSide,
    eventWeight: typeof eventWeight === 'number' && Number.isFinite(eventWeight) ? eventWeight : undefined,
    upset: winner !== undefined && chance !== undefined && chance < UPSET_CHANCE,
  }
}

/**
 * Both sides' chances as percents that add up to 100. An upset winner keeps its
 * own label, which stays under the upset line, and the other side is the rest.
 */
export function seriesChances(change: SeriesRatingChange): Record<SeriesSide, string> | undefined {
  if (change.kind !== 'applied' || change.chance === undefined) return undefined
  const label = change.upset ? upsetChanceLabel(change.chance) : `${Math.round(change.chance * 100)}%`
  const rest = `${Number((100 - parseFloat(label)).toFixed(1))}%`
  return change.chanceSide === 'A' ? { A: label, B: rest } : { A: rest, B: label }
}

/** Bar length in pixels for a rating change. Any non-zero change stays visible. */
export function deltaBarWidth(delta: number, maxWidth: number) {
  const size = Math.min(Math.abs(delta), DELTA_BAR_CAP)
  if (size === 0 || !Number.isFinite(size)) return 0
  return Math.max(2, Math.round((size / DELTA_BAR_CAP) * maxWidth))
}
