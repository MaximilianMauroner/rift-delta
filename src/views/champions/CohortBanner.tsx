import { AlertTriangle, ChevronDown, FlaskConical, Info } from 'lucide-react'
import { Badge } from '../../components/ui/badge'
import { formatCohortHeadline, type PublishedCohortMeta } from '../../domains/champions/published'
import { formatDateRange, formatInt, formatPct } from './format'

function RankCheckLine({ meta }: { meta: PublishedCohortMeta }) {
  const check = meta.source.samplingFrame?.rankCheck
  if (!check) return null
  if (check.gamesChecked === 0) {
    return (
      <p className="ch-exclusion-line ch-num">
        <strong>Rank at game time:</strong> not verified. The archived ladder polls ({formatDateRange({ start: check.firstPollAt, end: check.lastPollAt })}) do not precede any game in this window.
      </p>
    )
  }
  return (
    <p className="ch-exclusion-line ch-num">
      <strong>Rank at game time:</strong> for the {formatInt(check.gamesChecked)} games that started after an archived ladder poll, {formatPct(check.participantsOnApexLadder / check.participantsChecked, 0)} of {formatInt(check.participantsChecked)} participants were on the Master+ ladder at the latest earlier poll. The other games are not verified.
    </p>
  )
}

function MethodCheck({ meta }: { meta: PublishedCohortMeta }) {
  const v = meta.validation
  if (!v) return null
  return (
    <details className="ch-methods-disclosure">
      <summary>
        <FlaskConical size={14} aria-hidden="true" />
        <span>Method check: permuted outcomes, time split, repeated players</span>
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      <ul className="ch-method-check ch-num">
        {v.summary.map(line => <li key={line}>{line}</li>)}
      </ul>
      <p className="ch-exclusion-line">
        Seed {v.seed}. {v.nullSimulation.description} {v.timeSplit.description}
      </p>
    </details>
  )
}

export function CohortBanner({ meta }: { meta: PublishedCohortMeta }) {
  const stats = meta.source.archiveStats
  const frame = meta.source.samplingFrame
  return (
    <section className="ch-cohort" aria-label="Dataset cohort and methods">
      <div className="ch-cohort-top">
        <div className="ch-cohort-title ch-num">
          <span>{formatCohortHeadline(meta)}</span>
          <Badge variant="event">Queue {meta.scope.queueId} Solo/Duo</Badge>
          {meta.source.kind === 'synthetic' ? <Badge variant="warning">Synthetic data</Badge> : null}
        </div>
        <div className="ch-cohort-meta ch-num">
          <span>Window: {formatDateRange(meta.window)}</span>
          <span>Min cell threshold: {meta.thresholds.minCellGames} games</span>
          <span>Min role threshold: {meta.thresholds.minRoleGames} games</span>
        </div>
      </div>

      <div className="ch-cohort-caveat" role="note">
        <AlertTriangle size={15} aria-hidden="true" />
        <span>
          <strong>Sample caveat:</strong> {meta.source.caveat}
        </span>
      </div>

      <details className="ch-methods-disclosure">
        <summary>
          <Info size={14} aria-hidden="true" />
          <span>Methods, uncertainty definitions and selection log</span>
          <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <dl className="ch-methods-grid">
          <div className="ch-methods-item">
            <dt>Win rate &amp; 95% interval</dt>
            <dd>{meta.methods.winRate}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Repeated players</dt>
            <dd>{meta.methods.clustering} Pooled correlation in this sample: {meta.playerCorrelation.toFixed(4)}.</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Matchup &amp; synergy association</dt>
            <dd>{meta.methods.association}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Shrinkage &amp; &ldquo;clear&rdquo; pairs</dt>
            <dd>{meta.methods.shrinkage}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Blind-pick risk</dt>
            <dd>{meta.methods.blindPick}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Champion profile similarity</dt>
            <dd>{meta.methods.similarity}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Pick share &amp; presence</dt>
            <dd>{meta.methods.pickShare}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Final damage &amp; completed duration</dt>
            <dd>{meta.methods.damage} {meta.methods.duration}</dd>
          </div>
        </dl>
        {frame ? (
          <p className="ch-exclusion-line">
            <strong>Sampling frame:</strong> {frame.description}
          </p>
        ) : null}
        <RankCheckLine meta={meta} />
        <p className="ch-exclusion-line ch-num">
          <strong>Selection &amp; exclusions:</strong> {meta.source.selectionDescription}
          {stats
            ? ` (${formatInt(stats.matchesKept)} kept from ${formatInt(stats.filesScanned)} files; ${formatInt(meta.coverage.knownRoleParticipants)} known-role participants, ${formatInt(meta.coverage.unknownRoleParticipants)} unknown-role).`
            : ''}
        </p>
      </details>
      <MethodCheck meta={meta} />
    </section>
  )
}
