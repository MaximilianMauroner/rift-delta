import { useState } from 'react'
import { bands, type Strata } from '../../browser/game-state/strata'

export function useStateFilter<T>(base: T, strata?: Strata<T>) {
  const [selected, setSelected] = useState<'all' | typeof bands[number]>('all')
  const options = bands.filter(band => strata?.[band])
  const filter = options.length > 0 && <div role="group" aria-label="Team position" className="scale-options">
    <button aria-pressed={selected === 'all'} onClick={() => setSelected('all')}>All states</button>
    {options.map(band => <button key={band} aria-pressed={selected === band} onClick={() => setSelected(band)}>
      {band[0].toUpperCase() + band.slice(1)}
    </button>)}
  </div>
  return { data: selected === 'all' ? base : strata?.[selected] ?? base, filter }
}
