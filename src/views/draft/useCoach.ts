import { useEffect, useState } from 'react'
import { coachClient, type CoachResult } from '../../domains/coach/client'

export const client = coachClient(fetch)

export function useCoach<Q, T>(query: Q, load: (query: Q, signal: AbortSignal) => Promise<CoachResult<T>>) {
  const [response, setResponse] = useState<{ query: Q, result?: CoachResult<T>, error?: string }>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void load(query, signal).then(result => {
      if (!signal.aborted) setResponse({ query, result })
    }).catch(error => {
      if (!signal.aborted) setResponse({ query, error: error instanceof Error ? error.message : 'Coach unavailable.' })
    })
    return () => controller.abort()
  }, [load, query])
  return response?.query === query ? response : undefined
}

export const percent = (value: number) => +(value * 100).toFixed(1) + '%'
export const signed = (value: number) => (value > 0 ? '+' : '') + +value.toFixed(1)
