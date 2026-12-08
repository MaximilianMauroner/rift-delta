import { AlertTriangle } from 'lucide-react'
import type { ReactNode } from 'react'
import type { PublishedCohortMeta } from '../../domains/champions/published'
import { formatDateRange, formatInt } from './format'

/**
 * Scope plates: platform, population, patch and queue, then the game count
 * and collection dates. `end` holds the role tabs.
 */
export function CohortScope({ meta, end }: { meta: PublishedCohortMeta; end?: ReactNode }) {
  return (
    <div className="scope-bar">
      <div className="scope" role="group" aria-label="Dataset scope">
        <span className="plate">{meta.scope.platform}</span>
        {meta.scope.rankSnapshotLabel ? <span className="plate">{meta.scope.rankSnapshotLabel}</span> : null}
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

/** The sample caveat, the thresholds and the methods. The caveat is never folded away. */
export function CohortBanner({ meta }: { meta: PublishedCohortMeta }) {
  const stats = meta.source.archiveStats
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
            <dt>Pick share &amp; presence</dt>
            <dd>{meta.methods.pickShare}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Matchup &amp; synergy association</dt>
            <dd>{meta.methods.association}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Blind-pick variability &amp; downside</dt>
            <dd>{meta.methods.blindPick}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Champion profile similarity</dt>
            <dd>{meta.methods.similarity}</dd>
          </div>
          <div className="ch-methods-item">
            <dt>Final damage &amp; completed duration</dt>
            <dd>{meta.methods.damage} {meta.methods.duration}</dd>
          </div>
        </dl>
        <p className="ch-exclusion-line ch-num">
          <strong>Selection &amp; exclusions:</strong> {meta.source.selectionDescription}
          {stats
            ? ` (${formatInt(stats.matchesKept)} kept from ${formatInt(stats.filesScanned)} files; ${formatInt(meta.coverage.knownRoleParticipants)} known-role participants, ${formatInt(meta.coverage.unknownRoleParticipants)} unknown-role).`
            : ''}
        </p>
      </details>
    </section>
  )
}
