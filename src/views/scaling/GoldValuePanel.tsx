import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { GAME_ROLES, ROLE_LABELS, type GameRole, type GoldValue } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { count, interval, niceTicks, percent, points, sentence, VIZ } from './format'

const TABLE_MINUTES = [5, 10, 15, 20, 25, 30, 35]

export function GoldValuePanel({ gold }: { gold: GoldValue }) {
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
        description="How much higher the win probability is, from an even game, when one role leads the opposing player in that role by 1,000 gold. Nothing else is held fixed, so this includes the team gold, XP and objectives that tend to come with that lead. It is an association, not what the gold itself is worth."
        actions={<Badge variant="secondary">Observed association</Badge>}
      />
      <PanelBody>
        <p className="scaling-legend scaling-legend-block">
          <LegendKey color={VIZ.primary} label="+1,000 gold lead" />
          <span className="text-muted">Percentage points; shaded: pointwise 95% interval. All five charts share one scale. {sentence(gold.method.support)}</span>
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
                <div className="scaling-chart scaling-chart-multiple" role="img" aria-label={`${ROLE_LABELS[role]}: win probability change with a 1,000 gold lead by minute`}>
                  <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                    <ComposedChart data={data} margin={{ top: 6, right: 8, bottom: 2, left: 0 }}>
                      <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} vertical={false} />
                      <XAxis dataKey="minute" type="number" domain={[2, 40]} ticks={[10, 20, 30, 40]} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 11 }} />
                      <YAxis domain={domain} ticks={ticks} tickFormatter={(value: number) => points(value, 0).replace(' pp', '')} tickLine={false} width={34} tick={{ fill: 'var(--muted)', fontSize: 11 }} />
                      <ReferenceLine y={0} stroke="var(--muted)" strokeOpacity={0.7} />
                      <Tooltip cursor={{ stroke: 'var(--muted)', strokeOpacity: 0.5 }} content={({ payload }) => {
                        const point = payload?.[0]?.payload as (typeof data)[number] | undefined
                        return point ? <ChartTooltip title={`${ROLE_LABELS[role]} · minute ${point.minute}`} rows={[
                          { label: 'with a 1,000 gold lead', value: points(point.gold), color: VIZ.primary },
                          { label: 'frames with a lead this large', value: percent(point.leadShare, 0) },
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
                {TABLE_MINUTES.map((minute) => <TableHead key={minute} className="text-right">{minute} min</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {gold.series.map((series) => (
                <TableRow key={series.role}>
                  <TableHead scope="row" className="font-normal">{ROLE_LABELS[series.role]}</TableHead>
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
          Method: {gold.method.model}. Fit on {count(gold.matches)} train and calibration matches ({count(gold.frames)} minute frames) and checked on the {count(gold.method.testMatches)} newest matches. Intervals: {gold.method.interval}. Gold is counted per role against the opposing player in that role, so a value describes a lead held by that role, not where the gold came from.
        </p>
      </PanelFooter>
    </Panel>
  )
}
