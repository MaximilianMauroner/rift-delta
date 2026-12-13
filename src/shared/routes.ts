export const routes = {
  rankings: '/pro/rankings',
  players: '/pro/players',
  regions: '/pro/regions',
  matches: '/pro/matches',
  tournaments: '/pro/tournaments',
  profiles: '/pro/profiles',
  scouting: '/pro/scouting',
  champions: '/coach/champions',
  draft: '/coach/draft',
  review: '/coach/review',
  scaling: '/coach/scaling',
  profile: '/coach/pool',
  methodology: '/coach/methodology',
} as const

export type AppMode = keyof typeof routes
const byPath = new Map<string, AppMode>(Object.entries(routes).map(([mode, path]) => [path, mode as AppMode]))
const REVIEW_MATCH_PATH = /^\/coach\/review\/([A-Za-z0-9][A-Za-z0-9_.-]{0,119})$/

export function reviewMatchIdFromPath(path: string): string | undefined {
  const normalized = path.replace(/\/$/, '')
  return REVIEW_MATCH_PATH.exec(normalized)?.[1]
}

export function modeForPath(path: string): AppMode | undefined {
  const normalized = path.replace(/\/$/, '')
  const direct = byPath.get(normalized)
  if (direct) return direct
  if (normalized === '/coach/profile') return 'profile'
  if (REVIEW_MATCH_PATH.test(normalized)) return 'review'
  return undefined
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
