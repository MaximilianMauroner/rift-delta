import { verdictFor, type Verdict } from '../../shared/verdict'
import type { PublishedSupportedCell } from '../../domains/champions/published'

/**
 * The one place that decides whether a champion number is clear.
 *
 * A win rate is clear when its 95% interval, widened for repeated players,
 * excludes 50%. A matchup or synergy cell is clear when its shrunken 95%
 * interval excludes zero, which the publisher records as `evidence`. Nothing
 * here reads a point estimate.
 */
export function rateVerdict(wilson95: readonly [number, number] | null, enough: boolean): Verdict {
  return verdictFor(wilson95, 0.5, enough)
}

const PAIR_VERDICT: Record<PublishedSupportedCell['evidence'], Verdict> = {
  above: 'edge',
  below: 'loss',
  unclear: 'close',
}

export function pairVerdict(cell: Pick<PublishedSupportedCell, 'evidence'>): Verdict {
  return PAIR_VERDICT[cell.evidence]
}

export const RATE_WORDS: Partial<Record<Verdict, string>> = {
  edge: 'Wins more than half',
  loss: 'Wins less than half',
}
