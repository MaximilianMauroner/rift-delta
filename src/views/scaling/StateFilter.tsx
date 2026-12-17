import { useState } from 'react'
import { Segmented } from '../../components/ui/segmented'
import { bands, type Strata } from '../../browser/game-state/strata'

export function useStateFilter<T>(base: T, strata?: Strata<T>) {
  const [selected, setSelected] = useState<'all' | typeof bands[number]>('all')
  const options = bands.filter(band => strata?.[band])
  const filter = options.length > 0 && <Segmented ariaLabel="Team position" value={selected} onChange={setSelected}
    options={[{ value: 'all' as const, label: 'All states' }, ...options.map(band => ({ value: band, label: band[0].toUpperCase() + band.slice(1) }))]} />
  return { data: selected === 'all' ? base : strata?.[selected] ?? base, filter }
}
