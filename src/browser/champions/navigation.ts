import { CHAMPION_ROLES, isRole } from '../../domains/champions/published'
import type { Role } from '../../domains/champions/types'
import { writeNavigationHash } from '../navigation'

export interface ChampionsRouteState {
  role: Role
  championId: number | null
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
  const role: Role = isRole(rawRole) ? rawRole : CHAMPION_ROLES[0]!
  const rawChamp = Number(params.get('champion'))
  const championId = Number.isInteger(rawChamp) && rawChamp > 0 ? rawChamp : null
  return { role, championId }
}

export function championsHashFor(state: { role: Role; championId?: number | null }): string {
  const params = new URLSearchParams()
  params.set('role', state.role)
  if (state.championId && Number.isInteger(state.championId) && state.championId > 0) {
    params.set('champion', String(state.championId))
  }
  return `#champions?${params.toString()}`
}

export function navigateChampions(state: { role: Role; championId?: number | null }, method: 'push' | 'replace' = 'push') {
  const next = championsHashFor(state)
  if (typeof window !== 'undefined' && window.location.hash !== next) {
    writeNavigationHash(next, method)
  }
}
