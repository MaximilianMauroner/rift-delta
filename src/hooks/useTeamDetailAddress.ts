import { useEffect, useState } from 'react'
import { addressWithParam, backToOpener, currentQuery, readMode, routeHref, writeAddress } from '../browser/navigation'
import type { RankingSummaryStanding } from '../domains/rankings/types'
import { canonicalTeamNameFor } from '../domains/rankings/evidence'

type DetailState =
  | { kind: 'closed' }
  | { kind: 'open'; value: string }
  | { kind: 'missing'; value: string; scope: ReadonlyMap<string, RankingSummaryStanding> }

/** Links from pages that only know a team's name (Tournaments, Regions,
 *  player pages) pass the name. Finds the ranking key for that name. */
function keyForName(scope: ReadonlyMap<string, RankingSummaryStanding>, value: string) {
  const name = canonicalTeamNameFor(value).toLowerCase()
  for (const [key, team] of scope) {
    if (canonicalTeamNameFor(team.team).toLowerCase() === name || team.code?.toLowerCase() === name) return key
  }
  return undefined
}

function fromAddress(address: URLSearchParams): DetailState {
  const value = address.get('teamDetail')
  return value === null ? { kind: 'closed' } : { kind: 'open', value }
}

export function useTeamDetailAddress(
  address: URLSearchParams,
  scope: ReadonlyMap<string, RankingSummaryStanding>,
  requestedScope: string,
  effectiveScope: string,
) {
  const [model, setModel] = useState(() => ({ address, detail: fromAddress(currentQuery()) }))
  let detail = model.address === address ? model.detail : fromAddress(address)
  if (detail.kind === 'open' && !scope.has(detail.value)) {
    const named = keyForName(scope, detail.value)
    detail = named ? { kind: 'open', value: named } : { kind: 'missing', value: detail.value, scope }
  } else if (detail.kind === 'missing' && detail.scope !== scope) {
    detail = { kind: 'closed' }
  }
  if (model.address !== address || model.detail !== detail) {
    setModel({ address, detail })
  }

  // Swap a name in the address for the team's key, so Back and sharing keep it.
  const addressValue = address.get('teamDetail')
  useEffect(() => {
    if (detail.kind !== 'open' || addressValue === null || addressValue === detail.value) return
    if (readMode() !== 'rankings' || currentQuery().get('teamDetail') !== addressValue) return
    writeAddress(addressWithParam('teamDetail', detail.value), 'replace')
  }, [addressValue, detail])

  useEffect(() => {
    if (detail.kind !== 'missing') return
    const route = readMode()
    const live = currentQuery()
    if (route !== 'rankings' || live.get('teamDetail') !== detail.value) return
    const liveScope = live.get('scope')
    if (liveScope !== null && liveScope !== requestedScope && liveScope !== effectiveScope) return
    live.delete('teamDetail')
    writeAddress(routeHref('rankings', live), 'replace')
  }, [detail, effectiveScope, requestedScope])

  function open(value: string) {
    writeAddress(addressWithParam('teamDetail', value), 'push')
    setModel((current) => ({ ...current, detail: { kind: 'open', value } }))
  }

  function close() {
    if (detail.kind !== 'open') return
    const closed = addressWithParam('teamDetail', null)
    if (backToOpener({ preserveBoardFilters: true, closed })) return
    writeAddress(closed, 'replace')
    setModel((current) => ({ ...current, detail: { kind: 'closed' } }))
  }

  /** Shows another team in the same history entry, as Previous and Next do. */
  function replace(value: string) {
    if (detail.kind !== 'open') return
    writeAddress(addressWithParam('teamDetail', value), 'replace')
    setModel((current) => ({ ...current, detail: { kind: 'open', value } }))
  }

  /** Closes the team in the same history entry, for a search that must show the board. */
  function dismiss() {
    if (detail.kind !== 'open') return
    writeAddress(addressWithParam('teamDetail', null), 'replace')
    setModel((current) => ({ ...current, detail: { kind: 'closed' } }))
  }

  function dismissMissing() {
    setModel((current) => ({ ...current, detail: { kind: 'closed' } }))
  }

  return {
    item: detail.kind === 'open' ? scope.get(detail.value) : undefined,
    missing: detail.kind === 'missing',
    open,
    replace,
    close,
    dismiss,
    dismissMissing,
  }
}
