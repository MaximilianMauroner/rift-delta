import { drawPots, pairReason, type DrawContext } from './swissScenario.ts'

type Pair = [string, string]

/** Each unordered perfect matching occurs once, independent of pair and team order. */
export function legalSwissMatchings(ids: readonly string[], legal: (a: string, b: string) => boolean): Pair[][] {
  const n = ids.length
  if (n === 0) return [[]]
  if (n % 2 !== 0) return []
  const results: Pair[][] = []
  const used = new Uint8Array(n)
  const current = new Array<Pair>(n >> 1)
  const allowed = new Uint8Array(n * n)
  for (let i = 0; i < n; i++) {
    const a = ids[i]
    for (let j = i + 1; j < n; j++) {
      if (legal(a, ids[j])) allowed[i * n + j] = 1
    }
  }
  const backtrack = (firstIdx: number, depth: number) => {
    while (firstIdx < n && used[firstIdx]) firstIdx++
    if (firstIdx === n) {
      results.push(current.slice())
      return
    }
    used[firstIdx] = 1
    const first = ids[firstIdx]
    const rowOffset = firstIdx * n
    for (let j = firstIdx + 1; j < n; j++) {
      if (!used[j] && allowed[rowOffset + j]) {
        used[j] = 1
        current[depth] = [first, ids[j]]
        backtrack(firstIdx + 1, depth + 1)
        used[j] = 0
      }
    }
    used[firstIdx] = 0
  }
  backtrack(0, 0)
  return results
}

function potCacheKey(ids: readonly string[], legal: (a: string, b: string) => boolean): string {
  const n = ids.length
  if (n <= 8) {
    let mask = 0
    let bit = 1
    for (let i = 0; i < n; i++) {
      const a = ids[i]
      for (let j = i + 1; j < n; j++) {
        if (legal(a, ids[j])) mask |= bit
        bit <<= 1
      }
    }
    return `${ids.join('\u0000')}\u0001${mask}`
  }
  let mask = 0n
  let bit = 1n
  for (let i = 0; i < n; i++) {
    const a = ids[i]
    for (let j = i + 1; j < n; j++) {
      if (legal(a, ids[j])) mask |= bit
      bit <<= 1n
    }
  }
  return `${ids.join('\u0000')}\u0001${mask.toString(36)}`
}

/** Hypothetical uniform legal matchings, not probabilities for Riot's draw procedure. */
export function uniformLegalSwissDraw(context: DrawContext, random: () => number, cache = new Map<string, Pair[][]>()): Pair[] {
  return drawPots(context).flatMap((pot) => {
    const ids = pot.flat()
    const legal = (a: string, b: string) => !pairReason(a, b, context)
    const key = potCacheKey(ids, legal)
    let matchings = cache.get(key)
    if (!matchings) {
      matchings = legalSwissMatchings(ids, legal)
      if (!matchings.length) throw new Error(`Round ${context.round} has no legal draw.`)
      cache.set(key, matchings)
    }
    const value = random()
    if (!Number.isFinite(value) || value < 0 || value >= 1) throw new Error('The random draw must be in [0, 1).')
    return matchings[Math.floor(value * matchings.length)].map((pair): Pair => [...pair])
  })
}
