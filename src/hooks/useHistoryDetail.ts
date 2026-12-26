import { useCallback, useEffect, useState } from 'react'
import { addressWithParam, backToOpener, queryParam, subscribeToVisits, writeAddress } from '../browser/navigation'

/** Opening creates a Back destination. Edits within a detail stay on its entry. */
export function useHistoryDetail(key: string) {
  const [value, setValue] = useState<string | null>(() => queryParam(key) ?? null)

  useEffect(() => {
    const sync = () => setValue(queryParam(key) ?? null)
    return subscribeToVisits(sync)
  }, [key])

  const open = useCallback((nextValue: string, method: 'push' | 'replace' = 'push') => {
    if (queryParam(key) === nextValue) return
    writeAddress(addressWithParam(key, nextValue), method)
    setValue(nextValue)
  }, [key])

  const close = useCallback(() => {
    if (value === null) return
    const closed = addressWithParam(key, null)
    if (backToOpener({ closed })) return
    writeAddress(closed, 'replace')
    setValue(null)
  }, [key, value])

  return { value, open, close }
}
