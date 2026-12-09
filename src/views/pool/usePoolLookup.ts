import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PersonalHistory, Platform, PoolLookupEvent } from '../../domains/champions/personal'
import { buildPoolReport, type PoolReport, type PoolReportOptions } from '../../domains/champions/pool'
import {
  PUBLISHED_CHAMPIONS_VERSION,
  parsePublishedChampionDetail,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'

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
  const [details, setDetails] = useState<ReadonlyMap<number, PublishedChampionDetail>>(new Map())
  const [failure, setFailure] = useState<string | null>(null)

  const report: PoolReport | null = useMemo(
    () => (history && index ? buildPoolReport(history, index, details, { statedGaps }) : null),
    [history, index, details, statedGaps],
  )
  const missingKey = report?.missingDetails.join(',') ?? ''

  useEffect(() => {
    if (!index || !missingKey) return
    const controller = new AbortController()
    const base = index.detailBaseUrl.replace(/\/$/, '')
    const ids = missingKey.split(',').map(Number)
    Promise.all(ids.map(async (championId): Promise<PublishedChampionDetail> => {
      const response = await fetch(`${base}/${championId}.json`, { signal: controller.signal, headers: { accept: 'application/json' } })
      if (response.status === 404) {
        return { version: PUBLISHED_CHAMPIONS_VERSION, championId, scope: index.meta.scope, minCellGames: index.meta.thresholds.minCellGames, roles: [] }
      }
      if (!response.ok) throw new Error(`Champion evidence ${championId} failed with HTTP ${response.status}.`)
      return parsePublishedChampionDetail(await response.json(), championId)
    })).then(
      (loaded) => {
        if (controller.signal.aborted) return
        setDetails((previous) => new Map([...previous, ...loaded.map((detail) => [detail.championId, detail] as const)]))
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : 'Champion evidence failed to load.')
      },
    )
    return () => controller.abort()
  }, [index, missingKey])

  return { report, loadingEvidence: missingKey !== '' && failure === null, failure }
}
