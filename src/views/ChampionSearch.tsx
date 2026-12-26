import { writeAddress } from '../browser/navigation'
import { ChampionAvatar } from './champions/ChampionAvatar'
import { Search, X } from 'lucide-react'
import { useContext, useEffect, useId, useRef, useState } from 'react'
import { readChampionsRouteState } from '../browser/champions/navigation'
import { sheetIsOpen } from '../browser/openSheet'
import { searchChampions } from '../browser/champions/search'
import { CurrentChampionsIndex, useChampionsIndex } from '../browser/champions/useChampionsData'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { ROLE_LABELS } from '../domains/champions/published'
import type { Role } from '../domains/champions/types'
import type { Mode } from './shellConfig'
import { LG_UP_QUERY } from '../shared/breakpoints'

export function ChampionSearch({ mode, role }: { mode: Mode; role?: Role }) {
  const [query, setQuery] = useState('')
  const [started, setStarted] = useState(false)
  const [narrowOpen, setNarrowOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const resultsId = useId()
  const current = useContext(CurrentChampionsIndex)
  const { state: fallback, retry } = useChampionsIndex(started && !current)
  const state = current ? { status: 'ready' as const, data: current } : fallback
  const preferredRole = mode === 'champions' ? readChampionsRouteState().role : role
  const results = state.status === 'ready' ? searchChampions(state.data, query, preferredRole) : []
  useEffect(() => {
    if (narrowOpen) inputRef.current?.focus()
  }, [narrowOpen])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || sheetIsOpen()) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return
      event.preventDefault()
      if (!window.matchMedia(LG_UP_QUERY).matches) setNarrowOpen(true)
      else inputRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function closeSearch(restoreFocus = false) {
    setQuery('')
    setNarrowOpen(false)
    if (restoreFocus) {
      if (!window.matchMedia(LG_UP_QUERY).matches) triggerRef.current?.focus()
      else inputRef.current?.focus()
    }
  }

  return (
    <div className="bug-find champion-find"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeSearch()
      }}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const links = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>('.champion-search-results a'))
          if (!links.length) return
          event.preventDefault()
          const selected = links.findIndex(link => link === event.target)
          const next = event.key === 'ArrowDown' ? selected + 1 : selected - 1
          if (selected === -1 && next < 0) links.at(-1)?.focus()
          else (links[next] ?? inputRef.current)?.focus()
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          closeSearch(true)
        }
      }}
    >
      <div className="champion-find-control" data-open={narrowOpen || undefined}>
        <form className="champion-find-form" onSubmit={event => {
          event.preventDefault()
          const first = results[0]
          if (first) {
            closeSearch()
            writeAddress(first.href, 'navigate')
            window.scrollTo({ top: 0, behavior: 'auto' })
          }
        }}>
          <label className="app-search">
            <span className="sr-only">Find a champion</span>
            <Search size={15} aria-hidden="true" />
            <Input ref={inputRef} type="search" value={query} placeholder="Find a champion"
              aria-keyshortcuts="/" aria-controls={query.trim() ? resultsId : undefined}
              autoComplete="off" onFocus={() => setStarted(true)}
              onChange={event => setQuery(event.target.value)} />
          </label>
          <Button type="button" variant="ghost" size="icon" className="bug-find-narrow" aria-label="Close search" onClick={() => closeSearch(true)}>
            <X aria-hidden="true" />
          </Button>
        </form>
        {query.trim() ? (
          <div id={resultsId} className="champion-search-results">
            {state.status === 'loading' ? <p role="status">Loading champions…</p>
              : state.status === 'missing' ? <p role="status">Champion evidence is unavailable.</p>
              : state.status === 'error' ? <p role="status">Could not load champions. <Button variant="outline" size="sm" onClick={retry}>Try again</Button></p>
              : results.length === 0 ? <p role="status">No champions found.</p>
              : (
                <ul aria-label="Champion search results">
                  {results.slice(0, 10).map(result => (
                    <li key={result.champion.id}>
                      <a href={result.href} onClick={() => {
                        closeSearch()
                        window.scrollTo({ top: 0, behavior: 'auto' })
                      }}>
                        <ChampionAvatar champion={result.champion} patch={state.data.meta.scope.patch} size="sm" />
                        <span>{result.champion.name}</span>
                        <small>{ROLE_LABELS[result.role]}</small>
                      </a>
                    </li>
                  ))}
                </ul>
              )}
          </div>
        ) : null}
      </div>
      <Button ref={triggerRef} variant="ghost" size="icon" className="bug-find-narrow" aria-label="Search" aria-expanded={narrowOpen} onClick={() => setNarrowOpen(true)}>
        <Search aria-hidden="true" />
      </Button>
    </div>
  )
}
