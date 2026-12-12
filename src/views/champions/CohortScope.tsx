import type { ChampionSet } from '../../browser/champions/windows'
import { gameDates, shortDate } from '../../components/periodFormat'
import { regionLabel } from '../../domains/champions/personal'
import type { PublishedCohortMeta } from '../../domains/champions/published'
import { formatInt } from './format'

export function CohortScope({ meta, selected }: { meta: PublishedCohortMeta; selected?: ChampionSet }) {
  const first = selected?.firstStart ?? meta.window.start
  const last = selected?.lastStart ?? meta.window.end
  return <>
    {selected && selected.kind !== 'patch' && <span title={selected.asOf}>To {shortDate(selected.asOf)} UTC</span>}
    <span>{formatInt(meta.coverage.distinctGames)} games · {gameDates(first, last)}</span>
    {selected?.heldOutGames ? <span>{formatInt(selected.heldOutGames)} held out</span> : null}
    {meta.source.samplingFrame && <span>{regionLabel(meta.source.samplingFrame.label)}</span>}
    {meta.source.kind === 'synthetic' && <span>Synthetic data</span>}
  </>
}
