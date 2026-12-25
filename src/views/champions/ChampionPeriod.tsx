import { CalendarDays, Globe2 } from 'lucide-react'
import { useCallback, useMemo } from 'react'
import { loadInventory, loadWindow, selectWindow, windowKey, periodName, type ChampionSet } from '../../browser/champions/windows'
import { loadChampionsIndex } from '../../browser/champions/championData'
import { useTimeFilter } from '../../browser/useTimeFilter'
import { useResource } from '../../browser/useResource'
import { PeriodFilter, RegionFilter } from './ChampionFilters'
import { Button } from '../../components/ui/button'
import { regionName } from '../../domains/champions/personal'
import { formatInt } from './format'

function useWindowIndex(selected: ChampionSet | undefined, enabled: boolean) {
  const load = useCallback((signal: AbortSignal) => selected ? loadWindow(selected, signal) : loadChampionsIndex(signal), [selected])
  return useResource(enabled ? load : undefined, 'Champion statistics could not be loaded.')
}

export function useChampionPeriod() {
  const { period, filter, setPeriod } = useTimeFilter('champions')
  const inventory = useResource(loadInventory, 'Could not load available periods.')
  const sets = inventory.state.status === 'ready' ? inventory.state.data : undefined
  const singleIndex = !sets?.length
  const { choices, regions, selectedRegion, selected, preferred, value } = useMemo(
    () => selectWindow(sets ?? [], filter, period), [sets, filter, period])
  const index = useWindowIndex(selected, inventory.state.status === 'ready' && (singleIndex || Boolean(selected?.available)))
  const meta = index.state.status === 'ready' ? index.state.data.meta : undefined
  const region = selectedRegion ?? (meta && regionName(meta.scope.platform))
  const active = value || meta?.scope.patch || ''
  const fallback = preferred?.patch ?? preferred?.kind ?? meta?.scope.patch
  const unavailable = singleIndex
    ? meta && (active !== meta.scope.patch || region !== regionName(meta.scope.platform))
    : !selected?.available
  const patches = singleIndex && meta ? [meta.scope.patch]
    : [...new Set(sets?.flatMap(set => set.patch ?? []))].sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  const reasons = new Map(choices.map(set => [windowKey(set), set.available ? undefined : set.reason || 'No eligible games.']))
  if (singleIndex && meta) reasons.set(meta.scope.patch, undefined)
  const state = inventory.state.status === 'ready' ? index.state : inventory.state
  const retry = inventory.state.status === 'ready' ? index.retry : inventory.retry
  const pending = state.status === 'loading' ? 'Loading…' : 'Unavailable'
  const controls = <>
    {singleIndex ? <span className="ch-filter-trigger" data-static title={meta && 'Only this region is published'}><Globe2 size={16} aria-hidden /><span>{region ?? pending}</span></span> :
      <RegionFilter regions={regions} value={region ?? ''} onChange={next => setPeriod(active, next)} />}
    {singleIndex && !meta ? <span className="ch-filter-trigger" data-static><CalendarDays size={16} aria-hidden /><span>{active ? periodName(active) : pending}</span></span> :
      <PeriodFilter patches={patches} reasons={reasons} value={active} onChange={next => setPeriod(next, region)} />}
  </>
  const coverage = !unavailable && meta && <div className="period-coverage">
    <span>{formatInt(meta.weighting?.rawPeriodGames ?? meta.coverage.distinctGames)} games</span>
  </div>
  return { state, retry, controls, coverage, hasInventory: !singleIndex, rolling: selected && selected.kind !== 'patch', unavailable: unavailable &&
    <div className="ch-body period-unavailable" role="status">
      <p>{periodName(active)} is unavailable for {region}.</p>
      {selected && <p className="period-coverage">
        {!selected.eligibleGames && selected.heldOutGames > 0 && <span>All {formatInt(selected.heldOutGames)} games held out.</span>}
        <span>{selected.reason}</span>
      </p>}
      {fallback && <Button variant="outline" onClick={() => setPeriod(fallback, singleIndex && meta ? regionName(meta.scope.platform) : region)}>
        View {periodName(fallback)}
      </Button>}
    </div> }
}
