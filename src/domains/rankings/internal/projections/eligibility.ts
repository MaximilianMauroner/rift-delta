import { isRatedTeamLeague } from '../evidence/regionTaxonomy.ts'
import { leagueTierDefinitions } from '../policy/leagueTiers.ts'
import type { EligibilityReason, LeagueTierName, TeamEligibility, TeamHistoryPoint } from '../../types.ts'
import {
  groupAdjacentTimelineEntries,
  isResolvedTimelineResult,
  summarizeTimelineResults,
  timelineGroupKey,
} from '../queries/timelineCompaction.ts'

export const defaultEligibilityConfig = {
  // Eligibility consumes match-level history; 20 matches is roughly the old 30-game gate for Bo3-heavy leagues.
  minTotalGames: 20,
  // A year always spans the off-season, so a league break cannot empty the window.
  currentWindowDays: 365,
  minCurrentWindowGames: 6,
  // Longest a team may sit out while its own league keeps playing.
  maxLeagueAbsenceDays: 90,
  maxUncertainty: 105,
  minInternationalMatchesForUnanchoredLeague: 2,
} as const

export type EligibilityInput = {
  history: TeamHistoryPoint[]
  lastDate: string
  /** Last day two teams of this league met, from leagueLastPlayedDates. Defaults to lastDate. */
  leagueLastPlayed?: string
  uncertainty: number
  league?: string
  leagueTier: LeagueTierName
  leagueInternationalMatches: number
  isDevelopmentalTeam?: boolean
}

export function evaluateTeamEligibility(
  input: EligibilityInput,
  config = defaultEligibilityConfig,
): TeamEligibility {
  const lastPlayed = input.history.at(-1)?.date
  const totalGames = input.history.length
  const daysSinceLastMatch = lastPlayed ? daysBetween(lastPlayed, input.lastDate) : undefined
  const currentWindowGames = input.history.filter((point) => daysBetween(point.date, input.lastDate) <= config.currentWindowDays).length
  // Activity is judged against the league's own schedule, not the calendar: nobody can play during its break.
  const leagueLastPlayed = input.leagueLastPlayed ?? input.lastDate
  // Both windows are closed, so a league that rarely plays rated matches cannot stretch its team's recent form.
  const gamesInWindowEnding = (end: string) => input.history.filter((point) =>
    point.date <= end && daysBetween(point.date, end) <= config.maxLeagueAbsenceDays).length
  const leaguePaceGames = Math.max(gamesInWindowEnding(leagueLastPlayed), gamesInWindowEnding(input.lastDate))
  const reasons: EligibilityReason[] = []
  const hasCurrentRatedLeagueSignal = Boolean(
    input.league
    && isRatedTeamLeague(input.league)
    && leaguePaceGames >= config.minCurrentWindowGames
    && input.leagueInternationalMatches >= config.minInternationalMatchesForUnanchoredLeague,
  )

  if (totalGames < config.minTotalGames && !hasCurrentRatedLeagueSignal) reasons.push('low-total-volume')
  if (currentWindowGames < config.minCurrentWindowGames) reasons.push('low-current-volume')
  if (!lastPlayed || daysBetween(lastPlayed, leagueLastPlayed) > config.maxLeagueAbsenceDays) reasons.push('stale')
  if (input.uncertainty > config.maxUncertainty) reasons.push('high-uncertainty')
  if (input.isDevelopmentalTeam) {
    reasons.push('unanchored-league')
  } else if (input.leagueTier === 'emerging' || input.leagueTier === 'unknown') {
    reasons.push('unanchored-league')
  } else if (!leagueTierDefinitions[input.leagueTier].anchorEligible && input.leagueInternationalMatches < config.minInternationalMatchesForUnanchoredLeague) {
    reasons.push('unanchored-league')
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    totalGames,
    minTotalGames: config.minTotalGames,
    currentWindowGames,
    minCurrentWindowGames: config.minCurrentWindowGames,
    windowDays: config.currentWindowDays,
    daysSinceLastMatch,
    lastPlayed,
  }
}

/** The last day on which two teams of the same league met, by league. */
export function leagueLastPlayedDates(
  histories: Iterable<readonly [team: string, points: readonly Pick<TeamHistoryPoint, 'date' | 'opponent'>[]]>,
  leagueFor: (team: string) => string | undefined,
): Map<string, string> {
  const dates = new Map<string, string>()
  for (const [team, points] of histories) {
    const league = leagueFor(team)
    if (!league) continue
    for (const { date, opponent } of points) {
      if (date > (dates.get(league) ?? '') && opponent && leagueFor(opponent) === league) dates.set(league, date)
    }
  }
  return dates
}

export function matchLevelEligibilityHistory(history: TeamHistoryPoint[]): TeamHistoryPoint[] {
  return groupAdjacentTimelineEntries(
    history.filter((point) => Boolean(point.date) && Boolean(point.event) && Boolean(point.opponent)),
    teamEligibilityMatchKey,
  )
    .filter((group) => {
      const hasCanonicalState = group.entries.some((entry) => entry.source.seriesState !== undefined)
      if (hasCanonicalState) return group.entries.some((entry) => entry.source.seriesState === 'completed')
      return isResolvedTimelineResult(summarizeTimelineResults(group.entries, (entry) => entry.result))
    })
    .map((group) => group.entries.at(-1)!)
}

function teamEligibilityMatchKey(point: TeamHistoryPoint) {
  if (point.source.seriesId) return timelineGroupKey(['canonical-series', point.source.seriesId])
  return timelineGroupKey([
    'series',
    point.date,
    point.event ?? '',
    point.opponent ?? '',
    point.source?.provider ?? '',
    point.source?.fileName ?? '',
    String(point.source?.bestOf ?? ''),
  ])
}

function daysBetween(leftDate: string, rightDate: string) {
  return Math.max(0, Math.floor((Date.parse(rightDate) - Date.parse(leftDate)) / 86_400_000))
}
