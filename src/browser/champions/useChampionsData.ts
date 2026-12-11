import { useCallback, useEffect, useState } from 'react'
import {
  parsePublishedChampionDetail,
  parsePublishedChampionsIndex,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
} from '../../domains/champions/published'

export type ChampionsLoadState<T> =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: T }

const CHAMPIONS_INDEX_URL = '/data/champions/index.json'
const detailCache = new Map<string, PublishedChampionDetail>()

class HttpStatusError extends Error {
  readonly status: number
  constructor(status: number, url: string) {
    super(`Request for ${url} failed with HTTP ${status}`)
    this.status = status
  }
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, headers: { accept: 'application/json' } })
  if (!response.ok) throw new HttpStatusError(response.status, url)
  return response.json() as Promise<unknown>
}

function toFailure(error: unknown, label: string): ChampionsLoadState<never> {
  if (error instanceof HttpStatusError && (error.status === 404 || error.status === 410)) {
    return { status: 'missing' }
  }
  return {
    status: 'error',
    message: error instanceof Error ? error.message : `${label} could not be loaded.`,
  }
}

export function useChampionsIndex(enabled = true) {
  const [attempt, setAttempt] = useState(0)
  const [finished, setFinished] = useState<{ attempt: number; state: ChampionsLoadState<PublishedChampionsIndex> }>()

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    fetchJson(CHAMPIONS_INDEX_URL, controller.signal)
      .then(parsePublishedChampionsIndex)
      .then(data => {
        if (!controller.signal.aborted) setFinished({ attempt, state: { status: 'ready', data } })
      })
      .catch(error => {
        if (!controller.signal.aborted) setFinished({ attempt, state: toFailure(error, 'Champion evidence index') })
      })
    return () => controller.abort()
  }, [attempt, enabled])

  const retry = useCallback(() => setAttempt(v => v + 1), [])
  const state: ChampionsLoadState<PublishedChampionsIndex> = finished && finished.attempt === attempt
    ? finished.state
    : { status: 'loading' }

  return { state, retry }
}

export function useChampionDetail(index: PublishedChampionsIndex | undefined, championId: number | null) {
  const [attempt, setAttempt] = useState(0)
  const [finished, setFinished] = useState<{ key: string; attempt: number; state: ChampionsLoadState<PublishedChampionDetail> }>()

  const url = index && championId !== null ? `${index.detailBaseUrl.replace(/\/$/, '')}/${championId}.json` : null
  const cacheKey = url && index ? `${index.meta.generatedAt}:${url}` : null
  const cached = cacheKey ? detailCache.get(cacheKey) : undefined

  useEffect(() => {
    if (!url || !cacheKey || championId === null || detailCache.has(cacheKey)) return
    const controller = new AbortController()
    fetchJson(url, controller.signal)
      .then(
        raw => {
          const data = parsePublishedChampionDetail(raw, championId)
          detailCache.set(cacheKey, data)
          if (!controller.signal.aborted) setFinished({ key: cacheKey, attempt, state: { status: 'ready', data } })
        },
        error => {
          if (!controller.signal.aborted) setFinished({ key: cacheKey, attempt, state: toFailure(error, 'Champion detail') })
        },
      )
    return () => controller.abort()
  }, [url, cacheKey, championId, attempt])

  const retry = useCallback(() => {
    if (cacheKey) detailCache.delete(cacheKey)
    setAttempt(v => v + 1)
  }, [cacheKey])

  if (championId === null || !cacheKey) {
    return { state: { status: 'missing' } as ChampionsLoadState<PublishedChampionDetail>, retry }
  }
  if (cached) {
    return { state: { status: 'ready', data: cached } as ChampionsLoadState<PublishedChampionDetail>, retry }
  }
  const state: ChampionsLoadState<PublishedChampionDetail> = finished && finished.key === cacheKey && finished.attempt === attempt
    ? finished.state
    : { status: 'loading' }

  return { state, retry }
}
