export type Verdict = 'edge' | 'loss' | 'close' | 'thin'

/**
 * Reads an interval against its baseline. `enough` is the caller's own sample
 * rule. A verdict is `edge` or `loss` only when the whole interval sits on one
 * side of the baseline.
 */
export function verdictFor(interval: readonly [number, number] | null, baseline: number, enough = true): Verdict {
  if (!enough || !interval) return 'thin'
  if (interval[0] > baseline) return 'edge'
  if (interval[1] < baseline) return 'loss'
  return 'close'
}
