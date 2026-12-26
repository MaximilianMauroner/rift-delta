import { useEffect, useMemo, useState } from 'react'
import { hasSavedPool, saveChampionPool, type ChampionPool, type PoolEdit } from './storage'

/**
 * The account's pool on this page. Every edit applies to the list as it is saved now, so one made
 * in another tab stays, and a change there shows here. Edits the browser cannot save last on the page.
 */
export function usePoolEdits({ key, champions }: { key: string; champions: () => ChampionPool }) {
  const [unsaved, setUnsaved] = useState<{ key: string; edits: PoolEdit[] }>()
  const [, reread] = useState(0)
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(key)) reread(count => count + 1)
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [key])
  const edits = unsaved?.key === key ? unsaved.edits : []
  const current = (changes: PoolEdit[]) => changes.reduce((pool, change) => change(pool), champions())
  // The same list stays the same object, so what depends on it does not load again.
  const text = JSON.stringify(current(edits))
  const pool = useMemo(() => JSON.parse(text) as ChampionPool, [text])
  function edit(change: PoolEdit) {
    const next = [...edits, change]
    setUnsaved(saveChampionPool(key, current(next)) ? undefined : { key, edits: next })
    reread(count => count + 1)
  }
  return { pool, edit, saved: !edits.length, chosen: edits.length > 0 || hasSavedPool(key) }
}
