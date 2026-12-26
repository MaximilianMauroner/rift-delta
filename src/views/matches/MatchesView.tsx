import { TooltipProvider } from '../../components/ui/tooltip'
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react'
import { History, Zap } from 'lucide-react'
import type { PublicMatchHistoryEntry, PublicMatchHistorySeriesRef } from '../../domains/rankings/types'
import type { MatchHistoryState } from '../../browser/rankings/usePublicArtifacts'
import { formatNumber } from '../../shared/display'
import { Alert } from '../../components/ui/alert'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { DataState } from '../../components/ui/data-state'
import { Explain, ExplainTerm, ExplainTerms } from '../../components/ui/explain'
import { isStateSpacePower } from '../rankings/powerModel'
import { UPSET_CHANCE } from '../rankings/upset'
import { PageShell } from '../../components/ui/page-shell'
import { Pager } from '../../components/ui/pager'
import { canUseBackgroundPrefetch, scheduleIdleWork } from '../../browser/rankings/prefetch'
import { Panel, PanelFooter } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { LoadingState } from '../../components/ui/loading'
import { currentQuery, queryInt, queryParam, useQuerySync } from '../../browser/navigation'
import { regionForLeague } from '../../domains/rankings/evidence'
import { groupedMatchEvents, matchEventFilterLabels } from '../../domains/rankings/read'
import { SeriesList, type MatchSeries } from './SeriesLedger'
import { useFocusHandoff } from './useFocusHandoff'
import './matches.css'
import { plainError } from '../../shared/errors'

const PAGE_SIZES = [25, 50] as const
type ViewState = {
  scopeKey?: string
  league: string
  event: string
  pageSize: number
  page: number
}

/**
 * The series ledger. Season, period and league come from the page's scope
 * summary, and the team search is the app's search (rail or app bar), so the
 * only filter here is the event. `matchesYear` in an address still narrows the
 * ledger to a calendar year and shows as a chip that clears it. The season
 * and event filters cover most of what it did, but not a calendar year that
 * cuts across a season (January's games without the December cup before it).
 */
export function MatchesView({ addressQuery, state, onRequestPages, search, onSearchChange, archiveYear, onYearChange, periodLabel }: { addressQuery: URLSearchParams; archiveYear?: string; onYearChange?: (year: string) => void; search: string; onSearchChange: (value: string) => void; periodLabel?: string; state: MatchHistoryState; onRequestPages: (pages: number[]) => void }) {
  const [view, setView] = useState<ViewState>(() => readViewState(currentQuery()))
  const [appliedSearch, setAppliedSearch] = useState(search)
  if (search !== appliedSearch) {
    setAppliedSearch(search)
    setView((current) => ({ ...current, page: 1 }))
  }
  const [appliedQuery, setAppliedQuery] = useState(addressQuery)
  if (addressQuery !== appliedQuery) {
    setAppliedQuery(addressQuery)
    setView(readViewState(addressQuery))
  }
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [resultsHeight, setResultsHeight] = useState(0)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const headingId = useId()
  const handOffFocus = useFocusHandoff(() => document.getElementById(headingId)
    ?? (state.status === 'loading' ? null : document.querySelector<HTMLElement>('.md-data-state-actions button')))
  const catalog = state.status === 'ready' ? state.data.catalog : undefined
  const refs = useMemo(() => catalog?.series ?? [], [catalog])
  const eventGroups = useMemo(() => groupedMatchEvents(refs, view.league), [refs, view.league])
  const eventLabels = useMemo(() => matchEventFilterLabels(refs, view.league), [refs, view.league])
  const filtered = useMemo(() => {
    const normalizedSearch = search.trim().toLocaleLowerCase()
    return refs.filter((entry) => matchesFilters(entry, view.league, view.event, normalizedSearch))
  }, [refs, view.league, view.event, search])
  const filteredGameCount = useMemo(
    () => filtered.reduce((total, entry) => total + entry.gameCount, 0),
    [filtered],
  )
  const filteredLeagueCount = useMemo(() => new Set(filtered.map((entry) => entry.league)).size, [filtered])
  const filteredEventCount = useMemo(() => new Set(filtered.map((entry) => entry.event)).size, [filtered])
  // Rated leagues publish every series they play among themselves. Only events that mix leagues can miss some.
  const mixedLeagues = useMemo(() => filtered.some((entry) => regionForLeague(entry.league) === 'International'), [filtered])
  const pageCount = Math.max(1, Math.ceil(filtered.length / view.pageSize))
  const scopeKey = catalog ? `${scopeForFilter(catalog.filter)}:${archiveYear ?? 'All'}` : ''
  const requestedPage = view.scopeKey === undefined || view.scopeKey === scopeKey ? view.page : 1
  const page = catalog ? Math.min(requestedPage, pageCount) : view.page
  // Bind an addressed page only once its catalog is available. Later scope or
  // year changes reset it, and a smaller catalog permanently clamps it.
  // The query guard preserves the address update queued above in this render.
  if (catalog && addressQuery === appliedQuery && (view.scopeKey !== scopeKey || view.page !== page)) setView({ ...view, scopeKey, page })
  const pageStart = (page - 1) * view.pageSize
  const visibleRefs = filtered.slice(pageStart, pageStart + view.pageSize)
  const neededPages = useMemo(() => [...new Set(visibleRefs.map((entry) => entry.page))], [visibleRefs])
  const neededPagesKey = neededPages.join(',')
  const loadedMatches = useMemo(() => state.status === 'ready' ? neededPages.flatMap((pageNumber) => {
    const pageState = state.data.pages[pageNumber]
    return pageState?.status === 'ready' ? pageState.data.matches : []
  }) : [], [neededPages, state])
  const loadedSeries = useMemo(() => new Map(groupMatchSeries(loadedMatches).map((entry) => [entry.id, entry])), [loadedMatches])
  const visible = visibleRefs.map((entry) => loadedSeries.get(entry.id)).filter((entry): entry is MatchSeries => Boolean(entry))
  const pageFailure = state.status === 'ready' ? neededPages.map((pageNumber) => state.data.pages[pageNumber]).find((entry) => entry?.status === 'error' || entry?.status === 'missing') : undefined
  const pageLoading = state.status === 'ready' && neededPages.some((pageNumber) => {
    const pageState = state.data.pages[pageNumber]
    return !pageState || pageState.status === 'idle' || pageState.status === 'loading'
  })
  const nextPagesKey = [...new Set(filtered.slice(pageStart + view.pageSize, pageStart + view.pageSize * 2).map((entry) => entry.page))].join(',')
  const currentPageReady = state.status === 'ready' && !pageLoading && !pageFailure
  // Measured whenever the ledger is shown, a failed page included, so the next load stays in place below the controls.
  const resultsSettled = state.status === 'ready' && (!pageLoading || Boolean(pageFailure))

  useEffect(() => {
    const results = resultsRef.current
    if (!resultsSettled || !results) return
    const observer = new ResizeObserver(() => setResultsHeight(Math.ceil(results.getBoundingClientRect().height)))
    observer.observe(results)
    return () => observer.disconnect()
  }, [resultsSettled])

  useEffect(() => {
    if (neededPagesKey) onRequestPages(neededPagesKey.split(',').map(Number))
  }, [catalog, neededPagesKey, onRequestPages])

  useEffect(() => {
    if (!currentPageReady || !nextPagesKey || !canUseBackgroundPrefetch()) return
    const pages = [...neededPagesKey.split(','), ...nextPagesKey.split(',')].map(Number)
    return scheduleIdleWork(() => onRequestPages([...new Set(pages)]))
  }, [catalog, currentPageReady, neededPagesKey, nextPagesKey, onRequestPages])

  function preparePage(nextPage: number) {
    const offset = (nextPage - 1) * view.pageSize
    const nextPages = filtered.slice(offset, offset + view.pageSize).map((entry) => entry.page)
    onRequestPages([...new Set([...neededPages, ...nextPages])])
  }

  function selectPage(nextPage: number) {
    update({ page: Math.min(Math.max(1, nextPage), pageCount) }, false)
    const heading = document.getElementById(headingId)
    heading?.setAttribute('tabindex', '-1')
    heading?.focus({ preventScroll: true })
    heading?.scrollIntoView({ block: 'start', behavior: 'instant' })
  }

  // Same helper, same param names and same "omit the default" rule as the
  // other two views.
  useQuerySync('matches', catalog ? {
    matchesYear: archiveYear ?? '',
    team: search.trim(),
    league: view.league === 'All' ? '' : view.league,
    event: view.event === 'All' ? '' : view.event,
    page: page > 1 ? String(page) : '',
    size: view.pageSize === PAGE_SIZES[0] ? '' : String(view.pageSize),
  } : {})

  function update(patch: Partial<ViewState>, resetPage = true) {
    setView((current) => ({ ...current, ...patch, scopeKey, ...(resetPage ? { page: 1 } : {}) }))
  }

  function clearFilters(event: MouseEvent<HTMLElement>) {
    handOffFocus(event)
    onSearchChange('')
    if (archiveYear && archiveYear !== 'All') onYearChange?.('All')
    update({ league: 'All', event: 'All' })
  }

  function toggleSeries(id: string) {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  if (state.status === 'idle') {
    return (
      <PageShell>
        <Card><DataState icon={<History size={26} aria-hidden="true" />} title="Match history has not been requested" /></Card>
      </PageShell>
    )
  }
  // Until one full ledger has been measured there is no height to keep, so the ledger waits behind the page loader.
  // A failed page shows at once with the controls and its alert.
  if (state.status === 'loading' || (pageLoading && !resultsHeight && !pageFailure)) return <LoadingState presentation="page" layout="ledger" label="Loading match history" />
  if (state.status === 'missing' || state.status === 'error') {
    return (
      <PageShell>
        <Card>
          <DataState
            icon={<History size={26} aria-hidden="true" />}
            title="Match ledger unavailable"
            action={<Button type="button" variant="outline" onClick={(event) => { handOffFocus(event); onRequestPages([1]) }}>Retry</Button>}
          >
            {plainError(state.message)}
          </DataState>
        </Card>
      </PageShell>
    )
  }
  const readyCatalog = state.data.catalog
  const publication = `Publication: ${readyCatalog.generatedAt} · Model: ${readyCatalog.modelVersion} / ${readyCatalog.modelConfigHash}`
  // P1 Power applies no event multiplier; the weights stored with its rows come from the older replay.
  const stateSpace = isStateSpacePower(readyCatalog.modelVersion)
  const upsetPercent = Math.round(UPSET_CHANCE * 100)

  const yearActive = Boolean(archiveYear && archiveYear !== 'All')
  const filtersActive = Boolean(search.trim()) || view.league !== 'All' || view.event !== 'All' || yearActive
  const first = filtered.length === 0 ? 0 : pageStart + 1
  const last = pageStart + visibleRefs.length

  return (
    <PageShell aria-label="Match history results" className="matches-view">
      <div className="matches-ledger-heading">
        <h2 id={headingId} className="section-title matches-heading">{formatNumber(filtered.length)} series</h2>
        <p className="text-xs text-muted">
          {formatNumber(filteredGameCount)} {filteredGameCount === 1 ? 'game' : 'games'} · {formatNumber(filteredLeagueCount)} {filteredLeagueCount === 1 ? 'league' : 'leagues'} · {formatNumber(filteredEventCount)} {filteredEventCount === 1 ? 'event' : 'events'}
        </p>
        {mixedLeagues ? <p className="text-xs text-muted">Only series where both teams are in a rated league are listed, so an international event can have more.</p> : null}
      </div>
      <div className="matches-filters" data-filtered={view.event !== 'All' || yearActive}>
        <label className="matches-event-filter grid min-w-0 gap-1">
          <span className="text-xs text-muted">{periodLabel ? `Event in ${periodLabel}` : 'Event'}</span>
          <Select data-wrap className="w-full min-w-0 max-w-none" value={view.event} onChange={(event) => update({ event: event.target.value })}>
            <option value="All">All events</option>
            {eventGroups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.events.map((event) => <option key={event} value={event}>{eventLabels.get(event)}</option>)}
              </optgroup>
            ))}
          </Select>
        </label>
        {yearActive && onYearChange ? <Button variant="outline" className="matches-year" onClick={(event) => { handOffFocus(event); onYearChange('All') }} aria-label={`Show every calendar year, not only ${archiveYear}`}>Played in {archiveYear} <span aria-hidden="true">×</span></Button> : null}
        {search.trim() ? <p className="matches-search-note text-xs text-muted">Teams matching “{search.trim()}”</p> : null}
        {filtersActive ? <Button className="matches-clear" variant="ghost" onClick={clearFilters}>Clear filters</Button> : null}
      </div>
      <Explain summary="How to read a series">
        <ExplainTerms>
          <ExplainTerm term="Chance">A forecast, made before the series was played, of each team's chance to win it. A <Zap size={12} aria-label="lightning" className="inline align-[-1px]" /> marks an upset: the winner had less than a {upsetPercent}% chance.</ExplainTerm>
          <ExplainTerm term="Score">Games won in the series. The winner is in bold.</ExplainTerm>
          {stateSpace
            ? <ExplainTerm term="Power">How far each team's Power moved over the series. Every game counts: its result and, where recorded, the gold and XP lead at 15 minutes are compared with the rating model's own forecast for that game, and a less certain rating moves further. So a long series can move Power more than an upset.</ExplainTerm>
            : <>
              <ExplainTerm term="Power">How far each team's Power rating moved because of this result.</ExplainTerm>
              <ExplainTerm term="Event weight">How much the event counts toward Power. 1× is a regional regular season game; Worlds playoffs count more.</ExplainTerm>
            </>}
        </ExplainTerms>
        <p>Open a series for each game's draft and the forecast before it.</p>
      </Explain>

      <Panel className="matches-ledger" aria-labelledby={headingId}>
        <div ref={resultsRef} style={pageLoading && resultsHeight ? { minHeight: resultsHeight } : undefined}>
        {visibleRefs.length === 0 ? (
          filtersActive ? (
            <DataState icon={<History size={26} aria-hidden="true" />} title="No series match these filters" action={<Button type="button" variant="outline" onClick={clearFilters}>Clear filters</Button>} />
          ) : (
            <DataState icon={<History size={26} aria-hidden="true" />} title="No series recorded for this scope" />
          )
        ) : (
          <TooltipProvider>
            {visible.length > 0 ? (
              <SeriesList series={visible} expanded={expanded} onToggle={toggleSeries} publication={publication} eventWeights={!stateSpace} />
            ) : null}
            {pageLoading ? <LoadingState presentation="rows" className="m-4" label="Loading matches" /> : null}
            {pageFailure?.status === 'error' || pageFailure?.status === 'missing' ? (
              <Alert className="m-4 w-auto">
                {plainError(pageFailure.message)}
                <Button type="button" variant="outline" className="mt-2 w-fit" onClick={(event) => { handOffFocus(event); onRequestPages(neededPages) }}>Retry</Button>
              </Alert>
            ) : null}
          </TooltipProvider>
        )}

        </div>
        {filtered.length > 0 ? <PanelFooter className="pr-1 pb-1">
          <Pager
            label="Match history pagination"
            page={page}
            pageCount={pageCount}
            onPage={selectPage}
            onIntent={preparePage}
            pageSize={view.pageSize}
            pageSizes={PAGE_SIZES}
            onPageSize={(size) => update({ pageSize: size })}
            rangeLabel={`${formatNumber(first)}–${formatNumber(last)} of ${formatNumber(filtered.length)}`}
            className="w-full"
          />
        </PanelFooter> : null}
      </Panel>
    </PageShell>
  )
}

function groupMatchSeries(matches: PublicMatchHistoryEntry[]): MatchSeries[] {
  const groups = new Map<string, PublicMatchHistoryEntry[]>()
  for (const match of matches) groups.set(match.seriesId, [...(groups.get(match.seriesId) ?? []), match])
  return [...groups.entries()].map(([id, inputGames]) => {
    const games = inputGames.toSorted((left, right) => left.gameNumber - right.gameNumber || left.id.localeCompare(right.id))
    const summary = games.findLast((game) => game.impact.unit === 'series-applied') ?? games.at(-1)
    if (!summary) throw new Error(`Cannot display empty match series ${id}`)
    return { id, games, summary }
  })
}
function matchesFilters(match: PublicMatchHistorySeriesRef, league: string, event: string, search: string) { return (!search || `${match.teamA.name} ${match.teamA.code} ${match.teamB.name} ${match.teamB.code}`.toLocaleLowerCase().includes(search)) && (league === 'All' || match.league === league) && (event === 'All' || match.event === event) }
function scopeForFilter(filter: { season: string; checkpoint?: string }) { return filter.season === 'All' ? 'all' : `season:${filter.season}${filter.checkpoint ? `:checkpoint:${filter.checkpoint}` : ''}` }
function readViewState(query: URLSearchParams): ViewState {
  const size = queryInt('size', PAGE_SIZES[0], query)
  return {
    league: queryParam('league', query) ?? 'All',
    event: queryParam('event', query) ?? 'All',
    pageSize: PAGE_SIZES.includes(size as typeof PAGE_SIZES[number]) ? size : PAGE_SIZES[0],
    page: queryInt('page', 1, query),
  }
}
