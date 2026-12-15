import { useState } from 'react'
import {
  championAsset,
  itemAsset,
  runeAsset,
  shardAsset,
  spellAsset,
  type CoachAsset,
} from '../../browser/branding/coachIcons'

type IconSize = 'xs' | 'sm' | 'md' | 'lg'

const CHAMPION_PX: Record<IconSize, number> = {
  xs: 18,
  sm: 24,
  md: 32,
  lg: 38,
}

export function ChampionIcon({
  championId,
  patch,
  size = 'md',
  muted = false,
}: {
  championId: number | null
  patch?: string | null
  size?: IconSize
  muted?: boolean
}) {
  const px = CHAMPION_PX[size]
  const [failedUrl, setFailedUrl] = useState('')

  if (championId === null) {
    return (
      <span
        className={`draft-champ-icon draft-champ-icon-${size} draft-champ-icon-empty`}
        aria-hidden="true"
      />
    )
  }

  const asset = championAsset(championId, patch)
  const showImage = Boolean(asset.iconUrl && asset.iconUrl !== failedUrl)

  return (
    <span
      className={`draft-champ-icon draft-champ-icon-${size}${muted ? ' draft-champ-icon-muted' : ''}`}
      title={asset.name}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          src={asset.iconUrl}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          onError={() => setFailedUrl(asset.iconUrl ?? '')}
        />
      ) : (
        <span className="draft-icon-fallback">{asset.initials ?? '?'}</span>
      )}
    </span>
  )
}

export type SetupAssetKind = 'rune' | 'shard' | 'spell' | 'item'

function resolveSetupAsset(kind: SetupAssetKind, value: string, patch?: string | null): CoachAsset {
  switch (kind) {
    case 'rune':
      return runeAsset(value)
    case 'shard':
      return shardAsset(value)
    case 'spell':
      return spellAsset(value, patch)
    case 'item':
      return itemAsset(value, patch)
  }
}

function AssetBadgeIcon({
  asset,
  kind,
  keystone,
}: {
  asset: CoachAsset
  kind: SetupAssetKind
  keystone: boolean
}) {
  const [failedUrl, setFailedUrl] = useState('')
  const showImage = Boolean(asset.iconUrl && asset.iconUrl !== failedUrl)
  const px = keystone ? 28 : kind === 'item' ? 26 : kind === 'spell' ? 24 : kind === 'rune' ? 22 : 18
  const shape = kind === 'rune' || kind === 'shard' ? 'round' : 'square'

  return (
    <span
      className={`draft-asset-icon draft-asset-icon-${shape} draft-asset-icon-${kind}${keystone ? ' draft-asset-icon-keystone' : ''}`}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          src={asset.iconUrl}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          onError={() => setFailedUrl(asset.iconUrl ?? '')}
        />
      ) : (
        <span className="draft-icon-fallback">
          {asset.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()}
        </span>
      )}
    </span>
  )
}

export function SetupChoiceStrip({
  kind,
  choices,
  patch,
  keystoneFirst = false,
  sequential = false,
}: {
  kind: SetupAssetKind
  choices: readonly string[]
  patch?: string | null
  keystoneFirst?: boolean
  sequential?: boolean
}) {
  return (
    <ul className="draft-choice-strip">
      {choices.map((raw, index) => {
        const asset = resolveSetupAsset(kind, raw, patch)
        const isKeystone = keystoneFirst && index === 0
        return (
          <li key={`${kind}-${index}-${raw}`} className="draft-choice-item">
            {sequential && index > 0 && (
              <span className="draft-choice-arrow" aria-hidden="true">→</span>
            )}
            <span className={`draft-choice-chip${isKeystone ? ' draft-choice-chip-keystone' : ''}`} title={asset.name}>
              <AssetBadgeIcon asset={asset} kind={kind} keystone={isKeystone} />
              <span className="draft-choice-label">{asset.name}</span>
            </span>
          </li>
        )
      })}
    </ul>
  )
}
