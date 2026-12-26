import { useMemo, type CSSProperties } from 'react'
import type { PublicRegionHistoryPoint, PublicRegionHistoryScope, PublicTeamHistoryDirectory as TeamHistoryDirectory, PublicTeamHistoryPoint, PublicTeamHistoryShard, PublicTeamStanding as RankingSummaryStanding, PublicTournamentMovementShard } from '../../domains/rankings/types'
import { formatDate, formatEventName, formatModelVersion, formatRating, formatRecord, teamKey } from '../../shared/display'
import { LoadFailure } from '../../components/ui/load-failure'
import { isRegionPowerTeam, type RegionStrength } from '../../domains/rankings/read'
import type { CompareColumn } from './CompareTable'
import {
  REGION_PROFILE_METRICS,
  type CompareProfileMetric,
  regionKey,
  compareSeriesColors,
} from './compareAnalysisData'
import { LineChart, type ChartSeries } from '../../components/LineChart'
import { TeamHistoryLineChart } from './TeamHistoryLineChart'
import { dailyChartPointsFromHistory, tournamentChartPoints } from './teamHistoryChart'
import type { RegionHistoryScopeState, TeamHistoryArtifactState } from '../../browser/rankings/usePublicArtifacts'
import { cn } from '../../shared/utils'
import { isEventTier } from './boardFormat'
import { eventTierText } from './eventTierText'
import { seriesFormat } from '../matches/seriesOutcome'
import { LoadingState } from '../../components/ui/loading'

const REGION_TREND_TEAM_LIMIT = 5
const REGION_TREND_EVENT_LIMIT = 8
const compareChartClassName = 'max-w-full min-w-0 min-h-[360px] overflow-hidden rounded-lg border border-line bg-ground [&_.chart]:px-4 [&_.chart_svg]:h-[300px] max-sm:min-h-0 max-sm:[&_.chart_svg]:h-[230px]'
const compareChartHeadClassName = 'flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 px-4 pt-4 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:text-text'
const compareChartMetaClassName = 'text-xs text-muted tabular-nums'
const compareChartEmptyClassName = 'px-4 py-5 text-muted'
type TeamHistoryLike = TeamHistoryDirectory | PublicTeamHistoryShard

type RegionTrendEvent = {
  id: string
  region: string
  regionColor: string
  date: string
  /** Absent for a region checkpoint that names no team. */
  team?: string
  opponent?: string
  event?: string
  tier?: string
  result?: 'W' | 'L' | 'T'
  wins?: number
  losses?: number
  games?: number
  bestOf?: number
  delta?: number
  rating: number
  source?: string
}

export function RegionCompareAnalysis({
  regions,
  columns,
  standings,
  historyState,
  regionHistoryState,
  regionHistory,
}: {
  regions: RegionStrength[]
  columns: CompareColumn[]
  standings: RankingSummaryStanding[]
  historyState: TeamHistoryArtifactState
  regionHistoryState: RegionHistoryScopeState
  regionHistory?: PublicRegionHistoryScope
}) {
  return (
    <>
      <CompareProfileChart title="Region power profile" entities={regions} columns={columns} metrics={REGION_PROFILE_METRICS} />
      <RegionTrendChart regions={regions} standings={standings} historyState={historyState} regionHistoryState={regionHistoryState} regionHistory={regionHistory} />
    </>
  )
}

export function CompareProfileChart<E>({
  title,
  entities,
  columns,
  metrics,
}: {
  title: string
  entities: E[]
  columns: CompareColumn[]
  metrics: CompareProfileMetric<E>[]
}) {
  if (entities.length < 2) {
    return (
      <section className={cn(compareChartClassName, 'min-h-0')} aria-label={title}>
        <p className={compareChartEmptyClassName}>Pick two to compare.</p>
      </section>
    )
  }

  return (
    <section className={cn(compareChartClassName, 'min-h-0')} aria-label={title}>
      <div className={compareChartHeadClassName}>
        <h3>{title}</h3>
      </div>
      <p className="px-4 pt-3 text-xs text-muted">Bars span the selected range. Longer is better, except for context rows.</p>
      <div className="grid min-w-0 gap-4 px-4 pt-4 pb-4 max-sm:px-4 max-sm:py-3">
        {metrics.map((metric) => {
          const values = entities.map(metric.value)
          const best = bestProfileIds(values, columns, metric.better)
          const finiteValues = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
          const range = finiteValues.length === 1 ? metric.format(finiteValues[0]) : finiteValues.length ? `${metric.format(Math.min(...finiteValues))} – ${metric.format(Math.max(...finiteValues))}` : 'Unavailable'
          return (
            <div className="grid grid-cols-[minmax(120px,150px)_minmax(0,1fr)] items-start gap-4 max-lg:grid-cols-1 max-lg:gap-2" key={metric.key}>
              <div className="min-w-0 pt-1">
                <span className="block text-xs font-semibold text-muted">{metric.label}</span>
                <span className="mt-1 block text-xs text-muted tabular-nums">{range}{metric.better === 'low' ? ' · lower is better' : metric.better === null ? ' · context' : ''}</span>
              </div>
              <div className="grid min-w-0 gap-2">
                {entities.map((entity, index) => {
                  const value = metric.value(entity)
                  const color = columns[index].color ?? 'var(--league-other)'
                  const percent = profilePercent(value, values, metric.better)
                  const isBest = best.has(columns[index].id)
                  return (
                    <div className={`grid min-w-0 grid-cols-[minmax(84px,0.8fr)_minmax(100px,2fr)_minmax(54px,auto)] items-center gap-3 text-muted max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-1.5${isBest ? ' text-text' : ''}`} key={columns[index].id}>
                      <span className="inline-flex min-w-0 items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap text-sm text-text" title={columns[index].name}>
                        <i className="size-2 shrink-0 rounded-full" style={{ background: color }} aria-hidden="true" />
                        {columns[index].name}
                      </span>
                      <span className="h-2 overflow-hidden rounded-full bg-line shadow-[inset_0_0_0_1px_var(--line)] max-sm:col-span-full max-sm:col-start-1 max-sm:row-start-2" aria-hidden="true">
                        {value === undefined ? null : <span className="block h-full min-w-[3px] rounded-full" style={{ width: `${percent}%`, background: color } as CSSProperties} />}
                      </span>
                      <strong className="justify-self-end text-right text-sm font-semibold tabular-nums max-sm:col-start-2 max-sm:row-start-1">{metric.format(value)}{metric.sample?.(entity) ? <small className="block text-xs font-normal text-muted">{metric.sample(entity)}</small> : null}</strong>
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function bestProfileIds(values: (number | undefined)[], columns: CompareColumn[], better: 'high' | 'low' | null = 'high') {
  const valid = values
    .map((value, index) => ({ id: columns[index].id, value }))
    .filter((entry): entry is { id: string; value: number } => typeof entry.value === 'number' && Number.isFinite(entry.value))
  const ids = new Set<string>()
  if (valid.length < 2 || better === null) return ids
  const target = better === 'low' ? Math.min(...valid.map((entry) => entry.value)) : Math.max(...valid.map((entry) => entry.value))
  for (const entry of valid) {
    if (entry.value === target) ids.add(entry.id)
  }
  return ids
}

function profilePercent(value: number | undefined, values: (number | undefined)[], better: 'high' | 'low' | null = 'high') {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const valid = values.filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
  if (valid.length < 2) return 100
  const min = Math.min(...valid)
  const max = Math.max(...valid)
  if (max <= min) return 100
  const raw = better === 'low' ? (max - value) / (max - min) : (value - min) / (max - min)
  return Math.max(6, Math.min(100, Math.round(raw * 100)))
}

function RegionTrendChart({
  regions,
  standings,
  historyState,
  regionHistoryState,
  regionHistory,
}: {
  regions: RegionStrength[]
  standings: RankingSummaryStanding[]
  historyState: TeamHistoryArtifactState
  regionHistoryState: RegionHistoryScopeState
  regionHistory?: PublicRegionHistoryScope
}) {
  const history = historyState.status === 'ready' ? historyState.data : undefined
  const trend = useMemo(() => {
    if (regionHistory) return regionHistoryTrend(regions, regionHistory)
    if (!history) return []
    const colors = compareSeriesColors(regions.map((region) => region.region))
    return regions
      .map((region, index): { series: ChartSeries; events: RegionTrendEvent[] } | null => {
        const color = colors[index]
        const teams = selectRegionTrendTeams(region, standings, history)
        const points = aggregateRegionTrend(teams, history)
        if (points.length < 2) return null
        return {
          series: {
            id: regionKey(region),
            label: region.region,
            color,
            points,
          },
          events: collectRegionTrendEvents(region, teams, history, color),
        }
      })
      .filter((entry): entry is { series: ChartSeries; events: RegionTrendEvent[] } => entry !== null)
  }, [history, regionHistory, regions, standings])
  const series = useMemo(() => trend.map((entry) => entry.series), [trend])
  const events = useMemo(
    () =>
      trend
        .flatMap((entry) => entry.events)
        .sort((left, right) => {
          const byMagnitude = Math.abs(right.delta ?? 0) - Math.abs(left.delta ?? 0)
          return byMagnitude !== 0 ? byMagnitude : right.date.localeCompare(left.date)
        })
        .slice(0, REGION_TREND_EVENT_LIMIT),
    [trend],
  )

  return (
    <section className={compareChartClassName} aria-label="Compared region strength trend">
      <div className={compareChartHeadClassName}>
        <h3>Region power trend</h3>
        {regionHistory ? (
          <span className={compareChartMetaClassName}>
            {series.length} of {regionHistory.regionCount} regions
          </span>
        ) : history ? (
          <span className={compareChartMetaClassName}>
            Derived top-team average · Model {formatModelVersion(history.modelVersion)} · {formatDate(history.generatedAt)}
          </span>
        ) : null}
      </div>
      {regionHistory ? null : regionHistoryState.status === 'missing' || regionHistoryState.status === 'error'
        ? <LoadFailure className="px-4 pt-3" failure={regionHistoryState} note={history && 'Showing the derived top-team average.'} />
        : history ? <p className="px-4 pt-3 text-xs text-muted">Showing the derived top-team average.</p> : null}
      {!regionHistory && regionHistoryState.status === 'loading' ? (
        <LoadingState presentation="chart" className="m-4" label="Loading region history" />
      ) : !regionHistory && historyState.status === 'idle' ? (
        <p className={compareChartEmptyClassName}>History loads when comparison opens.</p>
      ) : !regionHistory && historyState.status === 'loading' ? (
        <LoadingState presentation="chart" className="m-4" label="Loading team history" />
      ) : !regionHistory && (historyState.status === 'missing' || historyState.status === 'error') ? (
        <LoadFailure className={compareChartEmptyClassName} failure={historyState} />
      ) : series.length > 0 ? (
        <>
          <LineChart series={series} height={300} yLabel={regionHistory ? 'Region power score' : 'Avg team power score'} yFormat={formatRating} />
          <RegionTrendEvents events={events} />
        </>
      ) : (
        <p className={compareChartEmptyClassName}>Not enough history yet.</p>
      )}
    </section>
  )
}

function regionHistoryTrend(regions: RegionStrength[], history: PublicRegionHistoryScope) {
  const colors = compareSeriesColors(regions.map((region) => region.region))
  return regions
    .map((region, index): { series: ChartSeries; events: RegionTrendEvent[] } | null => {
      const regionSeries = history.regionPowerSeries[region.region]
      if (!regionSeries || regionSeries.points.length < 2) return null
      const color = colors[index]
      return {
        series: {
          id: regionKey(region),
          label: region.region,
          color,
          points: regionSeries.points
            .map((point) => ({ t: Date.parse(point[0]), y: point[1] }))
            .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.y)),
        },
        events: collectRegionHistoryEvents(region, regionSeries.points, color),
      }
    })
    .filter((entry): entry is { series: ChartSeries; events: RegionTrendEvent[] } => entry !== null)
}

function RegionTrendEvents({ events }: { events: RegionTrendEvent[] }) {
  if (events.length === 0) return null

  return (
    <div className="border-t border-line px-4 pt-4 pb-4 max-lg:px-4 max-lg:pt-3 max-lg:pb-4" aria-label="Largest derived region trend movement drivers">
      <div className="mb-3 flex items-baseline justify-between gap-3 max-lg:grid max-lg:gap-1">
        <span className="text-xs font-semibold text-text">Biggest moves</span>
      </div>
      <div className="grid grid-cols-2 gap-2 max-lg:grid-cols-1">
        {events.map((event) => (
          <article className="grid min-w-0 gap-2 rounded-lg border border-line bg-raised p-3" key={event.id}>
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-semibold text-text">
                <i className="size-2 shrink-0 rounded-full" style={{ background: event.regionColor }} aria-hidden="true" />
                {event.region}
              </span>
              <time className="text-xs text-muted tabular-nums" dateTime={event.date}>{formatDate(event.date)}</time>
              <strong className={`ml-auto text-sm tabular-nums ${deltaClass(event.delta)}`}>{formatSignedRating(event.delta)}</strong>
            </div>
            <div className="flex min-w-0 items-center gap-2 text-text [&_b]:overflow-hidden [&_b]:text-ellipsis [&_b]:whitespace-nowrap [&_span]:overflow-hidden [&_span]:text-ellipsis [&_span]:whitespace-nowrap">
              {event.team ? <b className="text-sm font-semibold text-text">{event.team}</b> : null}
              {event.opponent ? <span className="text-sm text-muted">vs {event.opponent}</span> : null}
              {formatRegionTrendMatchScore(event) ? <em className="inline-grid h-[1.1875rem] min-w-[1.1875rem] shrink-0 place-items-center rounded-md bg-line px-1 text-xs whitespace-nowrap font-bold text-muted not-italic">{formatRegionTrendMatchScore(event)}</em> : null}
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-1 [&>span]:max-w-full [&>span]:overflow-hidden [&>span]:text-ellipsis [&>span]:whitespace-nowrap [&>span]:rounded-md [&>span]:border [&>span]:border-line [&>span]:bg-surface [&>span]:px-1.5 [&>span]:py-0.5 [&>span]:text-xs [&>span]:text-muted">
              {event.event ? <span>{formatEventName(event.event)}</span> : null}
              {event.tier ? <span>{isEventTier(event.tier) ? eventTierText(event.tier).label : formatTierLabel(event.tier)}</span> : null}
              <span>{formatRating(event.rating)} Power</span>
              {event.source ? <span>{event.source}</span> : null}
            </div>
          </article>
        ))}
      </div>
    </div>
  )
}

function collectRegionHistoryEvents(
  region: RegionStrength,
  points: PublicRegionHistoryPoint[],
  regionColor: string,
) {
  const events: RegionTrendEvent[] = []
  let previous: PublicRegionHistoryPoint | undefined
  for (const point of points) {
    const context = point[3]
    // A Power checkpoint is not an event: its name and source are the pipeline's own words.
    const checkpoint = context?.source === 'region-power-history'
    const delta = previous ? Number((point[1] - previous[1]).toFixed(1)) : undefined
    previous = point
    if (typeof delta !== 'number' || !Number.isFinite(delta) || Math.abs(delta) < 0.5) continue
    events.push({
      id: `${region.region}-${point[0]}-${context?.event ?? 'region-history'}-${point[1]}`,
      region: region.region,
      regionColor,
      date: point[0],
      team: (context?.contributingTeams?.length ? `Top ${context.contributingTeams.length === 1 ? 'team' : 'teams'}: ${context.contributingTeams.join(', ')}` : undefined) ?? context?.leagues?.filter((league) => league !== region.region).join(', '),
      opponent: context?.opponentRegions?.join(', '),
      event: checkpoint ? undefined : context?.event,
      tier: context?.tier,
      wins: context?.wins,
      losses: context?.losses,
      delta,
      rating: point[1],
    })
  }
  return events
}

function selectRegionTrendTeams(region: RegionStrength, standings: RankingSummaryStanding[], history: TeamHistoryLike) {
  const topTeamNames = new Set(region.topTeams.map((team) => team.team))
  const topTeamCodes = new Set(region.topTeams.map((team) => team.code).filter((code): code is string => Boolean(code)))
  const regionTeams = standings
    .filter((team) => isRegionPowerTeam(region, team) && Boolean(history.series[teamKey(team)]))
    .sort((left, right) => (right.rating ?? 0) - (left.rating ?? 0))
  const preferred = regionTeams.filter((team) => topTeamNames.has(team.team) || (team.code ? topTeamCodes.has(team.code) : false))
  const candidates = preferred.length > 0 ? preferred : regionTeams
  return candidates.slice(0, REGION_TREND_TEAM_LIMIT)
}

function aggregateRegionTrend(teams: RankingSummaryStanding[], history: TeamHistoryLike) {
  const entries = teams
    .map((team) => {
      const series = history.series[teamKey(team)]
      if (!series) return null
      const byDay = new Map<string, number>()
      for (const point of series.points) {
        if (Number.isFinite(point[1])) byDay.set(point[0], point[1])
      }
      return { id: teamKey(team), byDay }
    })
    .filter((entry): entry is { id: string; byDay: Map<string, number> } => entry !== null && entry.byDay.size > 1)

  if (entries.length === 0) return []

  const dates = Array.from(new Set(entries.flatMap((entry) => Array.from(entry.byDay.keys())))).sort()
  const latest = new Map<string, number>()
  const minimumActiveTeams = Math.min(2, entries.length)
  const points: ChartSeries['points'] = []

  for (const date of dates) {
    for (const entry of entries) {
      const value = entry.byDay.get(date)
      if (typeof value === 'number' && Number.isFinite(value)) latest.set(entry.id, value)
    }
    if (latest.size < minimumActiveTeams) continue
    const timestamp = Date.parse(date)
    if (!Number.isFinite(timestamp)) continue
    const values = Array.from(latest.values())
    points.push({
      t: timestamp,
      y: values.reduce((total, value) => total + value, 0) / values.length,
    })
  }

  return points
}

function collectRegionTrendEvents(
  region: RegionStrength,
  teams: RankingSummaryStanding[],
  history: TeamHistoryLike,
  regionColor: string,
) {
  const events: RegionTrendEvent[] = []

  for (const team of teams) {
    const teamSeries = history.series[teamKey(team)]
    if (!teamSeries) continue
    const latestByDay = new Map<string, PublicTeamHistoryPoint>()
    for (const point of teamSeries.points) latestByDay.set(point[0], point)
    for (const point of latestByDay.values()) {
      const context = point[3]
      const delta = context?.delta
      if (typeof delta !== 'number' || !Number.isFinite(delta) || Math.abs(delta) < 0.5) continue
      events.push({
        id: `${region.region}-${teamKey(team)}-${point[0]}-${context?.event ?? 'event'}-${context?.opponent ?? 'opponent'}`,
        region: region.region,
        regionColor,
        date: point[0],
        team: team.code ?? team.team,
        opponent: context?.opponent,
        event: context?.event,
        tier: context?.tier,
        result: context?.result,
        wins: context?.wins,
        losses: context?.losses,
        games: context?.games,
        bestOf: context?.bestOf,
        delta,
        rating: point[1],
        source: formatSource(context),
      })
    }
  }

  return events
}

/** With `tournament` the teams carry an event's ratings, so the trend covers the event and ends on its last day. */
export function TeamCompareAnalysis({
  teams,
  historyState,
  tournament,
}: {
  teams: RankingSummaryStanding[]
  historyState: TeamHistoryArtifactState
  tournament?: PublicTournamentMovementShard
}) {
  const history = historyState.status === 'ready' ? historyState.data : undefined
  const series = useMemo<ChartSeries[]>(() => {
    if (!history && !tournament) return []
    const colors = compareSeriesColors(teams.map((team) => team.league))
    return teams
      .map((team, index): ChartSeries | null => {
        const teamSeries = history?.series[teamKey(team)]
        const eventPoints = tournament?.teams.find((entry) => entry.teamId === team.teamId)?.points
        const points = tournament ? tournamentChartPoints(eventPoints ?? [], 'rating')
          : teamSeries ? dailyChartPointsFromHistory(teamSeries) : []
        if (points.length < 2) return null
        return {
          id: teamKey(team),
          label: team.code ?? team.team,
          color: colors[index],
          points,
        }
      })
      .filter((entry): entry is ChartSeries => entry !== null)
  }, [history, teams, tournament])

  return (
    <section className={compareChartClassName} aria-label="Compared team power score trend">
      <div className={compareChartHeadClassName}>
        <h3>{tournament ? `${tournament.label} movement` : 'Power score trend'}</h3>
        {tournament ? (
          <span className={compareChartMetaClassName}>{formatDate(tournament.startDate)} – {formatDate(tournament.boundaryDate)}</span>
        ) : history ? (
          <span className={compareChartMetaClassName}>
            Model {formatModelVersion(history.modelVersion)} · {formatDate(history.generatedAt)}
          </span>
        ) : null}
      </div>
      {tournament && series.length > 0 ? (
        <TeamHistoryLineChart series={series} height={300} yLabel="Power score" yFormat={formatRating} />
      ) : tournament ? (
        <p className={compareChartEmptyClassName}>Not enough history yet.</p>
      ) : historyState.status === 'idle' ? (
        <p className={compareChartEmptyClassName}>History loads when comparison opens.</p>
      ) : historyState.status === 'loading' ? (
        <LoadingState presentation="chart" className="m-4" label="Loading team history" />
      ) : historyState.status === 'missing' || historyState.status === 'error' ? (
        <LoadFailure className={compareChartEmptyClassName} failure={historyState} />
      ) : series.length > 0 ? (
        <TeamHistoryLineChart series={series} height={300} yLabel="Power score" yFormat={formatRating} />
      ) : (
        <p className={compareChartEmptyClassName}>Not enough history yet.</p>
      )}
    </section>
  )
}

function formatSignedRating(value?: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const formatted = formatRating(Math.abs(value))
  return value > 0 ? `+${formatted}` : value < 0 ? `−${formatted}` : '0'
}

function deltaClass(value?: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) < 0.05) return 'text-muted'
  return value > 0 ? 'text-up' : 'text-down'
}

function formatTierLabel(value: string) {
  return value
    .split('-')
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ')
}

function formatSource(context?: PublicTeamHistoryPoint[3]) {
  if (!context?.sourceProvider) return undefined
  if (context.sourceMatchId) return `${context.sourceProvider} · ${context.sourceMatchId}`
  if (context.sourceGameIds && context.sourceGameIds.length > 1) return `${context.sourceProvider} · ${context.sourceGameIds.length} source rows`
  if (context.sourceGameId) return `${context.sourceProvider} · ${context.sourceGameId}`
  if (context.sourceFileName) return `${context.sourceProvider} · ${context.sourceFileName}`
  return context.sourceProvider
}

function formatRegionTrendMatchScore(event: RegionTrendEvent) {
  if (typeof event.wins !== 'number' || typeof event.losses !== 'number') return event.result
  const score = formatRecord(event.wins, event.losses)
  const bestOf = typeof event.bestOf === 'number' && event.bestOf > 1 ? seriesFormat(event.bestOf, event.wins, event.losses) : undefined
  return [event.result, score, bestOf].filter(Boolean).join(' · ')
}
