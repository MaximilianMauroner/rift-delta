import { useEffect, useSyncExternalStore } from 'react'
import { loginDestination, isCoachPath, modeForPath, routeHref, routes, type AppMode } from '../shared/routes'
import type { TournamentFilterValue } from '../domains/rankings/evidence'
import { STYLE_SCOPES, type StyleScope } from '../domains/style/profile'

export { routeHref, routes }

export function currentPath() {
  return window.location.pathname
}

export function currentAddress() {
  return currentPath() + currentSearch()
}

export function currentSearch() {
  return typeof window === 'undefined' ? '' : window.location.search
}

export function currentQuery() {
  return new URLSearchParams(currentSearch())
}

export function readMode(): AppMode {
  return typeof window === 'undefined' ? 'rankings' : modeForPath(currentPath()) ?? 'rankings'
}

export function readScope() {
  const scope = currentQuery().get('scope')
  return isKnownScope(scope) ? scope : undefined
}

export function queryParam(key: string, query = currentQuery()): string | undefined {
  return query.get(key) ?? undefined
}

export function queryEnum<T extends string>(key: string, allowed: readonly T[], fallback: T, query = currentQuery()): T {
  const value = queryParam(key, query)
  return allowed.includes(value as T) ? (value as T) : fallback
}

export function queryInt(key: string, fallback: number, query = currentQuery()): number {
  const value = Number(queryParam(key, query))
  return Number.isInteger(value) && value > 0 ? value : fallback
}

export function readTournamentFilter(query = currentQuery()) {
  return (queryParam('tournament', query) as TournamentFilterValue | undefined) ?? 'All'
}

export function subscribeToVisits(listener: () => void) {
  window.addEventListener('routevisit', listener)
  window.addEventListener('popstate', listener)
  return () => {
    window.removeEventListener('routevisit', listener)
    window.removeEventListener('popstate', listener)
  }
}

export function subscribeToAddress(listener: () => void) {
  const unsubscribe = subscribeToVisits(listener)
  window.addEventListener('addresschange', listener)
  return () => {
    unsubscribe()
    window.removeEventListener('addresschange', listener)
  }
}

/** One query value that follows every address change, including filter writes that replace the address. */
export function useAddressParam(key: string): string | null {
  return useSyncExternalStore(subscribeToAddress, () => currentQuery().get(key), () => null)
}

/** Filter updates notify address displays without reinitializing the form that wrote them. */
export function writeAddress(href: string, method: 'navigate' | 'push' | 'replace') {
  const mode = modeForPath(href.split('?', 1)[0])
  if (!mode) throw new Error('Unknown page')
  if (isCoachPath(href) !== isCoachPath(currentPath())) {
    window.location.assign(href)
    return
  }
  commitAddress(href, method, mode)
}

function commitAddress(href: string, method: 'navigate' | 'push' | 'replace', mode: AppMode) {
  if (method === 'replace') {
    if (href === currentAddress()) return
    window.history.replaceState(window.history.state, '', href)
  } else {
    window.history.pushState(method === 'push' || mode !== readMode() ? { riftOpener: currentAddress() } : null, '', href)
  }
  window.dispatchEvent(new Event(method === 'navigate' ? 'routevisit' : 'addresschange'))
}

/** Keeps `note` with the current history entry, where it survives a reload. The address stays the same. */
export function noteInHistory(note: Record<string, unknown>) {
  window.history.replaceState({ ...window.history.state, ...note }, '')
}

export function finishLogin() {
  window.location.replace(loginDestination(currentSearch()))
}

export function installNavigation() {
  const path = currentPath()
  if (!modeForPath(path)) {
    const query = path === '/' ? currentSearch() : ''
    window.history.replaceState(null, '', routes.rankings + query)
  }
  const preview = import.meta.env?.DEV && ['slide', 'lift', 'stack'].includes(currentQuery().get('sheet') ?? '')
    ? import('./workspacePreview') : undefined
  let intent = 0
  const cancelPreview = () => {
    intent++
    void preview?.then(module => module.cancelPreview())
  }
  if (preview) window.addEventListener('popstate', cancelPreview)
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    const a = event.target instanceof Element ? event.target.closest('a') : null
    if (!a || a.target || a.hasAttribute('download') || a.origin !== window.location.origin || a.hash) return
    const mode = modeForPath(a.pathname)
    if (!mode) return
    const crossWorkspace = isCoachPath(a.pathname) !== isCoachPath(currentPath())
    const sheet = currentQuery().get('sheet')
    if (preview && sheet && a.closest('.rail-profiles')) {
      event.preventDefault()
      const request = ++intent
      const coach = isCoachPath(a.pathname)
      const params = new URLSearchParams(a.search)
      params.set('sheet', sheet)
      const href = routeHref(mode, params)
      void preview.then(async module => {
        // A reversal must not expose the loading shell behind the current snapshot.
        await document.activeViewTransition?.updateCallbackDone
        if (request !== intent) return
        if (coach === isCoachPath(currentPath())) return module.cancelPreview()
        await module.showWorkspace(href, sheet, coach, () => commitAddress(href, 'navigate', mode))
      }).catch(() => {
        if (request === intent) window.location.assign(href)
      })
      return
    }
    if (crossWorkspace) return
    cancelPreview()
    event.preventDefault()
    const href = a.pathname + a.search
    if (href !== currentAddress()) writeAddress(href, 'navigate')
  }
  document.addEventListener('click', onClick)
  return () => {
    document.removeEventListener('click', onClick)
    if (preview) window.removeEventListener('popstate', cancelPreview)
    cancelPreview()
  }
}

export function useQuerySync(route: AppMode, params: Record<string, string | undefined>) {
  const serialized = JSON.stringify(Object.entries(params).map(([key, value]) => [key, value ?? '']))
  useEffect(() => {
    if (readMode() !== route) return
    const query = currentQuery()
    for (const [key, value] of JSON.parse(serialized) as Array<[string, string]>) {
      if (value) query.set(key, value)
      else query.delete(key)
    }
    writeAddress(routeHref(route, query), 'replace')
  }, [route, serialized])
}

export function replaceScope(mode: AppMode, scope: string) {
  if (typeof window !== 'undefined' && readMode() === mode) writeAddress(scopedHref(mode, scope, currentQuery()), 'replace')
}

export function scopedHref(mode: AppMode, scope: string, query = new URLSearchParams()) {
  const next = new URLSearchParams(query)
  next.set('scope', mode === 'profiles' ? profileScope(scope) : scope)
  return routeHref(mode, next)
}

export function addressWithParam(key: string, value: string | null) {
  const query = currentQuery()
  if (value === null) query.delete(key)
  else query.set(key, value)
  return routeHref(readMode(), query)
}

export function profileScope(value: string | null | undefined): StyleScope {
  const scope = /^season:\d{4}(?=:|$)/.exec(value ?? '')?.[0] ?? value
  return STYLE_SCOPES.find(candidate => candidate === scope) ?? STYLE_SCOPES[STYLE_SCOPES.length - 1]!
}

export function isKnownScope(value: string | null): value is string {
  return value === 'all' || Boolean(value?.startsWith('event:')) || /^season:\d{4}(?::(?:checkpoint:)?[A-Za-z0-9_-]+)?$/.test(value ?? '')
}

/** Names a section of the open page in the address. The page does not change, so no listener runs. */
export function replaceFragment(hash: string) {
  window.history.replaceState(window.history.state, '', hash)
}

let goingBack = false

/** The page and its parameters, in one order. */
function normalAddress(address: string) {
  const { pathname, searchParams } = new URL(address, window.location.origin)
  searchParams.sort()
  return `${pathname}?${searchParams}`
}

/**
 * Goes Back when that closes the detail and changes nothing else. `closed` is
 * the address without the detail. When the reader changed the view while the
 * detail was open, Back would undo that too, so the caller closes in place.
 */
export function backToOpener({ preserveBoardFilters = false, closed }: { preserveBoardFilters?: boolean; closed?: string } = {}): boolean {
  // Back takes effect later. A second press before that must not leave the page as well.
  if (goingBack) return true
  const opener: unknown = window.history.state?.riftOpener
  if (closed && typeof opener === 'string' && modeForPath(opener.split('?', 1)[0]) === readMode() && normalAddress(opener) !== normalAddress(closed)) return false
  if (!opener) {
    const navigation = window.navigation
    const index = navigation?.currentEntry?.index ?? 0
    if (index < 1) return false
    const previous = navigation.entries()[index - 1]?.url
    if (!previous) return false
    const url = new URL(previous)
    if (url.origin !== window.location.origin || !modeForPath(url.pathname)) return false
    // A linked rankings board owns the filters in its URL, even if another board preceded it.
    if (preserveBoardFilters && modeForPath(url.pathname) === readMode()) return false
  }
  goingBack = true
  for (const arrival of ['popstate', 'pagehide']) window.addEventListener(arrival, () => { goingBack = false }, { once: true })
  // If Back never arrives, the button must work again.
  window.setTimeout(() => { goingBack = false }, 1000)
  window.history.back()
  return true
}
