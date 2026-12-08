import { AlertTriangle, ChartSpline } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Area, CartesianGrid, ComposedChart, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { DataState, Segmented } from '../../components/ui'
import { Badge } from '../../components/ui/badge'
import { Input } from '../../components/ui/input'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Select } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { GAME_ROLES, ROLE_LABELS, type ChampionScaling, type ChampionScalingEntry, type GameRole } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { championLabel, count, decimal, interval, niceTicks, percent, points, VIZ } from './format'

type RoleFilter = GameRole | 'ALL'
type SortKey = 'games' | 'later' | 'earlier'

const ROLE_OPTIONS = [{ value: 'ALL' as const, label: 'All' }, ...GAME_ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }))]
const shrunk = (entry: ChampionScalingEntry) => entry.shapeShrunk ?? 0
/** Ranked sorts list only entries with enough games and players; the others stay under "Most games". */
const SORTS: Record<SortKey, { label: string; ranked: boolean; compare: (left: ChampionScalingEntry, right: ChampionScalingEntry) => number }> = {
  games: { label: 'Most games', ranked: false, compare: (left, right) => right.matches - left.matches },
  later: { label: 'Rises most (shrunk)', ranked: true, compare: (left, right) => shrunk(right) - shrunk(left) },
  earlier: { label: 'Falls most (shrunk)', ranked: true, compare: (left, right) => shrunk(left) - shrunk(right) },
}

const entryKey = (entry: ChampionScalingEntry) => `${entry.championId}:${entry.role}`

export function ChampionScalingPanel({ scaling }: { scaling: ChampionScaling }) {
  const [role, setRole] = useState<RoleFilter>('ALL')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>('games')
  const entries = useMemo(() => scaling.entries.map((entry) => ({ ...entry, championName: championLabel(entry.championName) })), [scaling.entries])
  const mostPlayed = useMemo(() => [...entries].sort(SORTS.games.compare)[0], [entries])
  const [selectedKey, setSelectedKey] = useState(() => (mostPlayed ? entryKey(mostPlayed) : ''))
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return entries
      .filter((entry) => (role === 'ALL' || entry.role === role) && (!needle || entry.championName.toLowerCase().includes(needle)))
      .filter((entry) => !SORTS[sort].ranked || entry.ranked)
      .sort(SORTS[sort].compare)
  }, [entries, role, query, sort])
  const selected = entries.find((entry) => entryKey(entry) === selectedKey) ?? visible[0]

  return (
    <Panel aria-labelledby="scaling-champions-title">
      <PanelHeader
        titleId="scaling-champions-title"
        title="Champion scaling"
        description={`Win probability for a champion's team when the game state is even, minute by minute. Above 50% means teams with this champion win more often than the state model predicts at that minute. ${scaling.method.evenState}`}
        actions={<Badge variant="secondary">Observed association</Badge>}
      />
      <PanelBody className="scaling-champion-grid">
        <div className="scaling-champion-picker">
          <Segmented value={role} options={ROLE_OPTIONS} onChange={setRole} ariaLabel="Role" className="w-full" />
          <div className="scaling-picker-row">
            <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a champion" aria-label="Find a champion" />
            <Select value={sort} onChange={(event) => setSort(event.target.value as SortKey)} aria-label="Sort champions">
              {Object.entries(SORTS).map(([key, option]) => <option key={key} value={key}>{option.label}</option>)}
            </Select>
          </div>
          <p className="scaling-list-head" aria-hidden="true"><span>Champion</span><span>Games</span><span>{scaling.method.shapeFrom}→{scaling.method.shapeTo} min</span></p>
          <ul className="scaling-champion-list" aria-label="Champions">
            {visible.map((entry) => (
              <li key={entryKey(entry)}>
                <button type="button" aria-pressed={selected ? entryKey(entry) === entryKey(selected) : false} onClick={() => setSelectedKey(entryKey(entry))}>
                  <span className="scaling-champion-name">
                    {entry.championName}
                    {role === 'ALL' ? <span className="text-muted"> · {ROLE_LABELS[entry.role]}</span> : null}
                  </span>
                  <span className={entry.lowSample || entry.fewPlayers ? 'scaling-count-low tabular-nums' : 'tabular-nums text-muted'}>
                    {entry.lowSample || entry.fewPlayers ? <><AlertTriangle size={12} aria-hidden="true" /><span className="sr-only">{entry.lowSample ? 'Low sample, ' : 'Few players, '}</span></> : null}
                    {count(entry.matches)}
                  </span>
                  <span className="tabular-nums">{entry.shapeShrunk === null ? '—' : points(entry.shapeShrunk)}</span>
                </button>
              </li>
            ))}
          </ul>
          {visible.length === 0 ? <p className="scaling-note">No published champion matches this filter.</p> : null}
          {SORTS[sort].ranked ? (
            <p className="scaling-note">
              Sorted by the shrunk {scaling.method.shapeFrom}→{scaling.method.shapeTo} change, which pulls noisy values toward each champion's no-scaling reference. Champions under {count(scaling.method.lowSampleBelow)} games or {scaling.method.minimumEffectivePlayers} effective players are left out.
            </p>
          ) : null}
        </div>
        {selected ? <ChampionDetail entry={selected} scaling={scaling} /> : (
          <DataState icon={<ChartSpline size={26} aria-hidden="true" />} title="No champion selected">Pick a champion from the list to see its curve.</DataState>
        )}
      </PanelBody>
      <PanelFooter className="scaling-footnotes">
        <p>
          Method: {scaling.method.model}. Intervals: {scaling.method.interval}. Ranking: {scaling.method.ranking}. Champions with fewer than {scaling.method.minimumMatches} games in a role are not shown ({count(scaling.suppressed)} champion–role pairs). Minutes with fewer than {scaling.method.minimumRunning} games still running are cut, and the {scaling.method.shapeFrom}→{scaling.method.shapeTo} change is left empty when either end is cut.
        </p>
        <p>{scaling.method.horizonNote} For a champion that does not scale, expect about {decimal(scaling.method.horizonNullSlope, 2)} × (win rate − 50%).</p>
        <p>{scaling.method.colliderNote}</p>
        <p>Shrinkage: {scaling.method.shrinkage} Multiple comparisons: {scaling.method.multipleComparisons}</p>
        <p>
          Check on simulated champions with flat curves ({scaling.method.flatCurveGate.passed ? 'passed' : 'failed, so no change is published'}): {scaling.method.flatCurveGate.cells.map((cell) => `${count(cell.matches)} games at ${percent(cell.winRate, 0)}: mean ${points(cell.meanShape, 2)}, coverage ${percent(cell.coverage, 0)}`).join('; ')}.
        </p>
      </PanelFooter>
    </Panel>
  )
}

function ChampionDetail({ entry, scaling }: { entry: ChampionScalingEntry; scaling: ChampionScaling }) {
  const overall = new Map(scaling.overallRunning.map((row) => [row.minute, row.share]))
  const data = entry.curve.map((point) => ({
    ...point,
    band: [point.low, point.high],
    share: point.running / entry.matches,
    overall: overall.get(point.minute) ?? null,
  }))
  const lows = data.map((point) => point.low)
  const highs = data.map((point) => point.high)
  const span = Math.max(0.04, 0.5 - Math.min(...lows), Math.max(...highs) - 0.5)
  const ticks = niceTicks(Math.max(0, 0.5 - span), Math.min(1, 0.5 + span), 4)
  const domain: [number, number] = [ticks[0] ?? 0, ticks.at(-1) ?? 1]
  const minutes: [number, number] = [data[0]?.minute ?? 2, data.at(-1)?.minute ?? 40]
  const label = `${entry.championName} ${ROLE_LABELS[entry.role]}`
  return (
    <section className="scaling-champion-detail" aria-label={label}>
      <header className="scaling-detail-head">
        <h3>{entry.championName} <span className="text-muted">{ROLE_LABELS[entry.role]}</span></h3>
        {entry.lowSample ? <Badge variant="warning">Low sample</Badge> : null}
        {entry.fewPlayers ? <Badge variant="warning">Few players</Badge> : null}
        <dl className="scaling-facts">
          <div><dt>Games</dt><dd className="tabular-nums">{count(entry.matches)}</dd></div>
          <div><dt>Players</dt><dd className="tabular-nums">{count(entry.players)} <span className="text-muted">({decimal(entry.effectivePlayers, 0)} effective; top player {percent(entry.topPlayerShare, 0)})</span></dd></div>
          <div><dt>Raw win rate</dt><dd className="tabular-nums">{percent(entry.winRate)}</dd></div>
          <div>
            <dt>Change {scaling.method.shapeFrom}→{scaling.method.shapeTo} min, shrunk</dt>
            <dd className="tabular-nums">
              <ShapeValue entry={entry} />
            </dd>
          </div>
          <div><dt>No-scaling reference</dt><dd className="tabular-nums">{points(entry.shapeReference)}</dd></div>
        </dl>
      </header>
      <figure className="scaling-figure">
        <figcaption><span className="scaling-figure-title">Win probability at an even game state</span></figcaption>
        <div className="scaling-chart" role="img" aria-label={`${label}: win probability at an even game state from minute ${minutes[0]} to ${minutes[1]}`}>
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <ComposedChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
              <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} vertical={false} />
              <XAxis dataKey="minute" type="number" domain={minutes} ticks={minuteTicks(minutes)} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
              <YAxis domain={domain} ticks={ticks} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} width={44} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
              <ReferenceLine y={0.5} stroke="var(--muted)" strokeOpacity={0.7} />
              <Tooltip cursor={{ stroke: 'var(--muted)', strokeOpacity: 0.5 }} content={({ payload }) => {
                const point = payload?.[0]?.payload as (typeof data)[number] | undefined
                return point ? <ChartTooltip title={`Minute ${point.minute}`} rows={[
                  { label: 'Win probability at even state', value: percent(point.p), color: VIZ.primary },
                  { label: '95% pointwise interval', value: `${percent(point.low)}–${percent(point.high)}` },
                  { label: 'Games still running', value: count(point.running) },
                ]} /> : null
              }} />
              <Area dataKey="band" stroke="none" fill={VIZ.primary} fillOpacity={0.14} isAnimationActive={false} activeDot={false} />
              <Line dataKey="p" stroke={VIZ.primary} strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </figure>
      <figure className="scaling-figure">
        <figcaption>
          <span className="scaling-figure-title">Share of games still running</span>
          <span className="scaling-legend">
            <LegendKey color={VIZ.primary} label={entry.championName} />
            <LegendKey color="var(--muted)" label="All games" dashed />
          </span>
        </figcaption>
        <div className="scaling-chart scaling-chart-short" role="img" aria-label={`${label}: share of games still running by minute, against all games`}>
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart data={data} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
              <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} vertical={false} />
              <XAxis dataKey="minute" type="number" domain={minutes} ticks={minuteTicks(minutes)} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
              <YAxis domain={[0, 1]} ticks={[0, 0.5, 1]} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} width={44} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
              <Tooltip cursor={{ stroke: 'var(--muted)', strokeOpacity: 0.5 }} content={({ payload }) => {
                const point = payload?.[0]?.payload as (typeof data)[number] | undefined
                return point ? <ChartTooltip title={`Minute ${point.minute}`} rows={[
                  { label: entry.championName, value: percent(point.share, 0), color: VIZ.primary },
                  ...(point.overall === null ? [] : [{ label: 'All games', value: percent(point.overall, 0), color: 'var(--muted)' }]),
                ]} /> : null
              }} />
              <Line dataKey="share" stroke={VIZ.primary} strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
              <Line dataKey="overall" stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="4 3" dot={false} isAnimationActive={false} activeDot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <p className="scaling-note">{scaling.method.survivorshipNote} Late points describe the games that got there, so read them with this curve.</p>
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
    </section>
  )
}

function ShapeValue({ entry }: { entry: ChampionScalingEntry }) {
  if (entry.fewPlayers) return <>— <span className="text-muted">(too few players to estimate)</span></>
  if (entry.shapeShrunk === null || entry.shapeShrunkLow === null || entry.shapeShrunkHigh === null || entry.shape === null) return <>—</>
  return (
    <>
      {points(entry.shapeShrunk)}{' '}
      <span className="text-muted">
        ({interval(entry.shapeShrunkLow, entry.shapeShrunkHigh)}; raw {points(entry.shape)}
        {entry.fdrSignificant ? '; differs from the no-scaling reference after FDR control' : ''})
      </span>
    </>
  )
}

function minuteTicks([first, last]: [number, number]): number[] {
  const ticks: number[] = []
  for (let minute = Math.ceil(first / 5) * 5; minute <= last; minute += 5) ticks.push(minute)
  return ticks.length > 0 ? ticks : [first, last]
}
