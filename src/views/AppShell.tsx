import { AlertTriangle, ChartSpline, Globe, Headphones, PanelLeftClose, PanelLeftOpen, Radar, RefreshCw, ScanSearch, Search, Trophy, X } from 'lucide-react'
import { type ReactNode, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { MatchTabs } from './matches/MatchTabs'
import { plainError } from '../shared/errors'
import { currentAddress, currentQuery, routeHref, routes, scopedHref, subscribeToAddress, writeAddress } from '../browser/navigation'
import type { PublicSnapshotState } from '../browser/rankings/usePublicArtifacts'
import { compatibleMatchEvents } from '../domains/rankings/read'
import type { PublicMatchHistorySeriesRef } from '../domains/rankings/types'
import type { Role } from '../domains/champions/types'
import { DataState } from '../components/ui'
import { Button, buttonVariants } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { LoadingState, type PageLayout } from '../components/ui/loading'
import { preloadView } from './rankings/routeLoading'
import { ChampionSearch } from './ChampionSearch'
import { MODE_TITLES, MODES, PAGE_LAYOUTS, SOLOQ_PAGES, sectionOf, type Mode } from './shellConfig'
import { LG_UP_QUERY } from '../shared/breakpoints'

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
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <AppNavigation mode={mode} scope={scope} />
      <main id="main-content" className="app-main flex min-w-0 flex-col" tabIndex={-1}>
        {/* The same title line as the loaded page, so it does not shift when data arrives. */}
        {mode !== 'scaling' && <ModeHeader mode={mode}>
          {mode === 'matches' ? <MatchTabs scope={scope} /> : mode === 'players' || mode === 'scouting' ? <PlayerViews mode={mode} scope={scope} /> : null}
        </ModeHeader>}
        {error ? (
          <section className="px-[var(--page-x)] pt-[var(--page-top)]">
            <Card role="alert">
              <DataState
                icon={<AlertTriangle size={26} aria-hidden="true" />}
                title={`${MODE_TITLES[mode].title} could not be loaded`}
                action={
                  <Button type="button" variant="default" onClick={() => window.location.reload()}>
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
      </main>
    </div>
  )
}

/** Matches the `lg` breakpoint (64rem), which follows the browser font size. */

export function LegalFooter() {
  return (
    <footer className="px-[var(--page-x)] pt-4 text-xs text-muted">
      <a className="inline-flex min-h-6 items-center hover:text-text hover:underline" href="/legal">Legal notice</a>
    </footer>
  )
}

const PLAYER_VIEWS = [['players', 'Players'], ['profiles', 'Style profiles'], ['scouting', 'Scouting']] as const

/**
 * Phones have no rail and their tab bar holds five pages, so the three player
 * pages switch here, under their title. Wider screens use the rail.
 */
export function PlayerViews({ mode, scope }: { mode: Mode; scope: string }) {
  return <nav aria-label="Player views" className="view-switch sm:hidden">
    {PLAYER_VIEWS.map(([id, label]) => <a key={id} className={buttonVariants({ variant: 'tab', size: 'tab' })} href={scopedHref(id, scope)}
      aria-current={mode === id ? 'page' : undefined} onPointerEnter={() => preloadView(id)} onFocus={() => preloadView(id)}>{label}</a>)}
  </nav>
}

/** The page title. `children` are page-level view switches that sit on the title line. */
export function ModeHeader({ mode, children }: { mode: Mode; children?: ReactNode }) {
  return (
    <div className="app-mode-header">
      <h1>{MODE_TITLES[mode].title}</h1>
      {children}
    </div>
  )
}

export function AppNavigation({
  mode,
  scope,
  search,
  onSearch,
  searchRef,
  onIntent,
  championRole,
  leagueCounts,
}: {
  mode: Mode | 'login'
  scope: string
  search?: string
  onSearch?: (value: string) => void
  searchRef?: RefObject<HTMLInputElement | null>
  onIntent?: (mode: Mode) => void
  championRole?: Role
  leagueCounts?: ReadonlyMap<string, number>
}) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem('sidebar') === 'compact' } catch { return false }
  })
  function toggleRail() {
    setCollapsed(!collapsed)
    try { window.localStorage.setItem('sidebar', collapsed ? 'expanded' : 'compact') } catch { /* Storage is optional. */ }
  }
  const ownRef = useRef<HTMLInputElement | null>(null)
  const inputRef = leagueCounts ? ownRef : searchRef ?? ownRef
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
      if (!onSearch || window.matchMedia(LG_UP_QUERY).matches || event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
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
  }

  const intent = onIntent ?? preloadView
  const proPages = [...MODES,
    { id: 'profiles' as const, label: 'Style profiles', icon: Radar },
    { id: 'scouting' as const, label: 'Scouting', icon: ScanSearch },
  ]
  const pages = section === 'esports' ? proPages.map(entry => ({ ...entry, href: scopedHref(entry.id, scope) }))
    : section === 'soloq' ? [
      ...SOLOQ_PAGES.filter(entry => entry.id === 'champions').map(entry => ({ ...entry, href: routes.champions })),
      ...SOLOQ_PAGES.filter(entry => entry.id === 'draft').map(entry => ({ ...entry, href: routes.draft })),
      ...SOLOQ_PAGES.filter(entry => entry.id === 'review').map(entry => ({ ...entry, href: routes.review })),
      { id: 'scaling' as const, label: 'Scaling', icon: ChartSpline, href: routes.scaling },
      ...SOLOQ_PAGES.filter(entry => entry.id === 'profile').map(entry => ({ ...entry, href: routes.profile })),
    ] : []
  const pageLinks = pages.map(entry => {
    const Icon = entry.icon
    return (
      <a
        key={entry.id}
        href={entry.href}
        className="app-view-link"
        aria-label={entry.label}
        title={entry.label}
        aria-current={mode === entry.id ? 'page' : undefined}
        onPointerEnter={() => intent(entry.id)}
        onFocus={() => intent(entry.id)}
        onTouchStart={() => intent(entry.id)}
      >
        <Icon size={18} aria-hidden="true" />
        <span className="app-view-label">{entry.label}</span>
      </a>
    )
  })
  const pagesLabel = section === 'soloq' ? 'Coach' : 'Primary'

  const searchControl = onSearch ? (
    <TeamSearch searchRef={inputRef} search={search} onSearch={onSearch} onClose={closeSearch} />
  ) : <Button variant="ghost" className="app-search-button" onClick={openSearch}><Search aria-hidden="true" /><span>{searchRef && mode === 'profiles' ? 'Search styles' : searchRef && (mode === 'players' || mode === 'scouting') ? 'Find a player or team' : 'Find a team'}</span></Button>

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
          <div className={leagueCounts ? 'bug-find board-mobile-search' : 'bug-find'}>
            <span className="bug-find-wide">{!searchOpen && !leagueCounts ? searchControl : null}</span>
            <Button variant="ghost" size="icon" className="bug-find-narrow" aria-label="Search" onClick={openSearch}><Search aria-hidden="true" /></Button>
          </div>
        ) : null}
        {pages.length > 0 && <>
          <div className="rail-links">
            <nav className="rail-pages" aria-label={pagesLabel}>{pageLinks}</nav>
            {leagueCounts && <LeagueFilter mode="rankings" counts={leagueCounts} leagues={[...leagueCounts.keys()]} />}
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

export function TeamSearch({ searchRef, search, onSearch, onClose }: {
  searchRef?: RefObject<HTMLInputElement | null>
  search?: string
  onSearch: (value: string) => void
  onClose: () => void
}) {
  return (
    <label className="app-search">
      <span className="sr-only">Find a team</span>
      <Search size={15} aria-hidden="true" />
      <Input ref={searchRef} type="search" value={search ?? ''} placeholder="Find a team" aria-keyshortcuts="/"
        onChange={(event) => onSearch(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') onClose() }} />
    </label>
  )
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
}: {
  mode: 'rankings' | 'players' | 'matches'
  leagues?: readonly string[]
  counts?: ReadonlyMap<string, number>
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
              aria-label={league === 'All' ? 'All leagues' : league} title={`${label} · ${count} teams`}>
              {LEAGUES.includes(league)
                ? <img src={`/league-icons/${league.toLowerCase()}.png`} width="19" height="19" alt="" />
                : <Globe size={19} aria-hidden="true" />}
              <span>{label}</span><small>{count}</small>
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
        <DataState icon={<AlertTriangle size={26} aria-hidden="true" />} title={`Snapshot unavailable for ${scope}`}>
          {plainError(state.message)}
        </DataState>
      </Card>
    </section>
  )
}

export function ErrorScreen({ message }: { message: string }) {
  return (
    <main className="grid min-h-screen place-items-center p-6">
      <Card className="w-[min(460px,92vw)]">
        <DataState
          icon={<AlertTriangle size={26} aria-hidden="true" />}
          title="Snapshot unavailable"
          action={
            <Button type="button" variant="default" onClick={() => window.location.reload()}>
              <RefreshCw size={15} aria-hidden="true" />
              Retry
            </Button>
          }
        >
          {message}
        </DataState>
      </Card>
    </main>
  )
}
