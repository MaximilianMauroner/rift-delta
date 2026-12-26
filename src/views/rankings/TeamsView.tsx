import { ArrowLeftRight, SlidersHorizontal, Users, X } from 'lucide-react'
import { type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { currentQuery, queryEnum, queryInt, queryParam, routeHref, useQuerySync } from '../../browser/navigation'
import type {
  TeamHistoryArtifactState,
  TournamentMovementIndexState,
  TournamentMovementState,
} from '../../browser/rankings/usePublicArtifacts'
import type { ChartSeries } from '../../components/LineChart'
import { DataState } from '../../components/ui/data-state'
import { Explain } from '../../components/ui/explain'
import { Segmented } from '../../components/ui/segmented'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import { PageShell } from '../../components/ui/page-shell'
import { Pager } from '../../components/ui/pager'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { TextToggle } from '../../components/ui/text-toggle'
import {
  formatCompetitionRegionLabel, tournamentBoundaryLabel,
  tournamentIdFromFilter, type TournamentFilterValue, type TournamentInstanceId
} from '../../domains/rankings/evidence'
import {
  ELIGIBILITY_FILTERS, gameWinChanceForGap, SORT_DIRECTIONS,
  SORT_KEYS,
  TIER_FILTERS, type EligibilityFilter, type PublicMatchupModel, type RankingUniverse, type RegionStrength, type SortDirection,
  type SortKey,
  type TierFilter
} from '../../domains/rankings/read'
import type { CompactPlayer, PublicCurrentLineup, RankingSummaryStanding, TeamHistorySeries } from '../../domains/rankings/types'
import { useTeamDetailAddress } from '../../hooks/useTeamDetailAddress'
import type { ChartPoint } from '../../shared/chartPoints'
import { formatDate, formatNumber, formatRating, formatSigned, teamKey } from '../../shared/display'
import { plainError } from '../../shared/errors'
import { LoadFailure, RetryButton } from '../../components/ui/load-failure'
import { cn } from '../../shared/utils'
import { RegionalStrengthTeaser } from './BoardCells'
import { ModeHeader } from '../AppShell'
import { isUnranked, rankAxisForSeries } from './boardFormat'
import { boardHeadline, boardLead, headlineScope } from './boardHeadline'
import { isStateSpacePower } from './powerModel'
import { boardChanges, tournamentTrajectoryInsight } from './boardHistory'
import { BoardList } from './BoardList'
import { DataSourcesDisclosure } from './DataSourcesDisclosure'
import { LazyTeamHistoryLineChart, loadTeamHistoryLineChart } from './historyChart'
import { playersForTeam } from './playerData'
import { PowerField } from './PowerFieldChart'
import { TeamDossier } from './TeamDossier'
import { dailyChartPointsFromHistory, deriveDailyRankSeries, internationalChartEvents, tournamentChartPoints } from './teamHistoryChart'
import { type TrajectoryInsight } from './trajectory'
import { type PlayerLoadState, type TeamDataSummary, type TrajectoryMetric } from './types'
import { WhatChanged } from './WhatChanged'
import { leagueColor } from '../../shared/teamColor'
import { REPEAT_COLORS } from './compareAnalysisData'
import { assignLeagueColorSlots, sameColorSlots } from '../../shared/colorSlots'
import { useEscape } from '../../browser/useEscape'
import { focusIfLost } from '../../browser/focus'
import { BELOW_XL_QUERY } from '../../shared/breakpoints'

const TEAM_PAGE_SIZES = [10, 25, 50, 100]
const LEGACY_PAGE_SIZES = [14, 15, 80]
const DEFAULT_TEAM_PAGE_SIZE = 25

const DEFAULT_FOCUS_TEAMS = 5
const FILTERS_BUTTON = '[aria-controls="board-filters"]'

/** Below this width the dossier is its own screen rather than a column beside the board. */
const isTeamPageWidth = () => window.matchMedia(BELOW_XL_QUERY).matches


/**
 * The board filters this view keeps in the address, read on mount and on every
 * visit. Search and tournament are App state, and App reads them from
 * the same query.
 */
function readBoardAddress(query: URLSearchParams) {
  const sortKey = queryEnum('sort', SORT_KEYS, 'rank', query)
  const pageSize = queryInt('size', DEFAULT_TEAM_PAGE_SIZE, query)
  return {
    region: queryParam('region', query) ?? 'All',
    tierFilter: queryEnum('tier', TIER_FILTERS, 'All', query),
    eligibilityFilter: queryEnum('eligibility', ELIGIBILITY_FILTERS, 'ranked', query),
    sortKey,
    // The address omits the direction when it is the sort's default.
    sortDirection: queryEnum('dir', SORT_DIRECTIONS, defaultSortDirection(sortKey), query),
    pageSize: [...TEAM_PAGE_SIZES, ...LEGACY_PAGE_SIZES].includes(pageSize) ? pageSize : DEFAULT_TEAM_PAGE_SIZE,
    page: queryInt('page', 1, query),
  }
}

/** The teams the chart draws when none is picked. "Top" is true only for the best-first orders. */
function focusTeamsLabel(teams: readonly RankingSummaryStanding[], bestFirst: boolean) {
  return teams.length === 1 ? teams[0].team : `${bestFirst ? 'Top' : 'First'} ${teams.length} teams`
}

/** Rank reads best first; Power and wins read highest first. */
function defaultSortDirection(key: SortKey): SortDirection {
  return key === 'rank' ? 'ascending' : 'descending'
}

export function TeamsView({
  periodControls,
  publishedAt,
  periodLabel,
  universe,
  regions,
  model,
  players,
  currentLineups,
  playerLoadState,
  playerScopeLabel,
  search,
  onSearchChange,
  pickedTeams,
  historyState,
  requestedTournamentFilter,
  tournamentMovementIndexState,
  tournamentMovementState,
  regionsHref,
  dataSummary,
  addressQuery,
  requestedScope,
  effectiveScope,
  onToggle,
  onRequestPlayers,
  onRequestTeamHistory,
  onTournamentFilterChange,
  onPrefetchTournament,
  onRetryTournamentMovements,
}: {
  periodControls: ReactNode
  /** Publication date, shown beside the period so freshness stays in view. */
  publishedAt?: string
  periodLabel?: string
  universe: RankingUniverse
  regions: RegionStrength[]
  model?: PublicMatchupModel
  players?: CompactPlayer[]
  currentLineups?: Record<string, PublicCurrentLineup>
  playerLoadState: PlayerLoadState
  playerScopeLabel?: string
  search: string
  onSearchChange: (value: string) => void
  pickedTeams: RankingSummaryStanding[]
  historyState: TeamHistoryArtifactState
  requestedTournamentFilter: TournamentFilterValue
  tournamentMovementIndexState: TournamentMovementIndexState
  tournamentMovementState: TournamentMovementState
  regionsHref?: string
  dataSummary?: TeamDataSummary
  /** The query read on the last visit. A new object means a new address. */
  addressQuery: URLSearchParams
  requestedScope: string
  effectiveScope: string
  onToggle: (team: RankingSummaryStanding) => void
  onRequestPlayers?: () => void
  onRequestTeamHistory?: (teams?: readonly string[]) => void
  onTournamentFilterChange: (value: TournamentFilterValue) => void
  onPrefetchTournament?: (id: TournamentInstanceId) => void
  onRetryTournamentMovements: () => void
}) {
  // Seeded from the address so a shared or reloaded board comes back as it was.
  const [address] = useState(() => readBoardAddress(currentQuery()))
  const [region, setRegion] = useState(address.region)
  const [tierFilter, setTierFilter] = useState<TierFilter>(address.tierFilter)
  const [eligibilityFilter, setEligibilityFilter] = useState<EligibilityFilter>(address.eligibilityFilter)
  const [sortKey, setSortKey] = useState<SortKey>(address.sortKey)
  const [sortDirection, setSortDirection] = useState<SortDirection>(address.sortDirection)
  const [pageSize, setPageSize] = useState<number>(address.pageSize)
  // A page read from the address has no filter key yet. It belongs to the
  // filters read with it, so the first render binds it to their key.
  const [pageState, setPageState] = useState<{ scopeKey?: string; page: number }>({ page: address.page })
  // A typed or linked address, Back or Forward changes the address without a
  // reload. App then passes a new query, and the board shows what a reload
  // of that address would show.
  const [appliedQuery, setAppliedQuery] = useState(addressQuery)
  if (addressQuery !== appliedQuery) {
    const next = readBoardAddress(addressQuery)
    setAppliedQuery(addressQuery)
    setRegion(next.region)
    setTierFilter(next.tierFilter)
    setEligibilityFilter(next.eligibilityFilter)
    setSortKey(next.sortKey)
    setSortDirection(next.sortDirection)
    setPageSize(next.pageSize)
    setPageState({ page: next.page })
  }
  const scopeTeams = useMemo(() => new Map(universe.scopeStandings.map((team) => [teamKey(team), team])), [universe.scopeStandings])
  const detail = useTeamDetailAddress(addressQuery, scopeTeams, requestedScope, effectiveScope)
  // The address changes before the view renders, so a second press can still arrive here.
  const closeDetail = () => { if (currentQuery().has('teamDetail')) detail.close() }
  const [metric, setMetric] = useState<TrajectoryMetric>('rating')
  const [colorSlots, setColorSlots] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [comparing, setComparing] = useState(false)
  const [periodOpen, setPeriodOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const closePeriod = useCallback(() => setPeriodOpen(false), [])
  const closeFilters = useCallback(() => setFiltersOpen(false), [])
  useEscape(periodOpen, closePeriod, '[aria-controls="board-period"]')
  useEscape(filtersOpen, closeFilters, '[aria-controls="board-filters"]')
  const boardRef = useRef<HTMLDivElement | null>(null)
  const [historyRequested, setHistoryRequested] = useState(false)
  const history = historyState.status === 'ready' ? historyState.data.series : undefined

  const pickedKeys = useMemo(() => new Set(pickedTeams.map(teamKey)), [pickedTeams])

  const { standings, tournament: activeTournament, tournamentFilter: activeTournamentFilter, exactTournamentId, tierFor, movementByTeamId } = universe
  const seasonEvents = useMemo(
    () => (tournamentMovementIndexState.status === 'ready' ? internationalChartEvents(tournamentMovementIndexState.data.tournaments) : []),
    [tournamentMovementIndexState],
  )
  const activeHistory = useMemo<Record<string, TeamHistorySeries> | undefined>(() => {
    if (!exactTournamentId) return history
    if (!activeTournament) return undefined
    return Object.fromEntries(activeTournament.teams.map((team) => {
      const endpoint = team.points.at(-1)
      const lastMatch = team.points.toReversed().find((point) => (point[3]?.kind ?? 'match') === 'match') ?? endpoint
      return [team.teamId, {
        team: team.team,
        code: team.code,
        points: team.points,
        currentStanding: {
          asOf: activeTournament.boundaryDate,
          rating: endpoint?.[1] ?? team.endRating,
          rank: endpoint?.[2] ?? team.endRank,
          lastMatchRating: lastMatch?.[1] ?? team.endRating,
          adjustment: Number(((endpoint?.[1] ?? team.endRating) - (lastMatch?.[1] ?? team.endRating)).toFixed(1)),
        },
      }]
    }))
  }, [activeTournament, exactTournamentId, history])

  const pageScopeKey = `${region}\u0000${tierFilter}\u0000${requestedTournamentFilter}\u0000${eligibilityFilter}\u0000${search}\u0000${sortKey}\u0000${sortDirection}\u0000${pageSize}`
  if (pageState.scopeKey === undefined) setPageState({ scopeKey: pageScopeKey, page: pageState.page })
  const requestedPage = pageState.scopeKey === undefined || pageState.scopeKey === pageScopeKey ? pageState.page : 1
  const board = useMemo(
    () => universe.select({ region, tier: tierFilter, eligibility: eligibilityFilter, search, sortKey, sortDirection, pageSize, requestedPage }),
    [eligibilityFilter, pageSize, region, requestedPage, search, sortDirection, sortKey, tierFilter, universe],
  )
  const { rows, visibleRows, page, tierCounts, unrankedOnTournamentBoard, activeFilterCount } = board
  const { hiddenFromRankedCount } = board.disclosure
  const resultSummary = rows.length === 0 ? '0 teams' : `${formatNumber(page.start + 1)}–${formatNumber(page.end)} of ${formatNumber(rows.length)}`
  const hasActiveFilters = activeFilterCount > 0

  const throughDate = activeTournament?.boundaryDate ?? dataSummary?.rollingWindow?.endDate
  const dateLabel = throughDate ? formatDate(throughDate) : dataSummary?.scopeLabel
  const panelData = useMemo<TeamDataSummary | undefined>(
    () => dataSummary ? { ...dataSummary, ...board.disclosure } : undefined,
    [board.disclosure, dataSummary],
  )
  const changes = useMemo(
    () => boardChanges(board.movement, board.rankedRows, activeTournament?.teams),
    [activeTournament, board.movement, board.rankedRows],
  )
  const tournamentLabel = activeTournamentFilter === 'All' ? undefined : universe.tournamentOptions.find((option) => option.value === activeTournamentFilter)?.label
  const headline = useMemo(
    () => activeTournament ? undefined : boardHeadline(board.rankedRows, model, headlineScope({ region, tier: tierFilter, search, tournament: tournamentLabel })),
    [activeTournament, board.rankedRows, model, region, search, tierFilter, tournamentLabel],
  )
  // The P1 model's odds also use each team's record, so a gap-only figure would
  // disagree with the headline. The explainer quotes the leading pair instead.
  const stateSpace = isStateSpacePower(model?.version)
  const gapExample = useMemo(() => stateSpace ? undefined : gameWinChanceForGap(model), [model, stateSpace])
  // Archived checkpoints are scored by their own replay model, which has no record term.
  const recordTerm = isStateSpacePower(board.rankedRows[0]?.replayModel?.version ?? model?.version)
  // No worked example on an event board: its ratings and uncertainty are not from one date.
  const lead = useMemo(() => activeTournament ? undefined : boardLead(board.rankedRows, model), [activeTournament, board.rankedRows, model])

  const detailTeam = useMemo(
    () => {
      const scopeTeam = detail.item
      return scopeTeam ? standings.find((team) => teamKey(team) === teamKey(scopeTeam)) : undefined
    },
    [detail.item, standings],
  )
  const detailPlayers = useMemo(
    () => (detailTeam ? playersForTeam(players, detailTeam) : []),
    [detailTeam, players],
  )
  const detailLineup = detailTeam ? currentLineups?.[detailTeam.teamId] : undefined

  useEffect(() => {
    if (!onRequestTeamHistory || exactTournamentId) return undefined
    const panel = boardRef.current
    if (!panel) return undefined

    const IntersectionObserverCtor = Reflect.get(window, 'IntersectionObserver') as typeof IntersectionObserver | undefined
    if (!IntersectionObserverCtor) {
      const handle = window.setTimeout(() => setHistoryRequested(true), 1200)
      return () => window.clearTimeout(handle)
    }

    let active = true
    const observer = new IntersectionObserverCtor((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      const transition = document.activeViewTransition
      if (transition) void transition.finished.then(() => { if (active) setHistoryRequested(true) })
      else setHistoryRequested(true)
    }, { rootMargin: '420px 0px' })

    observer.observe(panel)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [exactTournamentId, onRequestTeamHistory])

  const pickedFocusTeams = useMemo(
    () => exactTournamentId ? pickedTeams.filter((team) => activeHistory?.[teamKey(team)]) : pickedTeams,
    [activeHistory, exactTournamentId, pickedTeams],
  )
  const focusTeams = useMemo(
    () => pickedFocusTeams.length > 0 ? pickedFocusTeams : rows.slice(0, DEFAULT_FOCUS_TEAMS),
    [pickedFocusTeams, rows],
  )
  // The row waves, dossier and trajectory share the history request.
  const requestedHistoryTeams = [...new Set([
    ...(detailTeam ? [teamKey(detailTeam)] : []),
    ...(historyRequested ? [...visibleRows, ...focusTeams].map(teamKey) : []),
  ])].sort().join('\u0000')
  useEffect(() => {
    if ((detailTeam || historyRequested) && !exactTournamentId) onRequestTeamHistory?.(requestedHistoryTeams.split('\u0000').filter(Boolean))
  }, [detailTeam, historyRequested, exactTournamentId, onRequestTeamHistory, requestedHistoryTeams])

  // Slot 0 is the league colour; a second team from the same league takes a neutral repeat colour. Slots follow the team, so removing one team never repaints another.
  const assignedSlots = assignLeagueColorSlots(colorSlots, focusTeams.map((team) => ({ key: teamKey(team), league: team.league })), 1 + REPEAT_COLORS.length)
  const slots = sameColorSlots(assignedSlots, colorSlots) ? colorSlots : assignedSlots
  if (slots !== colorSlots) setColorSlots(slots)
  const colorFor = useCallback((team: RankingSummaryStanding) => {
    const slot = slots.get(teamKey(team)) ?? 0
    return slot === 0 ? leagueColor(team.league) : REPEAT_COLORS[slot - 1]
  }, [slots])
  const dailyRankSeries = useMemo(
    () => metric === 'rank' && activeHistory && !exactTournamentId ? deriveDailyRankSeries(activeHistory) : new Map<string, ChartPoint[]>(),
    [activeHistory, exactTournamentId, metric],
  )
  const chartSeries = useMemo<ChartSeries[]>(() => {
    if (!activeHistory) return []
    return focusTeams
      .map((team): ChartSeries | null => {
        const series = activeHistory[teamKey(team)]
        const key = teamKey(team)
        if (metric === 'rank' && isUnranked(team)) return null
        const base = { id: key, label: team.code ?? team.team, color: colorFor(team) }
        if (exactTournamentId) {
          if (!series || series.points.length < 2) return null
          return { ...base, points: tournamentChartPoints(series.points, metric) }
        }
        if (metric === 'rank') {
          const points = dailyRankSeries.get(key) ?? []
          return points.length < 2 ? null : { ...base, points }
        }
        if (!series || series.points.length < 2) return null
        const daily = dailyChartPointsFromHistory(series)
        return daily.length < 2 ? null : { ...base, points: daily }
      })
      .filter((series): series is ChartSeries => series !== null)
  }, [activeHistory, colorFor, dailyRankSeries, exactTournamentId, focusTeams, metric])

  const rankAxis = useMemo(() => metric === 'rank' ? rankAxisForSeries(chartSeries) : undefined, [chartSeries, metric])

  const insights = useMemo(
    () => focusTeams
      .map((team) => ({
        team,
        color: colorFor(team),
        insight: tournamentTrajectoryInsight(team, activeHistory?.[teamKey(team)], Boolean(activeTournament)),
      }))
      .filter((entry): entry is { team: RankingSummaryStanding; color: string; insight: TrajectoryInsight } => entry.insight !== null),
    [activeHistory, activeTournament, colorFor, focusTeams],
  )

  function onSort(key: string) {
    const nextKey = key as SortKey
    if (nextKey === sortKey) {
      setSortDirection((direction) => direction === 'ascending' ? 'descending' : 'ascending')
      return
    }
    setSortKey(nextKey)
    setSortDirection(defaultSortDirection(nextKey))
  }

  function updatePage(nextPage: number) {
    // Focus goes along to the new rows. The pager stays below them, off a small screen.
    boardRef.current?.focus({ preventScroll: true })
    boardRef.current?.scrollIntoView({ block: 'start' })
    setPageState({ scopeKey: pageScopeKey, page: Math.min(Math.max(1, nextPage), page.count) })
  }

  function updateTournamentFilter(value: TournamentFilterValue) {
    const id = tournamentIdFromFilter(value)
    if (id) onPrefetchTournament?.(id)
    onTournamentFilterChange(value)
    setPageState({ scopeKey: pageScopeKey, page: 1 })
  }

  const detailKey = detailTeam ? teamKey(detailTeam) : undefined
  const neighbours = useMemo(() => {
    if (!detailKey) return undefined
    const index = rows.findIndex((team) => teamKey(team) === detailKey)
    if (index < 0) return undefined
    return { position: index + 1, count: rows.length, previous: rows[index - 1], next: rows[index + 1] }
  }, [detailKey, rows])

  // On its own screen the dossier starts at the top, and closing it returns
  // to the board where the reader left it, with focus on the team's row.
  const boardScroll = useRef(0)
  const openedFromField = useRef(false)
  const shownKey = useRef<string | undefined>(undefined)
  useEffect(() => {
    const previous = shownKey.current
    shownKey.current = detailKey
    if (detailKey && !previous && isTeamPageWidth()) window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
    if (!detailKey && previous) {
      const key = CSS.escape(previous)
      const row = document.querySelector<HTMLElement>(`[data-team-key="${key}"] .team-cell__button`)
      const mark = document.querySelector<HTMLElement>(`[data-field-key="${key}"]`)
      const target = openedFromField.current ? mark ?? row : row ?? mark
      openedFromField.current = false
      if (isTeamPageWidth()) window.scrollTo({ top: boardScroll.current, left: 0, behavior: 'auto' })
      // A changed filter or a search can take the row away. The field in use keeps focus.
      if (!(document.activeElement instanceof HTMLInputElement)) (target ?? document.getElementById('main-content'))?.focus()
    }
  }, [detailKey])

  // A search from the team screen must show the board it filters.
  const searchedFor = useRef(search)
  useEffect(() => {
    if (searchedFor.current === search) return
    searchedFor.current = search
    if (detailKey && isTeamPageWidth()) detail.dismiss()
  }, [detail, detailKey, search])

  function openTeam(team: RankingSummaryStanding, fromField = false) {
    openedFromField.current = fromField
    if (detailKey === teamKey(team)) return closeDetail()
    if (detailKey) return detail.replace(teamKey(team))
    boardScroll.current = window.scrollY
    detail.open(teamKey(team))
  }

  function prepareTeamDetails() {
    void loadTeamHistoryLineChart().catch(() => { /* Opening a detail can retry. */ })
  }

  // Same param names and same "omit the default" rule as the other views.
  useQuerySync('rankings', {
    team: search.trim(),
    region: region === 'All' ? '' : region,
    tier: tierFilter === 'All' ? '' : tierFilter,
    tournament: activeTournamentFilter === 'All' ? '' : activeTournamentFilter,
    eligibility: eligibilityFilter === 'ranked' ? '' : eligibilityFilter,
    sort: sortKey === 'rank' ? '' : sortKey,
    dir: sortDirection === defaultSortDirection(sortKey) ? '' : sortDirection,
    size: pageSize === DEFAULT_TEAM_PAGE_SIZE ? '' : String(pageSize),
    page: page.current > 1 ? String(page.current) : '',
  })

  function resetFilters() {
    onSearchChange('')
    setRegion('All')
    setTierFilter('All')
    onTournamentFilterChange('All')
    setEligibilityFilter('ranked')
    setPageState({ scopeKey: pageScopeKey, page: 1 })
    focusIfLost(FILTERS_BUTTON)
  }

  return (
    <PageShell className="rankings-view">
      <div className="board-chrome">
        <ModeHeader mode="rankings" className="board-heading" description={<span className="board-period-line">
          <TextToggle title="Season and checkpoints"
            expanded={periodOpen} aria-controls="board-period" onClick={() => setPeriodOpen(!periodOpen)}>
            <span><span className="sr-only">Season and checkpoints: </span><span id="board-period-label">{[region === 'All' ? 'World' : region, periodLabel, dateLabel].filter(Boolean).join(' · ')}</span></span>
          </TextToggle>
          {publishedAt && <span className="board-updated"><span>Updated {formatDate(publishedAt)}</span></span>}
        </span>}>
          <div className="board-tools">
            <button type="button" aria-pressed={comparing} onClick={() => setComparing(!comparing)}
              aria-label={comparing ? 'Done comparing' : 'Compare teams'} title="Compare teams">
              <ArrowLeftRight size={17} aria-hidden="true" />
              <span>{comparing ? 'Done' : 'Compare'}</span>
            </button>
            <button type="button" aria-expanded={filtersOpen} aria-controls="board-filters" title="Filters"
              onClick={() => setFiltersOpen(!filtersOpen)}>
              <SlidersHorizontal size={17} aria-hidden="true" />
              <span>Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
            </button>
          </div>
        </ModeHeader>
        <div id="board-period" hidden={!periodOpen}>{periodControls}</div>
        <div className="board-intro">
          {headline && <p>{headline}</p>}
          <Explain summary="What is Power?">
            {stateSpace
              ? <p><b>Power</b> is a team rating built from game results. It adds up ratings for the team's league, the team itself and the players in its lineup. Each game moves them by how far the result beat or missed the forecast, so beating a strong team earns more than beating a weak one.</p>
              : <p><b>Power</b> is a team rating built from match results. Beating a strong team earns more than beating a weak one, and big international events count for more than regular season games.</p>}
            <p>
              The chance that one team wins a game comes from the Power gap, how sure both ratings are (less sure pulls it toward 50%){recordTerm ? ' and each team\'s win–loss record' : ''}.
              {lead ? ` For example, ${lead.leader.team} lead ${lead.runnerUp.team} by ${lead.gap} Power: about a ${lead.chance}% chance to win a game against them.` : ''}
            </p>
            {activeTournament
              ? <p><b>How sure it is:</b> this event board shows Power {activeTournament.status === 'completed' ? 'when the event ended' : `on ${formatDate(activeTournament.boundaryDate)}, the latest rated day`}. No uncertainty is published for that date, so it has no ± band. Open a team for its Power over the event and the series behind it.</p>
              : <p><b>How sure it is:</b> the small ± next to each score is the rating's uncertainty. Teams whose ranges overlap could swap places. Open a team for its likely rank, its Power over the season and the series behind it.</p>}
          </Explain>
        </div>
      </div>
      {detail.missing ? (
        <Alert variant="warning" role="status">
          This team is not available in {dataSummary?.scopeLabel ?? 'the selected scope'}. Showing the ranking board.
          <Button variant="ghost" onClick={() => {
            detail.dismissMissing()
            focusIfLost('#main-content')
          }}>Dismiss</Button>
        </Alert>
      ) : null}
      <div className="board-layout">
        <div className="board-main min-w-0">
          <Panel ref={boardRef} tabIndex={-1} className="ranking-board" role="region" aria-label={activeTournament ? activeTournament.label : 'Power ranking'}>
            {activeTournament ? <PanelHeader
              title={`${activeTournament.label} standings`}
              description={`Ranks and scores at the event endpoint, ${formatDate(activeTournament.boundaryDate)}.${board.showsWholeTournamentField ? ' Includes every participant.' : ''}`}
              actions={<span className="whitespace-nowrap text-xs text-muted tabular-nums">{resultSummary}</span>}
            /> : null}
            <div id="board-filters" hidden={!filtersOpen}>
              <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Board filters">
                <Segmented
                  ariaLabel="Region"
                  wrap
                  value={region}
                  options={universe.regionOptions.map((option) => ({ value: option, label: option === 'All' ? 'All regions' : formatCompetitionRegionLabel(option) }))}
                  onChange={(value) => setRegion(value)}
                />
                <Segmented
                  ariaLabel="Tier"
                  wrap
                  value={tierFilter}
                  options={[{ value: 'All', label: 'All tiers' }, ...tierCounts.map(({ tier, count }) => ({ value: tier, label: `${tier} · ${count}`, disabled: count === 0 }))]}
                  onChange={(value) => setTierFilter(value)}
                />
                {universe.tournamentOptions.length > 1 || tournamentMovementIndexState.status === 'loading' ? (
                  <label className="inline-flex min-w-0 max-w-full items-center [&_[data-slot=select]]:max-w-full max-sm:w-full max-sm:[&>span]:w-full max-sm:[&_[data-slot=select]]:w-full">
                    <span className="sr-only">Tournament</span>
                    <Select value={activeTournamentFilter} onChange={(event) => updateTournamentFilter(event.target.value as TournamentFilterValue)}>
                      {universe.tournamentOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.value === 'All' ? 'Any tournament' : `${option.label} (${formatNumber(option.count)})`}
                        </option>
                      ))}
                    </Select>
                  </label>
                ) : null}
                {tournamentMovementIndexState.status === 'loading' ? (
                  <LoadingState presentation="inline" label="Loading tournaments" className="text-xs" />
                ) : null}
                {unrankedOnTournamentBoard > 0 ? (
                  <span className="inline-flex h-control items-center text-sm text-muted" title="A tournament board lists every participant. Unranked teams miss an eligibility check at the event endpoint.">
                    Includes {formatNumber(unrankedOnTournamentBoard)} unranked
                  </span>
                ) : null}
                {hiddenFromRankedCount > 0 && !exactTournamentId ? (
                  <label className="inline-flex h-control cursor-pointer items-center gap-2 text-sm text-muted" title="Unranked teams miss an eligibility check, such as too few matches overall or a rating that is still too uncertain.">
                    <input
                      type="checkbox"
                      className="size-4 accent-[var(--focus)]"
                      checked={eligibilityFilter === 'all'}
                      onChange={(event) => setEligibilityFilter(event.target.checked ? 'all' : 'ranked')}
                    />
                    Include unranked ({formatNumber(hiddenFromRankedCount)})
                  </label>
                ) : null}
                {search.trim() ? (
                  <Button type="button" variant="outline" size="tab" className="gap-1.5" onClick={() => {
                    onSearchChange('')
                    focusIfLost('.app-search input', FILTERS_BUTTON)
                  }} aria-label={`Clear search for ${search.trim()}`}>
                    Search: {search.trim()}
                    <X size={14} aria-hidden="true" />
                  </Button>
                ) : null}
                {hasActiveFilters ? (
                  <Button type="button" variant="ghost" size="tab" className="ml-auto" onClick={resetFilters}>
                    Reset
                    <X size={14} aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
              <label className="board-sort flex flex-wrap items-center gap-2 text-sm text-muted">
                Sort by
                <Select value={`${sortKey}:${sortDirection}`} onChange={(event) => {
                  const [key, direction] = event.target.value.split(':') as [SortKey, SortDirection]
                  setSortKey(key)
                  setSortDirection(direction)
                }}>
                  <option value="rank:ascending">Rank · best first</option>
                  <option value="rank:descending">Rank · last first</option>
                  <option value="rating:descending">Power · highest first</option>
                  <option value="rating:ascending">Power · lowest first</option>
                  <option value="wins:descending">Match wins · most first</option>
                  <option value="wins:ascending">Match wins · fewest first</option>
                </Select>
              </label>
            </div>

            {tournamentMovementIndexState.status === 'missing' || tournamentMovementIndexState.status === 'error' ? (
              <DataState
                icon={<Users size={26} aria-hidden="true" />}
                titleAs="h2"
                title="Exact tournament history unavailable"
                action={<RetryButton onRetry={onRetryTournamentMovements}>Retry tournament history</RetryButton>}
              >
                {plainError(tournamentMovementIndexState.message)}
              </DataState>
            ) : null}

            {exactTournamentId && tournamentMovementState.status === 'loading' ? (
              <LoadingState className="m-4" label="Loading tournament movement" />
            ) : exactTournamentId && tournamentMovementState.status === 'idle' ? (
              <DataState icon={<Users size={26} aria-hidden="true" />} titleAs="h2" title="Tournament movement not requested">
                Choose an exact tournament to load its shared start and endpoint ranks.
              </DataState>
            ) : exactTournamentId && (tournamentMovementState.status === 'missing' || tournamentMovementState.status === 'error') ? (
              <DataState
                icon={<Users size={26} aria-hidden="true" />}
                titleAs="h2"
                title="Tournament movement unavailable"
                action={<RetryButton onRetry={onRetryTournamentMovements}>Retry tournament movement</RetryButton>}
              >
                {plainError(tournamentMovementState.message)}
              </DataState>
            ) : visibleRows.length === 0 ? (
              <DataState
                icon={<Users size={26} aria-hidden="true" />}
                titleAs="h2"
                title="No teams match these filters"
                action={hasActiveFilters ? <Button type="button" variant="outline" onClick={resetFilters}>Clear filters</Button> : undefined}
              >
                Try another team name, or select all regions and tiers.
              </DataState>
            ) : (
              <BoardList
                visibleRows={visibleRows}
                history={activeHistory}
                tournament={Boolean(activeTournament)}
                comparing={comparing}
                sortKey={sortKey}
                sortDirection={sortDirection}
                onSort={onSort}
                scopeScoreRanks={board.scopeScoreRanks}
                selectedKey={detailKey}
                pickedKeys={pickedKeys}
                onOpen={openTeam}
                onToggle={onToggle}
                onPrepare={prepareTeamDetails}
              />
            )}

            {rows.length > 0 ? (
              <PanelFooter className="pr-1 pb-1">
                <Pager
                  label="Team table pagination"
                  page={page.current}
                  pageCount={page.count}
                  onPage={updatePage}
                  pageSize={pageSize}
                  pageSizes={LEGACY_PAGE_SIZES.includes(pageSize) ? [pageSize, ...TEAM_PAGE_SIZES] : TEAM_PAGE_SIZES}
                  onPageSize={setPageSize}
                  rangeLabel={resultSummary}
                  density="compact"
                  className="w-full"
                />
              </PanelFooter>
            ) : null}
          </Panel>

          {rows.length >= 2 ? (
            <PowerField
              teams={rows}
              ranked={universe.rankedStandings}
              tierFor={tierFor}
              selectedKey={detailKey}
              gapExample={gapExample}
              onOpen={team => openTeam(team, true)}
              onPrepare={prepareTeamDetails}
            />
          ) : null}
          <div className="board-extras grid min-w-0 gap-4">
            <WhatChanged period={activeTournament ? activeTournament.label : '30 days'} riser={changes.riser} faller={changes.faller} upset={changes.upset} />
            <RegionalStrengthTeaser regions={regions} href={regionsHref} asOf={activeTournament ? dataSummary?.rollingWindow?.endDate ?? dataSummary?.latestMatchDate : undefined} />

            <Panel
              onFocusCapture={() => setHistoryRequested(true)}
              onPointerEnter={() => setHistoryRequested(true)}
            >
              <PanelHeader
                title={activeTournament ? `${activeTournament.label} movement` : metric === 'rank' ? 'Rank over time' : 'Power over time'}
                description={
                  activeTournament
                    ? `${tournamentBoundaryLabel(activeTournament.status)} boundary ${formatDate(activeTournament.boundaryDate)}, rated through ${formatDate(activeTournament.ratedThroughDate)}.`
                    : pickedFocusTeams.length > 0 ? 'Compared teams' : focusTeamsLabel(focusTeams, sortKey !== 'wins' && sortDirection === defaultSortDirection(sortKey))
                }
                actions={
                  <Segmented
                    fill="phone"
                    value={metric}
                    options={[
                      { value: 'rating', label: 'Power' },
                      { value: 'rank', label: 'Rank' },
                    ]}
                    onChange={setMetric}
                    ariaLabel="Chart metric"
                  />
                }
              />
              {exactTournamentId && tournamentMovementState.status === 'loading' ? (
                <LoadingState presentation="chart" className="m-5" label="Loading tournament movement" />
              ) : exactTournamentId && tournamentMovementState.status === 'idle' ? (
                <p className="text-muted p-5">Tournament movement has not been requested.</p>
              ) : exactTournamentId && (tournamentMovementState.status === 'missing' || tournamentMovementState.status === 'error') ? (
                <LoadFailure className="p-5" failure={{ message: tournamentMovementState.message, retry: onRetryTournamentMovements }} />
              ) : !exactTournamentId && historyState.status === 'idle' ? (
                <p className="text-muted p-5">Rating history loads when this panel is viewed.</p>
              ) : !exactTournamentId && historyState.status === 'loading' ? (
                <LoadingState presentation="chart" className="m-5" label="Loading rating history" />
              ) : !exactTournamentId && (historyState.status === 'missing' || historyState.status === 'error') ? (
                <LoadFailure className="p-5" failure={historyState} />
              ) : (
                <Suspense fallback={<LoadingState presentation="chart" className="m-5" label="Loading trajectory chart" />}>
                  <LazyTeamHistoryLineChart
                    series={chartSeries}
                    height={300}
                    yLabel={metric === 'rank' ? 'Rank' : 'Power'}
                    yFormat={metric === 'rank' ? (value) => `#${Math.round(value)}` : undefined}
                    yTickFormat={metric === 'rank' ? (value) => Math.round(value) === 1 ? '#1 best' : `#${Math.round(value)}` : undefined}
                    yDomain={rankAxis?.domain}
                    yTicks={rankAxis?.ticks}
                    interactiveLegend={metric === 'rank'}
                    yReverse={metric === 'rank'}
                    curve={metric === 'rank' ? 'step' : 'monotoneX'}
                    events={exactTournamentId ? undefined : seasonEvents}
                  />
                </Suspense>
              )}
              {metric === 'rank' && chartSeries.length > 0 ? (
                <PanelBody className="pt-1 pb-4">
                  <Table className="text-xs" aria-label="Rank changes over the shown period">
                    <TableHeader><TableRow><TableHead>Team</TableHead><TableHead>Start</TableHead><TableHead>Best</TableHead><TableHead>Latest</TableHead><TableHead>Change</TableHead></TableRow></TableHeader>
                    <TableBody>
                      {chartSeries.map((entry) => {
                        const start = entry.points[0].y
                        const latest = entry.points.at(-1)!.y
                        const best = Math.min(...entry.points.map((point) => point.y))
                        const movement = start - latest
                        return (
                          <TableRow key={entry.id}>
                            <TableCell className="font-semibold">{entry.label}</TableCell>
                            <TableCell className="tabular-nums">#{start}</TableCell>
                            <TableCell className="tabular-nums">#{best}</TableCell>
                            <TableCell className="font-semibold tabular-nums">#{latest}</TableCell>
                            <TableCell className={cn('tabular-nums', movement > 0 && 'text-up', movement < 0 && 'text-down')}>{movement === 0 ? 'Same' : `${movement > 0 ? 'Up' : 'Down'} ${Math.abs(movement)}`}</TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </PanelBody>
              ) : metric !== 'rank' && insights.length > 0 ? (
                <PanelBody className="grid grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-3 pt-1 pb-4">
                  {insights.map(({ team, color, insight }) => (
                    <article className="grid gap-2 rounded-lg border border-line bg-raised px-4 py-3" key={teamKey(team)}>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="size-2.5 shrink-0 rounded-md" style={{ background: color }} aria-hidden="true" />
                        <b className="mr-auto text-sm font-semibold text-text">{team.code ?? team.team}</b>
                        <span className={cn('text-xs tabular-nums', insight.netChange > 0 ? 'text-up' : insight.netChange < 0 ? 'text-down' : 'text-muted')}>
                          Net change {formatSigned(insight.netChange)}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted [&_b]:font-semibold [&_b]:text-text [&_b]:tabular-nums">
                        <span>
                          Peak <b>{formatRating(insight.peak.value)}</b>
                          {typeof insight.bestRank === 'number' ? ` · best #${insight.bestRank}` : ''}
                        </span>
                        {insight.driver ? <span>Driven by <b>{insight.driver.label}</b></span> : null}
                      </div>
                    </article>
                  ))}
                </PanelBody>
              ) : null}
            </Panel>

            <DataSourcesDisclosure model={model} data={panelData} />
          </div>
        </div>
        {detailTeam ? (
          <TeamDossier
            team={detailTeam}
            standings={standings}
            rankedStandings={universe.rankedStandings}
            model={model}
            tier={tierFor(detailTeam)}
            series={activeHistory?.[teamKey(detailTeam)]}
            historyState={historyState}
            tournament={activeTournament}
            tournamentMovement={movementByTeamId.get(detailTeam.teamId)}
            players={detailPlayers}
            currentLineup={detailLineup}
            playerLoadState={playerLoadState}
            playerScopeLabel={playerScopeLabel}
            onRequestPlayers={onRequestPlayers}
            seeded={Boolean(panelData?.seeded)}
            events={seasonEvents}
            neighbours={neighbours}
            matchesHref={routeHref('matches', new URLSearchParams({ scope: effectiveScope, team: detailTeam.team }))}
            onClose={closeDetail}
            onShow={(team) => detail.replace(teamKey(team))}
          />
        ) : null}
      </div>
    </PageShell>
  )
}
