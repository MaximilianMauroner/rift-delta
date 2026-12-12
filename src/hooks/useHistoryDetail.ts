import { useCallback, useEffect, useState } from 'react'
import { backToOpener, hashParam, hashWithParam, writeNavigationHash } from '../browser/navigation'

/** Opening creates a Back destination. Edits within a detail stay on its entry. */
export function useHistoryDetail(key: string) {
  const [value, setValue] = useState<string | null>(() => hashParam(key) ?? null)

  useEffect(() => {
    const sync = () => setValue(hashParam(key) ?? null)
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [key])

  const open = useCallback((nextValue: string, method: 'push' | 'replace' = 'push') => {
    if (hashParam(key) === nextValue) return
    writeNavigationHash(hashWithParam(key, nextValue), method)
    setValue(nextValue)
  }, [key])

  const close = useCallback(() => {
    if (value === null) return
    if (backToOpener()) return
    writeNavigationHash(hashWithParam(key, null), 'replace')
    setValue(null)
  }, [key, value])

  return { value, open, close }
}
