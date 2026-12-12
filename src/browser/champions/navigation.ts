import { isRole } from '../../domains/champions/published'
import { ROLES, type Role } from '../../domains/champions/types'
import { writeNavigationHash } from '../navigation'

export interface ChampionsRouteState {
  role: Role
  championId: number | null
  blind?: boolean
}

function readParams(): URLSearchParams {
  if (typeof window === 'undefined') return new URLSearchParams()
  const hashQuery = window.location.hash.slice(1).split('?', 2)[1]
  if (hashQuery) return new URLSearchParams(hashQuery)
  if (window.location.search.length > 1) return new URLSearchParams(window.location.search.slice(1))
  return new URLSearchParams()
}

export function readChampionsRouteState(): ChampionsRouteState {
  const params = readParams()
  const rawRole = params.get('role')?.toUpperCase()
  const role: Role = isRole(rawRole) ? rawRole : ROLES[0]!
  const rawChamp = Number(params.get('champion'))
  const championId = Number.isInteger(rawChamp) && rawChamp > 0 ? rawChamp : null
  return { role, championId, blind: params.get('view') === 'blind' }
}

export function championsHashFor(state: Partial<ChampionsRouteState> & { role: Role }): string {
  const params = new URLSearchParams()
  params.set('role', state.role)
  if (state.blind) params.set('view', 'blind')
  if (state.championId && Number.isInteger(state.championId) && state.championId > 0) {
    params.set('champion', String(state.championId))
  }
  return `#champions?${params.toString()}`
}

export function navigateChampions(state: Partial<ChampionsRouteState> & { role: Role }, method: 'push' | 'replace' = 'push') {
  const next = championsHashFor(state)
  if (typeof window !== 'undefined' && window.location.hash !== next) {
    writeNavigationHash(next, method)
  }
}
