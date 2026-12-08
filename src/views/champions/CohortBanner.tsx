import { AlertTriangle } from 'lucide-react'
import type { ReactNode } from 'react'
import type { PublishedCohortMeta } from '../../domains/champions/published'
import { formatDateRange, formatInt, formatPct } from './format'

/**
 * Scope plates: the population (the sampling frame when the archive names
 * one), patch and queue, then the game count and collection dates. `end`
 * holds the role tabs.
 */
export function CohortScope({ meta, end }: { meta: PublishedCohortMeta; end?: ReactNode }) {
  const frame = meta.source.samplingFrame
  return (
    <div className="scope-bar">
      <div className="scope" role="group" aria-label="Dataset scope">
        {frame ? (
          <span className="plate">{frame.label}</span>
        ) : (
          <>
            <span className="plate">{meta.scope.platform}</span>
            {meta.scope.rankSnapshotLabel ? <span className="plate">{meta.scope.rankSnapshotLabel}</span> : null}
          </>
        )}
        <span className="plate">Patch {meta.scope.patch}</span>
        <span className="plate">Queue {meta.scope.queueId} Solo/Duo</span>
        {meta.source.kind === 'synthetic' ? <span className="plate">Synthetic data</span> : null}
        <span className="scope-note ch-num">
          <span><b>{formatInt(meta.coverage.distinctGames)} games</b>, {formatDateRange(meta.window)}</span>
        </span>
      </div>
      {end ? <div className="scope-end">{end}</div> : null}
    </div>
  )
}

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

/** The validation report: permuted outcomes, a time split and repeated players. */
function MethodCheck({ meta }: { meta: PublishedCohortMeta }) {
  const v = meta.validation
  if (!v) return null
  return (
    <details className="ch-methods-disclosure">
      <summary>Method check: permuted outcomes, time split, repeated players</summary>
      <ul className="ch-method-check ch-num">
        {v.summary.map(line => <li key={line}>{line}</li>)}
      </ul>
      <p className="ch-exclusion-line">
        Seed {v.seed}. {v.nullSimulation.description} {v.timeSplit.description}
      </p>
    </details>
  )
}

/** The sample caveat, the thresholds and the methods. The caveat is never folded away. */
export function CohortBanner({ meta }: { meta: PublishedCohortMeta }) {
  const stats = meta.source.archiveStats
  const frame = meta.source.samplingFrame
  return (
    <section className="ch-cohort" aria-label="Dataset cohort and methods">
      <div className="md-caveat" role="note">
        <AlertTriangle size={15} aria-hidden="true" />
        <span>
          <strong>Sample caveat:</strong> {meta.source.caveat}{' '}
          <span className="ch-num">
            A matchup needs {meta.thresholds.minCellGames} games and a champion needs {meta.thresholds.minRoleGames} games in a role before it gets a verdict.
          </span>
        </span>
      </div>

      <details className="ch-methods-disclosure">
        <summary>Methods, uncertainty definitions and selection log</summary>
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
