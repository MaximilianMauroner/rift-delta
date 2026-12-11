import { useCallback, useEffect, useState } from 'react'

export type Resource<T> =
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: T }

type Loader<T> = (signal: AbortSignal) => Promise<T | undefined>

// A stable loader identifies one selection, including its catalog generation.
export function useResource<T>(load: Loader<T> | undefined, failureMessage: string) {
  const [attempt, setAttempt] = useState(0)
  const [finished, setFinished] = useState<{ load: Loader<T>; attempt: number; state: Resource<T> }>()
  const retry = useCallback(() => setAttempt(value => value + 1), [])

  useEffect(() => {
    if (!load) return
    const controller = new AbortController()
    const { signal } = controller
    const finish = (state: Resource<T>) => {
      if (!signal.aborted) setFinished({ load, attempt, state })
    }
    load(signal).then(
      data => finish(data === undefined ? { status: 'missing' } : { status: 'ready', data }),
      (error: unknown) => {
        if (error instanceof Error && 'status' in error && (error.status === 404 || error.status === 410)) {
          finish({ status: 'missing' })
        } else {
          finish({ status: 'error', message: error instanceof Error ? error.message : failureMessage })
        }
      },
    )
    return () => controller.abort()
  }, [load, attempt, failureMessage])

  const state: Resource<T> = finished && finished.load === load && finished.attempt === attempt
    ? finished.state
    : { status: 'loading' }
  return { state, retry }
}
