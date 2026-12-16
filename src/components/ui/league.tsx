import type { CSSProperties } from 'react'
import { leagueColor } from '../../shared/teamColor'
import { cn } from '../../shared/utils'

export function LeagueDot({ league }: { league: string }) {
  return <span className="league-dot" style={{ '--league-color': leagueColor(league) } as CSSProperties} aria-hidden="true" />
}

export function RegionBadge({ region, size = 'md' }: { region: string; size?: 'sm' | 'md' }) {
  return (
    <span className={cn('league-label', size === 'sm' && 'text-xs')}>
      <LeagueDot league={region} />
      {region.toUpperCase()}
    </span>
  )
}
