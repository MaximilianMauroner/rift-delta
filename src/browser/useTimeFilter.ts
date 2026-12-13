import { useEffect, useSyncExternalStore } from 'react'
import { currentQuery, currentSearch, readMode, routeHref, subscribeToAddress, writeAddress } from './navigation'

function saved(key: string) {
  try {
    return new URLSearchParams(localStorage.getItem(key) ?? '')
  } catch {
    return new URLSearchParams()
  }
}

export function useTimeFilter(page: 'champions' | 'profile') {
  const key = page + '.time'
  const other = page === 'champions' ? 'region' : 'queue'
  const search = useSyncExternalStore(subscribeToAddress, currentSearch, () => '')
  const params = new URLSearchParams(search)
  const previous = saved(key)
  const period = params.get('period') ?? previous.get('period')
  const filter = params.get(other) ?? previous.get(other)
  useEffect(() => {
    if (readMode() !== page || (!period && !filter)) return
    const next = new URLSearchParams()
    if (period) next.set('period', period)
    if (filter) next.set(other, filter)
    try { localStorage.setItem(key, next.toString()) } catch { /* The URL still works without storage. */ }
    const query = currentQuery()
    for (const [k, v] of next) query.set(k, v)
    writeAddress(routeHref(page, query), 'replace')
  }, [page, period, filter, other, key])
  function setPeriod(value: string, selection = filter) {
    const query = currentQuery()
    query.set('period', value)
    if (selection) query.set(other, selection)
    writeAddress(routeHref(page, query), 'replace')
  }
  return { period, filter, setPeriod }
}
