import { useCallback, useEffect, useRef, useState } from 'react'
import { emptyForecastLedger, type ForecastBasis, type ForecastLedger } from '../../domains/tournaments/forecast'
import { isTournamentFeed, type TournamentFeed } from '../../domains/tournaments/read'
import { queryParam } from '../navigation'
import { resolveEventLink } from './eventAddress'
import { cacheTournamentFeed, readCachedTournamentFeed } from './tournamentFeedCache'
import { loadTournamentForecastArtifacts, loadTournamentForecastLedger } from './tournamentForecastArtifacts'

type FeedHealth = { checkedAt: string; complete: boolean; warnings: string[] }
type FeedState = { status: 'loading' } | { status: 'ready'; feed: TournamentFeed; health: FeedHealth | null; healthPending: boolean; error?: string } | { status: 'error'; message: string }
export const REFRESH_MS = 60_000
export type ForecastArtifacts = { basis: ForecastBasis | null; ledger: ForecastLedger; reason?: string; ledgerWarning?: string }

async function loadFeed(signal: AbortSignal) {
  const response = await fetch('/tournament-data/feed.json', {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  if (!response.ok) throw new Error(`Tournament feed returned HTTP ${response.status}`)
  const feed: unknown = await response.json()
  if (!isTournamentFeed(feed)) throw new Error('Tournament feed schema is unsupported or incomplete')
  return feed
}

async function loadHealth(signal: AbortSignal) {
  const response = await fetch('/tournament-data/feed.json.health.json', {
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  })
  const value: unknown = response.ok ? await response.json() : null
  return isHealth(value) ? value : null
}

export function useTournamentResources(view: string | undefined) {
  const [state, setState] = useState<FeedState>(() => {
    const cached = readCachedTournamentFeed()
    const requestedEvent = queryParam('event')
    const link = resolveEventLink(cached?.events ?? [], requestedEvent)
    return cached && (link.kind === 'absent' || link.kind === 'resolved')
      ? { status: 'ready', feed: cached, health: null, healthPending: true }
      : { status: 'loading' }
  })
  const [now, setNow] = useState(() => Date.now())
  const [forecastArtifacts, setForecastArtifacts] = useState<ForecastArtifacts>({ basis: null, ledger: emptyForecastLedger, reason: 'Forecast inputs are loading.' })
  const refreshSequence = useRef(0)
  const refreshController = useRef<AbortController | null>(null)
  const basisRequest = useRef<AbortSignal | null>(null)
  const basisNextRefreshAt = useRef(0)

  const refresh = useCallback(async () => {
    const needsForecasts = view !== 'swiss'
    const sequence = ++refreshSequence.current
    if (!refreshController.current || refreshController.current.signal.aborted) {
      refreshController.current = new AbortController()
    }
    const { signal } = refreshController.current
    const isCurrent = () => !signal.aborted && sequence === refreshSequence.current
    setNow(Date.now())

    if (needsForecasts && basisRequest.current !== signal && Date.now() >= basisNextRefreshAt.current) {
      basisRequest.current = signal
      void loadTournamentForecastArtifacts(fetch, signal).then(({ basis, reason }) => {
        if (signal.aborted) return
        basisRequest.current = null
        basisNextRefreshAt.current = Date.now() + (basis ? 10 : 1) * REFRESH_MS
        setForecastArtifacts(previous => ({ ...previous, basis, reason }))
      })
    }

    let feed: TournamentFeed
    try {
      feed = await loadFeed(signal)
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : String(error)
      setState(previous => previous.status === 'ready'
        ? { ...previous, healthPending: false, error: message }
        : { status: 'error', message })
      return
    }
    if (!isCurrent()) return
    cacheTournamentFeed(feed)
    setState(previous => ({ status: 'ready', feed, health: previous.status === 'ready' ? previous.health : null, healthPending: true }))

    if (needsForecasts) {
      void loadTournamentForecastLedger(fetch, 15_000, signal).then(
        ledger => {
          if (isCurrent()) setForecastArtifacts(previous => ({ ...previous, ledger, ledgerWarning: undefined }))
        },
        () => {
          if (isCurrent()) setForecastArtifacts(previous => ({ ...previous, ledgerWarning: 'Forecast receipt check failed; showing the last valid ledger.' }))
        },
      )
    }
    const health = await loadHealth(signal).catch(() => null)
    if (!isCurrent()) return
    setState(previous => previous.status === 'ready' && previous.feed === feed ? { ...previous, health, healthPending: false } : previous)
  }, [view])

  useEffect(() => {
    const controllerRef = refreshController
    let refreshTimer: number | undefined
    function updateVisibility() {
      window.clearInterval(refreshTimer)
      if (document.visibilityState === 'hidden') {
        controllerRef.current?.abort()
        return
      }
      void refresh()
      refreshTimer = window.setInterval(() => { void refresh() }, REFRESH_MS)
    }
    const initialTimer = window.setTimeout(updateVisibility, 0)
    document.addEventListener('visibilitychange', updateVisibility)
    return () => {
      controllerRef.current?.abort()
      window.clearTimeout(initialTimer)
      window.clearInterval(refreshTimer)
      document.removeEventListener('visibilitychange', updateVisibility)
    }
  }, [refresh])

  return { state, now, forecastArtifacts, refresh }
}

function isHealth(value: unknown): value is FeedHealth {
  if (!value || typeof value !== 'object') return false
  const health = value as Partial<FeedHealth>
  return typeof health.checkedAt === 'string' && typeof health.complete === 'boolean' && Array.isArray(health.warnings)
}
