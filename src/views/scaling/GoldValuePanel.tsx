import type { Strata } from '../../browser/game-state/strata'
import { TextSummary } from '../../components/ui/text-toggle'
import { useStateFilter } from './StateFilter'
import { Select } from '../../components/ui/select'
import { Fragment } from 'react'
import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { GAME_ROLES, ROLE_LABELS, type GameRole, type GoldValue } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { interval, niceTicks, points, remPx, share, VIZ } from './format'

const TABLE_MINUTES = [5, 10, 15, 20, 25, 30, 35]

export function GoldValuePanel({ gold: base, strata, minute = 30, onMinute = () => {} }: {
  gold: GoldValue
  strata?: Strata<GoldValue>
  minute?: number
  onMinute?: (minute: number) => void
}) {
  const { data: gold, filter } = useStateFilter(base, strata)
  const available = [...new Set(gold.series.flatMap(series => series.points.map(p => p.minute)))].sort((a, b) => a - b)
  const selected = available.includes(minute) ? minute : available.find(m => m > minute) ?? available.at(-1)
  const rows = GAME_ROLES.map(role => {
    const samples = gold.series.find(series => series.role === role)?.points ?? []
    return { role, samples, sample: samples.find(p => p.minute === selected) }
  })
  const limit = Math.max(.2, ...rows.flatMap(row => row.samples.map(p => Math.abs(p.deltaWinProbability))))
  const ticks = TABLE_MINUTES.filter(t => t >= 10)
  return (
    <div>
      {filter}
      <div className="scale-layout">
        <section>
          <div className="scale-heading"><h2>Who holds the extra 1,000 gold?</h2></div>
          <p>Change in win chance by role and minute · observed association</p>
          <div className="scale-heat">
            <span />
            {ticks.map(t => <button key={t} type="button" disabled={!available.includes(t)} onClick={() => onMinute(t)} aria-pressed={t === selected}>{t}′</button>)}
            {rows.map(({ role, samples }) => (
              <Fragment key={role}>
                <b>{ROLE_LABELS[role]}</b>
                {ticks.map(t => {
                  const value = samples.find(p => p.minute === t)?.deltaWinProbability
                  const label = value === undefined ? '—' : points(value)
                  return <button type="button" key={t} disabled={value === undefined} aria-pressed={t === selected} onClick={() => onMinute(t)}
                    aria-label={`${ROLE_LABELS[role]}, ${t} minutes, ${label}`}
                    style={{ backgroundColor: `color-mix(in srgb, ${(value ?? 0) < 0 ? 'var(--down)' : 'var(--up)'} ${Math.abs(value ?? 0) / limit * 58}%, var(--raised))` }}>
                    {label.replace(' pp', '')}
                  </button>
                })}
              </Fragment>
            ))}
          </div>
        </section>
        <section>
          <div className="scale-heading">
            <h2>Role comparison</h2>
            <Select aria-label="Choose gold minute" value={selected} disabled={!available.length} onChange={event => onMinute(Number(event.target.value))}>
              {available.map(t => <option value={t} key={t}>{t} min</option>)}
            </Select>
          </div>
          {rows.toSorted((a, b) => (b.sample?.deltaWinProbability ?? -Infinity) - (a.sample?.deltaWinProbability ?? -Infinity)).map(({ role, sample }) => (
            <div className="scale-money" key={role}>
              <b>{ROLE_LABELS[role]}</b>
              <span className="scale-bar" data-loss={(sample?.deltaWinProbability ?? 0) < 0 || undefined}><i style={{ width: Math.abs(sample?.deltaWinProbability ?? 0) / limit * 100 + '%' }} /></span>
              <strong>{sample ? points(sample.deltaWinProbability) : '—'}
                {sample && <small>{interval(sample.low, sample.high)}</small>}
              </strong>
            </div>
          ))}
        </section>
      </div>
      <details className="scale-more">
        <TextSummary>Gold curves by role</TextSummary>
        <GoldEvidence gold={gold} />
      </details>
    </div>
  )
}

function GoldEvidence({ gold }: { gold: GoldValue }) {
  const minutes = [...new Set(gold.series.flatMap(series => series.points.map(point => point.minute)))].sort((a, b) => a - b)
  const byRole = new Map<GameRole, GoldValue['series'][number]>(gold.series.map((series) => [series.role, series]))
  const extremes = gold.series.flatMap((series) => series.points.flatMap((point) => [point.low, point.high]))
  const top = Math.max(0.01, ...extremes)
  const bottom = Math.min(0, ...extremes)
  const ticks = niceTicks(bottom, top)
  const domain: [number, number] = [ticks[0] ?? bottom, ticks.at(-1) ?? top]
  return (
    <Panel aria-labelledby="scaling-gold-title">
      <PanelHeader
        titleId="scaling-gold-title"
        title="Gold leads and win probability"
        actions={<Badge>Observed association</Badge>}
      />
      <PanelBody>
        <p className="scaling-legend scaling-legend-block">
          <LegendKey color={VIZ.primary} label="+1,000 gold lead" />
          <span className="text-muted">Shaded · 95% range</span>
        </p>
        <div className="scaling-multiples">
          {GAME_ROLES.map((role) => {
            const series = byRole.get(role)
            const data = (series?.points ?? []).map((point) => ({
              minute: point.minute,
              gold: point.deltaWinProbability,
              goldBand: [point.low, point.high],
              leadShare: point.leadShare,
            }))
            return (
              <figure key={role} className="scaling-multiple">
                <figcaption className="scaling-figure-title">{ROLE_LABELS[role]}</figcaption>
                <div className="scaling-chart scaling-chart-multiple">
                  <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <ComposedChart data={data} aria-label={`${ROLE_LABELS[role]}: win probability change with a 1,000 gold lead by minute`} margin={{ top: 6, right: 8, bottom: 2, left: 0 }}>
                      <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} vertical={false} />
                      <XAxis dataKey="minute" type="number" domain={[2, 40]} ticks={[10, 20, 30, 40]} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: '0.6875rem' }} />
                      <YAxis domain={domain} ticks={ticks} tickFormatter={(value: number) => points(value, 0).replace(' pp', '')} tickLine={false} width={remPx(2.125)} tick={{ fill: 'var(--muted)', fontSize: '0.6875rem' }} />
                      <ReferenceLine y={0} stroke="var(--muted)" strokeOpacity={0.7} />
                      <Tooltip cursor={{ stroke: 'var(--muted)', strokeOpacity: 0.5 }} content={({ payload }) => {
                        const point = payload?.[0]?.payload as (typeof data)[number] | undefined
                        return point ? <ChartTooltip title={`${ROLE_LABELS[role]} · minute ${point.minute}`} rows={[
                          { label: 'with a 1,000 gold lead', value: points(point.gold), color: VIZ.primary },
                          { label: 'frames with a lead this large', value: share(point.leadShare, 0) },
                        ]} /> : null
                      }} />
                      <Area dataKey="goldBand" stroke="none" fill={VIZ.primary} fillOpacity={0.14} isAnimationActive={false} activeDot={false} />
                      <Line dataKey="gold" stroke={VIZ.primary} strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              </figure>
            )
          })}
        </div>
        <TableView summary="Values by role and minute">
          <Table aria-label="Win probability change with a 1,000 gold lead">
            <TableHeader>
              <TableRow>
                <TableHead>Role</TableHead>
                {minutes.map((minute) => <TableHead key={minute} className="text-right">{minute} min</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {gold.series.map((series) => (
                <TableRow key={series.role}>
                  <TableHead scope="row" className="font-normal">{ROLE_LABELS[series.role]}</TableHead>
                  {minutes.map((minute) => {
                    const point = series.points.find((row) => row.minute === minute)
                    return (
                      <TableCell key={minute} className="text-right tabular-nums" title={point ? `95% interval ${interval(point.low, point.high)}` : undefined}>
                        {point ? <>{points(point.deltaWinProbability)}<small className="block text-muted">{interval(point.low, point.high)}</small>
                          <small className="block text-muted">{share(point.leadShare)} of frames</small></> : '—'}
                      </TableCell>
                    )
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableView>
      </PanelBody>
    </Panel>
  )
}
