import { useState, type CSSProperties } from 'react'
import {
  championAsset,
  itemAsset,
  runeAsset,
  runeIdFromValue,
  runeTreeForRunes,
  shardAsset,
  shardIdFromValue,
  spellAsset,
  STAT_SHARD_ROWS,
  type CoachAsset,
  type RuneTreeDef,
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

function TreeGlyph({
  asset,
  selected,
  keystone = false,
  shard = false,
}: {
  asset: CoachAsset
  selected: boolean
  keystone?: boolean
  shard?: boolean
}) {
  const [failedUrl, setFailedUrl] = useState('')
  const showImage = Boolean(asset.iconUrl && asset.iconUrl !== failedUrl)
  const px = keystone ? 36 : shard ? 20 : 28

  return (
    <span
      className={`rune-node${keystone ? ' rune-node-keystone' : ''}${shard ? ' rune-node-shard' : ''}${selected ? ' rune-node-selected' : ' rune-node-dim'}`}
      title={asset.name}
      aria-label={selected ? `${asset.name} (selected)` : asset.name}
      data-selected={selected ? 'true' : 'false'}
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

function TreeHeader({ tree, role }: { tree: RuneTreeDef; role: string }) {
  return (
    <div className="rune-tree-header">
      <span className="rune-tree-emblem" aria-hidden="true">
        <img src={tree.iconUrl} alt="" width={20} height={20} loading="lazy" decoding="async" />
      </span>
      <span className="rune-tree-name">{tree.name}</span>
      <span className="rune-tree-role">{role}</span>
    </div>
  )
}

export function RunePageTree({
  primary,
  secondary,
  shards,
}: {
  primary: readonly string[]
  secondary: readonly string[]
  shards: readonly string[]
}) {
  const primaryTree = runeTreeForRunes(primary)
  const secondaryTree = runeTreeForRunes(secondary)
  const primaryIds = new Set(primary.map(runeIdFromValue).filter((id): id is number => id !== null))
  const secondaryIds = new Set(secondary.map(runeIdFromValue).filter((id): id is number => id !== null))
  const pickedShardIds = shards.map(shardIdFromValue)

  if (!primaryTree || !secondaryTree) {
    return (
      <div className="grid gap-3">
        <div className="draft-setup-group">
          <p className="text-xs text-muted">Primary runes</p>
          <SetupChoiceStrip kind="rune" choices={primary} keystoneFirst />
        </div>
        <div className="draft-setup-group">
          <p className="text-xs text-muted">Secondary runes</p>
          <SetupChoiceStrip kind="rune" choices={secondary} />
        </div>
        <div className="draft-setup-group">
          <p className="text-xs text-muted">Stat shards</p>
          <SetupChoiceStrip kind="shard" choices={shards} />
        </div>
      </div>
    )
  }

  const primaryNames = primary.map((v) => runeAsset(v).name)
  const secondaryNames = secondary.map((v) => runeAsset(v).name)
  const shardNames = shards.map((v) => shardAsset(v).name)

  return (
    <div className="rune-page" aria-label="Recommended rune page">
      <div
        className="rune-tree-card"
        style={{ '--tree-accent': primaryTree.accent } as CSSProperties}
      >
        <TreeHeader tree={primaryTree} role="Primary" />
        <div className="rune-tree-rows">
          {primaryTree.slots.map((slot, rowIndex) => (
            <div
              key={`${primaryTree.id}-${rowIndex}`}
              className={`rune-row${rowIndex === 0 ? ' rune-row-keystone' : ''}`}
            >
              {slot.map((id) => (
                <TreeGlyph
                  key={id}
                  asset={runeAsset(String(id))}
                  selected={primaryIds.has(id)}
                  keystone={rowIndex === 0}
                />
              ))}
            </div>
          ))}
        </div>
        <p className="rune-tree-summary">{primaryNames.join(' · ')}</p>
      </div>

      <div className="rune-side-stack">
        <div
          className="rune-tree-card"
          style={{ '--tree-accent': secondaryTree.accent } as CSSProperties}
        >
          <TreeHeader tree={secondaryTree} role="Secondary" />
          <div className="rune-tree-rows">
            {secondaryTree.slots.slice(1).map((slot, rowIndex) => (
              <div key={`${secondaryTree.id}-${rowIndex + 1}`} className="rune-row">
                {slot.map((id) => (
                  <TreeGlyph
                    key={id}
                    asset={runeAsset(String(id))}
                    selected={secondaryIds.has(id)}
                  />
                ))}
              </div>
            ))}
          </div>
          <p className="rune-tree-summary">{secondaryNames.join(' · ')}</p>
        </div>

        <div className="rune-tree-card rune-shards-card">
          <div className="rune-tree-header">
            <span className="rune-tree-name">Stat shards</span>
          </div>
          <div className="rune-shard-rows">
            {STAT_SHARD_ROWS.map((row, rowIndex) => (
              <div key={`shard-row-${rowIndex}`} className="rune-row rune-row-shards">
                {row.map((id) => (
                  <TreeGlyph
                    key={`${rowIndex}-${id}`}
                    asset={shardAsset(String(id))}
                    selected={pickedShardIds[rowIndex] === id}
                    shard
                  />
                ))}
              </div>
            ))}
          </div>
          <p className="rune-tree-summary">{shardNames.join(' · ')}</p>
        </div>
      </div>
    </div>
  )
}
