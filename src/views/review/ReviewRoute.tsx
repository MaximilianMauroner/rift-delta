import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Info } from 'lucide-react'
import { Alert, AlertDescription } from '../../components/ui/alert'
import { currentPath, currentSearch, routes, writeAddress } from '../../browser/navigation'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Panel, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { championName, champions, itemNames } from '../../domains/coach/catalog'
import { samples } from '../../domains/coach/reviewPreview'
import type { CounterfactualRequest, MatchReviewRequest, MatchReviewResponse } from '../../domains/coach/types'
import { reviewMatchIdFromPath } from '../../shared/routes'
import { CoachPage } from '../draft/CoachPage'
import { client, useCoach } from '../draft/useCoach'
import { Ratings } from './Ratings'
import { Moments, Timeline } from './Timeline'
import { playerName } from './words'

const items = [...new Set(Object.values(itemNames))].sort()

function Simulator({ review, simulate, running }: {
  review: MatchReviewResponse
  running: boolean
  simulate: (change?: CounterfactualRequest) => void
}) {
  const change = review.simulation?.change
  const [playerId, setPlayerId] = useState(change?.playerId ?? review.players[0].playerId)
  const player = review.players.find(p => p.playerId === playerId) ?? review.players[0]
  const [purchaseIndex, setPurchase] = useState(change?.kind === 'item'
    ? player.purchases.findIndex(p => p.second === change.second && p.item === change.item
      && (change.itemId === undefined || p.itemId === change.itemId)) : -1)
  const [minute, setMinute] = useState(change?.kind === 'champion' ? change.second / 60 : 0)
  const [alternative, setAlternative] = useState(change?.kind === 'champion'
    ? String(change.championId) : change?.replacement ?? '')
  const purchase = player.purchases[purchaseIndex]
  const options = purchase ? items.filter(item => item !== purchase.item).map(item => ({ value: item, label: item }))
    : champions.filter(c => !review.players.some(p => p.championId === c.id)).map(c => ({ value: String(c.id), label: c.name }))
  const value = alternative || options[0]?.value
  const end = review.timelineCurve[review.timelineCurve.length - 1].second
  return <Panel className="coach-block">
    <PanelHeader title="What if?" description="Compare a champion change or a recorded purchase with the original timeline."
      actions={<Badge variant="preview">Simulation</Badge>} />
    <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault()
      simulate(purchase ? { kind: 'item', playerId, ...purchase, replacement: value }
        : { kind: 'champion', playerId, championId: +value, second: minute * 60 })
    }}>
      <label className="grow">Player
        <Select value={playerId} onChange={e => { setPlayerId(e.target.value); setPurchase(-1); setAlternative('') }}>
          {review.players.map(p => <option key={p.playerId} value={p.playerId}>{[...new Set([p.side, playerName(p), championName(p.championId)])].join(' · ')}</option>)}
        </Select>
      </label>
      <label className="grow">Change
        <Select value={purchaseIndex} onChange={e => { setPurchase(+e.target.value); setAlternative('') }}>
          <option value="-1">Champion</option>
          {player.purchases.map((p, i) => <option key={i} value={i}>
            {Math.floor(p.second / 60)}:{String(p.second % 60).padStart(2, '0')} · {p.item}
          </option>)}
        </Select>
      </label>
      {!purchase && <label>From minute<Input type="number" className="w-24" min={0} required max={Math.floor((end - 1) / 60)}
        value={minute} onChange={e => setMinute(+e.target.value)} /></label>}
      <label className="grow">Replace with
        <Select value={value} onChange={e => setAlternative(e.target.value)}>
          {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      </label>
      <Button type="submit" size="tab" variant="outline" disabled={!value}>{running ? 'Running…' : 'Run simulation'}</Button>
      {change && <Button variant="ghost" onClick={event => {
        // This button leaves with the simulation, so focus moves to the one that stays.
        event.currentTarget.closest('form')?.querySelector<HTMLElement>('[type=submit]')?.focus()
        simulate()
      }}>Clear simulation</Button>}
    </form>
  </Panel>
}

/** Region and number, as Riot writes match IDs. Anything else typed, such as a Riot ID, stays out of the address. */
const MATCH_ID = /^[a-z]+\d*_\d+$/i

export function ReviewRoute() {
  const routeMatchId = typeof window === 'undefined' ? undefined : reviewMatchIdFromPath(currentPath())
  const [lookup, setLookup] = useState(() => (routeMatchId && !samples.some(s => s.id === routeMatchId) ? routeMatchId : ''))
  const [query, setQuery] = useState<MatchReviewRequest>(() => ({ lookup: routeMatchId ?? samples[0].id }))
  const latest = useCoach(query, client.review)
  // The last answer stays up only while the same match updates.
  const response = latest?.stale && latest.result?.data.matchId !== query.lookup ? undefined : latest
  const result = response?.result
  const form = useRef<HTMLFormElement>(null)
  const errorId = useId()
  // A failed simulation is not a problem with the ID, so only a failed lookup marks the field.
  const lookupFailed = !!response?.error && !query.change && lookup.trim() === query.lookup
  const simulationFailed = !!response?.error && !!query.change
  // A failed simulation takes the match and its Run button with it.
  useLayoutEffect(() => {
    if (simulationFailed && document.activeElement === document.body) form.current?.focus({ preventScroll: true })
  }, [simulationFailed])
  /** Each match has its own address. Back and Forward reopen this page, which reads the match from there. */
  function choose(id: string) {
    setQuery({ lookup: id })
    const path = MATCH_ID.test(id) ? routes.review + '/' + id : routes.review
    if (path !== currentPath()) writeAddress(path + currentSearch(), 'push')
  }
  /** The error leaves with its buttons, so focus moves to the form that stays. */
  const again = (next: MatchReviewRequest) => { form.current?.focus({ preventScroll: true }); setQuery(next) }
  return <CoachPage title="Match review">
    <form ref={form} tabIndex={-1} aria-label="Choose a match" className="flex flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault()
      if (lookup.trim()) choose(lookup.trim())
    }}>
      <label className="grow">Match ID
        <Input value={lookup} maxLength={120} placeholder="EUW1_…" autoComplete="off" spellCheck={false}
          aria-invalid={lookupFailed && response?.missingAt ? true : undefined} aria-describedby={lookupFailed ? errorId : undefined} onChange={e => setLookup(e.target.value)} />
      </label>
      <Button type="submit" size="tab" disabled={!lookup.trim()}>Review match</Button>
      {/* Under the ID field: before the sample menu where the form wraps, below the row where it does not. */}
      {response?.error && <div className="-mt-2 flex basis-full flex-wrap items-center gap-2 sm:order-last">
        <p id={errorId} role="alert" className="field-error basis-full">{response.error}</p>
        <Button type="button" variant="outline" onClick={() => again({ ...query })}>Retry</Button>
        {query.change && <Button type="button" variant="outline" onClick={() => again({ lookup: query.lookup })}>Return to match</Button>}
      </div>}
      <label>Sample match
        <Select value={samples.find(s => s.id === query.lookup)?.id ?? ''} onChange={e => {
          setLookup('')
          choose(e.target.value)
        }}>
          <option disabled value="">Select a sample</option>
          {samples.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
        </Select>
      </label>
    </form>
    {!response && <p role="status" aria-busy="true">{query.change ? 'Running simulation…' : 'Loading match…'}</p>}
    {result && <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={result.source === 'Local preview' ? 'preview' : 'neutral'}>{result.source}</Badge>
        <strong>{result.data.matchId}</strong><span className="text-muted">{result.data.scope}</span>
        <span role="status" className="text-muted">{response?.stale ? 'Updating…' : ''}</span>
      </div>
      <Timeline review={result.data} />
      {result.source === 'Local preview' && <Alert role="status"><Info aria-hidden="true" /><AlertDescription>Simulation uses fixed examples based on role and item class. These changes have no measured win-rate evidence.</AlertDescription></Alert>}
      <Simulator key={result.data.matchId} running={!!response?.stale} review={result.data} simulate={change => setQuery({ lookup: result.data.matchId, change })} />
      <Moments review={result.data} />
      <Ratings review={result.data} />
    </>}
  </CoachPage>
}

export default ReviewRoute
