import { reportEditionPattern } from '../../shared/competition.ts'
import { useSyncExternalStore } from 'react'
import { currentQuery, currentSearch, routeHref, subscribeToVisits, writeAddress } from '../navigation'

export function useTournamentReportAddress() {
  const search = useSyncExternalStore(subscribeToVisits, currentSearch, () => '')
  return new URLSearchParams(search)
}

export type TournamentTab = 'bracket' | 'schedule' | 'swiss' | 'postmortem' | 'checkpoints'

export type TournamentTabContext = {
  schedule?: { address: string; edition?: string }
  reportEdition?: string
}

export function tournamentTabAddress(
  tab: TournamentTab,
  from: TournamentTab,
  query: URLSearchParams,
  context: TournamentTabContext,
) {
  if (tab === 'checkpoints' && from !== 'checkpoints') {
    const next = new URLSearchParams({ view: 'checkpoints' })
    const scope = query.get('scope')
    if (scope) next.set('scope', scope)
    return routeHref('tournaments', next)
  }
  const crossing = (tab === 'postmortem') !== (from === 'postmortem')
  const next = crossing ? new URLSearchParams() : new URLSearchParams(query)
  const scope = query.get('scope')
  if (crossing && scope) next.set('scope', scope)
  if (tab === 'postmortem' && crossing) {
    const edition = query.get('edition') ?? context.schedule?.edition
    const scheduleEvent = query.has('edition') ? null : context.schedule?.address ?? query.get('event')
    if (edition) next.set('edition', edition)
    if (scheduleEvent) next.set('scheduleEvent', scheduleEvent)
  } else if (from === 'postmortem' && crossing) {
    const scheduleEvent = query.get('scheduleEvent')
    const edition = query.get('event') ?? query.get('edition') ?? context.reportEdition
    if (scheduleEvent) next.set('event', scheduleEvent)
    else if (edition && reportEditionPattern.test(edition)) next.set('edition', edition)
  } else if (tab !== 'postmortem' && tab !== from && !next.has('event') && !next.has('edition') && context.schedule) {
    next.set('event', context.schedule.address)
  }
  if (tab !== 'checkpoints') next.delete('compareScope')
  if (tab === 'bracket') next.delete('view')
  else next.set('view', tab)
  return routeHref(tab === 'schedule' ? 'matches' : 'tournaments', next)
}

export function selectTournamentReport(selection: {
  event: string
  team?: string
  player?: string
  changeEdition?: boolean
}) {
  const query = currentQuery()
  if (selection.changeEdition) {
    query.delete('edition')
    query.delete('scheduleEvent')
  }
  query.set('view', 'postmortem')
  query.set('event', selection.event)
  for (const key of ['team', 'player'] as const) {
    if (selection[key]) query.set(key, selection[key])
    else query.delete(key)
  }
  writeAddress(routeHref('tournaments', query), 'navigate')
}
