import { focusAfterRemoval } from '../../browser/focus'
import { Select } from '../../components/ui/select'
import { Button } from '../../components/ui/button'
import type { PersonalHistory } from '../../domains/champions/personal'
import { suggestPool } from '../../domains/champions/pool'
import type { PublishedChampionsIndex } from '../../domains/champions/published'
import { championName, champions } from '../../domains/coach/catalog'
import { ChampionAvatar } from '../champions/ChampionAvatar'
import { addChampion, pinChampion, removeChampion, type ChampionPool, type PoolEdit } from './storage'

export function PoolEditor({ index, history, pool, saved, fromGames, onEdit }: {
  index?: PublishedChampionsIndex; history?: PersonalHistory; pool: ChampionPool; saved: boolean; fromGames: boolean; onEdit: (change: PoolEdit) => void
}) {
  // The coach catalog names every champion, so the pool works without published evidence.
  const champ = (id: number) => index?.champions[id] ?? { id, name: championName(id), ddragonId: '' }
  const suggestions = suggestPool(history?.matches ?? [])
  const available = [...new Set([...champions.map(row => row.id),
    ...Object.values(index?.champions ?? {}).map(row => row.id), ...suggestions])]
    .filter(id => !pool.some(entry => entry.championId === id))
    .sort((a, b) => champ(a).name.localeCompare(champ(b).name))
  return <section className="pool-editor">
    <div>
      <h2>Champion pool</h2>
      <Select aria-label="Add champion" value="" onChange={event => onEdit(addChampion(Number(event.target.value)))}>
        <option value="">Add champion</option>
        {available.map(id => <option key={id} value={id}>{champ(id).name}</option>)}
      </Select>
    </div>
    <p>{fromGames ? 'The champions from your Solo games. Draft uses the same pool. Your first change saves it on this browser.'
      : 'Saved on this browser. Draft uses the same pool.'} Pinned champions appear first.</p>
    {!saved && <p role="alert">Could not save your changes on this browser.</p>}
    <ul>{pool.map((entry, position) => {
      const row = champ(entry.championId)
      return <li key={row.id}>
        {index && <ChampionAvatar champion={row} patch={index.meta.scope.patch} />}
        <b>{row.name}</b>
        <Button variant="tab" aria-pressed={entry.pinned} aria-label={(entry.pinned ? 'Unpin ' : 'Pin ') + row.name}
          onClick={() => onEdit(pinChampion(row.id, !entry.pinned))}>{entry.pinned ? 'Pinned' : 'Pin'}</Button>
        <Button variant="ghost" data-remove aria-label={'Remove ' + row.name} onClick={event => {
          const editor = event.currentTarget.closest('.pool-editor')
          onEdit(removeChampion(row.id))
          focusAfterRemoval(editor, position, editor?.querySelector('select'))
        }}>×</Button>
      </li>
    })}</ul>
    {suggestions.some(id => available.includes(id)) && <div>
      <small>Suggested by games, wins and recency</small>
      {suggestions.filter(id => available.includes(id)).slice(0, 5).map((id, position) =>
        <Button key={id} variant="outline" data-suggestion onClick={event => {
          const editor = event.currentTarget.closest('.pool-editor')
          onEdit(addChampion(id))
          // The pressed suggestion leaves, so focus moves to the one in its place, else to the menu.
          requestAnimationFrame(() => {
            if (document.activeElement !== document.body) return
            const rest = editor?.querySelectorAll<HTMLElement>('[data-suggestion]')
            const next = rest?.length ? rest[Math.min(position, rest.length - 1)] : editor?.querySelector('select')
            next?.focus()
          })
        }}>+ {champ(id).name}</Button>)}
    </div>}
  </section>
}
