import type { ReactNode } from 'react'
import { routeHref } from '../shared/routes'
import { cn } from '../shared/utils'

/** Opens the team on Team rankings. Takes a ranking team id or a team name;
 *  the rankings page matches a name to its team. */
function teamHref(team: string) {
  return routeHref('rankings', { teamDetail: team })
}

export function TeamLink({ team, className, children }: { team: string; className?: string; children: ReactNode }) {
  return <a className={cn('team-link', className)} href={teamHref(team)}>{children}</a>
}
