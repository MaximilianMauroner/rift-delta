import { useState } from 'react'
import { championIconUrl, championIconUrlById, championInitials } from '../../browser/branding/championIcons'
import type { PublishedChampionCatalogEntry } from '../../domains/champions/published'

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
  const iconPatch = patch.split(', ').at(-1) ?? patch
  const url = champion.ddragonId
    ? championIconUrlById(champion.ddragonId, iconPatch)
    : championIconUrl(champion.name, iconPatch)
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
