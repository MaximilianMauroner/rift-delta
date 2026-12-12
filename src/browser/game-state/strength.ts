import type { GameRole } from '../../domains/game-state/artifacts'

type Estimate = { minute: number; low: number; high: number }
type Entry = {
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
