import { useState } from 'react'
import { championIconUrl, championIconUrlById, championInitials } from '../../browser/branding/championIcons'
import type { PublishedChampionCatalogEntry, PublishedRoleSummary, PublishedTierRow } from '../../domains/champions/published'
import { HazeBar } from '../../components/matchday'
import { RATE_AXIS, formatInterval, formatPct, formatPp, formatPpRange } from './format'

export function ChampionAvatar({
  champion,
  patch,
  size = 'md',
  eager = false,
}: {
  champion: PublishedChampionCatalogEntry
  patch: string
  size?: 'sm' | 'md' | 'lg'
  eager?: boolean
}) {
  const url = champion.ddragonId
    ? championIconUrlById(champion.ddragonId, patch)
    : championIconUrl(champion.name, patch)
  const [failedUrl, setFailedUrl] = useState<string>()
  const [loadedUrl, setLoadedUrl] = useState<string>()
  const showImage = url !== undefined && failedUrl !== url
  const px = size === 'lg' ? 96 : size === 'sm' ? 28 : 34

  return (
    <span className={`ch-avatar ch-avatar-${size}`} aria-hidden="true">
      <span className={showImage && loadedUrl === url ? 'invisible' : undefined}>
        {championInitials(champion.name)}
      </span>
      {showImage ? (
        <img
          src={url}
          alt=""
          width={px}
          height={px}
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          className={loadedUrl !== url ? 'invisible' : undefined}
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
        />
      ) : null}
    </span>
  )
}

/**
 * Win rate against 50% on the 35% to 65% axis. Solid blue or red only when
 * the whole 95% interval clears 50%; otherwise the plain interval.
 */
export function WhiskerTrack({
  winRate,
  wilson95,
  insufficient,
}: {
  winRate: number | null
  wilson95: [number, number] | null
  insufficient?: boolean
}) {
  if (winRate === null || !wilson95) return null
  return (
    <HazeBar
      className="ch-haze"
      value={winRate}
      low={wilson95[0]}
      high={wilson95[1]}
      min={RATE_AXIS.min}
      max={RATE_AXIS.max}
      thin={insufficient}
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
}: {
  winRate: number | null
  wilson95: [number, number] | null
  insufficient?: boolean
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
      <WhiskerTrack winRate={winRate} wilson95={wilson95} insufficient={insufficient} />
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
  const label = `Physical ${formatPct(physicalShare, 0)}, Magic ${formatPct(magicShare, 0)}, True ${formatPct(trueShare, 0)}`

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
          <span><i className="ch-dmg-phys" />Physical {formatPct(physicalShare)}</span>
          <span><i className="ch-dmg-magic" />Magic {formatPct(magicShare)}</span>
          <span><i className="ch-dmg-true" />True {formatPct(trueShare)}</span>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Blind-pick risk: the shrunken lane matchup spread and its 95% interval, the role's typical spread
 * when the role cannot separate champions, or why it is unresolved.
 */
export function BlindPickCell({ row, laneSpread }: { row: PublishedTierRow; laneSpread: PublishedRoleSummary['laneSpread'] }) {
  const bp = row.blindPick
  if (bp.status === 'role-only' && laneSpread) {
    return (
      <span title={`The data cannot yet separate champions in this role, so no per-champion value is shown. The role's typical lane spread is ${formatPp(laneSpread.faced.typical)}, 95% interval ${formatPpRange(laneSpread.faced.typical95)}.`}>
        <span className="text-muted">Role {formatPp(laneSpread.faced.typical)}</span>
        <span className="ch-subline">not per champion</span>
      </span>
    )
  }
  if (bp.status !== 'estimated' || bp.spread === null || bp.spread95 === null) {
    return (
      <span className="ch-not-enough" title={bp.unresolvedReason ?? undefined}>
        Unresolved
        <span className="ch-subline">{bp.opponents} lane opp., {formatPct(bp.coverage, 0)} cov</span>
      </span>
    )
  }
  return (
    <div title={`Lane matchup spread over the opponents it faced: ${formatPp(bp.spread)}, 95% interval ${formatPp(bp.spread95[0])} to ${formatPp(bp.spread95[1])}${bp.metaSpread !== null ? `. Weighted by opponent pick count instead: ${formatPp(bp.metaSpread)}` : ''}. ${bp.opponents} lane opponents, ${formatPct(bp.coverage, 0)} of lane games.`}>
      <span className="font-semibold text-text">{formatPp(bp.spread)}</span>
      <span className="ch-subline">95% {formatPpRange(bp.spread95)}</span>
    </div>
  )
}
