import { isRole } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { currentAddress, currentQuery, readMode, routeHref, writeAddress } from '../navigation'

export interface ChampionsRouteState {
  role: Role
  championId: number | null
  blind?: boolean
  view?: string
  rank?: string
}

export function readChampionsRouteState(): ChampionsRouteState {
  const params = currentQuery()
  const rawRole = params.get('role')?.toUpperCase()
  const role: Role = isRole(rawRole) ? rawRole : ROLES[0]!
  const rawChamp = Number(params.get('champion'))
  const championId = Number.isInteger(rawChamp) && rawChamp > 0 ? rawChamp : null
  const view = params.get('view') ?? 'games'
  return { role, championId, blind: view === 'blind', view, rank: params.get('rank') ?? '' }
}

export function championsHref(state: Partial<ChampionsRouteState> & { role: Role }): string {
  const params = new URLSearchParams()
  params.set('role', state.role)
  if (state.blind) params.set('view', 'blind')
  else if (state.view && state.view !== 'games') params.set('view', state.view)
  if (state.rank) params.set('rank', state.rank)
  if (state.championId && Number.isInteger(state.championId) && state.championId > 0) {
    params.set('champion', String(state.championId))
  }
  if (readMode() === 'champions') {
    const query = currentQuery()
    for (const key of ['period', 'region']) {
      const value = query.get(key)
      if (value) params.set(key, value)
    }
  }
  return routeHref('champions', params)
}

export function navigateChampions(state: Partial<ChampionsRouteState> & { role: Role }, method: 'push' | 'replace' = 'push') {
  const next = championsHref(state)
  if (typeof window !== 'undefined' && currentAddress() !== next) {
    writeAddress(next, method)
  }
}
