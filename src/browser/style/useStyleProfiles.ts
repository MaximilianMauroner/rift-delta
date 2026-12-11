import { parseStyleProfileArtifact } from '../../domains/style/profile'
import { useResource } from '../useResource'

async function loadStyleProfiles(signal: AbortSignal) {
  const response = await fetch('/data/style-profiles.json', { signal })
  if (response.status === 404 || response.status === 410) return
  if (!response.ok) throw new Error(`Style profiles are unavailable. HTTP ${response.status}.`)
  return parseStyleProfileArtifact(await response.json())
}

export function useStyleProfiles() {
  return useResource(loadStyleProfiles, 'Style profiles could not be loaded.')
}
