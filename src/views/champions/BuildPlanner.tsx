import { activeHistory, coachMatches } from '../pool/storage'
import { useCallback, useMemo, useState } from 'react'
import { useResource } from '../../browser/useResource'
import { Select } from '../../components/ui/select'
import { championCatalogEntry, type PublishedChampionsIndex } from '../../domains/champions/published'
import { formatInt, formatPct } from './format'
import type { Selection, useSetup } from './setup'
import {
  buildRequest, readRecommendations, emptyContext, evaluateBuilds, evidenceLabel, localAlternative, localThreat, setupChoices, slotLabels, slots, threats,
  type Context, type Recommendation, type Slot,
} from './builds'

function ContextBar({ context, change, index, championId }: {
  context: Context; change: (next: Context) => void; index: PublishedChampionsIndex; championId: number
}) {
  const name = (id: number) => championCatalogEntry(index.champions, id).name
  const enemies = context.laneOpponent ? [context.laneOpponent, ...context.enemyTeam] : context.enemyTeam
  const used = [championId, ...enemies, ...context.allyTeam]
  const ids = [...new Set([...Object.values(index.champions).map(row => row.id), ...index.tierRows.map(row => row.championId)])]
    .sort((a, b) => name(a).localeCompare(name(b)))
  const options = (selected?: number | null) => ids.filter(id => id === selected || !used.includes(id))
    .map(id => <option key={id} value={id}>{name(id)}</option>)
  function team(key: 'enemyTeam' | 'allyTeam', label: string) {
    const group = context[key]
    return <div>
      <label>{label}
        <Select aria-label={label} value="" disabled={group.length >= 4} onChange={event => change({ ...context, [key]: [...group, Number(event.target.value)] })}>
          <option value="">Add champion</option>{options()}
        </Select>
      </label>
      {group.map(id => <button key={id} type="button" aria-label={'Remove ' + name(id)}
        onClick={() => change({ ...context, [key]: group.filter(other => other !== id), aheadEnemy: context.aheadEnemy === id ? undefined : context.aheadEnemy })}>{name(id)} ×</button>)}
    </div>
  }
  return <div className="build-context" role="group" aria-label="Matchup and game state">
    <label>Lane opponent
      <Select aria-label="Lane opponent" value={context.laneOpponent ?? ''} onChange={event => change({ ...context, laneOpponent: Number(event.target.value) || null, aheadEnemy: context.aheadEnemy === context.laneOpponent ? undefined : context.aheadEnemy })}>
        <option value="">Any opponent</option>{options(context.laneOpponent)}
      </Select>
    </label>
    {team('enemyTeam', 'Enemy team')}
    {team('allyTeam', 'Ally team')}
    <label>Fed enemy threat
      <Select aria-label="Fed enemy threat" value={context.aheadEnemy ?? context.fedThreat} onChange={event => {
        const aheadEnemy = Number(event.target.value) || undefined
        change({ ...context, aheadEnemy, fedThreat: aheadEnemy ? '' : event.target.value as Context['fedThreat'] })
      }}>
        <option value="">None</option>
        {enemies.map(id => <option key={id} value={id}>{name(id)}</option>)}
        {threats.map(threat => <option key={threat}>{threat}</option>)}
      </Select>
    </label>
    <button type="button" onClick={() => change(emptyContext)}>Reset context</button>
  </div>
}

function Evidence({ pick }: { pick: Recommendation }) {
  const confidence = evidenceLabel(pick)
  const interval = pick.interval90Pp ?? pick.interval95Pp
  return <>
    <span className="build-confidence" data-level={confidence}>{confidence}</span>
    {confidence !== 'Descriptive' && <>
      <small>Adjusted ΔWR {pick.adjustedPp! > 0 && '+'}{pick.adjustedPp} pp · {pick.interval90Pp ? '90% credible interval' : '95% interval'} {interval?.join(' to ')} pp</small>
      <small>{pick.effectiveGames == null ? 'Effective sample unavailable' : formatInt(Math.round(pick.effectiveGames)) + ' effective games'}</small>
      {confidence === 'Transferred' && <small>Estimated from similar champions · {pick.analogs?.slice(0, 3).join(', ')}</small>}
      {pick.slot === 'builds' && <small>Compared from purchase {pick.firstDifference}, the first difference. Unfinished games included.</small>}
    </>}
    {pick.reason && <small>{pick.reason}</small>}
  </>
}

export function BuildPlanner({ selection, result, index }: {
  selection: Selection; result: ReturnType<typeof useSetup>; index: PublishedChampionsIndex
}) {
  const [context, setContext] = useState(emptyContext)
  const [pins, setPins] = useState<Partial<Record<Slot, string>>>({})
  const setup = result?.setup
  const personalMatches = coachMatches(activeHistory())
  const neutral = JSON.stringify({ ...buildRequest(selection, emptyContext, {}), personalMatches })
  const body = JSON.stringify({ ...buildRequest(selection, context, pins), personalMatches })
  const baseline = useResource(useCallback((signal: AbortSignal) => evaluateBuilds(neutral, signal), [neutral]), 'No baseline')
  const load = useCallback((signal: AbortSignal) => evaluateBuilds(body, signal), [body])
  const contextual = useResource(body === neutral ? undefined : load, 'No model estimates')
  const state = body === neutral ? baseline.state : contextual.state
  const remote = state.status === 'ready' ? readRecommendations(state.data, result?.catalog) : []
  const retained = readRecommendations(result?.compact, result?.catalog)
  const defaults = baseline.state.status === 'ready' ? readRecommendations(baseline.state.data, result?.catalog) : []
  const published = useMemo(() => setup && setupChoices(setup), [setup])
  const threat = localThreat(context, index, selection.role)
  const loading = state.status === 'loading' || result === undefined
  const available = !!setup || remote.length > 0 || retained.length > 0 || defaults.length > 0
  return <>
    <h2>Builds and runes</h2>
    <ContextBar context={context} change={setContext} index={index} championId={selection.championId} />
    {!available ? <p role="status" className="setup-context">{loading ? 'Loading setup…' : 'No setup or model estimates for this selection.'}</p> : <>
      <p className="setup-context" role="status">{remote.length ? 'Estimates and descriptive choices for this selection.' : loading ? 'Checking for model estimates…' :
        'Using published choices. Local suggestions use enemy damage and the selected threat.'} Pin a choice to keep it when the draft changes.</p>
      <div className="build-comparison">
        <div><b>Choice</b><b>Most Played</b><b>Model Best</b></div>
        {slots.map(slot => {
          const options = published?.options[slot] ?? []
          const common = options[0]
          const model = remote.find(row => row.slot === slot)
          const publishedPick = published?.picks.find(row => row.slot === slot)
          const base = publishedPick ?? defaults.find(row => row.slot === slot) ?? retained.find(row => row.slot === slot)
          const names = options.map(option => option.name)
          const popular = common?.name ?? model?.mostPlayed ?? base?.mostPlayed
          const local = (!model || model.confidence === 'Descriptive') && localAlternative(slot, names, threat)
          const pick = local || (model?.confidence === 'Descriptive' && publishedPick ? publishedPick : model ?? base)
          const chosen = pins[slot] ?? pick?.option ?? popular
          const changed = !pins[slot] && chosen && chosen !== (base?.option ?? popular) && body !== neutral
          const choices = [...new Set([chosen, popular, pick?.option, ...names].filter((value): value is string => !!value))]
          return <div key={slot} data-changed={Boolean(changed)}>
            <div><b>{slotLabels[slot]}</b>
              {choices.length > 0 && <Select aria-label={'Pin ' + slotLabels[slot]} value={pins[slot] ?? ''}
                onChange={event => setPins({ ...pins, [slot]: event.target.value || undefined })}>
                <option value="">Auto</option>
                {choices.map(name => <option key={name}>{name}</option>)}
              </Select>}
            </div>
            <div>{popular ?? '—'}{common && setup && <small>{formatInt(common.games)} games · {formatPct(common.games / setup.data.eligibleGames)}</small>}</div>
            <div aria-live="polite">
              {changed && <strong>Changed · {pick?.reason ? '' : 'Updated for this draft'}</strong>}
              {pins[slot] && <strong>Pinned · </strong>}{chosen ?? '—'}
              {pick && chosen === pick.option ? <Evidence pick={pick} /> : !pins[slot] && common && <>
                <span className="build-confidence">Descriptive</span><small>Most played fallback</small>
              </>}
            </div>
          </div>
        })}
      </div>
      <p className="setup-context">Adjusted differences compare with Most Played. Completed paths alone are descriptive. A dash means no estimate.</p>
    </>}
  </>
}
