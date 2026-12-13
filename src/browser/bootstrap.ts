import type { AppMode } from '../shared/routes'

export function showsManifestErrorInAppShell(mode: AppMode) {
  return mode !== 'rankings'
}
