import { AlertTriangle, ChartSpline, Globe, Headphones, PanelLeftClose, PanelLeftOpen, RefreshCw, Search, Trophy, X } from 'lucide-react'
import { type ReactNode, type RefObject, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { MatchTabs } from './matches/MatchTabs'
import { plainError } from '../shared/errors'
import { currentAddress, currentQuery, routeHref, routes, scopedHref, subscribeToAddress, subscribeToVisits, writeAddress } from '../browser/navigation'
import type { PublicSnapshotState } from '../browser/rankings/usePublicArtifacts'
import { compatibleMatchEvents } from '../domains/rankings/read'
import type { PublicMatchHistorySeriesRef } from '../domains/rankings/types'
import type { Role } from '../domains/champions/types'
import { DataState } from '../components/ui/data-state'
import { RetryButton } from '../components/ui/load-failure'
import { Segmented } from '../components/ui/segmented'
import { RouteErrorBoundary } from '../components/RouteErrorBoundary'
import { PROJECT_FEEDBACK_URL, PROJECT_REPOSITORY_URL } from '../data/legal'
import { cn } from '../shared/utils'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { LoadingState, type PageLayout } from '../components/ui/loading'
import { preloadView } from './rankings/routeLoading'
import { ChampionSearch } from './ChampionSearch'
import { MODE_TITLES, MODES, PAGE_LAYOUTS, SOLOQ_PAGES, sectionOf, type Mode } from './shellConfig'
import { LG_UP_QUERY } from '../shared/breakpoints'
import { useScalingKnownEmpty } from '../browser/game-state/availability'
import { useEscape } from '../browser/useEscape'
import { sheetIsOpen } from '../browser/openSheet'

export function SkipLink({ onActivate }: { onActivate?: () => void }) {
  return (
    <a
      className="skip-link"
      href="#main-content"
      onClick={(event) => {
        event.preventDefault()
        if (onActivate) return onActivate()
        document.getElementById('main-content')?.focus()
        document.getElementById('main-content')?.scrollIntoView({ block: 'start' })
      }}
    >
      Skip to content
    </a>
  )
}

export function ManifestRouteShell({
  mode,
  scope,
  error,
}: {
  mode: Mode
  scope: string
  error?: string
}) {
  return (
    <RouteFrame mode={mode} scope={scope} nav={{ leaguesPending: mode === 'rankings' && !error }} mainClassName="flex min-w-0 flex-col" header={
      // The same title line as the loaded page, so it does not shift when data arrives.
      mode !== 'scaling' && <ModeHeader mode={mode}>
        {mode === 'matches' ? <MatchTabs scope={scope} /> : mode === 'players' || mode === 'scouting' ? <PlayerViews mode={mode} scope={scope} /> : null}
      </ModeHeader>
    }>
      {error ? (
        <section className="px-[var(--page-x)] pt-[var(--page-top)]">
          <Card role="alert">
            <DataState
              titleAs="h2"
              icon={<AlertTriangle size={26} aria-hidden="true" />}
              title={`${MODE_TITLES[mode].title} could not be loaded`}
              action={
                <Button type="button" variant="outline" onClick={() => window.location.reload()}>
                  <RefreshCw size={15} aria-hidden="true" />
                  Retry
                </Button>
              }
            >
              {plainError(error)}
            </DataState>
          </Card>
        </section>
      ) : (
        <LoadingState presentation="page" layout={PAGE_LAYOUTS[mode]} label={`Loading ${MODE_TITLES[mode].title}`} />
      )}
    </RouteFrame>
  )
}

type NavigationProps = Omit<Parameters<typeof AppNavigation>[0], 'mode' | 'scope'>

/**
 * The frame every app route sits in: skip link, rail and tab bar, one <main>,
 * and the shared footer at its end. `header` (the page title and view tabs)
 * sits outside the route error boundary and `children` inside it, so a failing
 * view keeps its title, navigation and footer; `boundaryKey` resets the
 * boundary when the view changes, and `boundary={false}` is for a route that
 * places its own. `navigation` replaces the rail, for a page that wraps it in
 * a provider; `after` renders beside <main>, for drawers.
 */
export function RouteFrame({
  mode,
  scope,
  nav,
  navigation,
  mainRef,
  mainClassName = 'min-w-0 pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]',
  className,
  header,
  boundary = true,
  boundaryKey,
  after,
  children,
}: {
  mode: Mode
  scope: string
  nav?: NavigationProps
  navigation?: ReactNode
  mainRef?: RefObject<HTMLElement | null>
  mainClassName?: string
  className?: string
  header?: ReactNode
  boundary?: boolean
  boundaryKey?: string
  after?: ReactNode
  children: ReactNode
}) {
  useEffect(() => subscribeToVisits(() => void import('../browser/routeFocus').then((module) => module.keepRouteFocus(mode))), [mode])
  return (
    <div className={cn('flex min-h-full flex-col', className)}>
      <SkipLink onActivate={mainRef ? () => { mainRef.current?.focus(); mainRef.current?.scrollIntoView({ block: 'start' }) } : undefined} />
      {navigation ?? <AppNavigation mode={mode} scope={scope} {...nav} />}
      <main id="main-content" tabIndex={-1} ref={mainRef} className={cn('app-main', mainClassName)}>
        {header}
        {boundary ? <RouteErrorBoundary key={boundaryKey}>{children}</RouteErrorBoundary> : children}
        <LegalFooter />
      </main>
      {after}
    </div>
  )
}

/** Matches the `lg` breakpoint (64rem), which follows the browser font size. */

/** One footer for every app page, at the end of <main>. */
export function LegalFooter() {
  return (
    <footer aria-label="Project disclaimer" className="app-footer">
      <a href={PROJECT_REPOSITORY_URL}>Source code</a>
      <a href={PROJECT_FEEDBACK_URL}>Report feedback</a>
      <a href="/legal">Legal notice</a>
      <a href="/privacy">Privacy</a>
      <a href="/licenses">Licenses</a>
      <span className="app-footer-note">Riot Games does not endorse or sponsor Rift Delta.</span>
    </footer>
  )
}

const PLAYER_VIEWS = [['players', 'Players'], ['profiles', 'Style profiles'], ['scouting', 'Scouting']] as const

/**
 * The three player pages switch here, under their title, on every screen. The
 * rail and the phone tab bar both hold one Players item for all three.
 */
export function PlayerViews({ mode, scope }: { mode: Mode; scope: string }) {
  return <Segmented kind="view" ariaLabel="Player views" fill="phone" value={mode}
    options={PLAYER_VIEWS.map(([id, label]) => ({ value: id, label, href: scopedHref(id, scope) }))} onIntent={preloadView} />
}

/**
 * The page title. `title` overrides the mode's name, `description` is one line
 * under it, `back` sits before it, and `children` are page-level switches or
 * actions on the trailing end of the title line.
 */
export function ModeHeader({ mode, title, description, back, headingRef, className, children }: {
  mode?: Mode
  title?: ReactNode
  description?: ReactNode
  back?: ReactNode
  /** Focus target after an in-page view change; makes the title focusable. */
  headingRef?: RefObject<HTMLHeadingElement | null>
  className?: string
  children?: ReactNode
}) {
  const heading = <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="page-title">{title ?? (mode ? MODE_TITLES[mode].title : null)}</h1>
  return (
    <div className={cn('app-mode-header', className)}>
      {back}
      {description ? <div className="app-mode-title">{heading}<p>{description}</p></div> : heading}
      {children}
    </div>
  )
}

export function AppNavigation({
  mode,
  scope,
  search,
  onSearch,
  searchLabel = 'Find a team',
  searchRef,
  onIntent,
  championRole,
  leagueCounts,
  leaguesPending,
}: {
  mode: Mode | 'login'
  scope: string
  /**
   * The page's one search. With `onSearch` the rail (wide screens) and the
   * app-bar overlay (narrow screens) hold the real input, and no page repeats
   * it in-page. Without it, the rail button opens the Rankings team search.
   */
  search?: string
  onSearch?: (value: string) => void
  searchLabel?: string
  searchRef?: RefObject<HTMLInputElement | null>
  onIntent?: (mode: Mode) => void
  championRole?: Role
  leagueCounts?: ReadonlyMap<string, number>
  /** Rankings while its data loads: the league list in place, without counts. */
  leaguesPending?: boolean
}) {
  const knownEmpty = useScalingKnownEmpty()
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem('sidebar') === 'compact' } catch { return false }
  })
  function toggleRail() {
    setCollapsed(!collapsed)
    try { window.localStorage.setItem('sidebar', collapsed ? 'expanded' : 'compact') } catch { /* Storage is optional. */ }
  }
  const ownRef = useRef<HTMLInputElement | null>(null)
  const inputRef = searchRef ?? ownRef
  const searchButtonRef = useRef<HTMLButtonElement>(null)
  const [searchOpen, setSearchOpen] = useState(() => {
    if (!onSearch || window.matchMedia(LG_UP_QUERY).matches) return false
    return currentQuery().get('find') === 'team'
  })
  const section = sectionOf(mode)
  const home = scopedHref('rankings', scope)

  // Each page names itself in the browser tab and history.
  useEffect(() => {
    document.title = mode === 'login' ? 'Sign in · Rift Delta' : `${MODE_TITLES[mode].title} · Rift Delta`
  }, [mode])

  useEffect(() => {
    if (searchOpen) inputRef.current?.focus()
  }, [inputRef, searchOpen])

  function openSearch() {
    if (onSearch) setSearchOpen(true)
    else if (searchRef?.current) searchRef.current.focus()
    else writeAddress(home + '&find=team', 'navigate')
  }

  useEffect(() => {
    if (onSearch && currentQuery().get('find') === 'team') {
      const target = searchOpen ? inputRef : searchRef ?? inputRef
      target.current?.focus()
    }
  }, [inputRef, onSearch, searchOpen, searchRef])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!onSearch || window.matchMedia(LG_UP_QUERY).matches || event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || sheetIsOpen()) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return
      event.preventDefault()
      setSearchOpen(true)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onSearch])

  function closeSearch() {
    if (search) onSearch?.('')
    setSearchOpen(false)
    if (searchOpen) searchButtonRef.current?.focus()
  }

  const intent = onIntent ?? preloadView
  // Style profiles and Scouting are views of Players: they switch with the
  // Players / Style profiles / Scouting tabs under the title on every screen,
  // and the rail marks Players for all three, as the phone tab bar does.
  const proPages = MODES
  const pages = section === 'esports' ? proPages.map(entry => ({ ...entry, href: scopedHref(entry.id, scope) }))
    : section === 'soloq' ? [
      ...SOLOQ_PAGES.filter(entry => entry.id === 'champions').map(entry => ({ ...entry, href: routes.champions })),
      ...SOLOQ_PAGES.filter(entry => entry.id === 'draft').map(entry => ({ ...entry, href: routes.draft })),
      ...SOLOQ_PAGES.filter(entry => entry.id === 'review').map(entry => ({ ...entry, href: routes.review })),
      { id: 'scaling' as const, label: 'Scaling', icon: ChartSpline, href: routes.scaling },
      ...SOLOQ_PAGES.filter(entry => entry.id === 'profile').map(entry => ({ ...entry, href: routes.profile })),
    ] : []
  const noScalingData = section === 'soloq' && knownEmpty
  const pageLinks = pages.map(entry => {
    const Icon = entry.icon
    // Model accuracy is reached from Scaling and has no item of its own, so Scaling stays marked.
    // Style profiles and Scouting are views of Players in the same way.
    const current = mode === entry.id ? 'page'
      : (entry.id === 'scaling' && mode === 'methodology') || (entry.id === 'players' && (mode === 'profiles' || mode === 'scouting')) ? 'true' : undefined
    const empty = entry.id === 'scaling' && noScalingData
    return (
      <a
        key={entry.id}
        href={entry.href}
        className="app-view-link"
        aria-label={empty ? `${entry.label}, no data yet` : entry.label}
        title={empty ? `${entry.label} · No data published yet` : entry.label}
        aria-current={current}
        onPointerEnter={() => intent(entry.id)}
        onFocus={() => intent(entry.id)}
        onTouchStart={() => intent(entry.id)}
      >
        <Icon size={18} aria-hidden="true" />
        <span className="app-view-label">{entry.label}</span>
        {empty && <small className="app-view-hint" aria-hidden="true">No data</small>}
      </a>
    )
  })
  const pagesLabel = section === 'soloq' ? 'Coach' : 'Primary'

  const searchControl = onSearch ? (
    <TeamSearch searchRef={inputRef} search={search} label={searchLabel} onSearch={onSearch} onClose={closeSearch} />
  ) : <Button variant="ghost" className="app-search-button" onClick={openSearch}><Search aria-hidden="true" /><span>{searchRef && mode === 'profiles' ? 'Search styles' : 'Find a team'}</span></Button>

  return (
    <>
      <header className={section === 'login' ? 'login-header' : 'site-rail'} data-section={section} data-collapsed={collapsed}>
        <nav className="rail-profiles" aria-label="Sections">
          {import.meta.env.DEV && currentQuery().has('sheet') && <i className="hidden workspace-thumb" aria-hidden="true" />}
          <a href={home} aria-label="Pro" title="Pro" aria-current={section === 'esports' ? 'true' : undefined}>
            <Trophy aria-hidden="true" /><span>Pro</span>
          </a>
          <a href={routes.champions} aria-label="Coach" title="Coach" aria-current={section === 'soloq' ? 'true' : undefined} onPointerEnter={() => intent('champions')} onFocus={() => intent('champions')}>
            <Headphones aria-hidden="true" /><span>Coach</span>
          </a>
        </nav>
        {section === 'soloq' && mode !== 'login' ? <ChampionSearch key={mode} mode={mode} role={championRole} /> : section === 'esports' ? (
          <div className="bug-find">
            <span className="bug-find-wide">{!searchOpen ? searchControl : null}</span>
            <Button ref={searchButtonRef} variant="ghost" size="icon" className="bug-find-narrow" aria-label="Search" onClick={openSearch}><Search aria-hidden="true" /></Button>
          </div>
        ) : null}
        {pages.length > 0 && <>
          <div className="rail-links">
            <nav className="rail-pages" aria-label={pagesLabel}>{pageLinks}</nav>
            {leagueCounts ? <LeagueFilter mode="rankings" counts={leagueCounts} leagues={[...leagueCounts.keys()]} />
              : leaguesPending ? <LeagueFilter mode="rankings" counts={new Map()} pending /> : null}
          </div>
          <button type="button" className="rail-toggle" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!collapsed} onClick={toggleRail}>
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}<span>Collapse sidebar</span>
          </button>
        </>}
      </header>
      {searchOpen && onSearch ? <div className="app-search-overlay">{searchControl}<Button variant="ghost" size="icon" aria-label="Close search" onClick={closeSearch}><X aria-hidden="true" /></Button></div> : null}
      {pages.length > 0 ? <nav className="app-tabbar" aria-label={pagesLabel}>{pageLinks.slice(0, 5)}</nav> : null}
    </>
  )
}

export function TeamSearch({ searchRef, search, label = 'Find a team', onSearch, onClose }: {
  searchRef?: RefObject<HTMLInputElement | null>
  search?: string
  label?: string
  onSearch: (value: string) => void
  onClose: () => void
}) {
  return (
    <label className="app-search">
      <span className="sr-only">{label}</span>
      <Search size={15} aria-hidden="true" />
      <Input ref={searchRef} type="search" value={search ?? ''} placeholder={label} aria-keyshortcuts="/"
        onChange={(event) => onSearch(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') onClose() }} />
    </label>
  )
}

/**
 * The one filter pattern for list pages (Players, Scouting, Matches, Regions)
 * at every width: a single summary line that names the current scope, such as
 * "2026 · Full year · All leagues", and opens the scope controls below it.
 * `note` sits beside it on the same line (the data freshness). The
 * page's own sort, role and search stay on one compact row under it, so the
 * first result sits high on the screen even at large browser text.
 */
export function FilterSummary({ summary, note, children }: { summary: string; note?: ReactNode; children: ReactNode }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  useEscape(open, close, `[aria-controls="${CSS.escape(id)}"]`)
  return <div className="filter-summary">
    <div className="filter-summary-row">
      <button type="button" className="filter-summary-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span className="filter-summary-scope">{summary}</span>
        <span className="filter-summary-action">Filters <span aria-hidden="true">{open ? '−' : '+'}</span></span>
      </button>
      {note}
    </div>
    <div id={id} hidden={!open}>{children}</div>
  </div>
}

/**
 * League plates for the scope strip. On Rankings, Players and Matches a plate
 * filters the page in place and keeps the rest of the address.
 */
export function LeagueFilter({
  mode,
  leagues = LEAGUES,
  leagueEvents,
  counts,
  pending,
}: {
  mode: 'rankings' | 'players' | 'scouting' | 'matches'
  leagues?: readonly string[]
  counts?: ReadonlyMap<string, number>
  /** Counts are not known yet. */
  pending?: boolean
  leagueEvents?: readonly Pick<PublicMatchHistorySeriesRef, 'league' | 'event'>[]
}) {
  const address = useSyncExternalStore(subscribeToAddress, currentAddress, () => '')
  const query = new URLSearchParams(address.split('?', 2)[1] ?? '')
  const filterKey = mode === 'matches' ? 'league' : 'region'
  const activeLeague = query.get(filterKey) ?? 'All'

  function leagueHref(league: string) {
    const next = new URLSearchParams(query)
    for (const key of ['page', 'teamDetail', 'compare', 'profile']) next.delete(key)
    const event = next.get('event')
    if (mode === 'matches' && event && leagueEvents && !compatibleMatchEvents(leagueEvents, league).includes(event)) next.delete('event')
    if (league === 'All') next.delete(filterKey)
    else next.set(filterKey, league)
    return routeHref(mode, next)
  }

  const availableLeagues = leagueEvents?.map((entry) => entry.league) ?? leagues
  const otherLeagues = [...new Set(availableLeagues)].filter((league) => league !== 'All' && !LEAGUES.includes(league)).sort()
  if (counts) {
    return (
      <nav className="rail-leagues" aria-label="League filter">
        <h2>Leagues</h2>
        {['All', ...LEAGUES, ...otherLeagues].map(league => {
          const label = league === 'All' ? 'World' : league
          const count = counts.get(league) ?? 0
          return (
            <a key={league} href={leagueHref(league)} aria-current={activeLeague === league ? 'true' : undefined}
              aria-label={league === 'All' ? 'World, all leagues' : league} title={pending ? label : `${label} · ${count} ${count === 1 ? 'team' : 'teams'}`}>
              {LEAGUES.includes(league)
                ? <img src={`/league-icons/${league.toLowerCase()}.png`} width="19" height="19" alt="" />
                : <Globe size={19} aria-hidden="true" />}
              <span>{label}</span>{!pending && <small>{count}</small>}
            </a>
          )
        })}
      </nav>
    )
  }
  const leagueLink = (league: string) => (
    <a key={league} className="plate" href={leagueHref(league)} aria-current={activeLeague === league ? 'true' : undefined}>
      {league === 'All' ? 'All leagues' : league}
    </a>
  )

  return (
    <nav className="scope-leagues" aria-label="League filter">
      {['All', ...LEAGUES].map(leagueLink)}
      {otherLeagues.length > 0 ? (
        <details className="scope-more" open={otherLeagues.includes(activeLeague) ? true : undefined}>
          <summary className="plate">More leagues</summary>
          <div className="scope-more-list">{otherLeagues.map(leagueLink)}</div>
        </details>
      ) : null}
    </nav>
  )
}

const LEAGUES = ['LCK', 'LPL', 'LEC', 'LCS', 'LCP', 'CBLOL']

export function ScopedSnapshotState({ state, scope, layout }: { state: Exclude<PublicSnapshotState, { status: 'ready' }>; scope: string; layout: PageLayout }) {
  if (state.status === 'loading') {
    return <LoadingState presentation="page" layout={layout} label={`Loading ${scope}`} />
  }
  return (
    <section className="flex min-w-0 flex-col px-[var(--page-x)] pt-[var(--page-top)]">
      <Card>
        <DataState role="alert" titleAs="h2" icon={<AlertTriangle size={26} aria-hidden="true" />} title={`Rankings unavailable for ${scope}`}
          action={state.status === 'error' && state.retry ? <RetryButton onRetry={state.retry} /> : undefined}>
          {plainError(state.message)}
        </DataState>
      </Card>
    </section>
  )
}
