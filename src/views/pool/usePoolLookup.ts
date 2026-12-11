import { loadChampionDetail } from '../../browser/champions/championData'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PersonalHistory, Platform, PoolLookupEvent } from '../../domains/champions/personal'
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
  | { status: 'error'; message: string }
  | { status: 'ready'; history: PersonalHistory }

export interface LookupInput {
  riotId: string
  platform: Platform
  games: number
}

/** Streams the local lookup route. The history stays in memory only. */
export function usePoolLookup() {
  const [state, setState] = useState<LookupState>({ status: 'idle' })
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  const lookup = useCallback(async (input: LookupInput) => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setState({ status: 'running', progress: null })
    try {
      const response = await fetch(LOOKUP_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
        body: JSON.stringify(input),
        signal: current.signal,
      })
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error ?? (response.status === 404
          ? 'Account lookup runs only on the local development server (pnpm dev).'
          : `Lookup failed with HTTP ${response.status}.`))
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += value
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const event = JSON.parse(line) as PoolLookupEvent
          if (current.signal.aborted) return
          if (event.type === 'progress') setState({ status: 'running', progress: event })
          else if (event.type === 'result') setState({ status: 'ready', history: event.history })
          else setState({ status: 'error', message: event.message })
        }
      }
    } catch (error) {
      if (current.signal.aborted) return
      setState({ status: 'error', message: error instanceof Error ? error.message : 'Lookup failed.' })
    }
  }, [])

  return { state, lookup }
}

/**
 * Builds the report, fetching the champion shards it asks for until none are missing.
 * A shard that does not exist counts as a champion with no published cells.
 */
export function usePoolReport(history: PersonalHistory | null, index: PublishedChampionsIndex | null, statedGaps: PoolReportOptions['statedGaps'] = NO_STATED_GAPS) {
  const [loaded, setLoaded] = useState<{ index: PublishedChampionsIndex; details: ReadonlyMap<number, PublishedChampionDetail> }>()
  const [failed, setFailed] = useState<{ index: PublishedChampionsIndex; key: string; message: string }>()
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
        if (!controller.signal.aborted) setFailed({ index, key: missingKey, message: error instanceof Error ? error.message : 'Champion evidence failed to load.' })
      },
    )
    return () => controller.abort()
  }, [index, missingKey, details])

  const failure = failed && failed.index === index && failed.key === missingKey ? failed.message : null
  return { report, loadingEvidence: missingKey !== '' && failure === null, failure }
}
