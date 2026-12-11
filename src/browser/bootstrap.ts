export type AppMode = 'rankings' | 'players' | 'regions' | 'matches' | 'tournaments' | 'profiles' | 'scouting' | 'methodology' | 'scaling' | 'champions' | 'profile'

export function initialModeFromLocation(hash: string, pathname: string): AppMode {
  return modeFromSegment(hash.slice(1).split(/[/?]/, 1)[0])
    ?? modeFromSegment(pathname.split('/').filter(Boolean)[0] ?? '')
    ?? 'rankings'
}

export function showsManifestErrorInAppShell(mode: AppMode) {
  return mode !== 'rankings'
}

function modeFromSegment(segment: string): AppMode | undefined {
  if (segment === 'builds') return 'champions'
  if (segment === 'pool') return 'profile'
  if (segment === 'teams') return 'rankings'
  if (segment === 'rankings' || segment === 'players' || segment === 'regions' || segment === 'matches' || segment === 'tournaments' || segment === 'profiles' || segment === 'scouting' || segment === 'methodology' || segment === 'scaling' || segment === 'champions' || segment === 'profile') return segment
  return undefined
}
