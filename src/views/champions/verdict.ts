import { verdictFor, type Verdict } from '../../shared/verdict'
import type { PublishedSupportedCell } from '../../domains/champions/published'

/**
 * The one place that decides whether a champion number is clear.
 *
 * A win rate is clear when its 95% interval excludes 50%. A matchup or synergy
 * cell is clear when its 95% interval excludes the cell's own baseline, the
 * split both overall win rates predict. Nothing here reads a point estimate.
 */
export function rateVerdict(wilson95: readonly [number, number] | null, enough: boolean): Verdict {
  return verdictFor(wilson95, 0.5, enough)
}

export function pairVerdict(cell: Pick<PublishedSupportedCell, 'wilson95' | 'expectedProbability'>): Verdict {
  return verdictFor(cell.wilson95, cell.expectedProbability)
}

/** Distance from the baseline to the near end of the interval. Positive only for a clear edge. */
export function edgeMargin(cell: PublishedSupportedCell): number {
  return cell.wilson95[0] - cell.expectedProbability
}

/** Distance from the baseline to the far end of the interval. Negative only for a clear loss. */
export function lossMargin(cell: PublishedSupportedCell): number {
  return cell.wilson95[1] - cell.expectedProbability
}

export const RATE_WORDS: Partial<Record<Verdict, string>> = {
  edge: 'Wins more than half',
  loss: 'Wins less than half',
}
