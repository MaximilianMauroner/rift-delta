import type { GameRole } from '../../domains/game-state/artifacts'

type Estimate = { minute: number; low: number; high: number }
type Reliability = { status: string; validated: boolean }
type Entry = {
  reliability?: Reliability
  championId: number
  championName: string
  role: GameRole
  matches: number
  strength: (Estimate & { value: number; games: number })[]
  win: (Estimate & { p: number; running: number })[]
}
export type StrengthData = { version: string; status: string; patch: string; platform: string; games: number; entries: Entry[] }

export async function loadStrength(signal: AbortSignal) {
  const response = await fetch('/data/game-state/euw1-16.23/preview-strength.json', { signal })
  if (!response.ok) throw new Error('Strength data is unavailable.')
  const data: StrengthData = await response.json()
  if (data.version !== 'strength-2' || data.status !== 'exploratory' || data.platform !== 'EUW1' || data.patch !== '16.23' || !data.entries.length) {
    throw new Error('Strength requires the EUW1 16.23 preview.')
  }
  return data
}

export function strengthStatus(entry: Pick<Entry, 'reliability'>) {
  if (entry.reliability?.validated === true) return null
  return entry.reliability?.status === 'uncertain-shape' ? 'Shape uncertain' : 'Unvalidated'
}

type Curve = Pick<Entry, 'championName' | 'matches' | 'reliability'> & { curve: { p: number }[] }

export function championOrder(win: boolean, order: string, minute: number) {
  return (a: Curve, b: Curve) => {
    const byName = a.championName.localeCompare(b.championName)
    if (order === 'games') return b.matches - a.matches || byName
    if (order === 'name') return byName
    if (!win) {
      const first = a.reliability?.validated === true
      const second = b.reliability?.validated === true
      if (!first || !second) return Number(second) - Number(first) || byName
    }
    return (b.curve[minute - 1]?.p ?? -Infinity) - (a.curve[minute - 1]?.p ?? -Infinity) || byName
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
