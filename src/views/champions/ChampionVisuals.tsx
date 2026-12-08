import { useState } from 'react'
import { championIconUrl, championIconUrlById, championInitials } from '../../browser/branding/championIcons'
import type { PublishedChampionCatalogEntry, PublishedTierRow } from '../../domains/champions/published'
import { associationTone, formatInterval, formatPct, formatPp, formatSignedPp, winTone } from './format'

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
  const px = size === 'lg' ? 56 : size === 'sm' ? 24 : 30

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
 * Standalone 50%-anchored Wilson 95% confidence interval whisker bar (35%-65% domain).
 * Colored green/red only when the entire 95% interval clears 50%.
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
  const minDomain = 0.35
  const maxDomain = 0.65
  const toPct = (v: number) => Math.max(0, Math.min(100, ((v - minDomain) / (maxDomain - minDomain)) * 100))
  const left = toPct(wilson95[0])
  const right = toPct(wilson95[1])
  const point = toPct(winRate)
  const tone = insufficient ? 'neutral' : winTone(wilson95)

  return (
    <div
      className="ch-whisker"
      role="img"
      aria-label={`Win rate ${formatPct(winRate)}, Wilson 95% interval ${formatInterval(wilson95)}`}
      title={`Observed ${formatPct(winRate)} · 95% Wilson CI ${formatInterval(wilson95)} · Vertical mark = 50%`}
    >
      <span className="ch-whisker-mid" aria-hidden="true" />
      <span
        className="ch-whisker-span"
        data-tone={tone}
        style={{ left: `${left}%`, width: `${Math.max(1.5, right - left)}%` }}
        aria-hidden="true"
      />
      <span
        className="ch-whisker-dot"
        data-tone={tone}
        style={{ left: `${point}%` }}
        aria-hidden="true"
      />
    </div>
  )
}

/**
 * Win rate + Wilson 95% confidence interval paired with its 50%-anchored whisker bar.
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
  const tone = insufficient ? 'neutral' : winTone(wilson95)

  return (
    <div className="ch-wr-cell ch-num">
      <div className="ch-wr-numbers">
        {insufficient ? (
          <span className="ch-not-enough">Not enough data</span>
        ) : (
          <span className="ch-wr-point" data-tone={tone}>{formatPct(winRate)}</span>
        )}
        <span className="ch-wr-ci" title="Wilson 95% confidence interval">
          {insufficient ? `${formatPct(winRate)} (${formatInterval(wilson95)})` : `95% CI ${formatInterval(wilson95)}`}
        </span>
      </div>
      <WhiskerTrack winRate={winRate} wilson95={wilson95} insufficient={insufficient} />
    </div>
  )
}

/**
 * Centered 0 pp baseline-adjusted association bar (+/-15 pp visual scale).
 * With `evidence`, color follows whether the shrunken 95% interval excludes zero.
 */
export function AssociationBar({
  association,
  evidence,
  title,
}: {
  association: number
  evidence?: 'above' | 'below' | 'unclear'
  title?: string
}) {
  const maxScale = 0.15
  const widthPct = Math.min(100, (Math.abs(association) / maxScale) * 100)
  const tone = evidence === undefined
    ? associationTone(association)
    : evidence === 'above' ? 'up' : evidence === 'below' ? 'down' : 'neutral'

  return (
    <div className="ch-assoc-wrap ch-num" title={title ?? `Baseline-adjusted association: ${formatSignedPp(association)}`}>
      <span className="ch-assoc-val" data-tone={tone}>{formatSignedPp(association)}</span>
      <span className="ch-assoc-axis" aria-hidden="true">
        <span className="ch-assoc-neg">
          {association < 0 ? <i style={{ width: `${widthPct}%` }} /> : null}
        </span>
        <span className="ch-assoc-pos">
          {association > 0 ? <i style={{ width: `${widthPct}%` }} /> : null}
        </span>
      </span>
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

/** Blind-pick risk: the 95% upper bound of the lane matchup spread, or why it is unresolved. */
export function BlindPickCell({ row }: { row: PublishedTierRow }) {
  const bp = row.blindPick
  if (bp.status !== 'estimated' || bp.spread === null || bp.spread95 === null) {
    return (
      <span className="ch-not-enough" title={bp.unresolvedReason ?? undefined}>
        Unresolved
        <span className="ch-subline">{bp.opponents} lane opp. · {formatPct(bp.coverage, 0)} cov</span>
      </span>
    )
  }
  return (
    <div title={`Lane matchup spread: estimate ${formatPp(bp.spread)}, 95% interval ${formatPp(bp.spread95[0])} to ${formatPp(bp.spread95[1])}`}>
      <span className="font-semibold text-text">≤ {formatPp(bp.spread95[1])}</span>
      <span className="ch-subline">est. {formatPp(bp.spread)} · {bp.opponents} opp. · {formatPct(bp.coverage, 0)} cov</span>
    </div>
  )
}
