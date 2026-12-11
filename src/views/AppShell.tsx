import { AlertTriangle, RefreshCw, Search, X } from 'lucide-react'
import { type MouseEvent, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { hashForModeAndScope } from '../browser/navigation'
import type { PublicSnapshotState } from '../browser/rankings/usePublicArtifacts'
import {
  scopeLabel
} from '../browser/rankings/usePublicArtifacts'
import { compatibleMatchEvents } from '../domains/rankings/read'
import type { PublicMatchHistorySeriesRef } from '../domains/rankings/types'
import type { Role } from '../domains/champions/types'
import { DataState } from '../components/ui'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { LoadingState, type PageLayout } from '../components/ui/loading'
import { preloadView } from './rankings/routeLoading'
import { ChampionSearch } from './ChampionSearch'
import { MODE_TITLES, MODES, PAGE_LAYOUTS, SOLOQ_PAGES, sectionOf, type Mode } from './shellConfig'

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
  onGoHome,
  error,
}: {
  mode: Mode
  scope: string
  onGoHome?: (event: MouseEvent<HTMLAnchorElement>) => void
  error?: string
}) {
  return (
    <div className="flex min-h-full flex-col">
      <SkipLink />
      <AppNavigation mode={mode} scope={scope} onGoHome={onGoHome} />
      <main id="main-content" className="app-main flex min-w-0 flex-col" tabIndex={-1}>
        {sectionOf(mode) === 'esports' && mode !== 'tournaments' && mode !== 'profiles' && mode !== 'scouting' ? <div className="scope">
          <span className="scope-note">Requested scope: <b className="ml-2 text-text">{scopeLabel(scope)}</b></span>
        </div> : null}
        <ModeHeader mode={mode} />
        {error ? (
          <section className="px-[var(--page-x)] pt-6">
            <Card role="alert">
              <DataState
                icon={<AlertTriangle size={26} aria-hidden="true" />}
                title="Rankings could not be loaded"
                action={
                  <Button type="button" variant="default" onClick={() => window.location.reload()}>
                    <RefreshCw size={15} aria-hidden="true" />
                    Retry
                  </Button>
                }
              >
                {error}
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

/**
 * The page's name and the one line that says what its numbers are, in the same
 * slot for every view so no view can ship without one. It is a single quiet
 * line: the selected champion or team leads the page, not the page title.
 */
export function ModeHeader({ mode }: { mode: Mode }) {
  return (
    <div className="app-mode-header">
      <h1>{MODE_TITLES[mode].title}</h1>
      <p>{MODE_TITLES[mode].intro}</p>
    </div>
  )
}

function RiftMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2l6.5 12h-13z" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * The scorebug: the brand plate, the three sections, the pages of the current
 * section and the search. Phones keep the plate, the sections and the search on
 * top and move the pages to a bottom bar within thumb reach.
 */
export function AppNavigation({
  mode,
  scope,
  onGoHome,
  search,
  onSearch,
  searchRef,
  onIntent,
  championRole,
}: {
  mode: Mode | 'lab'
  scope: string
  onGoHome?: (event: MouseEvent<HTMLAnchorElement>) => void
  search?: string
  onSearch?: (value: string) => void
  searchRef?: RefObject<HTMLInputElement | null>
  onIntent?: (mode: Mode) => void
  championRole?: Role
}) {
  const ownRef = useRef<HTMLInputElement | null>(null)
  const inputRef = searchRef ?? ownRef
  const [searchOpen, setSearchOpen] = useState(() => {
    if (!onSearch || window.innerWidth >= 1024) return false
    return new URLSearchParams(window.location.hash.split('?', 2)[1]).get('find') === 'team'
  })
  const section = sectionOf(mode)
  const home = hashForModeAndScope('rankings', scope)
  const publicHref = usePublicHref(mode)

  useEffect(() => {
    if (searchOpen) inputRef.current?.focus()
  }, [inputRef, searchOpen])

  function openSearch() {
    if (onSearch) setSearchOpen(true)
    else if (searchRef?.current) searchRef.current.focus()
    else window.location.assign(`/${home}&find=team`)
  }

  useEffect(() => {
    if (onSearch && new URLSearchParams(window.location.hash.split('?', 2)[1]).get('find') === 'team') {
      inputRef.current?.focus()
    }
  }, [inputRef, onSearch])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!onSearch || window.innerWidth >= 1024 || event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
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
  const pages = section === 'esports' ? MODES.map((entry) => ({ ...entry, href: hashForModeAndScope(entry.id, scope) }))
    // SoloQ pages load from their own paths, which the server keeps behind the access password.
    : section === 'soloq' ? SOLOQ_PAGES.filter((entry) => !entry.devOnly || import.meta.env.DEV).map((entry) => ({ ...entry, href: `/${entry.id}` }))
      : []
  // Profiles and scouting reports are reached from Players and belong to it.
  const currentPage = mode === 'profiles' || mode === 'scouting' ? 'players' : mode
  const pageLinks = pages.map((entry) => {
    const Icon = entry.icon
    return (
      <a
        key={entry.id}
        href={entry.href.startsWith('#') ? publicHref(entry.href) : entry.href}
        className="app-view-link"
        aria-current={currentPage === entry.id ? 'page' : undefined}
        onPointerEnter={() => intent(entry.id)}
        onFocus={() => intent(entry.id)}
        onTouchStart={() => intent(entry.id)}
      >
        <Icon size={18} aria-hidden="true" />
        <span className="app-view-label">{entry.label}</span>
      </a>
    )
  })
  const pagesLabel = section === 'soloq' ? 'SoloQ' : 'Primary'

  const searchControl = onSearch ? (
    <label className="app-search">
      <span className="sr-only">Find a team</span>
      <Search size={15} aria-hidden="true" />
      <Input ref={inputRef} type="search" value={search ?? ''} placeholder="Find a team" aria-keyshortcuts="/"
        onChange={(event) => onSearch(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') closeSearch() }} />
    </label>
  ) : <Button variant="ghost" className="app-search-button" onClick={openSearch}><Search aria-hidden="true" /><span>{mode === 'players' ? 'Find a player or team' : 'Find a team'}</span></Button>

  return (
    <>
      <header className="bug">
        <a className="bug-mark" href={publicHref(home)} onClick={onGoHome}><RiftMark /><span>Rift Delta</span></a>
        <nav className="bug-sections" aria-label="Sections">
          <a href={publicHref(home)} aria-current={section === 'esports' ? 'true' : undefined} onClick={section === 'esports' ? onGoHome : undefined}>Esports</a>
          <a href="/champions" aria-current={section === 'soloq' ? 'true' : undefined} onPointerEnter={() => intent('champions')} onFocus={() => intent('champions')}>SoloQ</a>
          <a href="/lab" aria-current={section === 'lab' ? 'true' : undefined}>Lab</a>
        </nav>
        {pages.length > 0 ? <nav className="bug-pages" aria-label={pagesLabel}>{pageLinks}</nav> : null}
        {section === 'soloq' && mode !== 'lab' ? <ChampionSearch key={mode} mode={mode} role={championRole} /> : section === 'esports' ? (
          <div className="bug-find">
            <span className="bug-find-wide">{!searchOpen ? searchControl : null}</span>
            <Button variant="ghost" size="icon" className="bug-find-narrow" aria-label="Search" onClick={openSearch}><Search aria-hidden="true" /></Button>
          </div>
        ) : null}
      </header>
      {searchOpen && onSearch ? <div className="app-search-overlay">{searchControl}<Button variant="ghost" size="icon" aria-label="Close search" onClick={closeSearch}><X aria-hidden="true" /></Button></div> : null}
      {pages.length > 0 ? <nav className="app-tabbar" aria-label={pagesLabel}>{pageLinks}</nav> : null}
    </>
  )
}

function usePublicHref(mode: Mode | 'lab') {
  return (hash: string) => (mode === 'lab' || (typeof window !== 'undefined' && window.location.pathname !== '/')) ? `/${hash}` : hash
}

/**
 * League plates for the scope strip. On Rankings, Players and Matches a plate
 * filters the page in place and keeps the rest of the address.
 */
export function LeagueFilter({
  mode,
  leagues = LEAGUES,
  leagueEvents,
}: {
  mode: 'rankings' | 'players' | 'matches'
  leagues?: readonly string[]
  leagueEvents?: readonly Pick<PublicMatchHistorySeriesRef, 'league' | 'event'>[]
}) {
  const hash = useSyncExternalStore(subscribeToAddress, () => window.location.hash, () => '')
  const query = new URLSearchParams(hash.split('?', 2)[1] ?? '')
  const filterKey = mode === 'matches' ? 'league' : 'region'
  const activeLeague = query.get(filterKey) ?? 'All'
  const publicHref = usePublicHref(mode)

  function leagueHref(league: string) {
    const next = new URLSearchParams(query)
    for (const key of ['page', 'teamDetail', 'compare', 'profile']) next.delete(key)
    const event = next.get('event')
    if (mode === 'matches' && event && leagueEvents && !compatibleMatchEvents(leagueEvents, league).includes(event)) next.delete('event')
    if (league === 'All') next.delete(filterKey)
    else next.set(filterKey, league)
    return publicHref(`#${mode}?${next.toString()}`)
  }

  const availableLeagues = leagueEvents?.map((entry) => entry.league) ?? leagues
  const otherLeagues = [...new Set(availableLeagues)].filter((league) => league !== 'All' && !LEAGUES.includes(league)).sort()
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

function subscribeToAddress(onChange: () => void) {
  window.addEventListener('hashchange', onChange)
  window.addEventListener('navigationchange', onChange)
  return () => {
    window.removeEventListener('hashchange', onChange)
    window.removeEventListener('navigationchange', onChange)
  }
}

export function ScopedSnapshotState({ state, scope, layout }: { state: Exclude<PublicSnapshotState, { status: 'ready' }>; scope: string; layout: PageLayout }) {
  if (state.status === 'loading') {
    return <LoadingState presentation="page" layout={layout} label={`Loading ${scope}`} />
  }
  return (
    <section className="flex min-w-0 flex-col px-[var(--page-x)] pt-6">
      <Card>
        <DataState icon={<AlertTriangle size={26} aria-hidden="true" />} title={`Snapshot unavailable for ${scope}`}>
          {state.message}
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
