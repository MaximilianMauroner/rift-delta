import { useQuery, QueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { saveWhenActive } from './key'
import type { Rift } from './model'

export const client = new QueryClient()
export async function refresh() {
  await client.cancelQueries({ queryKey: ['snapshot'] })
  return client.prefetchQuery({
    queryKey: ['snapshot'],
    queryFn: ({ signal }) => readSnapshot(signal, true),
  })
}

function call<T>(command: string, input?: unknown, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    function close() {
      clearTimeout(timer)
      port1.close()
      signal?.removeEventListener('abort', abort)
    }
    function abort() {
      close()
      reject(new Error('No response. Check the dashboard before retrying.'))
    }
    const timer = setTimeout(abort, 30000)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort)
    port1.onmessage = ({ data }) => {
      close()
      if (data.error) reject(new Error(data.error))
      else resolve(data.value)
    }
    window.parent.postMessage({ type: 'fleet:call', command, input }, location.origin, [port2])
  })
}

function readSnapshot(signal: AbortSignal, fresh = false) {
  return call<Rift & { generatedAt: string }>(fresh ? 'refresh' : 'snapshot', undefined, signal)
}

export function useSnapshot() {
  return useQuery({
    queryKey: ['snapshot'],
    refetchInterval: 30000,
    queryFn: ({ signal }) => readSnapshot(signal),
  })
}

export function useAction() {
  const [result, setResult] = useState<{
    pending: boolean
    waitingSince?: number
    stopping?: boolean
    message?: string
    error?: string
  }>({ pending: false })
  const running = useRef<AbortController>(null)
  // A check already sent can still save the key, so its answer decides what the page shows.
  function stop() {
    running.current?.abort()
    setResult((now) => (now.pending ? { ...now, stopping: true } : now))
  }
  useEffect(() => () => running.current?.abort(), [])
  async function submit(key: string) {
    const controller = (running.current = new AbortController())
    const since = Date.now()
    setResult({ pending: true })
    try {
      const message = await saveWhenActive(
        async () => (await call<{ message: string }>('key', { key })).message,
        () => setResult({ pending: true, waitingSince: since }),
        controller.signal,
      )
      setResult({ pending: false, message })
    } catch (error) {
      setResult({ pending: false, error: error instanceof Error ? error.message : 'Key update failed.' })
    }
    void refresh()
  }
  return { submit, stop, ...result }
}
