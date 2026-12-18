import { useState } from 'react'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from '../../components/ui/table'
import { TextSummary } from '../../components/ui/text-toggle'
import { Segmented } from '../../components/ui/segmented'
import { z } from 'zod'
import { bands, type Band } from '../../browser/game-state/strata'
import { useResource } from '../../browser/useResource'
import { Select } from '../../components/ui/select'
import { GAME_ROLES, ROLE_LABELS, type ChampionScaling, type GameRole } from '../../domains/game-state/artifacts'
import { championLabel, count, percent } from './format'

const rows = z.array(z.object({
  championId: z.int(), region: z.string(), patch: z.string(), role: z.enum(GAME_ROLES), minute: z.int().positive(),
  winRate: z.number().min(0).max(1), games: z.int().positive(),
}))
const publication = z.object({
  version: z.literal(1), confidenceTier: z.literal('descriptive'), goldBoundary: z.number().positive(),
  behind: rows, even: rows, ahead: rows,
})

async function loadObserved(signal: AbortSignal) {
  const response = await fetch('/data/game-state/scaling.json', { signal })
  if (response.ok) return publication.parse(await response.json())
}

export function ObservedScaling({ scaling, role }: { scaling: ChampionScaling; role: GameRole | 'ALL' }) {
  const { state } = useResource(loadObserved, 'Observed games unavailable')
  const [band, setBand] = useState<Band>('even')
  const [selected, setSelected] = useState('')
  if (state.status !== 'ready') return null
  const data = state.data
  const picks = new Map(scaling.entries.filter(entry => role === 'ALL' || entry.role === role)
    .map(entry => [entry.championId + entry.role, championLabel(entry.championName) + ' · ' + ROLE_LABELS[entry.role]]))
  const matches = data[band].filter(row => row.region === scaling.platform && row.patch === scaling.patch)
  const ids = [...new Set(matches.map(row => row.championId + row.role))].filter(id => picks.has(id))
  const active = selected || ids[0]
  const points = matches.filter(row => row.championId + row.role === active).sort((a, b) => a.minute - b.minute)
  if (!bands.some(key => data[key].some(row => row.region === scaling.platform && row.patch === scaling.patch))) return null
  return <details className="scale-more">
    <TextSummary>Observed win rates by team gold lead</TextSummary>
    <p>Descriptive · Even is within {count(data.goldBoundary)} gold. Games must reach the minute shown. State distributions can differ between champions.</p>
    <div className="scale-heading">
      <Select aria-label="Observed champion" value={active ?? ''} onChange={event => setSelected(event.target.value)}>
        {active && !ids.includes(active) && <option value={active}>{picks.get(active)} · No games</option>}
        {ids.map(id => <option key={id} value={id}>{picks.get(id)}</option>)}
      </Select>
      <Segmented ariaLabel="Observed gold lead" fill="phone" value={band} onChange={setBand}
        options={bands.map(key => ({ value: key, label: key[0].toUpperCase() + key.slice(1) }))} />
    </div>
    {points.length ? <Table className="text-left text-sm">
      <TableCaption>{picks.get(active)} · {band}</TableCaption>
      <TableHeader><TableRow><TableHead>Minute</TableHead><TableHead>Win rate</TableHead><TableHead>Games</TableHead></TableRow></TableHeader>
      <TableBody>{points.map(row => <TableRow key={row.minute}>
        <TableRowHead>{row.minute}′</TableRowHead>
        <TableCell><span className="scale-bar"><i style={{ width: percent(row.winRate) }} /></span>{percent(row.winRate)}</TableCell>
        <TableCell>{count(row.games)}</TableCell>
      </TableRow>)}</TableBody>
    </Table> : <p>No games in this state.</p>}
  </details>
}
