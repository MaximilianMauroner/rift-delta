import { z } from 'zod'
import { GAME_ROLES, type GameStateDatasetSummary } from '../../domains/game-state/artifacts'

const point = z.object({ minute: z.int().positive(), low: z.number(), high: z.number() })
const entries = z.array(z.object({
  reliability: z.object({ status: z.string(), validated: z.boolean() }).optional(),
  championId: z.int().positive(), championName: z.string(), role: z.enum(GAME_ROLES), matches: z.int().nonnegative(),
  strength: z.array(point.extend({ value: z.number(), games: z.number() })),
  win: z.array(point.extend({ p: z.number().min(0).max(1), running: z.number() })),
})).min(1)
const strengthSchema = z.object({
  version: z.literal('strength-2'), status: z.enum(['exploratory', 'published']), patch: z.string(),
  platform: z.string(), games: z.number(), entries,
  strata: z.object({ behind: entries.optional(), even: entries.optional(), ahead: entries.optional() }).optional(),
})
export type StrengthData = z.infer<typeof strengthSchema>
type Entry = StrengthData['entries'][number]

export async function loadStrength(signal: AbortSignal, dataset: Pick<GameStateDatasetSummary, 'datasetId' | 'patch' | 'platform'>) {
  const response = await fetch('/data/game-state/' + encodeURIComponent(dataset.datasetId) + '/preview-strength.json', { signal })
  // Only an unpublished file means there is no strength data. Other failures offer Retry.
  if (response.status === 404 || response.status === 410) return
  if (!response.ok) throw new Error(`Strength data failed with HTTP ${response.status}`)
  // The dev server answers a missing file with the app's HTML.
  if (!response.headers.get('content-type')?.includes('json')) return
  const data = strengthSchema.parse(await response.json())
  if (data.platform === dataset.platform && data.patch === dataset.patch) return data
}

export function strengthStatus(entry: Pick<Entry, 'reliability'>) {
  if (entry.reliability?.validated === true) return null
  return entry.reliability?.status === 'uncertain-shape' ? 'Shape uncertain' : 'Unvalidated'
}

type Curve = Pick<Entry, 'championName' | 'matches' | 'reliability'> & { curve: { minute: number; p: number }[] }

export function championOrder(win: boolean, order: string, minute: number) {
  const value = (row: Curve) => row.curve.find(point => point.minute === minute)?.p ?? -Infinity
  return (a: Curve, b: Curve) => {
    const byName = a.championName.localeCompare(b.championName)
    if (order === 'games') return b.matches - a.matches || byName
    if (order === 'name') return byName
    if (!win) {
      const first = a.reliability?.validated === true
      const second = b.reliability?.validated === true
      if (!first || !second) return Number(second) - Number(first) || byName
    }
    return value(b) - value(a) || byName
  }
}

export function winChanceGap(first?: number, second?: number) {
  if (first === undefined || second === undefined) return null
  return (first - second) * 100
}

export function winChange(curve: Entry['win']) {
  const reference = curve.find(point => point.minute === 15)
  return reference ? curve.map(point => ({ ...point, p: point.p - reference.p })) : []
}
