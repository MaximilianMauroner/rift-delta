import { CartesianGrid, ComposedChart, ErrorBar, ReferenceLine, ResponsiveContainer, Scatter, Tooltip, XAxis, YAxis } from 'recharts'
import { Badge } from '../../components/ui/badge'
import { Panel, PanelBody, PanelFooter, PanelHeader } from '../../components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import type { GameStateModelCard, ModelCandidate, ReliabilityBin } from '../../domains/game-state/artifacts'
import { ChartTooltip, LegendKey, TableView } from './chartParts'
import { count, dateSpan, decimal, formatDate, interval, modelLabel, percent, VIZ } from './format'

const BASELINE = 'gold-baseline'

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
    <Panel aria-labelledby="scaling-model-title">
      <PanelHeader
        titleId="scaling-model-title"
        title="Win-probability model"
        description={`${modelLabel(card.selected)} on ${card.featureCount} game-state features at each minute, including who is dead and who holds the Baron or Elder buff. Scored on the newest ${count(test.matches)} matches (${dateSpan(test.firstGameCreation, test.lastGameCreation)}), which it never trained on.`}
        actions={<Badge variant="secondary">Held-out test, reused</Badge>}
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
          <ReliabilityChart selected={selected} baseline={baseline} selectedLabel={modelLabel(card.selected)} />
          <p className="scaling-note">
            Each dot groups test frames by predicted blue win probability (10-point bins); every minute frame counts
            once. Whiskers are 95% match-clustered bootstrap intervals. Dots on the diagonal mean the predictions are
            calibrated.
          </p>
          <TableView summary="Reliability values">
            <Table aria-label="Reliability bins">
              <TableHeader><TableRow><TableHead>Bin</TableHead><TableHead>Model</TableHead><TableHead className="text-right">Predicted</TableHead><TableHead className="text-right">Observed</TableHead><TableHead className="text-right">95% interval</TableHead><TableHead className="text-right">Frames</TableHead></TableRow></TableHeader>
              <TableBody>
                {[[card.selected, selected] as const, ...(baseline ? [[BASELINE, baseline] as const] : [])].flatMap(([family, candidate]) =>
                  candidate.reliability.map((bin) => (
                    <TableRow key={`${family}-${bin.bin}`}>
                      <TableCell>{percent(bin.lower, 0)}–{percent(bin.upper, 0)}</TableCell>
                      <TableCell>{modelLabel(family)}</TableCell>
                      <TableCell className="text-right tabular-nums">{percent(bin.meanPredicted)}</TableCell>
                      <TableCell className="text-right tabular-nums">{percent(bin.observed)}</TableCell>
                      <TableCell className="text-right tabular-nums">{percent(bin.observedLow)}–{percent(bin.observedHigh)}</TableCell>
                      <TableCell className="text-right tabular-nums">{count(bin.frames)}</TableCell>
                    </TableRow>
                  )))}
              </TableBody>
            </Table>
          </TableView>
          <TableView summary="Reliability by minute">
            <Table aria-label="Reliability bins by minute bucket">
              <TableHeader><TableRow><TableHead>Minutes</TableHead><TableHead>Bin</TableHead><TableHead className="text-right">Predicted</TableHead><TableHead className="text-right">Observed</TableHead><TableHead className="text-right">95% interval</TableHead><TableHead className="text-right">Frames</TableHead></TableRow></TableHeader>
              <TableBody>
                {selected.reliabilityByMinute.flatMap((bucket) => bucket.bins.map((bin) => (
                  <TableRow key={`${bucket.bucket}-${bin.bin}`}>
                    <TableCell>{bucket.bucket}</TableCell>
                    <TableCell>{percent(bin.lower, 0)}–{percent(bin.upper, 0)}</TableCell>
                    <TableCell className="text-right tabular-nums">{percent(bin.meanPredicted)}</TableCell>
                    <TableCell className="text-right tabular-nums">{percent(bin.observed)}</TableCell>
                    <TableCell className="text-right tabular-nums">{percent(bin.observedLow)}–{percent(bin.observedHigh)}</TableCell>
                    <TableCell className="text-right tabular-nums">{count(bin.frames)}</TableCell>
                  </TableRow>
                )))}
              </TableBody>
            </Table>
          </TableView>
        </figure>
        <div className="scaling-model-metrics">
          <Table aria-label="Held-out test metrics">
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
                    <TableHead scope="row" className="font-medium text-text">
                      <span className="inline-flex items-center gap-2">
                        {modelLabel(family)}
                        {family === card.selected ? <Badge variant="rank">Selected</Badge> : null}
                      </span>
                    </TableHead>
                    <TableCell className="text-right tabular-nums">{decimal(metrics.logLoss)}</TableCell>
                    <TableCell className="text-right tabular-nums">{decimal(metrics.brier)}</TableCell>
                    <TableCell className="text-right tabular-nums">{decimal(metrics.ece)}</TableCell>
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
          {card.benchmark ? <BenchmarkLine benchmark={card.benchmark} /> : null}
          <BucketTable title="Calibration error by minute" selected={selected} baseline={baseline} pick={(candidate) => candidate.test.byMinute} label={(bucket) => `${bucket} min`} />
          <BucketTable title="Calibration error by team gold difference" selected={selected} baseline={baseline} pick={(candidate) => candidate.test.byGoldDiff} label={goldBucketLabel} />
          <SideTable candidate={selected} clamp={card.calibratorClamp} />
          <LateMinuteTable candidate={selected} lateMatches={card.calibratorClamp.lateMatches} />
        </div>
      </PanelBody>
      <PanelFooter className="scaling-footnotes">
        <p>
          Splits run forward in time and keep each match whole: {count(card.splits.train.matches)} matches train the model, the next {count(card.splits.earlyStop.matches)} stop training and pick the model, the next {count(card.splits.calibrate.matches)} calibrate the comparison methods, and the newest {count(test.matches)} test everything. This model's calibrator is fit on out-of-fold predictions for all {count(card.splits.train.matches + card.splits.earlyStop.matches + card.splits.calibrate.matches)} matches before the test split: each fifth of them is scored by a copy of the model trained without it. Every minute frame counts once, so longer games contribute more frames.
        </p>
        <p>
          Lobby rank is missing and not a model input: {card.lobbyRank.pollsFrom ? <>rank polls began on {formatDate(card.lobbyRank.pollsFrom)}, and </> : <>no rank polls were read, and </>}only {count(card.lobbyRank.matchesWithAnyObservedRank)} of {count(card.lobbyRank.inPatchMatches)} matches have any observed rank.
        </p>
        <p>{card.sideTerm}</p>
        <p>
          Blue and red predictions always add up to 100% (largest deviation {selected.maxAntisymmetryError.toExponential(1)}), but the model keeps a side term, so an even game is not forced to 50%. The {modelCard.crossFit.folds}-fold cross-fitted version used by the sections below has log loss {decimal(modelCard.crossFit.overall.logLoss)} and ECE {decimal(modelCard.crossFit.overall.ece)}.
        </p>
      </PanelFooter>
    </Panel>
  )
}

/** One line: each comparison method's test log loss against the selected model. */
function BenchmarkLine({ benchmark }: { benchmark: NonNullable<GameStateModelCard['card']['benchmark']> }) {
  return (
    <p className="scaling-comparison">
      These test matches were also used to check earlier versions, so this comparison is after the fact. Test log loss of other methods, each trained on the same minute frames as this model plus their team-swapped copies, so that blue and red add up to 100%, against this model's{' '}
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
    <div className="scaling-chart scaling-chart-square" role="img" aria-label={`Reliability of ${selectedLabel}: observed win rate against predicted win probability on held-out matches`}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart margin={{ top: 8, right: 12, bottom: 24, left: 0 }}>
          <CartesianGrid stroke="var(--line)" strokeOpacity={0.6} />
          <XAxis type="number" dataKey="meanPredicted" domain={[0, 1]} ticks={[0, 0.25, 0.5, 0.75, 1]} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 12 }} label={{ value: 'Predicted win probability', position: 'insideBottom', offset: -14, fontSize: 12, fill: 'var(--muted)' }} />
          <YAxis type="number" dataKey="observed" domain={[0, 1]} ticks={[0, 0.25, 0.5, 0.75, 1]} tickFormatter={(value: number) => percent(value, 0)} tickLine={false} width={44} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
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
            <Scatter name="Gold difference only" data={toPoints(baseline.reliability)} fill={VIZ.secondary} stroke="var(--surface)" strokeWidth={2} isAnimationActive={false}>
              <ErrorBar dataKey="error" direction="y" width={0} stroke={VIZ.secondary} strokeWidth={1.5} isAnimationActive={false} />
            </Scatter>
          ) : null}
          <Scatter name={selectedLabel} data={toPoints(selected.reliability)} fill={VIZ.primary} stroke="var(--surface)" strokeWidth={2} isAnimationActive={false}>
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
    <Table aria-label={title} containerClassName="scaling-bucket-table">
      <TableHeader>
        <TableRow>
          <TableHead>{title}</TableHead>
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
            <TableCell className="text-right tabular-nums">{decimal(row.logLoss)}</TableCell>
            <TableCell className="text-right tabular-nums">{count(row.n)}</TableCell>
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
      <Table aria-label="Calibration by side" containerClassName="scaling-bucket-table">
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
              <TableCell className="text-right tabular-nums">{percent(side.meanPredicted)}</TableCell>
              <TableCell className="text-right tabular-nums">{percent(side.observed)}</TableCell>
              <TableCell className="text-right tabular-nums">{interval(side.gapLow, side.gapHigh)}</TableCell>
              <TableCell className="text-right tabular-nums">{decimal(side.ece)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="scaling-note">
        Blue's win probability in an otherwise even game: {even.map((point) => `${percent(point.blue)} at ${point.minute} min`).join(', ')}.
        {' '}The side term stays at its minute-{clamp.sideMinuteMax} value after that minute, the last with {count(clamp.sideSupportMatches)} calibration matches still running.
      </p>
    </>
  )
}

function LateMinuteTable({ candidate, lateMatches }: { candidate: ModelCandidate; lateMatches: number }) {
  if (candidate.lateMinutes.length === 0) return null
  return (
    <>
      <Table aria-label="Calibration in long games" containerClassName="scaling-bucket-table">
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
              <TableCell className="text-right tabular-nums">{decimal(row.plattSlope, 2)} <span className="text-muted">({decimal(row.plattSlopeLow, 2)} to {decimal(row.plattSlopeHigh, 2)})</span></TableCell>
              <TableCell className="text-right tabular-nums">{percent(row.favouredPredicted)}</TableCell>
              <TableCell className="text-right tabular-nums">{percent(row.favouredObserved)}</TableCell>
              <TableCell className="text-right tabular-nums">{count(row.matches)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="scaling-note">
        Slope is a logistic fit of the result on the predicted log-odds in held-out matches: 1 means calibrated, below 1 means the predictions are too sure of the favoured side, and above 1 means they are not sure enough. The interval refits the slope on matches drawn again with replacement.
        {' '}{count(lateMatches)} matches that reached minute 40 set the late part of the calibrator. Earlier versions were tuned after these test numbers had been seen, so the 40+ row is not a clean check; a check on new matches is planned.
      </p>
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

