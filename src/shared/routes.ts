export const routes = {
  rankings: '/pro/rankings',
  players: '/pro/players',
  regions: '/pro/regions',
  matches: '/pro/matches',
  tournaments: '/pro/tournaments',
  profiles: '/pro/profiles',
  scouting: '/pro/scouting',
  champions: '/coach/champions',
  scaling: '/coach/scaling',
  profile: '/coach/pool',
  methodology: '/coach/methodology',
} as const

export type AppMode = keyof typeof routes
const byPath = new Map<string, AppMode>(Object.entries(routes).map(([mode, path]) => [path, mode as AppMode]))

export function modeForPath(path: string) {
  return byPath.get(path.replace(/\/$/, ''))
}

export function isCoachPath(path: string) {
  return path === '/coach' || path.startsWith('/coach/')
}

export function routeHref(mode: AppMode, query?: URLSearchParams | Record<string, string>) {
  const params = new URLSearchParams(query)
  return routes[mode] + (params.size ? '?' + params : '')
}

export function loginDestination(search: string) {
  const next = new URLSearchParams(search).get('next') ?? ''
  const path = next.split('?', 1)[0]
  if (!modeForPath(path) || !isCoachPath(path) || /[\p{Cc}\\#]/u.test(next)) return routes.champions
  return next
}
