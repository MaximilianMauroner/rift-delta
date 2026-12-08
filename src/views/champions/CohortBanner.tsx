import { AlertTriangle, ChevronDown, Info } from 'lucide-react'
import { Badge } from '../../components/ui/badge'
import { formatCohortHeadline, type PublishedCohortMeta } from '../../domains/champions/published'
import { formatDateRange, formatInt } from './format'

export function CohortBanner({ meta }: { meta: PublishedCohortMeta }) {
  const stats = meta.source.archiveStats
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
