import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { GAME_ROLES, ROLE_LABELS, type GameRole, type GoldValue } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { count, decimal, interval, niceTicks, points, VIZ } from './format'

const TABLE_MINUTES = [5, 10, 15, 20, 25, 30, 35]

export function GoldValuePanel({ gold }: { gold: GoldValue }) {
  const byRole = new Map<GameRole, { gold?: GoldValue['series'][number]; xp?: GoldValue['series'][number] }>()
  for (const series of gold.series) byRole.set(series.role, { ...byRole.get(series.role), [series.resource]: series })
  const extremes = gold.series.flatMap((series) => series.points.flatMap((point) => [point.low, point.high]))
  const top = Math.max(0.01, ...extremes)
  const bottom = Math.min(0, ...extremes)
  const ticks = niceTicks(bottom, top)
  const domain: [number, number] = [ticks[0] ?? bottom, ticks.at(-1) ?? top]
  return (
    <Panel aria-labelledby="scaling-gold-title">
      <PanelHeader
        titleId="scaling-gold-title"
        title="What 1,000 gold or XP is worth"
        description="Change in win probability from an even game when one role gains 1,000 gold or 1,000 XP, with the other roles' leads and the objective count held fixed."
        actions={<Badge variant="secondary">Observed association</Badge>}
      />
      <PanelBody>
        <p className="scaling-legend scaling-legend-block">
          <LegendKey color={VIZ.primary} label="+1,000 gold" />
          <LegendKey color={VIZ.secondary} label="+1,000 XP" />
          <span className="text-muted">Percentage points; shaded: 95% interval. All five charts share one scale.</span>
        </p>
        <div className="scaling-multiples">
          {GAME_ROLES.map((role) => {
            const series = byRole.get(role)
            const data = (series?.gold?.points ?? []).map((point, index) => {
              const xp = series?.xp?.points[index]
              return {
                minute: point.minute,
                gold: point.deltaWinProbability,
                goldBand: [point.low, point.high],
                xp: xp?.deltaWinProbability ?? null,
                xpBand: xp ? [xp.low, xp.high] : null,
              }
            })
            return (
              <figure key={role} className="scaling-multiple">
                <figcaption className="scaling-figure-title">{ROLE_LABELS[role]}</figcaption>
                <div className="scaling-chart scaling-chart-multiple" role="img" aria-label={`${ROLE_LABELS[role]}: win probability change per 1,000 gold and per 1,000 XP by minute`}>
                  <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <ComposedChart data={data} margin={{ top: 6, right: 8, bottom: 2, left: 0 }}>
                      <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} vertical={false} />
                      <XAxis dataKey="minute" type="number" domain={[2, 40]} ticks={[10, 20, 30, 40]} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 11 }} />
                      <YAxis domain={domain} ticks={ticks} tickFormatter={(value: number) => points(value, 0).replace(' pp', '')} tickLine={false} width={34} tick={{ fill: 'var(--muted)', fontSize: 11 }} />
                      <ReferenceLine y={0} stroke="var(--muted)" strokeOpacity={0.7} />
                      <Tooltip cursor={{ stroke: 'var(--muted)', strokeOpacity: 0.5 }} content={({ payload }) => {
                        const point = payload?.[0]?.payload as (typeof data)[number] | undefined
                        return point ? <ChartTooltip title={`${ROLE_LABELS[role]} · minute ${point.minute}`} rows={[
                          { label: 'per 1,000 gold', value: points(point.gold), color: VIZ.primary },
                          ...(point.xp === null ? [] : [{ label: 'per 1,000 XP', value: points(point.xp), color: VIZ.secondary }]),
                        ]} /> : null
                      }} />
                      <Area dataKey="xpBand" stroke="none" fill={VIZ.secondary} fillOpacity={0.12} isAnimationActive={false} activeDot={false} />
                      <Area dataKey="goldBand" stroke="none" fill={VIZ.primary} fillOpacity={0.14} isAnimationActive={false} activeDot={false} />
                      <Line dataKey="xp" stroke={VIZ.secondary} strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
                      <Line dataKey="gold" stroke={VIZ.primary} strokeWidth={2} dot={false} isAnimationActive={false} activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }} />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              </figure>
            )
          })}
        </div>
        <TableView summary="Values by role and minute">
          <Table aria-label="Win probability change per 1,000 gold and XP">
            <TableHeader>
              <TableRow>
                <TableHead>Role</TableHead>
                <TableHead>Resource</TableHead>
                {TABLE_MINUTES.map((minute) => <TableHead key={minute} className="text-right">{minute} min</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {gold.series.map((series) => (
                <TableRow key={`${series.role}-${series.resource}`}>
                  <TableHead scope="row" className="font-normal">{ROLE_LABELS[series.role]}</TableHead>
                  <TableCell>{series.resource === 'gold' ? '+1,000 gold' : '+1,000 XP'}</TableCell>
                  {TABLE_MINUTES.map((minute) => {
                    const point = series.points.find((row) => row.minute === minute)
                    return (
                      <TableCell key={minute} className="text-right tabular-nums" title={point ? `95% interval ${interval(point.low, point.high)}` : undefined}>
                        {point ? points(point.deltaWinProbability) : '—'}
                      </TableCell>
                    )
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableView>
      </PanelBody>
      <PanelFooter className="scaling-footnotes">
        <p>
          Method: {gold.method.model}. Fit on {count(gold.method.fitMatches)} train and calibration matches; on the newest test matches its log loss is {decimal(gold.method.testMetrics.logLoss)}. Intervals: {gold.method.interval}. Gold and XP are counted per role against the opposing laner, so a value describes a lead held by that role, not where the gold came from.
        </p>
      </PanelFooter>
    </Panel>
  )
}
