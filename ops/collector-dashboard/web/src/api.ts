import { useQuery, QueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { Rift } from './model'

export const client = new QueryClient()
export async function refresh() {
  await client.cancelQueries({ queryKey: ['snapshot'] })
  return client.prefetchQuery({
    queryKey: ['snapshot'],
    queryFn: ({ signal }) => readSnapshot(signal, '?fresh=1'),
  })
}

async function readSnapshot(signal: AbortSignal, query = ''): Promise<Rift & { generatedAt: string }> {
  const response = await fetch('/api/snapshot' + query, { signal })
  if (!response.ok) throw new Error('Could not load the collector report.')
  return response.json()
}

export function useSnapshot() {
  return useQuery({
    queryKey: ['snapshot'],
    refetchInterval: 30000,
    queryFn: ({ signal }) => readSnapshot(signal),
  })
}

export function useAction() {
  const [result, setResult] = useState<{ pending: boolean; message?: string; error?: string }>({ pending: false })
  async function submit(key: string) {
    setResult({ pending: true })
    try {
      const response = await fetch('/api/key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      })
      const body = await response.json()
      setResult(response.ok ? { pending: false, message: body.message } : { pending: false, error: body.error })
    } catch {
      setResult({ pending: false, error: 'No response. Check key status before trying again.' })
    }
    void client.invalidateQueries({ queryKey: ['snapshot'] })
  }
  return { submit, ...result }
}
