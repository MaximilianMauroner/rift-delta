import type { SnapshotCheckpointOption } from '../../domains/rankings/types'
import { rankingScopePeriod } from '../../domains/rankings/read'
import { formatDate } from '../../shared/display'
import type { ReactNode } from 'react'
import type { SegmentedOption } from '../../components/ui/segmented'
import { checkpointName } from '../../browser/rankings/checkpointLabels'
import './scopeBar.css'

export type PendingCheckpoint = { id: string; label: string }

const FULL_YEAR = 'full-year'

/**
 * How fresh the page is: the last result in scope and the publication date.
 * Shown next to the scope summary, so it stays visible while the scope
 * controls are folded away.
 */
export function Freshness({ through, published }: { through?: string; published?: string }) {
  if (!through && !published) return null
  return (
    <p className="scope-freshness">
      {through ? <>Results through <b>{formatDate(through)}</b></> : null}
      {through && published ? ' · ' : null}
      {published ? <>Updated {formatDate(published)}</> : null}
    </p>
  )
}

export function ScopeBar({
  seasons,
  activeSeason,
  checkpoints,
  activeCheckpoint,
  pendingCheckpoint,
  seasonOnly,
  scopeThroughDate,
  publishedAt,
  onSelectSeason,
  onSelectCheckpoint,
  onIntent,
  leagues,
  freshness = true,
}: {
  seasons: string[]
  activeSeason?: string
  checkpoints: SnapshotCheckpointOption[]
  activeCheckpoint?: string
  pendingCheckpoint?: PendingCheckpoint
  seasonOnly?: boolean
  /** Latest rated match inside the selected scope. */
  scopeThroughDate?: string
  publishedAt?: string
  onSelectSeason: (season: string) => void
  onSelectCheckpoint: (checkpointId: string | undefined) => void
  onIntent?: (checkpointId: string | undefined) => void
  /** League plates, where the view filters by league. */
  leagues?: ReactNode
  /** False where a Freshness line already sits beside the scope summary. */
  freshness?: boolean
}) {
  const season = activeSeason ?? 'All'
  const showSplits = season !== 'All' && checkpoints.length > 0
  const active = checkpoints.find((entry) => entry.id === activeCheckpoint)
  const options: SegmentedOption<string>[] = [
    { value: FULL_YEAR, label: 'Full year' },
    ...checkpoints.map((checkpoint) => ({
      value: checkpoint.id,
      label: checkpointName(checkpoint),
      title: rankingScopePeriod(season, checkpoint),
      marker: checkpoint.ongoing ? <LiveMarker /> : undefined,
    })),
    ...(pendingCheckpoint ? [{ value: pendingCheckpoint.id, label: pendingCheckpoint.label, title: `${pendingCheckpoint.label} has no published checkpoint yet.`, disabled: true }] : []),
  ]
  const selection = season === 'All' ? 'all seasons' : active ? `${season}, ${checkpointName(active)}` : `${season}, full year`

  return (
    <div className="ranking-period" role="group" aria-label="Ranking period">
      <div className="scope-group" role="group" aria-label="Season">
        {seasons.map((value) => (
          <button key={value} type="button" className="plate" aria-pressed={season === value} onClick={() => onSelectSeason(value)}>
            {value === 'All' ? 'All seasons' : value}
          </button>
        ))}
      </div>
      {showSplits ? (
        <div className="scope-group" role="group" aria-label={`${season} period`}>
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              className="plate"
              aria-pressed={(activeCheckpoint ?? FULL_YEAR) === option.value}
              disabled={option.disabled}
              title={option.title}
              onClick={() => onSelectCheckpoint(option.value === FULL_YEAR ? undefined : option.value)}
              onPointerEnter={onIntent ? () => onIntent(option.value === FULL_YEAR ? undefined : option.value) : undefined}
              onFocus={onIntent ? () => onIntent(option.value === FULL_YEAR ? undefined : option.value) : undefined}
            >
              {option.label}
              {option.marker}
            </button>
          ))}
        </div>
      ) : null}
      {leagues}
      <p aria-live="polite">
        <span className="sr-only">Showing {selection}. </span>
        {seasonOnly ? 'Player rankings are available by season only. ' : null}
        {active?.ongoing ? 'In progress. ' : null}
        {active ? <>{formatDate(active.startDate)} – {formatDate(active.endDate)}. </> : null}
        {freshness && scopeThroughDate && scopeThroughDate !== active?.endDate ? <>Results through <b>{formatDate(scopeThroughDate)}</b>.</> : null}
        {freshness && publishedAt ? <span className="max-sm:hidden"> Updated {formatDate(publishedAt)}.</span> : null}
      </p>
    </div>
  )
}

function LiveMarker() {
  return (
    <>
      <span className="plate-live" aria-hidden="true" />
      <span className="sr-only">in progress</span>
    </>
  )
}
