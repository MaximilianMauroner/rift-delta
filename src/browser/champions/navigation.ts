import { isRole } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { currentAddress, currentQuery, readMode, routeHref, writeAddress } from '../navigation'

export interface ChampionsRouteState {
  role: Role
  allRoles?: boolean
  find?: string
  championId: number | null
  blind?: boolean
  view?: string
  rank?: string
  /** The champion whose curve is shown in Early or late, so Back shows it again. */
  pick?: number
}

export function readChampionsRouteState(): ChampionsRouteState {
  const params = currentQuery()
  const rawRole = params.get('role')?.toUpperCase()
  const role: Role = isRole(rawRole) ? rawRole : ROLES[0]!
  const rawChamp = Number(params.get('champion'))
  const championId = Number.isInteger(rawChamp) && rawChamp > 0 ? rawChamp : null
  const rawPick = Number(params.get('pick'))
  const view = params.get('view') ?? 'games'
  return {
    role, allRoles: rawRole === '*' && view === 'games' && !championId,
    championId, blind: view === 'blind', view, rank: params.get('rank') ?? '', find: params.get('find') ?? '',
    pick: view === 'timing' && Number.isInteger(rawPick) && rawPick > 0 ? rawPick : undefined,
  }
}

export function championsHref(state: Partial<ChampionsRouteState> & { role: Role }): string {
  const params = new URLSearchParams()
  params.set('role', state.allRoles ? '*' : state.role)
  if (state.find) params.set('find', state.find)
  if (state.blind) params.set('view', 'blind')
  else if (state.view && state.view !== 'games') params.set('view', state.view)
  if (state.rank) params.set('rank', state.rank)
  if (state.pick && state.view === 'timing' && !state.championId) params.set('pick', String(state.pick))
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
