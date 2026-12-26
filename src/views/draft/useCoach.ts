import { useEffect, useState } from 'react'
import { coachClient, ReviewNotFound, type CoachResult } from '../../domains/coach/client'
import { plainError } from '../../shared/errors'

export const client = coachClient(fetch)

/** While a new query loads, the last answer stays with `stale` set, so the page keeps its height and the reader's place. */
export function useCoach<Q, T>(query: Q, load: (query: Q, signal: AbortSignal) => Promise<CoachResult<T>>, owner?: string) {
  const [response, setResponse] = useState<{ query: Q, owner?: string, result?: CoachResult<T>, error?: string, missingAt?: string }>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void load(query, signal).then(result => {
      if (!signal.aborted) setResponse({ query, owner, result })
    }).catch(error => {
      if (!signal.aborted) setResponse({
        query,
        error: error instanceof Error ? plainError(error.message) : 'Coach unavailable.',
        missingAt: error instanceof ReviewNotFound ? error.reviewGeneration : undefined,
      })
    })
    return () => controller.abort()
  }, [load, owner, query])
  const generation = response?.query === query ? response?.result?.reviewGeneration ?? response?.missingAt : undefined
  useEffect(() => {
    if (!generation || typeof document === 'undefined') return
    let active: AbortController | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    async function follow(signal: AbortSignal, current: string) {
      try {
        const next = await client.waitForReviewUpdate(current, signal)
        if (signal.aborted) return
        if (next) {
          const result = await load(query, signal)
          if (signal.aborted) return
          // Keep the last live answer through transient failures or another
          // switch. Never replace a live review with an offline preview.
          if (result.source === 'Live model' && result.reviewGeneration && result.reviewGeneration !== current) {
            setResponse({ query, owner, result })
            return
          }
        }
        retry = setTimeout(() => { void follow(signal, current) }, next ? 2_000 : 100)
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof ReviewNotFound && error.reviewGeneration !== current) {
          // A rollback can remove a game. Advance the subscription and stop
          // presenting the withdrawn review until the game is available again.
          setResponse({ query, error: error.message, missingAt: error.reviewGeneration })
          return
        }
        retry = setTimeout(() => { void follow(signal, current) }, 5_000)
      }
    }
    function stop() {
      active?.abort()
      clearTimeout(retry)
    }
    const visibilityChanged = () => {
      stop()
      if (!document.hidden) {
        active = new AbortController()
        void follow(active.signal, generation)
      }
    }
    document.addEventListener('visibilitychange', visibilityChanged)
    visibilityChanged()
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged)
      stop()
    }
  }, [generation, load, owner, query])
  if (response?.query === query) return { ...response, stale: false }
  return response?.result && response.owner === owner ? { ...response, stale: true } : undefined
}

export const percent = (value: number) => +(value * 100).toFixed(1) + '%'
/** A share above zero that rounds to nothing reads "<0.1%", not zero. */
export const share = (value: number) => value > 0 && value < .001 ? '<0.1%' : percent(value)
export function signed(value: number) {
  const rounded = +value.toFixed(1)
  return (rounded > 0 ? '+' : rounded < 0 ? '−' : '') + Math.abs(rounded)
}
