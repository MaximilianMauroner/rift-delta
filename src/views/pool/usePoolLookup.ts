import { loadChampionDetail } from '../../browser/champions/championData'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GAME_COUNTS, poolKey, readDraft, readHistory, remember, type PoolDraft } from './storage'
import { formatRiotId, type PersonalHistory, type PoolLookupEvent } from '../../domains/champions/personal'
import { buildPoolReport, type PoolReport, type PoolReportOptions } from '../../domains/champions/pool'
import {
  PUBLISHED_CHAMPIONS_VERSION,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'

const EMPTY_DETAILS = new Map<number, PublishedChampionDetail>()
const LOOKUP_URL = '/api/pool/lookup'
const NO_STATED_GAPS: NonNullable<PoolReportOptions['statedGaps']> = []

export type LookupState =
  | { status: 'idle' }
  | { status: 'running'; progress: Extract<PoolLookupEvent, { type: 'progress' }> | null }
  | { status: 'error'; message: string; needsRegion?: boolean }
  | { status: 'ready'; history: PersonalHistory; saved: boolean }

export function usePoolLookup() {
  const [state, setState] = useState<LookupState>(() => {
    const history = readHistory()
    return history ? { status: 'ready', history, saved: true } : { status: 'idle' }
  })
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  const lookup = useCallback(async (input: PoolDraft, onLoaded?: (history: PersonalHistory) => void): Promise<PersonalHistory | undefined> => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    const selection = poolKey()
    setState({ status: 'running', progress: null })
    let loaded: PersonalHistory | undefined
    try {
      const response = await fetch(LOOKUP_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
        body: JSON.stringify(input),
        signal: current.signal,
      })
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null) as { error?: string | { message?: string } } | null
        const message = typeof body?.error === 'string' ? body.error : body?.error?.message
        throw new Error(message ?? (response.status === 401
          ? 'Sign in to Coach to look up Riot accounts.'
          : response.status === 404
            ? 'Account lookup is unavailable on this server.'
            : `Lookup failed with HTTP ${response.status}.`))
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (current.signal.aborted) return undefined
        buffer += value ?? ''
        const lines = buffer.split('\n')
        if (!done) buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const event = JSON.parse(line) as PoolLookupEvent
          if (event.type === 'progress') {
            setState({ status: 'running', progress: event })
            continue
          }
          if (event.type === 'result') {
            if (poolKey() !== selection) {
              setState({ status: 'idle' })
              void reader.cancel().catch(() => {})
              return undefined
            }
            const { account } = event.history
            const draft = readDraft()
            remember('pool.draft', {
              queue: event.history.queue ?? input.queue ?? draft?.queue ?? 'Solo',
              riotId: formatRiotId(account),
              platform: account.platform,
              games: input.games ?? draft?.games ?? 100,
            })
            const saved = remember('pool.history', event.history)
            loaded = event.history
            setState({ status: 'ready', history: event.history, saved })
            onLoaded?.(event.history)
          } else setState({ status: 'error', message: event.message, needsRegion: event.status === 422 })
          void reader.cancel().catch(() => {})
          return loaded
        }
        // A dropped connection can end the stream cleanly before its last line.
        if (done) throw new Error('The lookup stopped before it finished. Try again.')
      }
    } catch (error) {
      if (current.signal.aborted) return undefined
      setState({ status: 'error', message: error instanceof Error ? error.message : 'Lookup failed.' })
    }
    return loaded
  }, [])

  /** Drops a failed lookup and returns to the saved games, whose account becomes the draft again. */
  function cancel() {
    const history = readHistory()
    if (history) remember('pool.draft', {
      queue: history.queue ?? 'Solo', riotId: formatRiotId(history.account), platform: history.account.platform,
      games: GAME_COUNTS.includes(history.requestedGames) ? history.requestedGames : 100,
    })
    setState(history ? { status: 'ready', history, saved: true } : { status: 'idle' })
  }

  function forget() {
    controller.current?.abort()
    remember('pool.history', null)
    setState({ status: 'idle' })
  }

  return { state, lookup, cancel, forget }
}

/**
 * Builds the report, fetching the champion shards it asks for until none are missing.
 * A shard that does not exist counts as a champion with no published cells.
 */
export function usePoolReport(history: PersonalHistory | null, index: PublishedChampionsIndex | null, statedGaps: PoolReportOptions['statedGaps'] = NO_STATED_GAPS) {
  const [loaded, setLoaded] = useState<{ index: PublishedChampionsIndex; details: ReadonlyMap<number, PublishedChampionDetail> }>()
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState<{ index: PublishedChampionsIndex; key: string; attempt: number; message: string }>()
  const details = loaded && loaded.index === index ? loaded.details : EMPTY_DETAILS

  const report: PoolReport | null = useMemo(
    () => (history && index ? buildPoolReport(history, index, details, { statedGaps }) : null),
    [history, index, details, statedGaps],
  )
  const missingKey = report?.missingDetails.join(',') ?? ''

  useEffect(() => {
    if (!index || !missingKey) return
    const controller = new AbortController()
    const ids = missingKey.split(',').map(Number)
    Promise.all(ids.map(async (championId): Promise<PublishedChampionDetail> => {
      try {
        return await loadChampionDetail(index, championId, controller.signal)
      } catch (error) {
        if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error
        return { version: PUBLISHED_CHAMPIONS_VERSION, championId, scope: index.meta.scope, minCellGames: index.meta.thresholds.minCellGames, roles: [] }
      }
    })).then(
      batch => {
        if (controller.signal.aborted) return
        const next = new Map(details)
        for (const detail of batch) next.set(detail.championId, detail)
        setLoaded({ index, details: next })
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFailed({ index, key: missingKey, attempt, message: error instanceof Error ? error.message : 'Champion evidence failed to load.' })
      },
    )
    return () => controller.abort()
  }, [index, missingKey, details, attempt])

  const failure = failed && failed.index === index && failed.key === missingKey && failed.attempt === attempt ? failed.message : null
  return { report, loadingEvidence: missingKey !== '' && failure === null, failure, retry: () => setAttempt(value => value + 1) }
}
