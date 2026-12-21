import { activeHistory, coachMatches } from '../pool/storage'
import { useCallback, useMemo, useState } from 'react'
import { useResource } from '../../browser/useResource'
import { Select } from '../../components/ui/select'
import { TextButton } from '../../components/ui/text-toggle'
import { championCatalogEntry, type PublishedChampionsIndex } from '../../domains/champions/published'
import { formatInt, formatPct } from './format'
import type { Selection, useSetup } from './setup'
import { resolveSetupAsset, type SetupAssetKind } from '../../browser/branding/coachIcons'
import {
  buildRequest, readRecommendations, emptyContext, evaluateBuilds, evidenceLabel, localAlternative, localThreat, setupChoices, slotLabels, slots, threats,
  type Context, type Recommendation, type Slot,
} from './builds'

function ContextBar({ context, change, index, championId }: {
  context: Context; change: (next: Context) => void; index: PublishedChampionsIndex; championId: number
}) {
  const name = useCallback((id: number) => championCatalogEntry(index.champions, id).name, [index.champions])
  const enemies = useMemo(
    () => context.laneOpponent ? [context.laneOpponent, ...context.enemyTeam] : context.enemyTeam,
    [context.laneOpponent, context.enemyTeam],
  )
  const used = useMemo(() => new Set([championId, ...enemies, ...context.allyTeam]), [championId, enemies, context.allyTeam])
  const ids = useMemo(
    () => [...new Set([...Object.values(index.champions).map(row => row.id), ...index.tierRows.map(row => row.championId)])]
      .sort((a, b) => name(a).localeCompare(name(b))),
    [index.champions, index.tierRows, name],
  )
  const options = (selected?: number | null) => ids.filter(id => id === selected || !used.has(id))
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
    <TextButton onClick={() => change(emptyContext)}>Reset context</TextButton>
  </div>
}

/** Evidence for a model pick. Descriptive picks carry no tag: the table says once what an untagged pick means. */
function Evidence({ pick }: { pick: Recommendation }) {
  const confidence = evidenceLabel(pick)
  const interval = pick.interval90Pp ?? pick.interval95Pp
  return <>
    {confidence !== 'Descriptive' && <>
      <span className="build-confidence" data-level={confidence}>{confidence}</span>
      <small>Adjusted ΔWR {pick.adjustedPp! > 0 && '+'}{pick.adjustedPp} pp · {pick.interval90Pp ? '90% credible interval' : '95% interval'} {interval?.join(' to ')} pp</small>
      <small>{pick.effectiveGames == null ? 'Effective sample unavailable' : formatInt(Math.round(pick.effectiveGames)) + ' effective games'}</small>
      {confidence === 'Transferred' && <small>Estimated from similar champions · {pick.analogs?.slice(0, 3).join(', ')}</small>}
      {confidence === 'Toss-up' && <small>Popular options are statistically indistinguishable within 3 pp</small>}
      {pick.slot === 'builds' && <small>Compared from purchase {pick.firstDifference}, the first difference. Unfinished games included.</small>}
    </>}
    {pick.reason && <small>{pick.reason}</small>}
  </>
}

const KIND: Record<Slot, SetupAssetKind> = {
  runes: 'rune', shards: 'shard', spells: 'spell', starters: 'item', boots: 'item', core1: 'item', core2: 'item', core3: 'item', builds: 'item',
}

/**
 * A choice as icons rather than an "A + B + C" line. A rune page names its
 * keystone, stat shards show icons only, other choices keep their name. The
 * full name stays for screen readers and on hover, and it replaces the icons
 * when any image is missing.
 */
function ChoiceName({ slot, name, patch }: { slot: Slot; name: string; patch: string }) {
  const [failed, setFailed] = useState(false)
  const assets = name.split(slot === 'builds' ? ' → ' : ' + ').map(part => resolveSetupAsset(KIND[slot], part, patch))
  if (failed || !assets.every(asset => asset.iconUrl)) return <span className="build-choice-name">{name}</span>
  const label = slot === 'runes' ? assets[0].name : slot === 'shards' ? null : name
  return <span className="build-choice" title={name}>
    <span className="build-choice-icons" data-kind={KIND[slot]} aria-hidden="true">
      {assets.map((asset, i) => <img key={i} src={asset.iconUrl} alt="" title={asset.name} loading="lazy" decoding="async" onError={() => setFailed(true)} />)}
    </span>
    {label ? <span className="build-choice-name">{label}{label !== name && <span className="sr-only"> ({name})</span>}</span> : <span className="sr-only">{name}</span>}
  </span>
}

export function BuildPlanner({ selection, result, index }: {
  selection: Selection; result: ReturnType<typeof useSetup>; index: PublishedChampionsIndex
}) {
  const [context, setContext] = useState(emptyContext)
  const [pins, setPins] = useState<Partial<Record<Slot, string>>>({})
  const setup = result?.setup
  const history = activeHistory()
  const personalMatches = useMemo(() => coachMatches(history), [history])
  const neutral = useMemo(
    () => JSON.stringify({ ...buildRequest(selection, emptyContext, {}), personalMatches }),
    [selection, personalMatches],
  )
  const body = useMemo(
    () => JSON.stringify({ ...buildRequest(selection, context, pins, result?.catalog), personalMatches }),
    [selection, context, pins, result?.catalog, personalMatches],
  )
  const baseline = useResource(useCallback((signal: AbortSignal) => evaluateBuilds(neutral, signal), [neutral]), 'No baseline')
  const load = useCallback((signal: AbortSignal) => evaluateBuilds(body, signal), [body])
  const contextual = useResource(body === neutral ? undefined : load, 'No model estimates')
  const state = body === neutral ? baseline.state : contextual.state
  const remote = useMemo(() => state.status === 'ready' ? readRecommendations(state.data, result?.catalog) : [], [state, result?.catalog])
  const retained = useMemo(() => readRecommendations(result?.compact, result?.catalog), [result?.compact, result?.catalog])
  const defaults = useMemo(() => baseline.state.status === 'ready' ? readRecommendations(baseline.state.data, result?.catalog) : [], [baseline.state, result?.catalog])
  const published = useMemo(() => setup && setupChoices(setup), [setup])
  const threat = localThreat(context, index, selection.role)
  const loading = state.status === 'loading' || result === undefined
  const available = !!setup || remote.length > 0 || retained.length > 0 || defaults.length > 0
  const rows = available ? slots.map(slot => {
    const options = published?.options[slot] ?? []
    const common = options[0]
    const model = remote.find(row => row.slot === slot)
    const publishedPick = published?.picks.find(row => row.slot === slot)
    const base = publishedPick ?? defaults.find(row => row.slot === slot) ?? retained.find(row => row.slot === slot)
    const names = options.map(option => option.name)
    const popular = common?.name ?? model?.mostPlayed ?? base?.mostPlayed
    const local = !model && !base && localAlternative(slot, names, threat)
    const pick = model ?? base ?? (local || undefined)
    const chosen = pins[slot] ?? pick?.option ?? popular
    const changed = !pins[slot] && chosen && chosen !== (base?.option ?? popular) && body !== neutral
    const choices = [...new Set([chosen, popular, pick?.option, ...names].filter((value): value is string => !!value))]
    const evidence = pick && chosen === pick.option
    // The note under the table explains untagged (descriptive) picks once.
    const descriptive = evidence ? evidenceLabel(pick) === 'Descriptive' : !!pins[slot] || !!common
    const share = common && setup && <>{formatInt(common.games)} games · {formatPct(common.games / setup.data.eligibleGames)}</>
    return { descriptive, node: <div key={slot} data-changed={Boolean(changed)}>
      <div><b>{slotLabels[slot]}</b>
        {choices.length > 0 && <Select aria-label={'Pin ' + slotLabels[slot]} value={pins[slot] ?? ''}
          onChange={event => setPins({ ...pins, [slot]: event.target.value || undefined })}>
          <option value="">Auto</option>
          {choices.map(name => <option key={name}>{name}</option>)}
        </Select>}
      </div>
      <div aria-live="polite">
        {changed && <strong>Changed · {pick?.reason ? '' : 'Updated for this draft'}</strong>}
        {pins[slot] && <strong>Pinned · </strong>}
        {chosen ? <ChoiceName key={chosen} slot={slot} name={chosen} patch={selection.patch} /> : '—'}
        {evidence && <Evidence pick={pick} />}
        {/* One column: the most played choice is named again only where the pick differs from it. */}
        {chosen === popular ? share && <small>Most played · {share}</small>
          : popular && <small>Most played: {popular}{share && <> · {share}</>}</small>}
      </div>
    </div> }
  }) : []
  const descriptive = rows.some(row => row.descriptive)
  return <>
    <h2>Builds and runes</h2>
    <ContextBar context={context} change={setContext} index={index} championId={selection.championId} />
    {!available ? <p role="status" className="setup-context">{loading ? 'Loading setup…' : 'No setup or model estimates for this selection.'}</p> : <>
      <p className="setup-context" role="status">{remote.length ? 'Estimates and descriptive choices for this selection.' : loading ? 'Checking for model estimates…' :
        'Using published choices. Local suggestions use enemy damage and the selected threat.'} Pin a choice to keep it when the draft changes.</p>
      <div className="build-comparison">
        <div><b>Choice</b><b>Pick</b></div>
        {rows.map(row => row.node)}
      </div>
      <p className="setup-context">{descriptive && 'A pick without a tag has no adjusted estimate. It is the most played choice unless it is pinned or a note under it gives the local reason. '}Tagged picks show the adjusted difference from the most played choice. A dash means no estimate.</p>
    </>}
  </>
}
