import { useCallback } from 'react'
import { loadInventory, loadWindow, selectWindow, type ChampionSet } from '../../browser/champions/windows'
import { loadChampionsIndex } from '../../browser/champions/championData'
import { useTimeFilter } from '../../browser/useTimeFilter'
import { useResource } from '../../browser/useResource'
import { gameDates, periodLabel, shortDate } from '../../components/periodFormat'
import { TimeScope } from '../../components/TimeScope'
import { Select } from '../../components/ui/select'
import { regionLabel, regionName } from '../../domains/champions/personal'
import { formatInt } from './format'

function useWindowIndex(selected: ChampionSet | undefined, enabled: boolean) {
  const load = useCallback((signal: AbortSignal) => selected ? loadWindow(selected, signal) : loadChampionsIndex(signal), [selected])
  return useResource(enabled ? load : undefined, 'Champion statistics could not be loaded.')
}

export function useChampionPeriod() {
  const { period, filter, setPeriod } = useTimeFilter('champions')
  const inventory = useResource(loadInventory, 'Could not load available periods.')
  const sets = inventory.state.status === 'ready' ? inventory.state.data : []
  const singleIndex = !sets.length
  const { choices, regions, selectedRegion, selected, preferred, value } = selectWindow(sets, filter, period)
  const index = useWindowIndex(selected, inventory.state.status === 'ready' && (singleIndex || Boolean(selected?.available)))
  const meta = index.state.status === 'ready' ? index.state.data.meta : undefined
  const region = selectedRegion ?? (meta && regionName(meta.scope.platform))
  const active = value || meta?.scope.patch || ''
  const fallback = preferred?.patch ?? preferred?.kind ?? meta?.scope.patch
  const unavailable = singleIndex
    ? meta && (active !== meta.scope.patch || region !== regionName(meta.scope.platform))
    : !selected?.available
  const options = choices.map(set => ({
    value: set.patch ?? set.kind,
    reason: set.available ? undefined : set.reason ?? 'No eligible games.',
  }))
  if (singleIndex && meta) {
    const reason = 'Day windows are not available for this region yet.'
    options.push({ value: '7d', reason }, { value: '30d', reason }, { value: meta.scope.patch, reason: undefined })
  }
  const state = inventory.state.status === 'ready' ? index.state : inventory.state
  const retry = inventory.state.status === 'ready' ? index.retry : inventory.retry
  const controls = <div className="champion-period">
    <div className="period-controls">
      {regions.length > 1 ? <Select aria-label="Region" value={region} onChange={event => setPeriod(active, event.target.value)}>
        {regions.map(name => <option key={name}>{name}</option>)}
      </Select> : <strong>{region}</strong>}
      <TimeScope options={options} value={active} onChange={next => setPeriod(next, region)} />
    </div>
    <div className="period-coverage">
      {selected && selected.kind !== 'patch' && <span>To {shortDate(selected.asOf)} UTC</span>}
      {!unavailable && meta && <>
        <span>{formatInt(meta.coverage.distinctGames)} games · {gameDates(selected?.firstStart ?? meta.window.start, selected?.lastStart ?? meta.window.end)}</span>
        {selected?.heldOutGames ? <span>{formatInt(selected.heldOutGames)} held out</span> : null}
        {meta.source.samplingFrame && <span>{regionLabel(meta.source.samplingFrame.label)}</span>}
        {meta.source.kind === 'synthetic' && <span>Synthetic data</span>}
      </>}
      {singleIndex && <span>Day windows are not available for this region yet.</span>}
      {!singleIndex && options.filter(option => option.reason).map(option =>
        <span key={option.value}>{periodLabel(option.value)} unavailable · {option.reason}</span>)}
    </div>
  </div>
  return { state, retry, controls, rolling: selected && selected.kind !== 'patch', unavailable: unavailable &&
    <div className="ch-body" role="status">
      <p>{periodLabel(active)} is unavailable for {region}.</p>
      {fallback && <button type="button" onClick={() => setPeriod(fallback, singleIndex && meta ? regionName(meta.scope.platform) : region)}>
        View {periodLabel(fallback)}
      </button>}
    </div> }
}
