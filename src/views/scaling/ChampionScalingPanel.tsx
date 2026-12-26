import { Select } from '../../components/ui/select'
import { Segmented } from '../../components/ui/segmented'
import { TextSummary } from '../../components/ui/text-toggle'
import { AlertTriangle, ChevronRight, ChartSpline, UsersRound } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { DataState } from '../../components/ui/data-state'
import { Badge } from '../../components/ui/badge'
import { queryEnum, queryParam, useQuerySync } from '../../browser/navigation'
import { championsHref } from '../../browser/champions/navigation'
import { MiniCurve, Portrait, ScalingComparison } from './ScalingComparison'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { GAME_ROLES, ROLE_LABELS, type ChampionScaling, type ChampionScalingEntry, type GameRole } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { championLabel, count, decimal, interval, percent, points, remPx, share, VIZ, miniScale } from './format'

export type RoleFilter = GameRole | 'ALL'
type SortKey = 'games' | 'later' | 'earlier'

const ROLE_OPTIONS = [{ value: 'ALL' as const, label: 'All' }, ...GAME_ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }))]
const shrunk = (entry: ChampionScalingEntry) => entry.shapeShrunk ?? 0
/** Ranked sorts list only entries with enough games and players; the others stay under "Most games". */
const SORTS: Record<SortKey, { label: string; ranked: boolean; compare: (left: ChampionScalingEntry, right: ChampionScalingEntry) => number }> = {
  games: { label: 'Most games', ranked: false, compare: (left, right) => right.matches - left.matches },
  later: { label: 'Biggest gain', ranked: true, compare: (left, right) => shrunk(right) - shrunk(left) },
  earlier: { label: 'Biggest drop', ranked: true, compare: (left, right) => shrunk(left) - shrunk(right) },
}

const entryKey = (entry: ChampionScalingEntry) => `${entry.championId}:${entry.role}`

const ROLE_PATHS: Record<GameRole, string> = {
  TOP: 'M4 20V4h16l-4 4H8v8zM14 14h6v6h-6z',
  MIDDLE: 'M3 17 17 3h4v4L7 21H3zM4 10V4h6M14 20h6v-6',
  BOTTOM: 'M4 20h16V4l-4 4v8H8zM4 4h6v6H4z',
  UTILITY: 'M2 6h7l3 4 3-4h7l-4 5h-3l1 5-4 5-4-5 1-5H6zM12 3v2',
  JUNGLE: 'M12 21C9 10 5 7 3 6l3 10zM12 21c-1-8 0-15 3-19l1 9 5-5-3 10z',
}

interface ChampionProps {
  band?: string
  scaling: ChampionScaling
  role: RoleFilter
  onRoleChange: (role: RoleFilter) => void
  minute?: number
  onMinute?: (minute: number) => void
}

export function ChampionScalingPanel({ band = 'even', scaling, role, onRoleChange, minute = 30, onMinute = () => {} }: ChampionProps) {
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>(() => queryEnum('sort', ['later', 'earlier', 'games'] as const, scaling.entries.some(entry => entry.ranked) ? 'later' : 'games'))
  const entries = useMemo(() => scaling.entries.map(entry => ({ ...entry, championName: championLabel(entry.championName) }))
    .sort((a, b) => a.championName.localeCompare(b.championName)), [scaling.entries])
  const [selection, setPair] = useState<ChampionScalingEntry[] | undefined>(() => {
    const keys = queryParam('pair')?.split(',')
    if (!keys || keys.length !== 2 || keys[0] === keys[1]) return
    const saved = keys.flatMap(key => entries.filter(entry => entryKey(entry) === key))
    return saved.length === 2 ? saved : undefined
  })
  useQuerySync('scaling', {
    sort: sort === 'later' ? '' : sort,
    pair: selection?.map(entryKey).join(','),
  })
  const curveScale = useMemo(() => miniScale(entries), [entries])
  const [held, setHeld] = useState(0)
  const chart = useRef<HTMLDivElement>(null)
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return entries
      .filter(entry => (role === 'ALL' || entry.role === role) && entry.championName.toLowerCase().includes(needle))
      .filter(entry => !SORTS[sort].ranked || entry.ranked)
      .sort(SORTS[sort].compare)
  }, [entries, role, query, sort])
  const selected = selection?.flatMap(choice => entries.filter(entry => entryKey(choice) === entryKey(entry)))
  const pair = selected?.length ? selected : visible.slice(0, 2)
  const { shapeFrom, shapeTo } = scaling.method
  const firstMinute = scaling.overallRunning[0]?.minute ?? 2

  function pick(slot: number, entry: ChampionScalingEntry) {
    setPair(pair.map((current, i) => i === slot ? entry : current === entry ? pair[slot] : current))
  }

  return (
    <div>
      <div className="scale-layout scale-discovery">
        <section className="scale-explorer">
          <div className="scale-heading">
            <h2>Scaling by role</h2>
            {pair.length > 1 && <Select aria-label="Keep one champion" value={held} onChange={event => setHeld(Number(event.target.value))}>
              {pair.map((entry, i) => <option key={entryKey(entry)} value={i}>Keep {entry.championName}{pair[0].championId === pair[1].championId ? ' · ' + ROLE_LABELS[entry.role] : ''}</option>)}
            </Select>}
          </div>
          <Segmented ariaLabel="Role" fill value={role} onChange={value => { onRoleChange(value); setPair(undefined); setHeld(0); setQuery('') }}
            options={ROLE_OPTIONS.map(({ value, label }) => ({ value, label: <>
              {value !== 'ALL' && <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><path d={ROLE_PATHS[value]} /></svg>}
              {label}
            </> }))} />
          <div className="scale-filters">
            <input type="search" value={query} onChange={event => { setPair(pair.length ? pair : undefined); setQuery(event.target.value) }} placeholder="Find a champion" aria-label="Filter champions" />
            <Select value={sort} onChange={event => { setSort(event.target.value as SortKey); setPair(undefined); setHeld(0) }} aria-label="Sort champions">
              {Object.entries(SORTS).map(([key, option]) => <option key={key} value={key}>{option.label}</option>)}
            </Select>
          </div>
          <div className="scale-row scale-labels" aria-hidden="true"><span>Champion</span><span>Curve</span><span>{shapeFrom}′</span><span>{shapeTo}′</span><span>{sort === 'games' ? 'Gain' : 'Adj. gain'}</span></div>
          <div key={role + sort + query} className="scale-roster" role="group" aria-label="Champions">
            {visible.map(entry => {
              const slot = pair.indexOf(entry)
              const gain = sort === 'games' ? entry.shape : entry.shapeShrunk
              const verdict = shapeVerdict(entry)
              const probability = (minute: number) => {
                const sample = entry.curve.find(p => p.minute === minute)
                return sample ? percent(sample.p) : '—'
              }
              return (
                <button key={entryKey(entry)} type="button" className="scale-row" data-slot={slot} aria-pressed={slot >= 0}
                  disabled={pair[held] === entry && pair.length > 1} onClick={() => {
                    if (pair.length < 2) setPair(pair[0] === entry ? [entry] : [pair[0], entry])
                    else pick(1 - held, entry)
                    chart.current?.scrollIntoView({ block: 'nearest' })
                  }}>
                  <span className="scale-identity"><Portrait entry={entry} patch={scaling.patch} />
                    <span><b>{entry.championName}</b><small>{role === 'ALL' && ROLE_LABELS[entry.role] + ' · '}{count(entry.matches)}
                      {(entry.lowSample || entry.fewPlayers) && <AlertTriangle size={12} aria-label={entry.fewPlayers ? 'Few players' : 'Low sample'} />}</small></span>
                  </span>
                  <MiniCurve entry={entry} first={firstMinute} scale={curveScale} />
                  <span><span className="sr-only">{shapeFrom} min </span>{probability(shapeFrom)}</span>
                  <span><span className="sr-only">{shapeTo} min </span>{probability(shapeTo)}</span>
                  <strong data-clear={verdict.clear}><span className="sr-only">Change </span>{gain === null ? '—' : points(gain).replace(' pp', '')}<VerdictMark verdict={verdict} /></strong>
                </button>
              )
            })}
            {!visible.length && <p className="scaling-note">No published champion matches this filter.</p>}
          </div>
          <p className="scale-hint"><b>{sort === 'games' ? 'Gain' : 'Adj. gain'}</b>: the change in team win chance from {shapeFrom}′ to {shapeTo}′, in percentage points{sort === 'games' ? '' : ', pulled toward zero when games are few'}. <span data-key="up">↑ green</span> or <span data-key="down">↓ pink</span>: clearly above or below the usual change. ~ white: inconclusive, it could be noise. ○: not tested, too few games or players.</p>
        </section>
        <div ref={chart}>
          {pair.length ? <ScalingComparison band={band} first={firstMinute} pair={pair} entries={entries} patch={scaling.patch} reference={shapeFrom}
            minute={minute} onMinute={onMinute} onPick={(slot, entry) => {
              pick(slot, entry)
              onRoleChange(entry.role)
              setQuery('')
            }} /> : <DataState icon={<ChartSpline aria-hidden="true" />} title="No scaling estimates">Try another role or choose Most games to include smaller samples.</DataState>}
        </div>
      </div>
      <div className="scale-links"><span>Observed association</span>
        {pair.map(entry => <a key={entryKey(entry)} href={championsHref({ role: entry.role, championId: entry.championId })}>{entry.championName} stats <ChevronRight size={14} /></a>)}
      </div>
      {pair.map(entry => (
        <details key={entryKey(entry)} className="scale-more">
          <TextSummary>{entry.championName} · {ROLE_LABELS[entry.role]} · Estimates and samples</TextSummary>
          <ChampionDetail entry={entry} scaling={scaling} />
        </details>
      ))}
    </div>
  )
}

function ChampionDetail({ entry, scaling }: { entry: ChampionScalingEntry; scaling: ChampionScaling }) {
  const label = `${entry.championName} ${ROLE_LABELS[entry.role]}`
  const verdict = shapeVerdict(entry)
  return (
    <section className="scaling-champion-detail" aria-label={label}>
      <header className="scaling-detail-head">
        <h3>{entry.championName} <span className="text-muted">{ROLE_LABELS[entry.role]}</span></h3>
        {entry.lowSample ? <Badge>Low sample</Badge> : null}
        {entry.fewPlayers ? <Badge>Few players</Badge> : null}
        <p className="scaling-verdict" data-clear={verdict.clear}><b>{verdict.lead}</b> · {verdict.detail}</p>
      </header>
      {entry.fewPlayers ? (
        <DataState icon={<UsersRound size={26} aria-hidden="true" />} title="No curve for this champion">
          {decimal(entry.effectivePlayers, 0)} effective players · {scaling.method.minimumEffectivePlayers} required
        </DataState>
      ) : <ChampionCurves entry={entry} scaling={scaling} label={label} />}
      <dl className="scaling-facts">
        <div><dt>Games</dt><dd className="tabular-nums">{count(entry.matches)}</dd></div>
        <div><dt>Players</dt><dd className="tabular-nums">{count(entry.players)} <span className="text-muted">({decimal(entry.effectivePlayers, 0)} effective; top player {share(entry.topPlayerShare, 0)})</span></dd></div>
        <div><dt>Raw win rate</dt><dd className="tabular-nums">{percent(entry.winRate)}</dd></div>
        <div><dt>{scaling.method.shapeFrom}→{scaling.method.shapeTo} min change, 95%</dt><dd className="tabular-nums">{entry.shape === null || entry.shapeLow === null || entry.shapeHigh === null ? '—' : <>{points(entry.shape)} <span className="text-muted">({interval(entry.shapeLow, entry.shapeHigh)})</span></>}</dd></div>
        <div><dt>Shrunk change, 95%</dt><dd className="tabular-nums">{entry.shapeShrunk === null || entry.shapeShrunkLow === null || entry.shapeShrunkHigh === null ? '—' : <>{points(entry.shapeShrunk)} <span className="text-muted">({interval(entry.shapeShrunkLow, entry.shapeShrunkHigh)})</span></>}</dd></div>
        <div><dt>No-scaling reference</dt><dd className="tabular-nums">{points(entry.shapeReference)}</dd></div>
        {entry.qValue === null ? null : <div><dt>Against the reference, FDR q</dt><dd className="tabular-nums">{decimal(entry.qValue, 3)}</dd></div>}
      </dl>
    </section>
  )
}

function ChampionCurves({ entry, scaling, label }: { entry: ChampionScalingEntry; scaling: ChampionScaling; label: string }) {
  const overall = new Map(scaling.overallRunning.map((row) => [row.minute, row.share]))
  const data = entry.curve.map((point) => ({
    ...point,
    share: point.running / entry.matches,
    overall: overall.get(point.minute) ?? null,
  }))
  const minutes: [number, number] = [data[0]?.minute ?? 2, data.at(-1)?.minute ?? 40]
  return (
    <>
      <figure className="scaling-figure">
        <figcaption>
          <span className="scaling-figure-title">Share of games still running</span>
          <span className="scaling-legend">
            <LegendKey color={VIZ.primary} label={entry.championName} />
            <LegendKey color="var(--muted)" label="All games" dashed />
          </span>
        </figcaption>
        <div className="scaling-chart scaling-chart-short">
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart data={data} aria-label={`${label}: share of games still running by minute, against all games`} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
              <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} vertical={false} />
              <XAxis dataKey="minute" type="number" domain={minutes} ticks={minuteTicks(minutes)} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: '0.75rem' }} />
              <YAxis domain={[0, 1]} ticks={[0, 0.5, 1]} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} width={remPx(2.75)} tick={{ fill: 'var(--muted)', fontSize: '0.75rem' }} />
              <Tooltip cursor={{ stroke: 'var(--muted)', strokeOpacity: 0.5 }} content={({ payload }) => {
                const point = payload?.[0]?.payload as (typeof data)[number] | undefined
                return point ? <ChartTooltip title={`Minute ${point.minute}`} rows={[
                  { label: entry.championName, value: share(point.share, 0), color: VIZ.primary },
                  ...(point.overall === null ? [] : [{ label: 'All games', value: share(point.overall, 0), color: 'var(--muted)' }]),
                ]} /> : null
              }} />
              <Line dataKey="share" stroke={VIZ.primary} strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
              <Line dataKey="overall" stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="4 3" dot={false} isAnimationActive={false} activeDot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </figure>
      <TableView summary={`${entry.championName} values by minute`}>
        <Table aria-label={`${label} values by minute`}>
          <TableHeader><TableRow><TableHead>Minute</TableHead><TableHead className="text-right">Win probability</TableHead><TableHead className="text-right">95% pointwise interval</TableHead><TableHead className="text-right">Games running</TableHead></TableRow></TableHeader>
          <TableBody>
            {entry.curve.map((point) => (
              <TableRow key={point.minute}>
                <TableCell className="tabular-nums">{point.minute}</TableCell>
                <TableCell className="text-right tabular-nums">{percent(point.p)}</TableCell>
                <TableCell className="text-right tabular-nums">{percent(point.low)}–{percent(point.high)}</TableCell>
                <TableCell className="text-right tabular-nums">{count(point.running)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableView>
    </>
  )
}

interface ShapeVerdict {
  /** Set only for ranked entries that differ from the no-scaling reference after FDR control. */
  clear: 'up' | 'down' | undefined
  lead: string
  detail: string
}

/**
 * Words and colour for the 15→30 change. Both come from one test: Benjamini-Hochberg FDR control of
 * the raw change against the entry's no-scaling reference, over the ranked list.
 */
const MARKS = { up: '↑', down: '↓', inconclusive: '~', untested: '○' } as const

/** The verdict as a mark beside the gain, so it does not rest on colour alone. */
function VerdictMark({ verdict }: { verdict: ShapeVerdict }) {
  const kind = verdict.clear ?? (verdict.lead === 'Inconclusive' ? 'inconclusive' : 'untested')
  return <><span className="scale-mark" data-kind={kind} aria-hidden="true">{MARKS[kind]}</span><span className="sr-only">, {verdict.lead.toLowerCase()}</span></>
}

function shapeVerdict(entry: ChampionScalingEntry): ShapeVerdict {
  if (entry.fewPlayers) return { clear: undefined, lead: 'No scaling estimate', detail: 'Too few players' }
  if (entry.shape === null || entry.shapeShrunk === null || entry.shapeShrunkLow === null || entry.shapeShrunkHigh === null) {
    return { clear: undefined, lead: 'No scaling estimate', detail: 'Too few games at one endpoint' }
  }
  if (entry.qValue === null) return { clear: undefined, lead: 'Not tested', detail: 'Low sample' }
  const detail = `FDR q ${decimal(entry.qValue, 3)}`
  if (!entry.fdrSignificant) return { clear: undefined, lead: 'Inconclusive', detail }
  const direction = entry.shape > entry.shapeReference ? 'up' : 'down'
  return { clear: direction, lead: direction === 'up' ? 'Above reference' : 'Below reference', detail }
}

function minuteTicks([first, last]: [number, number]): number[] {
  const ticks: number[] = []
  for (let minute = Math.ceil(first / 5) * 5; minute <= last; minute += 5) ticks.push(minute)
  return ticks.length > 0 ? ticks : [first, last]
}
