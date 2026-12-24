import { z } from 'zod'

const patch = z.string().regex(/^\d+\.\d+$/)
const date = z.iso.datetime()
const windowSet = z.object({
  platform: z.string().regex(/^[A-Z0-9]+$/),
  kind: z.enum(['7d', '14d', '30d', 'patch']),
  patch: patch.nullable(),
  asOf: date,
  patches: z.array(patch),
  firstStart: date.nullable(),
  lastStart: date.nullable(),
  eligibleGames: z.int().nonnegative(),
  heldOutGames: z.int().nonnegative(),
  available: z.boolean(),
  reason: z.string().nullable(),
  indexUrl: z.string().nullable(),
  /** Rates follow the ranked ladder. Missing in inventories from before the weighting. */
  weighted: z.boolean().optional(),
})
export type InventorySet = z.infer<typeof windowSet>

function validCoverage(set: InventorySet, minGames: number) {
  if (!set.firstStart || !set.lastStart || set.eligibleGames < minGames || !set.patches.length) return false
  const first = Date.parse(set.firstStart)
  const last = Date.parse(set.lastStart)
  const cutoff = Date.parse(set.asOf)
  if (first > last || last >= cutoff) return false
  if (set.kind === 'patch') return set.patches.length === 1 && set.patches[0] === set.patch
  const days = parseInt(set.kind)
  return first >= cutoff - days * 86_400_000
}

/** The nightly job publishes to a/ and b/ in turn, so a reader never sees a half-updated set. */
export const CHAMPION_DATA_ROOTS = ['/data/champions/', '/data/champions/a/', '/data/champions/b/']

export function parseInventory(input: unknown) {
  const { sets, asOf, minGames } = z.object({
    asOf: date, minGames: z.int().positive(), sets: z.array(windowSet).min(1),
  }).parse(input)
  const seen = new Set<string>()
  for (const set of sets) {
    const url = set.platform + '/' + (set.patch ?? set.kind) + '/index.json'
    if (seen.has(url) || set.platform === 'ALL' || set.asOf !== asOf || (set.kind === 'patch') !== Boolean(set.patch)
      || (set.available && (!CHAMPION_DATA_ROOTS.some(root => set.indexUrl === root + url) || !validCoverage(set, minGames)))) {
      throw new Error('Champion statistics and coverage do not agree.')
    }
    seen.add(url)
  }
  return sets
}
