import type { PublishedRoleSummary, PublishedTierRow } from '../../domains/champions/published'
import { HazeBar } from '../../components/matchday'
import { RATE_AXIS, formatCount, formatInterval, formatPct, formatShare, formatPp, formatPpRange } from './format'
import type { ChampionTier } from './ranking'

export function TierMark({ tier }: { tier: ChampionTier | undefined }) {
  return (
    <span className="ch-grade" data-tier={tier} role="img" aria-label={tier ? `${tier} tier` : 'Unrated'}>
      {tier ?? '—'}
    </span>
  )
}

/**
 * Win rate against 50%, with a tighter default axis for population rates. Solid blue or red only when
 * the whole 95% interval clears 50% and the row carries a verdict; `plain`
 * draws the open interval for a row without one.
 */
export function WhiskerTrack({
  winRate,
  wilson95,
  insufficient,
  plain,
  fullScale,
}: {
  winRate: number | null
  wilson95: [number, number] | null
  insufficient?: boolean
  plain?: boolean
  fullScale?: boolean
}) {
  if (winRate === null || !wilson95) return null
  return (
    <HazeBar
      className="ch-haze"
      value={winRate}
      low={wilson95[0]}
      high={wilson95[1]}
      min={fullScale ? 0 : RATE_AXIS.min}
      max={fullScale ? 1 : RATE_AXIS.max}
      thin={insufficient}
      plain={plain}
      label={`Win rate ${formatPct(winRate)}, 95% interval ${formatInterval(wilson95)}. The line marks 50%.`}
    />
  )
}

/**
 * Win rate and its 95% interval beside the bar that draws them.
 */
export function WinRateWhisker({
  winRate,
  wilson95,
  insufficient,
  plain,
  fullScale,
}: {
  winRate: number | null
  wilson95: [number, number] | null
  insufficient?: boolean
  plain?: boolean
  fullScale?: boolean
}) {
  if (winRate === null || !wilson95) {
    return <span className="ch-not-enough">Not enough data</span>
  }

  return (
    <div className="ch-wr-cell ch-num">
      <div className="ch-wr-numbers">
        <span className="ch-wr-point" data-thin={insufficient || undefined}>{formatPct(winRate)}</span>
        <span className="ch-wr-ci" title="95% confidence interval">95% CI {formatInterval(wilson95)}</span>
      </div>
      <WhiskerTrack winRate={winRate} wilson95={wilson95} insufficient={insufficient} plain={plain} fullScale={fullScale} />
    </div>
  )
}

export function DamageSplitBar({
  physicalShare,
  magicShare,
  trueShare,
  large,
  showLegend,
}: {
  physicalShare: number | null
  magicShare: number | null
  trueShare: number | null
  large?: boolean
  showLegend?: boolean
}) {
  if (physicalShare === null || magicShare === null || trueShare === null) {
    return <span className="ch-not-enough">Damage unavailable</span>
  }
  const phys = Math.max(0, physicalShare * 100)
  const magic = Math.max(0, magicShare * 100)
  const truePct = Math.max(0, trueShare * 100)
  const label = `Physical ${formatShare(physicalShare, 0)}, Magic ${formatShare(magicShare, 0)}, True ${formatShare(trueShare, 0)}`

  return (
    <div className="grid gap-1.5">
      <div
        className={large ? 'ch-dmg-bar ch-dmg-bar-lg' : 'ch-dmg-bar'}
        role="img"
        aria-label={label}
        title={label}
      >
        {phys > 0 ? <span className="ch-dmg-phys" style={{ width: `${phys}%` }} /> : null}
        {magic > 0 ? <span className="ch-dmg-magic" style={{ width: `${magic}%` }} /> : null}
        {truePct > 0 ? <span className="ch-dmg-true" style={{ width: `${truePct}%` }} /> : null}
      </div>
      {showLegend ? (
        <div className="ch-dmg-legend ch-num">
          <span><i className="ch-dmg-phys" />Physical {formatShare(physicalShare)}</span>
          <span><i className="ch-dmg-magic" />Magic {formatShare(magicShare)}</span>
          <span><i className="ch-dmg-true" />True {formatShare(trueShare)}</span>
        </div>
      ) : null}
    </div>
  )
}

export function BlindPickCell({ row, laneSpread }: { row: PublishedTierRow; laneSpread: PublishedRoleSummary['laneSpread'] }) {
  const bp = row.blindPick
  if (bp.status !== 'estimated' || bp.spread === null || bp.spread95 === null) {
    return (
      <span className="ch-not-enough" title={bp.unresolvedReason ?? undefined}>
        Unresolved
        <span className="ch-subline">{bp.opponents} lane opp., {formatShare(bp.coverage, 0)} cov</span>
      </span>
    )
  }
  const separable = laneSpread?.separatesChampions ?? false
  const detail = `${formatCount(bp.opponents, 'opponent')} · ${formatShare(bp.coverage, 0)} coverage`
  return (
    <div className="ch-bp" data-separable={separable} title={detail}>
      <span className="ch-bp-value">{formatPp(bp.spread, 2)}</span>
      <span className="ch-subline">95% {formatPpRange(bp.spread95)}</span>
    </div>
  )
}
