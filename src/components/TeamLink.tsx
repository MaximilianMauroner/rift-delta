import type { ReactNode } from 'react'
import { isKnownScope, scopedHref, useAddressParam } from '../browser/navigation'
import { routeHref } from '../shared/routes'
import { cn } from '../shared/utils'

/** Opens the team on Team rankings. Takes a ranking team id or a team name;
 *  the rankings page matches a name to its team. The period in the address goes
 *  along, because a new tab knows nothing else about it. */
function teamHref(team: string, scope: string | null) {
  const query = new URLSearchParams({ teamDetail: team })
  return isKnownScope(scope) ? scopedHref('rankings', scope, query) : routeHref('rankings', query)
}

export function TeamLink({ team, className, children }: { team: string; className?: string; children: ReactNode }) {
  const scope = useAddressParam('scope')
  return <a className={cn('team-link', className)} href={teamHref(team, scope)}>{children}</a>
}
