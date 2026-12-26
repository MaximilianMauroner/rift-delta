import { SectionSummary } from '../../components/ui/text-toggle'
import { useMemo } from 'react'
import { LeagueDot } from '../../components/ui/league'
import type { RegionStrength } from '../../domains/rankings/read'
import type { RankingSummaryStanding } from '../../domains/rankings/types'
import { formatDate, formatNumber, formatRating } from '../../shared/display'
import { cn } from '../../shared/utils'
import { regionPower } from './compareAnalysisData'

export function TeamBoardRank({
  team,
  rank,
  rawScoreRank,
}: {
  team: RankingSummaryStanding
  rank?: number
  rawScoreRank?: number
}) {
  if (team.eligibility?.eligible === false) {
    return (
      <span className="board-rank-stack inline-flex min-w-0 flex-col items-start gap-1">
        <span className="board-rank board-rank--excluded min-w-0 text-xs font-semibold text-muted tabular-nums">Unranked</span>
        {typeof rawScoreRank === 'number' ? (
          <span className="text-xs text-muted" title="Where the score would place if eligibility checks were ignored.">score #{formatNumber(rawScoreRank)}</span>
        ) : null}
      </span>
    )
  }

  return (
    <span className={cn('board-rank', typeof rank === 'number' && rank <= 3 && 'podium')}>
      {rank ?? '—'}
    </span>
  )
}

/** `asOf` names the date of the scores where the board around them shows another date. */
export function RegionalStrengthTeaser({ regions, href, asOf }: { regions: RegionStrength[]; href?: string; asOf?: string }) {
  const ranked = useMemo(() => [...regions].sort((a, b) => (regionPower(b) ?? 0) - (regionPower(a) ?? 0)), [regions])
  const lead = ranked.length ? regionPower(ranked[0]) : undefined
  if (lead === undefined) return null
  return (
    <details className="board-disclosure" aria-label="Region power scores">
      <SectionSummary>
        <span className="text-base font-semibold">Region power</span>
        <span className="text-xs text-muted">{ranked[0].region} leads at {formatRating(lead)}{asOf ? ` on ${formatDate(asOf)}` : ''}</span>
      </SectionSummary>
      <div className="grid grid-cols-1 gap-px bg-line">
        {ranked.map((region) => (
          <div className="flex min-w-0 items-center gap-3 bg-surface px-4 py-2" key={region.region}>
            <LeagueDot league={region.region} />
            <span className="mr-auto min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs font-semibold text-text">{region.region}</span>
            <strong className="shrink-0 text-sm font-bold text-text tabular-nums">{formatRating(regionPower(region))}</strong>
          </div>
        ))}
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-4 py-3 text-xs leading-[1.35] text-muted">
        Average of each region’s top three ranked teams{asOf ? ` on ${formatDate(asOf)}, not on the event’s last day` : ''}.
        {href ? <a className="text-link min-h-6" href={href}>Open Regions</a> : null}
      </p>
    </details>
  )
}
