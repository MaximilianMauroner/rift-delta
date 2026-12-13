export const bands = ['behind', 'even', 'ahead'] as const
export type Band = typeof bands[number]
export type Strata<T> = Partial<Record<Band, T>>

export function inBand<T>(base: T, strata: Strata<T> | undefined, band: Band) {
  return strata?.[band] ?? (band === 'even' ? base : undefined)
}
