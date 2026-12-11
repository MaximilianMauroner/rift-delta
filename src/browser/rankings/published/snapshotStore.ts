import type { PublicRankingManifest } from '../../../domains/rankings/types'
import { fetchPublicSnapshotShard, type PublicSnapshotCacheEntry } from './resolver'
import { RANKING_MANIFEST_URL } from './rankingManifest'
import { resolvePublicArtifactUrl } from './urlResolver'

const stores = new WeakMap<PublicRankingManifest, ReturnType<typeof createSnapshotStore>>()

export function snapshotsFor(manifest: PublicRankingManifest) {
  let store = stores.get(manifest)
  if (!store) {
    store = createSnapshotStore(manifest)
    stores.set(manifest, store)
  }
  return store
}

function createSnapshotStore(manifest: PublicRankingManifest) {
  const entries = new Map<string, PublicSnapshotCacheEntry>()
  const listeners = new Set<() => void>()

  function publish(key: string, entry: PublicSnapshotCacheEntry) {
    entries.set(key, entry)
    for (const listener of listeners) listener()
  }

  function load(key: string) {
    const expected = manifest.snapshotIndex[key]
    if (!expected || manifest.snapshots?.[key]) return
    const status = entries.get(key)?.status
    if (status === 'ready' || status === 'loading') return
    const url = resolvePublicArtifactUrl(expected.url, RANKING_MANIFEST_URL)
    publish(key, { status: 'loading' })
    void fetchPublicSnapshotShard(url, key, expected, manifest).then(
      snapshot => publish(key, { status: 'ready', snapshot }),
      error => publish(key, { status: 'error', message: error instanceof Error ? error.message : 'Unable to load filtered snapshot' }),
    )
  }

  return {
    load,
    get: (key: string) => entries.get(key),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
