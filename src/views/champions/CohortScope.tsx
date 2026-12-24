import { allRanksGapStart, type ChampionSet } from '../../browser/champions/windows'
import { gameDates, shortDate } from '../../components/periodFormat'
import { regionLabel } from '../../domains/champions/personal'
import type { PublishedCohortMeta } from '../../domains/champions/published'
import { formatInt } from './format'

export function CohortScope({ meta, selected }: { meta: PublishedCohortMeta; selected?: ChampionSet }) {
  const first = selected?.firstStart ?? meta.window.start
  const last = selected?.lastStart ?? meta.window.end
  const weighting = meta.weighting
  const weightTitle = weighting ? [weighting.method, weighting.limits].filter(Boolean).join(' ') : undefined
  const rawGames = weighting?.rawPeriodGames ?? meta.coverage.distinctGames
  const usedGames = meta.coverage.distinctGames
  const hasExcluded = Boolean(weighting?.weighted && (weighting.excludedGames ?? 0) > 0 && rawGames > usedGames)
  const effective = weighting?.weighted ? Math.round(weighting.effectiveGames) : null
  const gapSince = allRanksGapStart(meta, selected)
  const gamesText = weighting?.weighted
    ? hasExcluded
      ? `${formatInt(rawGames)} games (${formatInt(usedGames)} weighted · ≈${formatInt(effective!)} effective)`
      : `${formatInt(rawGames)} games (≈${formatInt(effective!)} effective)`
    : `${formatInt(usedGames)} games`

  return <>
    {selected && selected.kind !== 'patch' && <span title={selected.asOf}>To {shortDate(selected.asOf)} UTC</span>}
    <span>{gamesText} · {gameDates(first, last)}</span>
    {gapSince ? <span title={`All non-apex ranks are actively covered from ${gapSince} onward.`}>All ranks since {shortDate(gapSince)}</span> : null}
    {selected?.heldOutGames ? <span>{formatInt(selected.heldOutGames)} held out</span> : null}
    {weighting ? (
      <span title={weightTitle}>{weighting.weighted ? 'Ladder-weighted' : 'Unweighted'}</span>
    ) : null}
    {meta.source.samplingFrame && <span>{regionLabel(meta.source.samplingFrame.label)}</span>}
    {meta.source.kind === 'synthetic' && <span>Synthetic data</span>}
  </>
}
