import type { PublicTeamStanding as RankingSummaryStanding } from '../../domains/rankings/types'
import {
  formatDecimal,
  formatNumber,
  formatRating,
  formatRatio,
  formatRecord,
  teamKey,
} from '../../shared/display'
import {
  displayRegionPowerScore,
  displayRegionTotalTeamRating,
  type RegionStrength,
} from '../../domains/rankings/read'
import { isUnranked, teamRankFor } from './boardFormat'
import type { CompareColumn, CompareRow } from './CompareTable'
import { FormDots } from '../../components/ui/form-dots'
import { LeagueDot } from '../../components/ui/league'
import { MovementChip } from './WhatChanged'
import { leagueColor } from '../../shared/teamColor'

/** Four, so five teams from one league each get a colour of their own. */
export const REPEAT_COLORS = ['var(--text)', 'var(--muted)', 'var(--second)', 'var(--series-2)']

/**
 * Each compared entity takes its league colour. A second pick from a league
 * already shown takes a neutral colour instead, so two lines never match.
 */
/** The teams "Who would win" matches: the reader's pair when both are still compared, else the first two picks. */
export function matchupPair(teams: readonly RankingSummaryStanding[], pair?: readonly [string, string]) {
  const byKey = new Map(teams.map((team) => [teamKey(team), team]))
  const home = pair ? byKey.get(pair[0]) : undefined
  const away = pair ? byKey.get(pair[1]) : undefined
  if (home && away) return [home, away] as const
  return teams.length >= 2 ? [teams[0], teams[1]] as const : undefined
}

export function compareSeriesColors(leagues: readonly string[]) {
  const used = new Set<string>()
  let repeats = 0
  return leagues.map((league) => {
    const color = leagueColor(league)
    if (!used.has(color)) {
      used.add(color)
      return color
    }
    return REPEAT_COLORS[repeats++ % REPEAT_COLORS.length]
  })
}

/** A region's Power. Without a ranked team the published score is a placeholder, so there is none. */
export function regionPower(region: Pick<RegionStrength, 'score' | 'topTeams'>) {
  return region.topTeams.length ? displayRegionPowerScore(region) : undefined
}

/** "#2", or that the region has no ranked team to place it. */
export function regionRankLabel(region: Pick<RegionStrength, 'rank' | 'topTeams'>, none = 'No rank') {
  return region.topTeams.length ? `#${region.rank}` : none
}

const topTeamPower = (region: RegionStrength) => region.topTeams.length ? region.topTeamRating : undefined
const flagshipAverage = (region: RegionStrength) => region.topTeams.length ? displayRegionTotalTeamRating(region) : undefined

const countOf = (count: number, unit: string) => `${formatNumber(count)} ${unit}${count === 1 ? '' : 's'}`
const rankedTeams = (region: RegionStrength) => region.topTeams.length ? countOf(region.topTeams.length, 'team') : undefined
const internationalSeries = (region: RegionStrength) => `${formatNumber(region.internationalWins + region.internationalLosses)} series`

/** Rows without a score are context: more is neither better nor worse, so none is best. */
export const REGION_COMPARE_ROWS: CompareRow<RegionStrength>[] = [
  { key: 'score', label: 'Region power', cell: (r) => formatRating(regionPower(r)), sample: (r) => r.topTeams.length > 1 ? `top ${Math.min(3, r.topTeams.length)} teams` : rankedTeams(r), score: (r) => regionPower(r) ?? NaN, better: 'high' },
  { key: 'rank', label: 'Global rank', cell: (r) => regionRankLabel(r, '—'), score: (r) => r.topTeams.length ? r.rank : NaN, better: 'low' },
  { key: 'flagship', label: 'Flagship league', cell: (r) => r.flagshipLeague ?? 'Multiple leagues' },
  { key: 'tier', label: 'League tier', cell: (r) => formatTier(r.tier) },
  { key: 'teams', label: 'Flagship teams', cell: (r) => formatNumber(r.teamCount) },
  { key: 'topteam', label: 'Top team power', cell: (r) => formatRating(topTeamPower(r)), score: (r) => topTeamPower(r) ?? NaN, better: 'high' },
  { key: 'totalregion', label: 'Average of ranked teams', cell: (r) => formatRating(flagshipAverage(r)), sample: rankedTeams },
  { key: 'record', label: 'International record', cell: (r) => formatRecord(r.internationalWins, r.internationalLosses) },
  {
    key: 'winrate',
    label: 'International win rate',
    cell: (r) => formatRatio(r.internationalWinRate),
    sample: internationalSeries,
    score: (r) => r.internationalWinRate ?? Number.NEGATIVE_INFINITY,
    better: 'high',
  },
  {
    key: 'adjusted',
    label: 'Win rate vs opponent strength',
    cell: (r) => formatRatio(r.opponentAdjustedWinRate),
    sample: internationalSeries,
    score: (r) => r.opponentAdjustedWinRate ?? Number.NEGATIVE_INFINITY,
    better: 'high',
  },
  {
    key: 'expected',
    label: 'Wins vs expected',
    cell: (r) => formatSignedDecimal(r.winsOverExpected),
    sample: internationalSeries,
    score: (r) => r.winsOverExpected ?? Number.NEGATIVE_INFINITY,
    better: 'high',
  },
  {
    key: 'opponent',
    label: 'Opponent power',
    cell: (r) => formatRating(r.averageOpponentRating),
  },
  { key: 'connectivity', label: 'International sample', cell: (r) => formatRatio(r.connectivity) },
]

export const TEAM_COMPARE_ROWS: CompareRow<RankingSummaryStanding>[] = [
  { key: 'rating', label: 'Power', cell: (t) => formatRating(teamScore(t)), score: (t) => teamScore(t) ?? 0, better: 'high' },
  { key: 'rank', label: 'Rank', cell: teamRankLabel, score: (t) => teamRankFor(t) ?? Infinity, better: 'low' },
  { key: 'league', label: 'League', cell: (t) => t.league ?? '—' },
  { key: 'record', label: 'Record', cell: (t) => formatRecord(t.wins, t.losses) },
  {
    key: 'winrate',
    label: 'Win rate',
    cell: (t) => formatRatio(winRate(t.wins, t.losses)),
    sample: (t) => typeof t.wins === 'number' && typeof t.losses === 'number' ? `${formatNumber(t.wins + t.losses)} series` : undefined,
    score: (t) => winRate(t.wins, t.losses),
    better: 'high',
  },
  {
    key: 'movement',
    label: 'Last 30 days',
    cell: (t) => <MovementChip places={!isUnranked(t) && t.rollingMovement?.status === 'active' ? t.rollingMovement.rankMovement ?? undefined : undefined} />,
  },
  { key: 'form', label: 'Recent form', cell: (t) => <FormDots form={t.form} /> },
]

/** An event board has no 30-day change of its own: the published one ends on the scope's last day. */
export const EVENT_COMPARE_ROWS = TEAM_COMPARE_ROWS.filter((row) => row.key !== 'movement')

export type CompareProfileMetric<E> = {
  key: string
  label: string
  value: (entity: E) => number | undefined
  format: (value?: number) => string
  /** What the value rests on, such as "13 teams". */
  sample?: (entity: E) => string | undefined
  /** `null` marks context, where more is neither better nor worse. */
  better?: 'high' | 'low' | null
}

export const REGION_PROFILE_METRICS: CompareProfileMetric<RegionStrength>[] = [
  { key: 'score', label: 'Region power', value: regionPower, format: formatRating },
  { key: 'topteam', label: 'Top team power', value: topTeamPower, format: formatRating },
  { key: 'totalregion', label: 'Average of ranked teams', value: flagshipAverage, format: formatRating, better: null, sample: rankedTeams },
  { key: 'adjusted', label: 'Vs opponent strength', value: (r) => r.opponentAdjustedWinRate, format: formatRatio },
  { key: 'expected', label: 'Vs expected', value: (r) => r.winsOverExpected, format: formatSignedDecimal },
  { key: 'opponent', label: 'Opponent power', value: (r) => r.averageOpponentRating, format: formatRating, better: null },
  { key: 'connectivity', label: 'International sample', value: (r) => r.connectivity, format: formatRatio, better: null },
]

export function regionKey(region: RegionStrength) {
  return region.region
}

export function regionCompareColumns(regions: RegionStrength[]): CompareColumn[] {
  const colors = compareSeriesColors(regions.map((region) => region.region))
  return regions.map((region, index) => ({
    id: regionKey(region),
    name: region.region,
    sub: `${regionRankLabel(region)} · ${region.flagshipLeague ?? 'Multiple leagues'}`,
    badge: <LeagueDot league={region.region} />,
    color: colors[index],
  }))
}

export function teamCompareColumns(teams: RankingSummaryStanding[]): CompareColumn[] {
  const colors = compareSeriesColors(teams.map((team) => team.league))
  return teams.map((team, index) => ({ id: teamKey(team), name: team.team, sub: `${team.league} · ${teamRankLabel(team)}`, color: colors[index] }))
}

function teamRankLabel(team: RankingSummaryStanding) {
  return isUnranked(team) ? 'Unranked' : `#${team.rank ?? '—'}`
}

function winRate(wins?: number, losses?: number) {
  if (typeof wins !== 'number' || typeof losses !== 'number') return 0
  const total = wins + losses
  return total > 0 ? wins / total : 0
}

function teamScore(team: RankingSummaryStanding) {
  return team.rating
}

export function formatSignedDecimal(value?: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (Math.abs(value) < 0.05) return '0'
  return value > 0 ? `+${formatDecimal(value)}` : `−${formatDecimal(-value)}`
}

function formatTier(value?: string) {
  if (!value) return '—'
  return value
    .split('-')
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ')
}
