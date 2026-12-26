import { activeHistory, coachMatches } from '../pool/storage'
import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { useResource } from '../../browser/useResource'
import { SectionHead } from '../../components/matchday'
import { Select } from '../../components/ui/select'
import { TextButton, TextSummary, TextSwitch } from '../../components/ui/text-toggle'
import { championCatalogEntry, type PublishedChampionsIndex } from '../../domains/champions/published'
import { LoadFailure } from '../../components/ui/load-failure'
import { formatCount, formatShare, formatSignedPp, formatSignedPpInterval } from './format'
import { focusAfterRemoval } from '../../browser/focus'
import { focusIfLost, headingIn } from './useChampionFocus'
import type { Selection, useSetup } from './setup'
import { resolveSetupAsset, type SetupAssetKind } from '../../browser/branding/coachIcons'
import {
  buildRequest, canPin, readRecommendations, emptyContext, evaluateBuilds, evidenceLabel, gameSlots, helpsAgainst, localThreat, planBuild, pregameOnly, pregameSlots, setupChoices, slotLabels, threats,
  type Context, type Recommendation, type Slot,
} from './builds'

type ContextProps = { context: Context; change: (next: Context) => void; index: PublishedChampionsIndex }
const enemiesOf = ({ laneOpponent, enemyTeam }: Context) => laneOpponent ? [laneOpponent, ...enemyTeam] : enemyTeam

function DraftContext({ context, change, index, championId }: ContextProps & { championId: number }) {
  const name = useCallback((id: number) => championCatalogEntry(index.champions, id).name, [index.champions])
  const enemies = useMemo(() => enemiesOf(context), [context])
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
        <Select aria-label={label} value="" disabled={group.length >= 4} onChange={event => {
          const team = event.currentTarget.closest('div')
          change({ ...context, [key]: [...group, Number(event.target.value)] })
          // The fourth champion disables this select.
          focusIfLost(() => team?.querySelector<HTMLElement>('button:last-of-type'))
        }}>
          <option value="">Add champion</option>{options()}
        </Select>
      </label>
      {group.map((id, i) => <button key={id} type="button" data-remove aria-label={'Remove ' + name(id)}
        onClick={event => {
          const team = event.currentTarget.closest('div')
          change({ ...context, [key]: group.filter(other => other !== id), aheadEnemy: context.aheadEnemy === id ? undefined : context.aheadEnemy })
          focusAfterRemoval(team, i, team?.querySelector('select'))
        }}>{name(id)} ×</button>)}
    </div>
  }
  return <div className="build-context" role="group" aria-label="Draft">
    <label>Lane opponent
      <Select aria-label="Lane opponent" value={context.laneOpponent ?? ''} onChange={event => change({ ...context, laneOpponent: Number(event.target.value) || null, aheadEnemy: context.aheadEnemy === context.laneOpponent ? undefined : context.aheadEnemy })}>
        <option value="">Any opponent</option>{options(context.laneOpponent)}
      </Select>
    </label>
    {team('enemyTeam', 'Enemy team')}
    {team('allyTeam', 'Ally team')}
  </div>
}

/** Who got ahead: an even game, a kind of threat, or a champion already on the enemy team. */
function GameContext({ context, change, index }: ContextProps) {
  const state = (fedThreat: Context['fedThreat'], aheadEnemy?: number) => ({
    on: context.fedThreat === fedThreat && context.aheadEnemy === aheadEnemy,
    set: () => change({ ...context, fedThreat, aheadEnemy }),
  })
  const choices = [
    { key: 'even', name: 'Even game', ...state('') },
    ...threats.map(threat => ({ key: threat, name: threat, ...state(threat) })),
    ...enemiesOf(context).map(id => ({ key: String(id), name: 'Fed ' + championCatalogEntry(index.champions, id).name, ...state('', id) })),
  ]
  return <div className="build-states" role="group" aria-label="Game state">
    {choices.map(({ key, name, on, set }) => <button key={key} type="button" className="build-chip" aria-pressed={on} onClick={set}>{name}</button>)}
  </div>
}

/** Evidence for a model pick. Descriptive picks carry no tag: the table says once what an untagged pick means. */
function Evidence({ pick }: { pick: Recommendation }) {
  const confidence = evidenceLabel(pick)
  const interval = pick.interval90Pp ?? pick.interval95Pp
  return <>
    {confidence !== 'Descriptive' && <>
      <span className="build-confidence" data-level={confidence}>{confidence}</span>
      {confidence !== 'Toss-up' && <small>Adjusted ΔWR {formatSignedPp(pick.adjustedPp! / 100)} · {pick.interval90Pp ? '90% credible interval' : '95% interval'} {formatSignedPpInterval(interval ? [interval[0] / 100, interval[1] / 100] : null)}</small>}
      <small>{pick.effectiveGames == null ? 'Effective sample unavailable' : formatCount(Math.round(pick.effectiveGames), 'effective game')}</small>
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
function ChoiceName({ slot, name, patch, iconsOnly = false }: { slot: Slot; name: string; patch: string; iconsOnly?: boolean }) {
  const [failed, setFailed] = useState(false)
  const assets = name.split(slot === 'builds' ? ' → ' : ' + ').map(part => resolveSetupAsset(KIND[slot], part, patch))
  if (failed || !assets.every(asset => asset.iconUrl)) return <span className="build-choice-name">{name}</span>
  const label = slot === 'runes' ? name.split(' + ')[0] : iconsOnly || slot === 'shards' ? null : name
  return <span className="build-choice" title={name}>
    <span className="build-choice-icons" data-kind={KIND[slot]} aria-hidden="true">
      {assets.map((asset, i) => <img key={i} src={asset.iconUrl} alt="" title={asset.name} loading="lazy" decoding="async" onError={() => setFailed(true)} />)}
    </span>
    {label ? <span className="build-choice-name">{label}{label !== name && <span className="sr-only"> ({name})</span>}</span> : <span className="sr-only">{name}</span>}
  </span>
}

/** The reset buttons leave with what they reset, so focus goes to their section's heading. */
function headingAfter(event: MouseEvent<HTMLElement>) {
  const head = event.currentTarget.closest<HTMLElement>('.md-section-head')
  focusIfLost(() => headingIn(head))
}

const MAX_SWAPS = 3
/** Below this a share says little, so the count stands beside it. */
const FEW_GAMES = 20
const STEPS: Partial<Record<Slot, string>> = { starters: '0:00', boots: 'Boots', core1: 'Item 1', core2: 'Item 2', core3: 'Item 3' }
const isPregame = (slot: Slot) => (pregameSlots as readonly Slot[]).includes(slot)

export function BuildPlanner({ selection, result, index, scope, alternatives, setAlternatives, onAvailable }: {
  /** Shared with the skill order beside the planner. */
  alternatives: boolean; setAlternatives: (shown: boolean) => void
  /** Tells the page whether there is a build, and with it the switch for alternatives. */
  onAvailable: (available: boolean) => void
  /** The region switch for the build sample, shown beside the title. */
  scope?: ReactNode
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
  const pregame = useMemo(() => pregameOnly(context, pins), [context, pins])
  const draftBody = useMemo(
    () => JSON.stringify({ ...buildRequest(selection, pregame.context, pregame.pins, result?.catalog), personalMatches }),
    [selection, pregame, result?.catalog, personalMatches],
  )
  const gameBody = useMemo(
    () => JSON.stringify({ ...buildRequest(selection, context, pins, result?.catalog), personalMatches }),
    [selection, context, pins, result?.catalog, personalMatches],
  )
  const baseline = useResource(useCallback((signal: AbortSignal) => evaluateBuilds(neutral, signal), [neutral]), 'No baseline')
  const loadDraft = useCallback((signal: AbortSignal) => evaluateBuilds(draftBody, signal), [draftBody])
  const loadGame = useCallback((signal: AbortSignal) => evaluateBuilds(gameBody, signal), [gameBody])
  const draft = useResource(draftBody === neutral ? undefined : loadDraft, 'No model estimates')
  const game = useResource(gameBody === draftBody ? undefined : loadGame, 'No model estimates')
  const draftState = draftBody === neutral ? baseline.state : draft.state
  const gameState = gameBody === draftBody ? draftState : game.state
  const draftPicks = useMemo(() => draftState.status === 'ready' ? readRecommendations(draftState.data, result?.catalog) : [], [draftState, result?.catalog])
  const gamePicks = useMemo(() => gameState.status === 'ready' ? readRecommendations(gameState.data, result?.catalog) : [], [gameState, result?.catalog])
  const retained = useMemo(() => readRecommendations(result?.compact, result?.catalog), [result?.compact, result?.catalog])
  const defaults = useMemo(() => baseline.state.status === 'ready' ? readRecommendations(baseline.state.data, result?.catalog) : [], [baseline.state, result?.catalog])
  const published = useMemo(() => setup && setupChoices(setup), [setup])
  const draftThreat = localThreat(pregame.context, index, selection.role)
  const gameThreat = localThreat(context, index, selection.role)
  const loading = draftState.status === 'loading' || gameState.status === 'loading' || result === undefined
  const modelFailure = [draftState, gameState].find(state => state.status === 'error')
  const estimated = draftPicks.length > 0 || gamePicks.length > 0
  const available = !!setup || estimated || retained.length > 0 || defaults.length > 0
  useEffect(() => onAvailable(available), [available, onAvailable])
  const pin = (slot: Slot, name?: string) => setPins(current => ({ ...current, [slot]: name }))
  const fallback = [...defaults, ...retained]
  const rows = available ? planBuild({ published, fallback, pins,
    remote: slot => isPregame(slot) ? draftPicks : gamePicks, threat: slot => isPregame(slot) ? draftThreat : gameThreat }) : []
  const plain = available ? planBuild({ published, fallback, pins: {}, remote: () => defaults, threat: () => '' }) : []
  const shareOf = (option?: { games: number }) => option && setup && formatShare(option.games / setup.data.eligibleGames)

  function choice({ slot, options, popular, pick, pin: pinned, chosen }: typeof rows[number]) {
    const played = options.find(option => option.name === chosen)
    const changed = !pinned && chosen && chosen !== plain.find(row => row.slot === slot)?.chosen
    return <div className="build-pick" data-changed={Boolean(changed)} aria-live="polite">
      {chosen ? <ChoiceName key={chosen} slot={slot} name={chosen} patch={selection.patch} /> : '—'}
      {played && <small title={formatCount(played.games, 'game')}>{shareOf(played)}{played.games < FEW_GAMES && ` · ${formatCount(played.games, 'game')}`}</small>}
      {changed && <strong>Changed</strong>}
      {pinned && <strong>Your pick</strong>}
      {pick && chosen === pick.option && <Evidence pick={pick} />}
      {chosen !== popular && popular && <small>Usually {popular}</small>}
    </div>
  }
  function others({ slot, open, popular, pick, auto, pin: pinned, chosen, options }: typeof rows[number]) {
    const names = [...new Set([chosen, popular, pick?.option, ...options.map(option => option.name)].filter((value): value is string => !!value))]
    const swaps = open.filter(option => option.name !== chosen).slice(0, isPregame(slot) ? MAX_SWAPS - 1 : MAX_SWAPS)
    return alternatives && names.length > 0 && <div className="build-swaps" role="group" aria-label={'Alternatives for ' + slotLabels[slot]}>
      {/* Keyed by place, so focus stays on the button when a swap trades places with the pick. */}
      {swaps.map((option, i) => {
        const help = helpsAgainst(option.name, result?.catalog)
        return <button key={i} type="button" className="build-chip" onClick={() => pin(slot, option.name === auto ? undefined : option.name)}>
          <span className="sr-only">Swap to </span>
          <ChoiceName key={option.name} slot={slot} name={option.name} patch={selection.patch} iconsOnly />
          <span>{shareOf(option)}{help && <small>{help}</small>}</span>
        </button>
      })}
      <Select aria-label={'Pin ' + slotLabels[slot]} value={pinned ?? ''} onChange={event => pin(slot, event.target.value || undefined)}>
        <option value="">{pinned ? 'Back to auto' : 'All options'}</option>
        {names.map(name => <option key={name} disabled={!canPin(slot, name, pins)}>{name}</option>)}
      </Select>
    </div>
  }
  const path = rows.find(row => row.slot === 'builds' && row.chosen)
  const swapped = gameSlots.some(slot => pins[slot])
  const message = result?.failure ?? modelFailure?.message
  const failure = !loading && message && <LoadFailure className="mt-3" failure={{ message, retry: () => {
    if (result?.failure) result.retry()
    for (const { state, retry } of [baseline, draft, game]) if (state.status === 'error') retry()
  } }} note={result?.failure ? 'Item, rune and spell choices are missing until then.' : 'Model estimates are missing until then.'} />
  return <>
    <SectionHead level={2} title="Builds and runes" action={<>
      {available && <TextSwitch pressed={alternatives} onClick={() => setAlternatives(!alternatives)}>Alternatives</TextSwitch>}
      {context !== emptyContext && <TextButton onClick={event => { setContext(emptyContext); headingAfter(event) }}>Reset context</TextButton>}
      {scope}
    </>} />
    {!available ? <>
      <DraftContext context={context} change={setContext} index={index} championId={selection.championId} />
      {!failure && <p role="status" className="setup-context">{loading ? 'Loading setup…' : 'No setup or model estimates for this selection.'}</p>}
      {failure}
    </> : <>
      <section className="build-phase" aria-label="Before the game">
        <SectionHead level={3} title="Before the game" note="Locked once the game starts" />
        <div className="build-loadout">
          {rows.filter(row => isPregame(row.slot)).map(row => <div key={row.slot} data-slot-kind={row.slot}>
            <span className="sr-only">{slotLabels[row.slot]}</span>
            {choice(row)}{others(row)}
          </div>)}
        </div>
        <details className="build-draft">
          <TextSummary>Lane opponent and teams</TextSummary>
          <DraftContext context={context} change={setContext} index={index} championId={selection.championId} />
        </details>
      </section>
      <section className="build-phase" aria-label="In game">
        <SectionHead level={3} title="In game" action={swapped && <TextButton onClick={event => { setPins(pregame.pins); headingAfter(event) }}>Reset swaps</TextButton>} />
        <GameContext context={context} change={setContext} index={index} />
        <ol className="build-timeline">
          {rows.filter(row => STEPS[row.slot]).map(row => <li key={row.slot} data-slot-kind={row.slot}>
            <span className="build-step">{STEPS[row.slot]}</span>
            {choice(row)}{others(row)}
          </li>)}
        </ol>
        {path && <div className="build-path" data-slot-kind="builds"><span className="build-step">{slotLabels.builds}</span>{choice(path)}{others(path)}</div>}
      </section>
      <p className="setup-context" role="status">{loading ? 'Checking for model estimates…' : estimated
        ? 'Adjusted differences compare picks with the most played choice. Toss-ups have no clear winner.'
        : 'Picks are the most played, not proven best. A fed enemy brings in popular items that counter it.'} Percentages are shares of games.</p>
      {failure}
    </>}
  </>
}
