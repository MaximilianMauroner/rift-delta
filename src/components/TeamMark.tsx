import { useState } from 'react'
import { teamBrandingFor, teamDisplayCodeFor } from '../data/teamBranding'
import { teamBranding } from '../data/teamBranding.generated'
import { cn } from '../shared/utils'

/** Below these widths a code of that length would drop under 11px, so the mark shows its first letter. */
const HIDE_REST = ['', '', '@max-[0.875rem]:hidden', '@max-[1.25rem]:hidden', '@max-[1.75rem]:hidden']

let namesByLowerCase: Map<string, string> | undefined

/** A source may write a name in another case, such as GIANTX for GiantX. */
function nameInOurCase(team: string) {
  namesByLowerCase ??= new Map(Object.keys(teamBranding).map((name) => [name.toLowerCase(), name]))
  return namesByLowerCase.get(team.toLowerCase()) ?? ''
}

export function TeamMark({
  team,
  code,
  className,
  imageClassName,
  fallback = 'code',
}: {
  team: string
  code?: string
  className?: string
  imageClassName?: string
  /** Marks too small for a code show its first letter when no logo loads. */
  fallback?: 'code' | 'initial'
}) {
  const branding = teamBrandingFor(team) ?? teamBrandingFor(nameInOurCase(team))
  const label = teamDisplayCodeFor(team) ?? branding?.code ?? code ?? team.replace(/\s+/g, '').slice(0, 4).toUpperCase()
  const text = fallback === 'initial' ? label.slice(0, 1) : label
  // Bypass full-resolution copies cached before the icon-sized assets shipped.
  const logo = branding?.logo ? `${branding.logo}?v=icon-128` : undefined
  const treatment = branding?.logoTreatment
  const [failedLogo, setFailedLogo] = useState<string>()
  const [loadedLogo, setLoadedLogo] = useState<string>()
  const showLogo = logo && treatment !== 'code' && failedLogo !== logo

  return (
    <span
      data-slot="team-mark"
      data-team={team}
      className={cn(
        'relative inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md border border-line bg-raised text-xs leading-none font-bold whitespace-nowrap text-text [container-type:inline-size]',
        className,
      )}
      aria-hidden="true"
    >
      <span className={showLogo && loadedLogo === logo ? 'invisible' : undefined} style={{ fontStretch: text.length > 2 ? 'var(--cap-stretch)' : undefined, fontSize: `max(var(--type-2xs), min(1em, ${Math.floor(80 / (0.6 * text.length))}cqi))` }}>{text.slice(0, 1)}<span className={HIDE_REST[Math.min(text.length, 4)]}>{text.slice(1)}</span></span>
      {showLogo ? (
        <img
          className={cn('absolute inset-0 size-full min-h-0 min-w-0 object-contain p-1', loadedLogo !== logo && 'invisible', treatment === 'invert' && 'invert', imageClassName)}
          src={logo}
          alt=""
          width={40}
          height={40}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoadedLogo(logo)}
          onError={() => setFailedLogo(logo)}
        />
      ) : null}
    </span>
  )
}
