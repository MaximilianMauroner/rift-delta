/** Wilson score limits for a proportion, positive (possibly effective) sample size and chosen z. */
export function wilsonInterval(p: number, n: number, z: number): [number, number] {
  const denominator = 1 + z * z / n
  const center = (p + z * z / (2 * n)) / denominator
  const radius = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator
  return [Math.max(0, center - radius), Math.min(1, center + radius)]
}

/** Type-7 sample quantile, with q in [0, 1] and a nonempty ascending sample. */
export function sortedQuantile(sorted: readonly number[], q: number): number {
  const index = (sorted.length - 1) * q
  const low = Math.floor(index)
  const high = Math.ceil(index)
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low)
}
