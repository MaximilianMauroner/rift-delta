import { regionLabel } from '../../domains/champions/personal'
import type { ReactNode } from 'react'
import type { PublishedCohortMeta } from '../../domains/champions/published'
import { formatDateRange, formatInt } from './format'

/**
 * Scope plates: the population (the sampling frame when the archive names
 * one), patch and queue, then the game count and collection dates. `end`
 * holds the role tabs.
 */
export function CohortScope({ meta, end }: { meta: PublishedCohortMeta; end?: ReactNode }) {
  const frame = meta.source.samplingFrame
  return (
    <div className="scope-bar">
      <div className="scope" role="group" aria-label="Dataset scope">
        {frame ? (
          <span className="plate">{regionLabel(frame.label)}</span>
        ) : (
          <>
            <span className="plate">{regionLabel(meta.scope.platform)}</span>
            {meta.scope.rankSnapshotLabel ? <span className="plate">{meta.scope.rankSnapshotLabel}</span> : null}
          </>
        )}
        <span className="plate">Patch {meta.scope.patch}</span>
        {meta.source.kind === 'synthetic' ? <span className="plate">Synthetic data</span> : null}
        <span className="scope-note ch-num">
          <span><b>{formatInt(meta.coverage.distinctGames)} games</b>, {formatDateRange(meta.window)}</span>
        </span>
      </div>
      {end ? <div className="scope-end">{end}</div> : null}
    </div>
  )
}
