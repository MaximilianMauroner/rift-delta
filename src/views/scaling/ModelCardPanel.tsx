import { CartesianGrid, ComposedChart, ErrorBar, ReferenceLine, ResponsiveContainer, Scatter, Tooltip, XAxis, YAxis } from 'recharts'
import { TextSummary } from '../../components/ui/text-toggle'
import { Badge } from '../../components/ui/badge'
import { Explain } from '../../components/ui/explain'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { GameStateModelCard, ModelCandidate, ReliabilityBin } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { count, counted, dateSpan, decimal, formatDate, interval, modelLabel, percent, remPx, VIZ } from './format'

const BASELINE = 'gold-baseline'

/** One plain sentence on the worst gap between predicted and observed, in percentage points. */
function calibrationReading(bins: readonly ReliabilityBin[]) {
  const counted = bins.filter((bin) => bin.frames > 0)
  if (counted.length === 0) return ''
  const worst = Math.max(...counted.map((bin) => Math.abs(bin.observed - bin.meanPredicted)))
  const points = Math.max(1, Math.ceil(worst * 100))
  return `On held-out games, observed win rates stay within ${points} percentage ${points === 1 ? 'point' : 'points'} of the predicted chance in every bin.`
}

/**
 * A worked reading from one real bin: the counted bin whose mean prediction is
 * nearest 70%, so the example quotes the chart rather than an invented figure.
 */
function binExample(bins: readonly ReliabilityBin[]) {
  const bin = bins.filter((entry) => entry.frames > 0)
    .reduce<ReliabilityBin | undefined>((best, entry) => !best || Math.abs(entry.meanPredicted - 0.7) < Math.abs(best.meanPredicted - 0.7) ? entry : best, undefined)
  if (!bin) return ''
  return ` For example, in the ${percent(bin.lower, 0)}–${percent(bin.upper, 0)} bin the model gave on average ${percent(bin.meanPredicted)}, and those teams won ${percent(bin.observed)}.`
}

export function ModelCardPanel({ modelCard }: { modelCard: GameStateModelCard }) {
  const { card } = modelCard
  const selected = card.candidates[card.selected]
  const baseline = card.candidates[BASELINE]
  if (!selected) return null
  const order = [card.selected, ...Object.keys(card.candidates).filter((family) => family !== card.selected && family !== BASELINE), BASELINE]
    .filter((family) => card.candidates[family])
  const test = card.splits.test
  const comparison = card.baselineComparison
  return (
    // The heading starts at the panel's edge, where rounded corners would cut into it.
    <Panel aria-labelledby="scaling-model-title" className="overflow-visible">
      <PanelHeader
        titleId="scaling-model-title"
        title="Win-probability model"
        description={`${modelLabel(card.selected)} · ${card.featureCount} features · ${counted(test.matches, 'match', 'matches')} · ${dateSpan(test.firstGameCreation, test.lastGameCreation)}`}
        actions={<Badge>Held-out test, reused</Badge>}
      />
      <PanelBody className="scaling-model-grid">
        <figure className="scaling-figure">
          <figcaption>
            <span className="scaling-figure-title">Predicted against observed win rate</span>
            <span className="scaling-legend">
              <LegendKey color={VIZ.primary} label={modelLabel(card.selected)} />
              {baseline ? <LegendKey color={VIZ.secondary} label={modelLabel(BASELINE)} /> : null}
            </span>
          </figcaption>
          <p className="scaling-reading">
            {calibrationReading(selected.reliability)} Points on the diagonal mean the model's chances can be read at face value.{binExample(selected.reliability)}
          </p>
          <ReliabilityChart selected={selected} baseline={baseline} selectedLabel={modelLabel(card.selected)} />
          <p className="scaling-note">
            10 pp bins · 95% intervals by match
          </p>
          <Explain summary="What is held out, and why “reused”?">
            <p>The test matches were kept out of training, so the chart shows how the model does on games it never learned from.</p>
            <p><b>Reused</b>: earlier tuning looked at these same test results, so the fit may look a little better here than on brand-new games.</p>
          </Explain>
          <TableView summary="Reliability values">
            <Table aria-label="Reliability bins" containerClassName="calibration-detail">
              <TableHeader><TableRow><TableHead>Bin</TableHead><TableHead>Model</TableHead><TableHead className="text-right">Predicted</TableHead><TableHead className="text-right">Observed</TableHead><TableHead className="text-right">95% interval</TableHead><TableHead className="text-right">Frames</TableHead></TableRow></TableHeader>
              <TableBody>
                {[[card.selected, selected] as const, ...(baseline ? [[BASELINE, baseline] as const] : [])].flatMap(([family, candidate]) =>
                  candidate.reliability.map((bin) => (
                    <TableRow key={`${family}-${bin.bin}`}>
                      <TableCell data-label="Bin">{percent(bin.lower, 0)}–{percent(bin.upper, 0)}</TableCell>
                      <TableCell data-label="Model">{modelLabel(family)}</TableCell>
                      <TableCell data-label="Predicted" className="text-right tabular-nums">{percent(bin.meanPredicted)}</TableCell>
                      <TableCell data-label="Observed" className="text-right tabular-nums">{percent(bin.observed)}</TableCell>
                      <TableCell data-label="95% interval" className="text-right tabular-nums">{percent(bin.observedLow)}–{percent(bin.observedHigh)}</TableCell>
                      <TableCell data-label="Frames" className="text-right tabular-nums">{count(bin.frames)}</TableCell>
                    </TableRow>
                  )))}
              </TableBody>
            </Table>
          </TableView>
          <TableView summary="Reliability by minute">
            <Table aria-label="Reliability bins by minute bucket" containerClassName="calibration-detail">
              <TableHeader><TableRow><TableHead>Minutes</TableHead><TableHead>Bin</TableHead><TableHead className="text-right">Predicted</TableHead><TableHead className="text-right">Observed</TableHead><TableHead className="text-right">95% interval</TableHead><TableHead className="text-right">Frames</TableHead></TableRow></TableHeader>
              <TableBody>
                {selected.reliabilityByMinute.flatMap((bucket) => bucket.bins.map((bin) => (
                  <TableRow key={`${bucket.bucket}-${bin.bin}`}>
                    <TableCell data-label="Minutes">{bucket.bucket}</TableCell>
                    <TableCell data-label="Bin">{percent(bin.lower, 0)}–{percent(bin.upper, 0)}</TableCell>
                    <TableCell data-label="Predicted" className="text-right tabular-nums">{percent(bin.meanPredicted)}</TableCell>
                    <TableCell data-label="Observed" className="text-right tabular-nums">{percent(bin.observed)}</TableCell>
                    <TableCell data-label="95% interval" className="text-right tabular-nums">{percent(bin.observedLow)}–{percent(bin.observedHigh)}</TableCell>
                    <TableCell data-label="Frames" className="text-right tabular-nums">{count(bin.frames)}</TableCell>
                  </TableRow>
                )))}
              </TableBody>
            </Table>
          </TableView>
        </figure>
        <TableView summary="Held-out metrics and benchmarks">
          <div className="scaling-model-metrics">
            <Table aria-label="Held-out test metrics" containerClassName="calibration-detail">
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead className="text-right">Log loss</TableHead>
                  <TableHead className="text-right">Brier</TableHead>
                  <TableHead className="text-right">ECE</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.map((family) => {
                  const metrics = card.candidates[family]!.test.overall
                  return (
                    <TableRow key={family} aria-current={family === card.selected ? 'true' : undefined}>
                      <TableHead scope="row" className="font-semibold text-text">
                        <span className="inline-flex items-center gap-2">
                          {modelLabel(family)}
                          {family === card.selected ? <Badge variant="emphasis">Selected</Badge> : null}
                        </span>
                      </TableHead>
                      <TableCell data-label="Log loss" className="text-right tabular-nums">{decimal(metrics.logLoss)}</TableCell>
                      <TableCell data-label="Brier" className="text-right tabular-nums">{decimal(metrics.brier)}</TableCell>
                      <TableCell data-label="ECE" className="text-right tabular-nums">{decimal(metrics.ece)}</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            {comparison ? (
              <p className="scaling-comparison">
                Against gold difference alone, log loss is{' '}
                <strong className="tabular-nums">{decimal(comparison.logLossReduction)} lower</strong>
                {comparison.relativeReduction !== null ? <> ({percent(comparison.relativeReduction)})</> : null}, 95% interval{' '}
                <span className="tabular-nums">{decimal(comparison.logLossReductionLow)} to {decimal(comparison.logLossReductionHigh)}</span>.
                Lower is better for all three measures.
              </p>
            ) : null}
            {card.benchmark && <TableView summary="Benchmark results"><BenchmarkLine benchmark={card.benchmark} /></TableView>}
            <BucketTable title="Calibration error by minute" selected={selected} baseline={baseline} pick={(candidate) => candidate.test.byMinute} label={(bucket) => `${bucket} min`} />
            <BucketTable title="Calibration error by team gold difference" selected={selected} baseline={baseline} pick={(candidate) => candidate.test.byGoldDiff} label={goldBucketLabel} />
            <SideTable candidate={selected} clamp={card.calibratorClamp} />
            <LateMinuteTable candidate={selected} lateMatches={card.calibratorClamp.lateMatches} />
          </div>
        </TableView>
      </PanelBody>
      <PanelFooter className="scaling-footnotes">
        <details><TextSummary>Training and calibration</TextSummary>
        <p>
          Whole matches, oldest first · {count(card.splits.train.matches)} training · {count(card.splits.earlyStop.matches)} selection · {count(card.splits.calibrate.matches)} baseline calibration · {count(test.matches)} test
        </p>
        <p>Five-fold calibration on all pre-test matches. Each minute counts once, so longer matches weigh more.</p>
        <p>Lobby rank excluded · {count(card.lobbyRank.matchesWithAnyObservedRank)} of {counted(card.lobbyRank.inPatchMatches, 'match', 'matches')} with ranks
          {card.lobbyRank.pollsFrom && <> · Polls since {formatDate(card.lobbyRank.pollsFrom)}</>}
        </p>
        <p>{card.sideTerm}</p>
        <p>Blue and red sum to 100% within {selected.maxAntisymmetryError.toExponential(1)}. An even game can still favour one side.</p>
        <p>{modelCard.crossFit.folds}-fold cross-fit · Log loss {decimal(modelCard.crossFit.overall.logLoss)} · ECE {decimal(modelCard.crossFit.overall.ece)}</p>
        </details>
      </PanelFooter>
    </Panel>
  )
}

/** One line: each comparison method's test log loss against the selected model. */
function BenchmarkLine({ benchmark }: { benchmark: NonNullable<GameStateModelCard['card']['benchmark']> }) {
  return (
    <p className="scaling-comparison">
      Post hoc on reused matches · Same frames with sides swapped · Selected log loss{' '}
      <span className="tabular-nums">{decimal(benchmark.selectedLogLoss, 4)}</span>:{' '}
      {benchmark.versus.map((row, index) => {
        // row.difference is this model minus the other method; the sentence reads from the other method's side.
        const higher = row.difference < 0
        const [low, high] = higher ? [-row.high, -row.low] : [row.low, row.high]
        const exceptions = higher ? row.bucketsWorse : row.bucketsBetter
        return (
          <span key={row.model}>
            {index > 0 ? '; ' : ''}
            {row.label} <span className="tabular-nums">{decimal(row.logLoss, 4)}</span>,{' '}
            <span className="tabular-nums">{decimal(Math.abs(row.difference), 4)}</span> {higher ? 'higher' : 'lower'} (95% interval{' '}
            <span className="tabular-nums">{decimal(low, 4)} to {decimal(high, 4)}</span>)
            {exceptions > 0 ? `, but ${higher ? 'lower' : 'higher'} in ${exceptions} of ${row.buckets} 4-minute periods` : ''}
          </span>
        )
      })}.
    </p>
  )
}

function ReliabilityChart({ selected, baseline, selectedLabel }: { selected: ModelCandidate; baseline: ModelCandidate | undefined; selectedLabel: string }) {
  const toPoints = (bins: ReliabilityBin[]) => bins.map((bin) => ({
    ...bin,
    error: [bin.observed - bin.observedLow, bin.observedHigh - bin.observed],
  }))
  return (
    <div className="scaling-chart scaling-chart-square">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart aria-label={`Reliability of ${selectedLabel}: observed win rate against predicted win probability on held-out matches`} margin={{ top: 8, right: 12, bottom: remPx(1.5), left: 0 }}>
          <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} />
          <XAxis type="number" dataKey="meanPredicted" domain={[0, 1]} ticks={[0, 0.25, 0.5, 0.75, 1]} height={remPx(1.875)} tickMargin={remPx(.75) - 10} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: '0.75rem' }} label={{ value: 'Predicted win probability', position: 'insideBottom', offset: -remPx(.875), fontSize: '0.75rem', fill: 'var(--muted)' }} />
          <YAxis type="number" dataKey="observed" domain={[0, 1]} ticks={[0, 0.25, 0.5, 0.75, 1]} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} width={remPx(3.5)} tick={{ fill: 'var(--muted)', fontSize: '0.75rem' }} label={{ value: 'Observed win rate', angle: -90, position: 'insideLeft', offset: remPx(.5), fontSize: '0.75rem', fill: 'var(--muted)', style: { textAnchor: 'middle' } }} />
          <ReferenceLine segment={[{ x: 0, y: 0 }, { x: 1, y: 1 }]} stroke="var(--muted)" strokeOpacity={0.6} ifOverflow="hidden" />
          <Tooltip cursor={false} content={({ payload }) => {
            const bin = payload?.[0]?.payload as ReliabilityBin | undefined
            return bin ? (
              <ChartTooltip title={`Predicted ${percent(bin.lower, 0)}–${percent(bin.upper, 0)}`} rows={[
                { label: 'Observed', value: `${percent(bin.observed)} (${percent(bin.observedLow)}–${percent(bin.observedHigh)})` },
                { label: 'Mean predicted', value: percent(bin.meanPredicted) },
                { label: 'Frames · matches', value: `${count(bin.frames)} · ${count(bin.matches)}` },
              ]} />
            ) : null
          }} />
          {baseline ? (
            <Scatter name="Gold difference only" data={toPoints(baseline.reliability)} line={{ stroke: VIZ.secondary, strokeDasharray: '5 4' }} fill={VIZ.secondary} stroke="var(--surface)" strokeWidth={2} isAnimationActive={false}>
              <ErrorBar dataKey="error" direction="y" width={0} stroke={VIZ.secondary} strokeWidth={1.5} isAnimationActive={false} />
            </Scatter>
          ) : null}
          <Scatter name={selectedLabel} data={toPoints(selected.reliability)} line={{ stroke: VIZ.primary }} fill={VIZ.primary} stroke="var(--surface)" strokeWidth={2} isAnimationActive={false}>
            <ErrorBar dataKey="error" direction="y" width={0} stroke={VIZ.primary} strokeWidth={1.5} isAnimationActive={false} />
          </Scatter>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}

function BucketTable({ title, selected, baseline, pick, label }: {
  title: string
  selected: ModelCandidate
  baseline: ModelCandidate | undefined
  pick: (candidate: ModelCandidate) => { bucket: string; ece: number; logLoss: number; n: number }[]
  label: (bucket: string) => string
}) {
  const baselineRows = new Map((baseline ? pick(baseline) : []).map((row) => [row.bucket, row]))
  return (
    <Table aria-label={title} containerClassName="calibration-errors">
      <caption className="text-left">{title}</caption>
      <TableHeader>
        <TableRow>
          <TableHead>Band</TableHead>
          <TableHead className="text-right">Model ECE</TableHead>
          {baseline ? <TableHead className="text-right">Gold-only ECE</TableHead> : null}
          <TableHead className="text-right">Model log loss</TableHead>
          <TableHead className="text-right">Frames</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {pick(selected).filter((row) => row.n > 0).map((row) => (
          <TableRow key={row.bucket}>
            <TableHead scope="row" className="font-normal text-muted">{label(row.bucket)}</TableHead>
            <TableCell className="text-right tabular-nums">{decimal(row.ece)}</TableCell>
            {baseline ? <TableCell className="text-right tabular-nums">{baselineRows.has(row.bucket) ? decimal(baselineRows.get(row.bucket)!.ece) : '—'}</TableCell> : null}
            <TableCell className="text-right tabular-nums calibration-loss">{decimal(row.logLoss)}</TableCell>
            <TableCell className="text-right tabular-nums calibration-count">{count(row.n)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function SideTable({ candidate, clamp }: { candidate: ModelCandidate; clamp: GameStateModelCard['card']['calibratorClamp'] }) {
  const even = candidate.evenState
  return (
    <>
      <Table aria-label="Calibration by side" containerClassName="calibration-detail">
        <caption className="text-left">Calibration by side</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Calibration by side</TableHead>
            <TableHead className="text-right">Predicted</TableHead>
            <TableHead className="text-right">Observed</TableHead>
            <TableHead className="text-right">Observed − predicted, 95%</TableHead>
            <TableHead className="text-right">ECE</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {candidate.sides.map((side) => (
            <TableRow key={side.side}>
              <TableHead scope="row" className="font-normal text-muted">{side.side === 'blue' ? 'Blue side' : 'Red side'}</TableHead>
              <TableCell data-label="Predicted" className="text-right tabular-nums">{percent(side.meanPredicted)}</TableCell>
              <TableCell data-label="Observed" className="text-right tabular-nums">{percent(side.observed)}</TableCell>
              <TableCell data-label="Observed − predicted, 95%" className="text-right tabular-nums">{interval(side.gapLow, side.gapHigh)}</TableCell>
              <TableCell data-label="ECE" className="text-right tabular-nums">{decimal(side.ece)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <TableView summary="Blue side in even games">
        <p className="scaling-note">{even.map((point) => `${percent(point.blue)} at ${point.minute} min`).join(', ')}.
        {' '}The side term stays at its minute-{clamp.sideMinuteMax} value after that minute, the last with {counted(clamp.sideSupportMatches, 'calibration match', 'calibration matches')} still running.</p>
      </TableView>
    </>
  )
}

function LateMinuteTable({ candidate, lateMatches }: { candidate: ModelCandidate; lateMatches: number }) {
  if (candidate.lateMinutes.length === 0) return null
  return (
    <>
      <Table aria-label="Calibration in long games" containerClassName="calibration-detail">
        <caption className="text-left">Calibration in long games</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Calibration in long games</TableHead>
            <TableHead className="text-right">Slope, 95%</TableHead>
            <TableHead className="text-right">Favoured side: predicted</TableHead>
            <TableHead className="text-right">Observed</TableHead>
            <TableHead className="text-right">Matches</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {candidate.lateMinutes.map((row) => (
            <TableRow key={row.bucket}>
              <TableHead scope="row" className="font-normal text-muted">{row.bucket} min</TableHead>
              <TableCell data-label="Slope, 95%" className="text-right tabular-nums">{decimal(row.plattSlope, 2)} <span className="text-muted">({decimal(row.plattSlopeLow, 2)} to {decimal(row.plattSlopeHigh, 2)})</span></TableCell>
              <TableCell data-label="Favoured side: predicted" className="text-right tabular-nums">{percent(row.favouredPredicted)}</TableCell>
              <TableCell data-label="Observed" className="text-right tabular-nums">{percent(row.favouredObserved)}</TableCell>
              <TableCell data-label="Matches" className="text-right tabular-nums">{count(row.matches)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <TableView summary="Slope and sample limits">
        <p className="scaling-note">Logistic slope of outcome on predicted log-odds. Intervals use match resampling.</p>
        <p className="scaling-note">1 calibrated · Below 1 overconfident · Above 1 underconfident</p>
        <p className="scaling-note">{counted(lateMatches, 'calibration match', 'calibration matches')} reached 40 minutes. Earlier tuning reused these test results.</p>
      </TableView>
    </>
  )
}

const GOLD_BUCKET_LABELS: Record<string, string> = {
  'behind-hard': 'Blue behind by 3,000+',
  behind: 'Blue behind by 0–3,000',
  ahead: 'Blue ahead by 0–3,000',
  'ahead-hard': 'Blue ahead by 3,000+',
}

function goldBucketLabel(bucket: string): string {
  return GOLD_BUCKET_LABELS[bucket] ?? bucket
}

