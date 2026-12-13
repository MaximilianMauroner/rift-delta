/** Input positions use the caller's linear scale, including its direction and end padding. */
export function peerDensity(positions: readonly number[]) {
  const n = positions.length
  if (n < 10) return null
  const sorted = positions.toSorted((a, b) => a - b)
  const low = sorted[0], high = sorted[n - 1]
  if (low === high) return null

  // Silverman's robust bandwidth, with the standard deviation for tied quartiles.
  const mean = sorted.reduce((sum, x) => sum + x, 0) / n
  const sd = Math.sqrt(sorted.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (n - 1))
  const iqr = sorted[Math.floor(n * .75)] - sorted[Math.floor(n * .25)]
  const scale = iqr > 0 ? Math.min(sd, iqr / 1.34) : sd
  const bandwidth = Math.max((high - low) / 100, .9 * scale * n ** (-.2))
  const density = (x: number) => sorted.reduce((sum, v) => sum + Math.exp(-.5 * ((x - v) / bandwidth) ** 2), 0)
  const samples = Array.from({ length: 129 }, (_, i) => {
    const x = low + (high - low) * i / 128
    return { x, height: density(x) }
  })
  const peak = Math.max(...samples.map(point => point.height))
  const y = (height: number) => 17 - 14 * height / peak
  const line = samples.map(({ x, height }, i) => (i ? 'L' : 'M') + x.toFixed(3) + ' ' + y(height).toFixed(3)).join('')
  return { line, area: line + 'V17H' + low + 'Z', at: (x: number) => y(density(x)) }
}
