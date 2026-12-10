import type { SnapshotCheckpointOption } from '../../domains/rankings/types'
import { rankingScopePeriod } from '../../domains/rankings/read'
import { formatDate } from '../../shared/display'
import type { ReactNode } from 'react'
import type { SegmentedOption } from '../../components/ui'

export type PendingCheckpoint = { id: string; label: string }

const FULL_YEAR = 'full-year'

/**
 * Season, split and league scope, as plates plus one sentence.
 *
 * Exactly one plate per group is ink, and that plate is the choice. The
 * sentence beside them gives the selected window, how far an ongoing split has reached, the date of the latest rated
 * match and the publication date. Nothing here hides behind a hover.
 */
export function ScopeBar({
  seasons,
  activeSeason,
  checkpoints,
  activeCheckpoint,
  pendingCheckpoint,
  throughDate,
  scopeThroughDate,
  publishedAt,
  onSelectSeason,
  onSelectCheckpoint,
  onIntent,
  leagues,
}: {
  seasons: string[]
  activeSeason?: string
  checkpoints: SnapshotCheckpointOption[]
  activeCheckpoint?: string
  pendingCheckpoint?: PendingCheckpoint
  /** Latest rated match overall, used for the ongoing split's progress. */
  throughDate?: string
  /** Latest rated match inside the selected scope. */
  scopeThroughDate?: string
  publishedAt?: string
  onSelectSeason: (season: string) => void
  onSelectCheckpoint: (checkpointId: string | undefined) => void
  onIntent?: (checkpointId: string | undefined) => void
  /** League plates, where the view filters by league. */
  leagues?: ReactNode
}) {
  const season = activeSeason ?? 'All'
  const showSplits = season !== 'All' && checkpoints.length > 0
  const active = checkpoints.find((entry) => entry.id === activeCheckpoint)
  const progress = active?.ongoing ? checkpointProgress(active, throughDate) : undefined
  const options: SegmentedOption<string>[] = [
    { value: FULL_YEAR, label: 'Full year' },
    ...checkpoints.map((checkpoint) => ({
      value: checkpoint.id,
      label: checkpoint.label,
      marker: checkpoint.ongoing ? <LiveMarker /> : undefined,
    })),
    ...(pendingCheckpoint ? [{ value: pendingCheckpoint.id, label: pendingCheckpoint.label, title: `${pendingCheckpoint.label} has not started yet.`, disabled: true }] : []),
  ]
  const selection = season === 'All' ? 'all seasons' : active ? `${season}, ${active.label}` : `${season}, full year`

  return (
    <div className="scope" role="group" aria-label="Ranking period">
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
      <p className="scope-note" aria-live="polite">
        <span>
          <span className="sr-only">Showing {selection}. </span>
          {season === 'All' ? null : <>{rankingScopePeriod(season, active)}{progress === undefined ? '. ' : `, ${progress}% of its dates played. `}</>}
          {scopeThroughDate ? <>Results through <b>{formatDate(scopeThroughDate)}</b>.</> : null}
          {publishedAt ? <span className="max-sm:hidden"> Updated {formatDate(publishedAt)}.</span> : null}
        </span>
      </p>
    </div>
  )
}

function LiveMarker() {
  return (
    <>
      <span className="plate-live" aria-hidden="true" />
      <span className="sr-only">live</span>
    </>
  )
}

/**
 * How far through an ongoing split the published data reaches, as a percentage
 * clamped to 0-100. Returns undefined when the dates cannot support an honest
 * answer, so the caller leaves the progress out.
 */
function checkpointProgress(checkpoint: SnapshotCheckpointOption, throughDate?: string) {
  if (!throughDate) return undefined
  const start = Date.parse(checkpoint.startDate)
  const end = Date.parse(checkpoint.endDate)
  const through = Date.parse(throughDate)
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(through)) return undefined
  if (end <= start) return undefined
  return Math.max(0, Math.min(100, Math.round(((through - start) / (end - start)) * 100)))
}
