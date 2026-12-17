import { ChartSpline, Headphones, Radar, ScanSearch, Trophy } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { currentAddress, currentQuery, readMode, readScope, routeHref, scopedHref, subscribeToAddress } from '../browser/navigation'
import { LoadingState } from '../components/ui/loading'
import { MODE_TITLES, MODES, PAGE_LAYOUTS, SOLOQ_PAGES, sectionOf, type Mode } from './shellConfig'

/**
 * What the first paint shows while the app code downloads: the same rail, tab
 * bar and page title as `RouteFrame`, with the page's loading skeleton. It is
 * plain links and imports only the shell config, so the startup bundle stays
 * small. The full navigation (search, league list, intent preloading) replaces
 * it when the app mounts.
 */
export function StartupShell() {
  // Follows the address: a rail link clicked while the app downloads moves the marked page too.
  useSyncExternalStore(subscribeToAddress, currentAddress, currentAddress)
  const scope = readScope()
  // A tournament's schedule tab lives under Matches, as TournamentRoute marks it.
  const mode: Mode = readMode() === 'tournaments' && currentQuery().get('view') === 'schedule' ? 'matches' : readMode()
  const section = sectionOf(mode)
  const href = (id: Mode) => scope ? scopedHref(id, scope) : routeHref(id)
  const pages = section === 'esports'
    ? [...MODES, { id: 'profiles' as const, label: 'Style profiles', icon: Radar }, { id: 'scouting' as const, label: 'Scouting', icon: ScanSearch }].map(entry => ({ ...entry, href: href(entry.id) }))
    : [
      ...SOLOQ_PAGES.filter(entry => entry.id !== 'methodology' && entry.id !== 'profile'),
      { id: 'scaling' as const, label: 'Scaling', icon: ChartSpline },
      ...SOLOQ_PAGES.filter(entry => entry.id === 'profile'),
    ].map(entry => ({ ...entry, href: routeHref(entry.id) }))
  const collapsed = (() => {
    try { return window.localStorage.getItem('sidebar') === 'compact' } catch { return false }
  })()
  const links = pages.map(({ id, label, icon: Icon, href: target }) => (
    <a key={id} href={target} className="app-view-link" aria-label={label} title={label}
      aria-current={mode === id ? 'page' : id === 'scaling' && mode === 'methodology' ? 'true' : undefined}>
      <Icon size={18} aria-hidden="true" />
      <span className="app-view-label">{label}</span>
    </a>
  ))
  const label = section === 'soloq' ? 'Coach' : 'Primary'
  const title = MODE_TITLES[mode].title
  return (
    <div className="flex min-h-full flex-col">
      <header className="site-rail" data-section={section} data-collapsed={collapsed}>
        <nav className="rail-profiles" aria-label="Sections">
          <a href={href('rankings')} aria-label="Pro" title="Pro" aria-current={section === 'esports' ? 'true' : undefined}><Trophy aria-hidden="true" /><span>Pro</span></a>
          <a href={routeHref('champions')} aria-label="Coach" title="Coach" aria-current={section === 'soloq' ? 'true' : undefined}><Headphones aria-hidden="true" /><span>Coach</span></a>
        </nav>
        {/* Holds the search field's place, so the links do not move when the real rail mounts. */}
        <div className="bug-find" aria-hidden="true"><span className="startup-find" /></div>
        <div className="rail-links"><nav className="rail-pages" aria-label={label}>{links}</nav></div>
      </header>
      <main id="main-content" tabIndex={-1} className="app-main flex min-w-0 flex-col pb-6 max-sm:pb-[calc(var(--tabbar-h)+24px)]">
        {mode !== 'scaling' && <div className="app-mode-header"><h1 className="page-title">{title}</h1></div>}
        <LoadingState presentation="page" layout={PAGE_LAYOUTS[mode]} label={`Loading ${title}`} />
      </main>
      <nav className="app-tabbar" aria-label={label}>{links.slice(0, 5)}</nav>
    </div>
  )
}
