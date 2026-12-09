import { useState } from 'react'
import { currentHashQuery, writeNavigationHash } from '../browser/navigation'

const PARAM = 'compare'
const PAIR_PARAM = 'pair'

type Comparison = { keys: readonly string[]; pair?: readonly [string, string]; origin: 'pushed' | 'arrived' } | undefined

function pairWithin(keys: readonly string[], pair: readonly string[] | undefined): readonly [string, string] | undefined {
  if (!pair || pair.length !== 2 || pair[0] === pair[1] || !pair.every((key) => keys.includes(key))) return undefined
  return [pair[0], pair[1]]
}

function fromAddress(address: URLSearchParams): Comparison {
  const keys = address.getAll(PARAM)
  return keys.length > 0 ? { keys, pair: pairWithin(keys, address.getAll(PAIR_PARAM)), origin: 'arrived' } : undefined
}

function hashWithKeys(keys: readonly string[], pair?: readonly [string, string]) {
  const [route] = window.location.hash.slice(1).split('?', 2)
  const query = currentHashQuery()
  query.delete(PARAM)
  query.delete(PAIR_PARAM)
  for (const key of keys) query.append(PARAM, key)
  for (const key of pair ?? []) query.append(PAIR_PARAM, key)
  const queryString = query.toString()
  return `#${route}${queryString ? `?${queryString}` : ''}`
}

/**
 * The team comparison page as an address: one `compare` parameter per picked
 * team, in pick order, and two `pair` parameters for the teams "Who would win"
 * matches when the reader chose them. Opening pushes an entry so Back returns
 * to the board. Closing a pushed page goes Back, and closing a page that
 * arrived by link removes the parameters in place.
 */
export function useCompareAddress(address: URLSearchParams) {
  const [model, setModel] = useState(() => ({ address, comparison: fromAddress(currentHashQuery()) }))
  const comparison = model.address === address ? model.comparison : fromAddress(address)
  if (model.address !== address) setModel({ address, comparison })

  function open(keys: readonly string[]) {
    writeNavigationHash(hashWithKeys(keys), 'push')
    setModel((current) => ({ ...current, comparison: { keys, origin: 'pushed' } }))
  }

  function dismiss() {
    writeNavigationHash(hashWithKeys([]), 'replace')
    setModel((current) => ({ ...current, comparison: undefined }))
  }

  function close() {
    if (!comparison) return
    if (comparison.origin === 'pushed') window.history.back()
    else dismiss()
  }

  function update(keys: readonly string[]) {
    if (!comparison) return
    if (keys.length === 0) {
      close()
      return
    }
    const pair = pairWithin(keys, comparison.pair)
    writeNavigationHash(hashWithKeys(keys, pair), 'replace')
    setModel((current) => ({ ...current, comparison: { keys, pair, origin: comparison.origin } }))
  }

  function choosePair(home: string, away: string) {
    if (!comparison) return
    const pair = pairWithin(comparison.keys, [home, away])
    writeNavigationHash(hashWithKeys(comparison.keys, pair), 'replace')
    setModel((current) => ({ ...current, comparison: { ...comparison, pair } }))
  }

  return { keys: comparison?.keys, pair: comparison?.pair, open, close, dismiss, update, choosePair }
}
