import { AlertTriangle } from 'lucide-react'
import { sheetIsOpen } from '../../browser/openSheet'
import { startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { currentQuery, queryParam, readMode, readScope, readTournamentFilter, replaceScope, routeHref, scopedHref, subscribeToVisits, useAddressParam, writeAddress } from '../../browser/navigation'
import { canUseBackgroundPrefetch, scheduleIdleWork } from '../../browser/rankings/prefetch'
import {
  checkpointFromScope,
  checkpointOptionsForSeason,
  checkpointScope,
  publishedPlayerScope,
  scopeLabel,
  seasonFromScope,
  usePublicArtifacts,
} from '../../browser/rankings/usePublicArtifacts'
import { LeagueDot } from '../../components/ui/league'
import { RouteErrorBoundary } from '../../components/RouteErrorBoundary'
import { Alert } from '../../components/ui/alert'
import { LoadingState } from '../../components/ui/loading'
import { tournamentIdFromFilter, type TournamentFilterValue } from '../../domains/rankings/evidence'
import type { RegionStrength } from '../../domains/rankings/read'
import { currentSeasonScope, createRankingBoard, emptyPlayerScope, resolvePlayerScope } from '../../domains/rankings/read'
import type { PublicTeamStanding as RankingSummaryStanding, SnapshotCheckpointOption } from '../../domains/rankings/types'
import {
  formatDate,
  formatRating,
  teamKey,
} from '../../shared/display'
import { cn } from '../../shared/utils'
import { useCompareAddress } from '../../hooks/useCompareAddress'
import { useHistoryDetail } from '../../hooks/useHistoryDetail'
import { FilterSummary, LeagueFilter, ManifestRouteShell, ModeHeader, PlayerViews, RouteFrame, ScopedSnapshotState } from '../AppShell'
import { MODE_TITLES, PAGE_LAYOUTS, type Mode } from '../shellConfig'
import {
  REGION_COMPARE_ROWS,
  regionCompareColumns,
  regionKey,
} from './compareAnalysisData'
import { CompareDock, type CompareDockEntity } from './CompareDock'
import { teamRankFor } from './boardFormat'
import { MatchesView, PlayersView, preloadComparison, preloadView, RegionCompareAnalysis, RegionCompareDrawer, RegionsView } from './routeLoading'
import { ComparePage } from './ComparePage'
import { MatchTabs } from '../matches/MatchTabs'
import { playerLeague } from './playerData'
import { Freshness, ScopeBar } from './ScopeBar'
import { checkpointName, nextCheckpoint } from '../../browser/rankings/checkpointLabels'
import { TeamsView } from './TeamsView'
import type { PlayerLoadState } from './types'

type MovementBaseline = {
  label: string
}

const COMPARE_LIMIT = 4

/** True while a search field has focus: the change came from typing, so the reader keeps the field. */
const typing = () => document.activeElement instanceof HTMLInputElement

/** The tray wraps to several rows on phones, so the space kept free for it follows its real height. */
function reserveTrayHeight(tray: HTMLDivElement | null) {
  if (!tray) return undefined
  // On the root, where scroll padding also reads it, so focus never lands under the tray.
  const root = document.documentElement
  const observer = new ResizeObserver(() => root.style.setProperty('--bottom-bar-h', `${tray.offsetHeight}px`))
  observer.observe(tray)
  return () => {
    observer.disconnect()
    root.style.removeProperty('--bottom-bar-h')
  }
}

export function RankingRoute() {
  const [mode, setMode] = useState<Mode>(readMode)
  const [scope, setScope] = useState(() => readScope() ?? currentSeasonScope())
  const [loadPlayers, setLoadPlayers] = useState(() => readMode() === 'players')
  const [loadTeamHistory, setLoadTeamHistory] = useState(false)
  const [historyTeams, setHistoryTeams] = useState<readonly string[]>([])
  const [teamPicks, setTeamPicks] = useState<RankingSummaryStanding[]>([])
  const regionComparison = useHistoryDetail('regionCompare')
  const regionDrawerOpen = mode === 'regions' && regionComparison.value !== null
  const [boardQuery, setBoardQuery] = useState(currentQuery)
  const compare = useCompareAddress(boardQuery)
  const [matchYear, setMatchYear] = useState(() => queryParam('matchesYear'))
  const [loadRegionHistory, setLoadRegionHistory] = useState(() => readMode() === 'regions')
  const [loadMatchHistory, setLoadMatchHistory] = useState(() => ['matches', 'regions'].includes(readMode()))
  // Board filters that App owns are seeded from the address for the same reason
  // the ones TeamsView owns are: a shared or reloaded board must come back.
  const [tournamentFilter, setTournamentFilter] = useState<TournamentFilterValue>(() => readTournamentFilter())
  const tournamentId = tournamentIdFromFilter(tournamentFilter)
  const compareKeys = mode === 'rankings' ? compare.keys : undefined
  const {
    manifestState,
    effectiveScope,
    filter,
    seasonYears,
    snapshotState,
    snapshot,
    playersState,
    teamHistoryState,
    regionHistoryState,
    tournamentMovementIndexState,
    tournamentMovementEntries,
    tournamentMovementState,
    matchHistoryState,
    requestMatchHistoryPages,
    selectedMatchYear,
    retryTournamentMovements,
    prefetchScope,
    prefetchTournament,
  } = usePublicArtifacts(scope, {
    playerBoard: mode === 'players',
    loadPlayers,
    loadTeamHistory: loadTeamHistory || compareKeys !== undefined || regionDrawerOpen,
    teamHistoryTeams: compareKeys ?? historyTeams,
    matchHistoryYear: matchYear,
    loadRegionHistory,
    loadTournamentMovements: mode === 'rankings',
    loadMatchHistory,
    prefetchFirstMatchPage: mode !== 'matches' && mode !== 'regions',
    tournamentId,
  })
  const [regionPicks, setRegionPicks] = useState<RegionStrength[]>([])
  const [teamSearch, setTeamSearch] = useState(() => queryParam('team') ?? '')
  // Matches and Players own their search text too; the app's search control (rail or app bar) edits it.
  const [matchSearch, setMatchSearch] = useState(() => readMode() === 'matches' ? queryParam('team') ?? '' : '')
  const [playerSearch, setPlayerSearch] = useState(() => readMode() === 'players' ? queryParam('player') ?? '' : '')
  const [matchesQuery, setMatchesQuery] = useState(currentQuery)
  const [playersQuery, setPlayersQuery] = useState(currentQuery)
  const addressRegion = useAddressParam('region')
  const addressLeague = useAddressParam('league')
  const mainRef = useRef<HTMLElement | null>(null)
  const didMountModeRef = useRef(false)
  const selectScope = useCallback((nextScope: string) => {
    setTournamentFilter('All')
    setScope(nextScope)
  }, [])

  function selectScopeFromControl(nextScope: string) {
    if (mode === 'matches' && nextScope !== effectiveScope) {
      // A cold scope unmounts Matches before it can reset its page. Clear the
      // old page before loading, while address restoration keeps its own page.
      const query = currentQuery()
      query.delete('page')
      writeAddress(routeHref('matches', query), 'replace')
    }
    selectScope(nextScope)
  }

  function selectMatchYearFromControl(nextYear: string) {
    if (nextYear === (selectedMatchYear ?? 'All')) return
    const query = currentQuery()
    if (nextYear === 'All') query.delete('matchesYear')
    else query.set('matchesYear', nextYear)
    query.delete('page')
    writeAddress(routeHref('matches', query), 'replace')
    setMatchYear(nextYear)
  }

  const searchRef = useRef<HTMLInputElement | null>(null)
  const boardScrollRef = useRef(0)
  function searchTeams(value: string) {
    setTeamSearch(value)
    // The search finds teams on the board, so typing from another view, or
    // from the comparison page, takes the reader to the board.
    if (compareKeys) compare.dismiss()
    if (mode === 'rankings') return
    // The board reads its filters from the address when it mounts.
    writeAddress(scopedHref('rankings', effectiveScope, new URLSearchParams({ team: value })), 'push')
    setTournamentFilter('All')
    setBoardQuery(currentQuery())
    setMode('rankings')
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || sheetIsOpen()) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return
      event.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    function onVisit() {
      const nextMode = readMode()
      setMode(nextMode)
      setMatchYear(queryParam('matchesYear'))
      if (nextMode === 'regions') {
        setLoadRegionHistory(true)
        setTeamSearch('')
      }
      if (nextMode === 'players') setLoadPlayers(true)
      if (nextMode === 'matches' || nextMode === 'regions') setLoadMatchHistory(true)
      if (nextMode === 'matches') {
        setMatchesQuery(currentQuery())
        setMatchSearch(queryParam('team') ?? '')
      }
      const nextScope = readScope()
      if (nextScope) selectScope(nextScope)
      if (nextMode === 'players') {
        setPlayersQuery(currentQuery())
        setPlayerSearch(queryParam('player') ?? '')
      }
      // Every board filter is read in this one listener. React renders after
      // each navigation listener, and that render would write the old board
      // filters back to the address before a second listener could read them.
      if (nextMode === 'rankings') {
        const query = currentQuery()
        setTournamentFilter(readTournamentFilter(query))
        setTeamSearch(queryParam('team', query) ?? '')
        setBoardQuery(query)
      }
    }
    const transition = () => startTransition(onVisit)
    return subscribeToVisits(transition)
  }, [selectScope])

  useEffect(() => {
    replaceScope(mode, effectiveScope)
  }, [effectiveScope, mode, scope])

  useLayoutEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
    if (didMountModeRef.current) {
      if (!typing()) mainRef.current?.focus({ preventScroll: true })
    } else {
      didMountModeRef.current = true
    }
  }, [mode])

  const standings = useMemo(() => snapshot?.standings ?? [], [snapshot])
  const regions = useMemo(() => snapshot?.regions ?? [], [snapshot])
  const activeRegionHistory = regionHistoryState.status === 'ready' ? regionHistoryState.data : undefined
  const readyData = manifestState.status === 'ready' ? manifestState.data : undefined
  const latestMatchDate = readyData?.coverage?.latestMatchDate
  const tournamentShard = tournamentMovementState.status === 'ready' ? tournamentMovementState.data : undefined
  const universe = useMemo(
    () => createRankingBoard({
      standings,
      regions,
      requestedTournamentFilter: tournamentFilter,
      tournamentEntries: tournamentMovementEntries,
      tournamentShard,
      latestMatchDate,
      rollingWindow: snapshot?.rollingWindow,
    }),
    [latestMatchDate, regions, snapshot?.rollingWindow, standings, tournamentFilter, tournamentMovementEntries, tournamentShard],
  )
  const seasonTabs = useMemo(() => readyData ? [...seasonYears, 'All'] : [], [readyData, seasonYears])
  const activeSeason = seasonFromScope(effectiveScope)
  const activeCheckpoint = checkpointFromScope(effectiveScope)
  const checkpointTabs = useMemo(
    () => readyData && activeSeason && activeSeason !== 'All'
      ? checkpointOptionsForSeason(readyData, activeSeason).filter(checkpoint => {
          const key = checkpointScope(activeSeason, checkpoint.id)
          return mode !== 'players' || publishedPlayerScope(readyData, key) === key
        })
      : [],
    [activeSeason, mode, readyData],
  )
  const preloadScopes = useMemo(
    () => visiblePreloadScopes(seasonTabs, activeSeason, checkpointTabs, effectiveScope),
    [activeSeason, checkpointTabs, effectiveScope, seasonTabs],
  )
  const preloadScopesKey = preloadScopes.join('\u0000')
  const requestPlayers = useCallback(() => setLoadPlayers(true), [])
  const requestTeamHistory = useCallback((teams?: readonly string[]) => {
    setLoadTeamHistory(true)
    if (teams) {
      const selection = [...new Set(teams)].sort()
      setHistoryTeams((current) => current.join('\u0000') === selection.join('\u0000') ? current : selection)
    }
  }, [])
  const requestRegionHistory = useCallback(() => setLoadRegionHistory(true), [])
  const prepareMode = useCallback((nextMode: Mode) => {
    preloadView(nextMode)
    if (nextMode === 'players') setLoadPlayers(true)
    if (nextMode === 'regions') setLoadRegionHistory(true)
    if (nextMode === 'matches' || nextMode === 'regions') setLoadMatchHistory(true)
  }, [])

  const activePlayerScope = useMemo(
    () => playersState.status === 'ready' ? resolvePlayerScope(playersState.data, filter) : emptyPlayerScope(filter),
    [filter, playersState],
  )
  const activePlayers = activePlayerScope.players
  const playerLoadState = useMemo<PlayerLoadState>(() => {
    if (playersState.status === 'ready') return { status: 'ready' }
    if (playersState.status === 'idle' || playersState.status === 'loading') return { status: playersState.status }
    return playersState
  }, [playersState])
  const activeRegionPicks = useMemo(() => {
    if (!regionComparison.value) return reconcilePicks(regionPicks, regions, regionKey)
    const keys = new Set(regionComparison.value.split(','))
    return [...keys].flatMap((key) => regions.find((region) => regionKey(region) === key) ?? []).slice(0, COMPARE_LIMIT)
  }, [regionComparison.value, regionPicks, regions])
  const activeTeamPicks = useMemo(() => reconcilePicks(teamPicks, universe.standings, teamKey), [teamPicks, universe.standings])
  const standingsByKey = useMemo(() => new Map(universe.standings.map((team) => [teamKey(team), team])), [universe.standings])
  const comparedTeams = useMemo(
    () => compareKeys?.flatMap((key) => standingsByKey.get(key) ?? []).slice(-COMPARE_LIMIT),
    [compareKeys, standingsByKey],
  )
  const comparePage = comparedTeams !== undefined
  const comparedKeys = comparedTeams?.map(teamKey).join('\u0000')
  const snapshotReady = snapshotState.status === 'ready'

  // A linked comparison names teams by key. Once the scope has loaded, keys it
  // does not hold leave the address.
  useEffect(() => {
    if (!snapshotReady || !compareKeys || comparedKeys === undefined || comparedKeys === compareKeys.join('\u0000')) return
    if (comparedKeys === '') compare.dismiss()
    else compare.update(comparedKeys.split('\u0000'))
  }, [compare, compareKeys, comparedKeys, snapshotReady])
  // The board picks follow the page, so closing a linked comparison keeps its teams picked.
  const [syncedComparison, setSyncedComparison] = useState<string>()
  if (!comparePage && syncedComparison !== undefined) setSyncedComparison(undefined)
  if (snapshotReady && comparedTeams && comparedKeys && comparedKeys !== syncedComparison) {
    setSyncedComparison(comparedKeys)
    setTeamPicks(comparedTeams)
  }

  const wasComparePage = useRef(comparePage)
  useEffect(() => {
    if (wasComparePage.current && !comparePage) {
      const top = boardScrollRef.current
      requestAnimationFrame(() => {
        window.scrollTo({ top, left: 0, behavior: 'auto' })
        if (!typing()) mainRef.current?.focus({ preventScroll: true })
      })
    }
    wasComparePage.current = comparePage
  }, [comparePage])
  const regionPickIds = useMemo(() => new Set(activeRegionPicks.map(regionKey)), [activeRegionPicks])

  function toggleRegion(region: RegionStrength) {
    preloadComparison()
    setRegionPicks((current) => toggleLimitedPick(reconcilePicks(current, regions, regionKey), region, regionKey))
  }

  function compareRegions(selection: RegionStrength[]) {
    setRegionPicks(selection)
    if (!selection.length) {
      // The address changes before the view renders, so a second press can still arrive here.
      if (currentQuery().has('regionCompare')) regionComparison.close()
      return
    }
    regionComparison.open(selection.map(regionKey).join(','), regionDrawerOpen ? 'replace' : 'push')
  }

  function toggleTeam(team: RankingSummaryStanding) {
    preloadComparison()
    setTeamPicks((current) => toggleLimitedPick(reconcilePicks(current, universe.standings, teamKey), team, teamKey))
  }

  useEffect(() => {
    if (snapshotState.status !== 'ready') return undefined
    if (!canUseBackgroundPrefetch()) return undefined
    return scheduleIdleWork(() => {
      preloadView('regions')
      preloadView('matches')
      for (const preloadScope of preloadScopes) prefetchScope(preloadScope)
    })
  }, [prefetchScope, preloadScopes, preloadScopesKey, snapshotState.status])

  const compareEntities = useMemo<CompareDockEntity[]>(() => mode === 'regions'
    ? activeRegionPicks.map((region) => ({
        id: regionKey(region),
        code: region.region,
        name: region.region,
        meta: `${region.teamCount} flagship ${region.teamCount === 1 ? 'team' : 'teams'}`,
        badge: <LeagueDot league={region.region} />,
      }))
    : activeTeamPicks.map((team) => ({
        id: teamKey(team),
        code: team.code ?? team.team.slice(0, 3).toUpperCase(),
        name: team.code ?? team.team,
        meta: `${formatRating(team.rating)}${teamRankFor(team) ? ` · #${team.rank}` : ''}`,
      })), [activeRegionPicks, activeTeamPicks, mode])
  const regionColumns = useMemo(() => regionCompareColumns(activeRegionPicks), [activeRegionPicks])
  const leagueCounts = useMemo(() => {
    const counts = new Map<string, number>()
    if (mode === 'rankings' && !comparePage) {
      for (const team of universe.standings) {
        if (!universe.tournament && !team.eligibility.eligible) continue
        counts.set(team.region, (counts.get(team.region) ?? 0) + 1)
        counts.set('All', (counts.get('All') ?? 0) + 1)
      }
    }
    return counts
  }, [comparePage, mode, universe.standings, universe.tournament])

  if (manifestState.status === 'loading') {
    return <ManifestRouteShell mode={mode} scope={effectiveScope} />
  }
  if (manifestState.status !== 'ready') {
    const message = manifestState.status === 'idle' ? 'Ranking manifest has not been requested yet.' : manifestState.message
    return <ManifestRouteShell mode={mode} scope={effectiveScope} error={message} />
  }

  const loadedData = manifestState.data
  const hasCompareTray = (mode === 'rankings' && !comparePage && activeTeamPicks.length > 0) || (mode === 'regions' && activeRegionPicks.length > 0)
  const seeded = loadedData.dataMode === 'seeded-sample' || loadedData.coverage?.seededSample === true
  const matchCount = snapshot?.matchCount ?? loadedData.coverage?.matchCount
  // Only the team board has a matchup model. Two regions do not play each other.
  // With three or four picks no pair is the obvious one, so the reader chooses it on the comparison page.
  const compareMatchup = mode === 'rankings' && activeTeamPicks.length === 2
    ? { home: activeTeamPicks[0], away: activeTeamPicks[1], model: loadedData.model }
    : undefined
  const movementBaseline = movementBaselineFor(activeCheckpoint, checkpointTabs)
  const pendingCheckpoint = activeSeason === seasonYears[0] ? nextCheckpoint(checkpointTabs) : undefined
  const regionCompareAfter = regionDrawerOpen ? (
    <Suspense fallback={<LoadingState label="Loading region comparison" />}>
      <RegionCompareAnalysis
        regions={activeRegionPicks}
        columns={regionColumns}
        standings={standings}
        historyState={teamHistoryState}
        regionHistoryState={regionHistoryState}
        regionHistory={activeRegionHistory}
      />
    </Suspense>
  ) : null
  function preloadOnIntent(nextScope: string) {
    if (nextScope !== effectiveScope) prefetchScope(nextScope)
  }

  const checkpoint = checkpointTabs.find(tab => tab.id === activeCheckpoint)
  // Read live: Clear filters replaces the address without a visit, so the route queries lag behind.
  const activeLeague = mode === 'players' ? addressRegion : mode === 'matches' ? addressLeague : null
  // One line naming the scope, read before the controls open: season, period, league.
  const scopeSummary = [
    !activeSeason || activeSeason === 'All' ? 'All seasons' : activeSeason,
    activeSeason && activeSeason !== 'All' ? (checkpoint ? checkpointName(checkpoint) : 'Full year') : null,
    mode === 'regions' ? null : activeLeague || 'All leagues',
  ].filter(Boolean).join(' · ')
  const scopeBar = (
    <ScopeBar
      leagues={mode === 'players' || mode === 'matches' ? (
        <LeagueFilter
          mode={mode}
          leagues={mode === 'players' ? (snapshot?.checkpointPlayers ?? activePlayers).map(playerLeague) : universe.regionOptions}
          leagueEvents={mode === 'matches' && matchHistoryState.status === 'ready' ? matchHistoryState.data.catalog.series : undefined}
        />
      ) : null}
      seasons={seasonTabs}
      activeSeason={activeSeason}
      checkpoints={checkpointTabs}
      activeCheckpoint={activeCheckpoint}
      pendingCheckpoint={mode === 'players' ? undefined : pendingCheckpoint}
      seasonOnly={mode === 'players' && !checkpointTabs.length}
      scopeThroughDate={snapshot?.rollingWindow?.endDate}
      publishedAt={loadedData.generatedAt}
      freshness={!(mode === 'matches' || mode === 'players' || mode === 'regions')}
      onSelectSeason={(season) => selectScopeFromControl(scopeForSeasonTab(season))}
      onSelectCheckpoint={(checkpointId) =>
        selectScopeFromControl(checkpointId && activeSeason ? checkpointScope(activeSeason, checkpointId) : `season:${activeSeason}`)
      }
      onIntent={(checkpointId) => {
        if (!activeSeason) return
        preloadOnIntent(checkpointId ? checkpointScope(activeSeason, checkpointId) : `season:${activeSeason}`)
      }}
    />
  )

  return (
    // Space is reserved for the fixed compare tray on the two views that have
    // one, and for the bottom tab bar on phones. The view below has its own
    // error boundary, keyed by mode, so the scope bar and tray stay mounted.
    <RouteFrame
      mode={mode}
      scope={effectiveScope}
      nav={{
        search: mode === 'matches' ? matchSearch : mode === 'players' ? playerSearch : teamSearch,
        onSearch: mode === 'matches' ? setMatchSearch : mode === 'players' ? setPlayerSearch : searchTeams,
        searchLabel: mode === 'players' ? 'Find a player or team' : 'Find a team',
        searchRef,
        leagueCounts: mode === 'rankings' && !comparePage && snapshotReady ? leagueCounts : undefined,
        leaguesPending: mode === 'rankings' && !comparePage && !snapshotReady,
        onIntent: prepareMode,
      }}
      mainRef={mainRef}
      boundary={false}
      mainClassName={cn(
        'flex min-w-0 flex-col pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px+env(safe-area-inset-bottom))]',
        hasCompareTray && 'pb-[calc(var(--bottom-bar-h)+24px)]',
        hasCompareTray && compareEntities.length > 0 && 'max-sm:pb-[calc(var(--tabbar-h)+var(--bottom-bar-h)+24px+env(safe-area-inset-bottom))]',
      )}
      // Mounted while closed, so the sheet can slide in and out.
      after={mode === 'regions' && snapshotReady ? (
        <Suspense fallback={null}>
          <RegionCompareDrawer
            open={regionDrawerOpen}
            title="Region comparison"
            regions={regions}
            onChange={compareRegions}
            entities={activeRegionPicks}
            columns={regionColumns}
            rows={REGION_COMPARE_ROWS}
            after={regionCompareAfter}
            onClose={regionComparison.close}
            onRemove={(id) => compareRegions(activeRegionPicks.filter((region) => regionKey(region) !== id))}
          />
        </Suspense>
      ) : null}
    >
        {!comparePage && mode !== 'rankings' ? <ModeHeader mode={mode}>{mode === 'matches' ? <MatchTabs scope={effectiveScope} /> : mode === 'players' || mode === 'scouting' ? <PlayerViews mode={mode} scope={effectiveScope} /> : null}</ModeHeader> : null}
        {!comparePage && mode !== 'rankings' && (mode === 'matches' || mode === 'players' || mode === 'regions'
          ? <FilterSummary summary={scopeSummary} note={<Freshness through={snapshot?.rollingWindow?.endDate} published={loadedData.generatedAt} />}>{scopeBar}</FilterSummary>
          : scopeBar)}
        {mode === 'rankings' && snapshotState.status !== 'ready' && <ModeHeader mode={mode} />}
        {hasCompareTray ? (
          <div ref={reserveTrayHeight} className={cn('compare-tray fixed inset-x-0 bottom-0 z-40 border-t border-line bg-[var(--surface-sunk)] px-[var(--page-x)] py-2 max-sm:bottom-[calc(var(--tabbar-h)+env(safe-area-inset-bottom))] max-sm:px-3', compareEntities.length === 0 && 'max-sm:hidden')}>
            <CompareDock
              subject={mode === 'regions' ? 'regions' : 'teams'}
              limit={COMPARE_LIMIT}
              entities={compareEntities}
              matchup={compareMatchup}
              onRemove={(id) => {
                if (compareEntities.length === 1) mainRef.current?.focus({ preventScroll: true })
                if (mode === 'regions') setRegionPicks((current) => current.filter((region) => regionKey(region) !== id))
                else setTeamPicks((current) => current.filter((team) => teamKey(team) !== id))
              }}
              onClear={() => {
                mainRef.current?.focus({ preventScroll: true })
                if (mode === 'regions') setRegionPicks([])
                else setTeamPicks([])
              }}
              onOpen={() => {
                if (mode === 'regions') {
                  compareRegions(activeRegionPicks)
                } else {
                  boardScrollRef.current = window.scrollY
                  compare.open(activeTeamPicks.map(teamKey))
                }
              }}
            />
          </div>
        ) : null}

        {seeded ? (
          <div className="flex min-w-0 flex-col px-[var(--page-x)] pt-[var(--page-top)] pb-0">
            <Alert variant="warning" className="flex items-center gap-3" role="status">
              <AlertTriangle size={17} aria-hidden="true" />
              Seeded sample data is loaded. These are not official LoL Esports rankings.
            </Alert>
          </div>
        ) : null}

        {snapshotState.status !== 'ready' ? (
          <ScopedSnapshotState state={snapshotState} scope={scopeLabel(effectiveScope)} layout={PAGE_LAYOUTS[mode]} />
        ) : (
          <RouteErrorBoundary key={mode}>
            <Suspense fallback={<LoadingState presentation="page" layout={PAGE_LAYOUTS[mode]} label={`Loading ${MODE_TITLES[mode].title}`} />}>
              {mode === 'players' ? (
                <PlayersView checkpointPlayers={snapshot?.checkpointPlayers} state={playersState} standings={standings} manifest={loadedData} filter={filter} scopeLabel={scopeLabel(effectiveScope)} addressQuery={playersQuery} searchRef={searchRef} search={playerSearch} onSearchChange={setPlayerSearch} />
              ) : null}
              {mode === 'regions' ? (
                <RegionsView
                  regions={regions}
                  standings={standings}
                  regionHistoryState={regionHistoryState}
                  matchHistoryState={matchHistoryState}
                  onRequestMatchHistoryPages={requestMatchHistoryPages}
                  pickedIds={regionPickIds}
                  onToggle={toggleRegion}
                  onCompare={compareRegions}
                  onRequestRegionHistory={requestRegionHistory}
                />
              ) : null}
              {comparePage && tournamentId && (tournamentMovementState.status === 'idle' || tournamentMovementState.status === 'loading') ? (
                // A shared link: the season's ratings must not stand in for the event's.
                <LoadingState presentation="page" layout={PAGE_LAYOUTS[mode]} label="Loading team comparison" />
              ) : comparePage ? (
                <ComparePage
                  teams={comparedTeams}
                  model={loadedData.model}
                  historyState={teamHistoryState}
                  scopeLabel={scopeLabel(effectiveScope)}
                  ratedOn={snapshot?.rollingWindow?.endDate ?? loadedData.coverage?.latestMatchDate}
                  tournament={universe.tournament}
                  failure={tournamentId && (tournamentMovementState.status === 'error' || tournamentMovementState.status === 'missing')
                    ? { message: tournamentMovementState.message, retry: retryTournamentMovements }
                    : undefined}
                  pair={compare.pair}
                  onChoosePair={compare.choosePair}
                  onClose={() => { if (currentQuery().has('compare')) compare.close() }}
                  onRemove={(id) => {
                    setTeamPicks((current) => current.filter((team) => teamKey(team) !== id))
                    compare.update(comparedTeams.map(teamKey).filter((key) => key !== id))
                  }}
                />
              ) : mode === 'rankings' ? (
                <>
                  <TeamsView
                    periodControls={scopeBar}
                    publishedAt={loadedData.generatedAt}
                    periodLabel={checkpoint ? checkpointName(checkpoint) : effectiveScope === 'all' ? 'All seasons' : undefined}
                    universe={universe}
                    regions={regions}
                    model={loadedData.model}
                    players={activePlayers}
                    currentLineups={activePlayerScope.currentLineups}
                    playerLoadState={playerLoadState}
                    playerScopeLabel={activePlayerScope.label}
                    search={teamSearch}
                    onSearchChange={setTeamSearch}
                    pickedTeams={activeTeamPicks}
                    historyState={teamHistoryState}
                    requestedTournamentFilter={tournamentFilter}
                    tournamentMovementIndexState={tournamentMovementIndexState}
                    tournamentMovementState={tournamentMovementState}
                    onRetryTournamentMovements={retryTournamentMovements}
                    regionsHref={scopedHref('regions', effectiveScope)}
                    addressQuery={boardQuery}
                    requestedScope={scope}
                    effectiveScope={effectiveScope}
                    dataSummary={{
                      source: loadedData.source,
                      sources: loadedData.sources,
                      scopeLabel: scopeLabel(effectiveScope),
                      matchCount,
                      coverageStart: loadedData.coverage?.coverageStart,
                      coverageEnd: loadedData.coverage?.coverageEnd,
                      latestMatchDate: loadedData.coverage?.latestMatchDate,
                      movementBaseline: movementBaseline.label,
                      rollingWindow: snapshot?.rollingWindow,
                      seeded,
                      sourceBreakdown: snapshot?.sourceBreakdown ?? [],
                      rosterCoverage: loadedData.dataQuality?.rosterCoverage,
                    }}
                    onToggle={toggleTeam}
                    onRequestPlayers={requestPlayers}
                    onRequestTeamHistory={requestTeamHistory}
                    onTournamentFilterChange={setTournamentFilter}
                    onPrefetchTournament={prefetchTournament}
                  />
                </>
              ) : null}
              {mode === 'matches' ? (
                <MatchesView addressQuery={matchesQuery} archiveYear={selectedMatchYear} onYearChange={selectMatchYearFromControl} search={matchSearch} onSearchChange={setMatchSearch}
                  periodLabel={`${!activeSeason || activeSeason === 'All' ? 'all seasons' : activeSeason}${checkpoint ? `, ${checkpointName(checkpoint)} period` : ''}`}
                  state={matchHistoryState} onRequestPages={requestMatchHistoryPages} />
              ) : null}
            </Suspense>
          </RouteErrorBoundary>
        )}
    </RouteFrame>
  )
}

function visiblePreloadScopes(
  seasonTabs: string[],
  activeSeason: string | undefined,
  checkpoints: SnapshotCheckpointOption[],
  effectiveScope: string,
) {
  const targets = [
    ...(activeSeason && activeSeason !== 'All'
      ? [`season:${activeSeason}`, ...checkpoints.map((checkpoint) => checkpointScope(activeSeason, checkpoint.id))]
      : []),
    ...seasonTabs.map(scopeForSeasonTab),
  ]
  return [...new Set(targets.filter((target) => target !== effectiveScope))].slice(0, 3)
}

function scopeForSeasonTab(season: string) {
  return season === 'All' ? 'all' : `season:${season}`
}

function movementBaselineFor(activeCheckpoint: string | undefined, checkpoints: SnapshotCheckpointOption[]): MovementBaseline {
  const checkpoint = checkpoints.find((entry) => entry.id === activeCheckpoint)
  if (!checkpoint) return { label: 'the previous rating update in this scope' }
  if (checkpoint.previousEndDate) {
    return { label: `the previous checkpoint ending ${formatDate(checkpoint.previousEndDate)}` }
  }
  return { label: `the pre-${checkpointName(checkpoint)} baseline before ${formatDate(checkpoint.startDate)}` }
}

function reconcilePicks<T>(current: T[], available: readonly T[], keyFor: (item: T) => string) {
  if (current.length === 0) return current
  const availableByKey = new Map(available.map((item) => [keyFor(item), item]))
  const next = current
    .map((item) => availableByKey.get(keyFor(item)))
    .filter((item): item is T => Boolean(item))
  if (next.length === current.length && next.every((item, index) => item === current[index])) return current
  return next
}

function toggleLimitedPick<T>(current: T[], item: T, keyFor: (item: T) => string) {
  const key = keyFor(item)
  if (current.some((entry) => keyFor(entry) === key)) {
    return current.filter((entry) => keyFor(entry) !== key)
  }
  return current.length >= COMPARE_LIMIT ? [...current.slice(1), item] : [...current, item]
}
