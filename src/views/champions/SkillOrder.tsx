import { useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { abilityIconUrl } from '../../browser/branding/coachIcons'
import { useResource } from '../../browser/useResource'
import { regionName } from '../../domains/champions/personal'
import type { Role } from '../../domains/champions/types'
import { championName, roleNames } from '../../domains/coach/catalog'
import { fullOrder, skillCell, skillPlan, SKILLS, skillOrdersSchema, type EvolveStep, type SkillCell, type SkillOrders, type SkillPlan } from '../../domains/coach/skillOrders'
import { skillValuesSchema, skillVerdicts, type SkillValues, type SkillVerdict } from '../../domains/coach/skillValues'
import { SectionHead } from '../../components/matchday'
import { TextSummary, TextSwitch } from '../../components/ui/text-toggle'
import { formatInt, formatPct } from './format'
import './skillOrder.css'

async function loadSetup<T>(file: string, schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, signal: AbortSignal): Promise<T | undefined> {
  for (const base of ['/api/champion-setup/', '/data/champions/setup/']) {
    const response = await fetch(base + file, { signal })
    // The dev server answers a missing file with the app's HTML.
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) continue
    const parsed = schema.safeParse(await response.json())
    if (parsed.success) return parsed.data
  }
  return undefined
}
/** The build writes one file for the current patch. See tools/champions/skill-orders.ts. */
const loadSkillOrders = (signal: AbortSignal) => loadSetup<SkillOrders>('skills.json', skillOrdersSchema, signal)
/** Modelled differences between orders. The panel works without them. */
const loadSkillValues = (signal: AbortSignal) => loadSetup<SkillValues>('skill-values.json', skillValuesSchema, signal)

/** Below this, a raw win rate is noise. The champion pages use the same floor. */
const MIN_WIN_GAMES = 20
const letters = (order: readonly number[]) => order.map(slot => SKILLS[slot - 1])
const share = (count: number, total: number) => count / total < .005 ? '<1%' : Math.round(100 * count / total) + '%'
const games = (count: number) => `${formatInt(count)} ${count === 1 ? 'game' : 'games'}`

export function SkillOrder({ championId, role, className = '', level = 3, shared }: {
  championId: number, role: Role, className?: string, level?: 2 | 3
  /** The page's own setting for alternatives. `set` is missing while the page shows the switch elsewhere. */
  shared?: { shown: boolean, set?: (shown: boolean) => void }
}) {
  const { state } = useResource(loadSkillOrders, 'Skill orders unavailable')
  const values = useResource(loadSkillValues, 'Skill order differences unavailable').state
  const [own, setOwn] = useState(true)
  const { shown, set } = shared ?? { shown: own, set: setOwn }
  const data = state.status === 'ready' ? state.data : undefined
  const cell = skillCell(data, championId, role)
  const plan = useMemo(() => cell && skillPlan(cell), [cell])
  const verdicts = plan && values.status === 'ready' ? skillVerdicts(values.data, championId, role, plan) : []
  const optional = plan && (plan.otherStart || plan.otherMax || plan.evolve)
  return <section id="skills" className={'skill-order ' + className} aria-label="Skill order">
    <SectionHead level={level} title="Skill order" note={cell && data && `${games(cell.games)} · ${regionName(data.platform)} · patch ${data.patch}`}
      action={optional && set && <TextSwitch pressed={shown} onClick={() => set(!shown)}>Alternatives</TextSwitch>} />
    {state.status === 'loading' ? <p className="text-xs text-muted" role="status">Loading skill orders…</p>
      : !data ? <p className="text-xs text-muted">No skill data is available here yet.</p>
      : !cell || !plan ? <p className="text-xs text-muted">Fewer than {data.minGames} {roleNames[role].toLowerCase()} games for {championName(championId)} on patch {data.patch}, so no order is shown.</p>
      : <>
        <Plan plan={plan} abilities={data.abilities?.[championId]} patch={data.patch} open={shown} />
        {shown && values.status === 'ready' && verdicts.length > 0 && <Verdicts rows={verdicts} values={values.data} />}
        <details className="skill-levels">
          <TextSummary>Level by level</TextSummary>
          <Orders cell={cell} abilities={data.abilities?.[championId]} patch={data.patch} />
        </details>
      </>}
  </section>
}

type Ability = NonNullable<SkillOrders['abilities']>[string][number]

/** The ability's icon with its key. The key stands alone when there is no image. */
function SkillKey({ name, ability, patch }: { name: string; ability?: Ability; patch: string }) {
  const [failed, setFailed] = useState(false)
  return <span className="skill-key" title={ability?.name}>
    {ability && !failed && <img src={abilityIconUrl(ability.icon, patch)} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />}
    <b>{name}</b>{ability && <small>{ability.name}</small>}
  </span>
}

type StepProps = { slots: readonly number[]; column: 1 | 2 | 3; text?: string; detail?: ReactNode; wide?: boolean }

/** The most played order as one line per phase, left to right. Less common choices branch off below it. */
function Plan({ plan, abilities, patch, open }: { plan: SkillPlan; abilities?: Ability[]; patch: string; open: boolean }) {
  const { start, max, ultimate, minor, evolve } = plan
  const otherStart = open ? plan.otherStart : undefined
  const other = open ? plan.otherMax : undefined
  const icon = (slot: number) => <SkillIcon key={slot} ability={abilities?.[slot - 1]} patch={patch} />
  const key = (slot: number) => SKILLS[slot - 1]
  const sequence = ({ order, share: part }: { order: number[]; share: number }, alternative = false) =>
    <span className="skill-start" data-alternative={alternative || undefined}>
      {alternative && <small>or</small>}
      {order.map((slot, i) => <span key={i}>{i > 0 && <small aria-hidden="true">›</small>}{icon(slot)}<b>{key(slot)}</b></span>)}
      {open && <small>{percent(part)}</small>}
    </span>
  const step = ({ slots, column, text = slots.map(key).join(' or '), detail, wide }: StepProps) =>
    <li key={column} className="skill-step" data-column={column} data-wide={wide || undefined}>
      <span className="skill-icons">{slots.map(icon)}</span>
      <span className="skill-text"><b>{text}</b>{detail && <small>{detail}</small>}</span>
    </li>
  /** Phones name the unit once, in the row's label. */
  const at = (word: string, level: number, part?: string) => <><span className="skill-word">{word} </span>{level}{part && ` · ${part}`}</>
  const evolved = ({ slots, shares, level }: EvolveStep, column: 1 | 2 | 3, or = false) => step({ slots, column,
    text: (or ? 'or ' : '') + slots.map(key).join(' or '), detail: at('at', level, open ? shares.map(part => Math.round(100 * part)).join('/') + '%' : undefined) })
  const branches = evolve ? open ? evolve.branches : evolve.branches.slice(0, 1) : []

  return <div className="skill-plan">
    <div className="skill-first"><b className="skill-label">Start</b><div className="skill-starts">
      {sequence(start)}
      {otherStart && sequence(otherStart, true)}
      {!evolve && ultimate.length > 0 && <span className="skill-start">{icon(4)}<b>R</b><small><span className="sr-only">at level </span>{ultimate.join(' · ')}</small></span>}
      {minor.map(({ slot, points, level }) => <span key={slot} className="skill-start">{icon(slot)}<b>{key(slot)}</b><small>{points === 1 ? 'one point' : `${points} points`}, from level {level}</small></span>)}
    </div></div>
    {max.length > 0 && <>
      <b className="skill-label">Max <small className="skill-unit">by level</small></b>
      <div className="skill-tree" role="group" aria-label="Max order">
        <ol role="list" data-path="usual">{max.map(({ slot, level, full }, i) => {
          const part = other && i === other.from ? percent(other.usualShare) : undefined
          return step({ slots: [slot], column: column(i), detail: level ? full ? at('by', level, part) : <>to {level}{part && ` · ${part}`}</> : part ?? (i === 2 ? 'last' : undefined) })
        })}</ol>
        {other && <ol role="list" data-path="other" data-from={other.from} aria-label={`Alternative in ${percent(other.share)} of games`}>
          {other.order.map((slot, i) => i < other.from ? null : step({ slots: [slot], column: column(i),
            text: (i === other.from ? 'or ' : '') + key(slot), detail: i === other.from ? percent(other.share) : i === 2 ? 'last' : undefined }))}
        </ol>}
      </div>
    </>}
    {evolve && <>
      <hr />
      <b className="skill-label" data-evolve="">Evolve <small className="skill-unit">at level, one with each point in R</small></b>
      <div className="skill-tree" data-evolve="" role="group" aria-label="Evolutions, one with each point in R">
        <ol role="list" data-path="usual">
          {evolved(evolve.first, 1)}
          {!open && evolve.eitherOrder
            ? step({ slots: evolve.branches.map(branch => branch.second.slots[0]), column: 2, wide: true, text: evolve.branches.map(branch => key(branch.second.slots[0])).join(' and '),
              detail: <><span className="skill-word">at </span>{evolve.branches[0].second.level} and {evolve.branches[0].third?.level}, either order</> })
            : <>{branches[0] && evolved(branches[0].second, 2)}{branches[0]?.third && evolved(branches[0].third, 3)}</>}
        </ol>
        {branches.slice(1).map(({ second, third }) => <ol key={second.slots[0]} role="list" data-path="other" data-from={1} aria-label={`Or evolve ${key(second.slots[0])} second`}>
          {evolved(second, 2, true)}{third && evolved(third, 3)}
        </ol>)}
      </div>
    </>}
  </div>
}

const NO_WINNER = { even: 'about even, within 3 pp', unclear: 'no clear difference', unsupported: 'no fair comparison yet' }

/** Which order wins more in similar games, one line per alternative above. */
function Verdicts({ rows, values }: { rows: SkillVerdict[]; values: SkillValues }) {
  const patches = values.patches.length > 1 ? `patches ${values.patches[0]}–${values.patches.at(-1)}` : `patch ${values.patches[0]}`
  // Most champions have too few games for an answer. That takes one line, not a list.
  if (rows.every(row => row.verdict === 'unsupported')) return <p className="skill-verdicts"><small>No fair comparison between these orders yet, <span>{patches}.</span></small></p>
  if (rows.every(row => row.verdict === 'unclear')) return <p className="skill-verdicts"><small>{rows.length > 1 ? 'None of these alternatives' : 'Neither order'} clearly wins more in similar games, <span>{patches}.</span></small></p>
  return <div className="skill-verdicts" role="group" aria-label="Which order wins more">
    <b className="skill-label">Which wins more <small>in similar games, <span>{patches}</span></small></b>
    <dl>{rows.map(row => <div key={row.label}>
      <dt>{row.label}</dt>
      <dd>{row.verdict === 'clear'
        ? <><b>{row.order} over {row.than}</b> <strong>+{row.points.toFixed(1)} pp</strong> <small>likely {row.low < .05 ? 'just above 0' : row.low.toFixed(1)} to {row.high.toFixed(1)} · {games(row.games)}</small></>
        : <><b>{row.order} or {row.than}</b> <small>{NO_WINNER[row.verdict]}{row.verdict !== 'unsupported' && ` · ${games(row.games)}`}</small></>}</dd>
    </div>)}</dl>
  </div>
}

const column = (index: number) => Math.min(index + 1, 3) as 1 | 2 | 3
const percent = (part: number) => Math.round(100 * part) + '%'

function SkillIcon({ ability, patch }: { ability?: Ability; patch: string }) {
  const [failed, setFailed] = useState(false)
  return ability && !failed ? <img src={abilityIconUrl(ability.icon, patch)} alt="" title={ability.name} loading="lazy" decoding="async" onError={() => setFailed(true)} /> : null
}

function Orders({ cell, abilities, patch }: { cell: SkillCell; abilities?: Ability[]; patch: string }) {
  const { path, maxed, starts } = cell
  const ranks = useMemo(() => path.map((slot, i) => path.slice(0, i + 1).filter(s => s === slot).length), [path])
  // Jayce and Aphelios never spend a point on R, so they get no R row.
  const lanes = SKILLS.map((name, i) => ({ name, slot: i + 1, ability: abilities?.[i] })).filter(lane => path.includes(lane.slot))
  return <div className="skill-detail">
    {path.length > 0 && <div className="skill-lanes" style={{ '--lanes': lanes.length, '--levels': path.length } as CSSProperties}>
      <table>
        <caption>{letters(fullOrder(maxed[0].order)).join(' > ')}, level by level</caption>
        <thead><tr><th scope="col"><span className="sr-only">Skill</span></th>{path.map((_, i) => <th scope="col" key={i}>{i + 1}</th>)}</tr></thead>
        <tbody>{lanes.map(({ name, slot, ability }) => <tr key={name} data-ultimate={slot === 4 || undefined}>
          <th scope="row"><SkillKey name={name} ability={ability} patch={patch} /></th>
          {path.map((taken, i) => <td key={i}>{taken === slot && <span><span className="sr-only">Rank </span>{ranks[i]}</span>}</td>)}
        </tr>)}</tbody>
      </table>
      {/* The branch from each point to the next, behind the ranks. */}
      <svg viewBox={`0 0 ${path.length} ${lanes.length}`} preserveAspectRatio="none" aria-hidden="true">
        <polyline points={path.map((slot, i) => `${i + .5},${lanes.findIndex(lane => lane.slot === slot) + .5}`).join(' ')} />
      </svg>
    </div>}
    <div className="skill-pair">
      <Choices title="First three levels" rows={starts.map(row => ({ ...row, text: letters(row.order).join(' → ') }))} total={cell.startGames} />
      <Choices title="Max order" rows={maxed.map(row => ({ ...row, text: letters(fullOrder(row.order)).join(' > ') }))} total={cell.maxedGames}
        empty="No game here lasted long enough to max two skills." />
    </div>
    <p className="text-xs text-muted">Follow the line from level 1 to {path.length || 18}; numbers are skill ranks. Win rates here are raw and do not show that an order wins more. “Which wins more” compares games that were alike when the orders split; it cannot see why a player chose one. A fair comparison needs enough different players on both orders, in games that were alike. Max orders only count games long enough to max two skills. The chart leaves out games with an extra skill point, such as from Triple Tonic.{cell.evolutions && ' Each evolution’s share is out of the games that made the same evolutions before it.'}</p>
  </div>
}

function Choices({ title, rows, total, empty }: { title: string, rows: { text: string, games: number, wins: number }[], total: number, empty?: string }) {
  return <div className="skill-card">
    <h4 className="text-xs text-muted">{title}</h4>
    {!rows.length && <p className="text-xs">{empty}</p>}
    <ol className="skill-choices">
      {rows.map(row => <li key={row.text}>
        <strong>{row.text}</strong>
        <span>{share(row.games, total)} of games</span>
        <small>{games(row.games)}{row.games >= MIN_WIN_GAMES && ` · ${formatPct(row.wins / row.games, 0)} won`}</small>
      </li>)}
    </ol>
  </div>
}
