import type { Verdict } from '../../shared/verdict'
import type { PublishedSupportedCell, PublishedTierRow } from '../../domains/champions/published'

/**
 * The one place that decides whether a champion number is clear.
 *
 * A champion's win rate is clear when the publisher's test against 50% passes
 * Benjamini-Hochberg control over every supported row (`versusHalf`). A row
 * whose interval clears 50% but fails that control is not clear. A matchup or
 * synergy cell is clear when its shrunken 95% interval excludes zero, which the
 * publisher records as `evidence`. Nothing here reads a point estimate.
 */
export function tierVerdict(row: Pick<PublishedTierRow, 'supported' | 'versusHalf'>): Verdict {
  if (!row.supported || !row.versusHalf) return 'thin'
  return row.versusHalf.verdict === 'above' ? 'edge' : row.versusHalf.verdict === 'below' ? 'loss' : 'close'
}

/** The interval clears 50% on its own, whatever the correction says. */
export function clearsHalf(wilson95: readonly [number, number] | null): boolean {
  return wilson95 !== null && (wilson95[0] > 0.5 || wilson95[1] < 0.5)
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
