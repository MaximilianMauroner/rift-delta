import { useMemo, useState } from 'react'
import type {
  TeamHistoryArtifactState
} from '../../browser/rankings/usePublicArtifacts'
import { LoadingState } from '../../components/ui/loading'
import { Pager } from '../../components/ui/pager'
import { eventTierConfig } from '../../domains/rankings/policy'
import type { EventTier, PublicRecentMatch, RankingSummaryStanding, TeamHistorySeries } from '../../domains/rankings/types'
import { formatDate, formatEventName, formatNumber, formatRating, formatRatio, formatRecord } from '../../shared/display'
import { LoadFailure } from '../../components/ui/load-failure'
import { cn } from '../../shared/utils'
import { eventTierText } from './eventTierText'
import { formatEventWeight, formatRankValue, formatRatingMovement, isEventTier, movementTone, teamRankFor, teamScoreFor } from './boardFormat'
import { UPSET_CHANCE } from './upset'
import { seriesFormat } from '../matches/seriesOutcome'

const RECENT_MATCH_PAGE_SIZE = 10
/** Smaller gaps between matches are mostly rounding of the published ratings. */
const MIN_OTHER_MOVEMENT = 5

type RecentMatchSource = Omit<PublicRecentMatch, 'delta'> & {
  tier?: EventTier
  expectedWinProbability?: number
  eventWeight?: number
}

type RecentMatchListItem = RecentMatchSource & {
  otherMovement?: number
}

type OpponentContext = {
  rank?: number
  rating?: number
  code?: string
  league?: string
}

export function RecentMatches({
  matches,
  series,
  standings,
  historyState,
  seriesOnly = false,
  currentRating,
  eventWeights = true,
}: {
  matches?: PublicRecentMatch[]
  series?: TeamHistorySeries
  standings: readonly RankingSummaryStanding[]
  historyState: TeamHistoryArtifactState
  seriesOnly?: boolean
  /** The team's Power now, so the list explains any drift after its newest match. */
  currentRating?: number
  /** False when the publication's Power applies no event multiplier: the chip then names the event tier only. */
  eventWeights?: boolean
}) {
  const [pageState, setPageState] = useState({ scopeKey: '', page: 1 })
  const opponentLookup = useMemo(() => opponentContextLookup(standings), [standings])
  const historyPending = !series && historyState.status === 'loading'
  const orderedMatches = useMemo(() => {
    if (historyPending) return matchesWithOtherMovement(matches ?? []).toReversed().slice(0, 1)
    const historyMatches = recentMatchesFromHistorySeries(series)
    const sourceMatches = seriesOnly || historyMatches.length >= (matches?.length ?? 0) ? historyMatches : matches ?? []
    return matchesWithOtherMovement(sourceMatches).toReversed()
  }, [historyPending, matches, series, seriesOnly])
  const totalMatches = orderedMatches.length
  const totalPages = Math.max(1, Math.ceil(totalMatches / RECENT_MATCH_PAGE_SIZE))
  const newestMatch = orderedMatches[0]
  const oldestMatch = orderedMatches.at(-1)
  const matchScopeKey = [
    series?.team ?? '',
    series?.code ?? '',
    orderedMatches.length,
    newestMatch?.date ?? '',
    newestMatch?.opponent ?? '',
    oldestMatch?.date ?? '',
    oldestMatch?.opponent ?? '',
  ].join('\u0000')
  const requestedPage = pageState.scopeKey === matchScopeKey ? pageState.page : 1
  const currentPage = Math.min(requestedPage, totalPages)
  const pageStart = (currentPage - 1) * RECENT_MATCH_PAGE_SIZE
  const recentMatches = orderedMatches.slice(pageStart, pageStart + RECENT_MATCH_PAGE_SIZE)
  const pageEnd = totalMatches === 0 ? 0 : pageStart + recentMatches.length
  const resultSummary = `${formatNumber(totalMatches === 0 ? 0 : pageStart + 1)}–${formatNumber(pageEnd)} of ${formatNumber(totalMatches)}`
  const sinceNewest = currentPage === 1 && !historyPending && typeof currentRating === 'number' && Number.isFinite(currentRating) && newestMatch && Number.isFinite(newestMatch.rating)
    ? currentRating - newestMatch.rating
    : undefined
  const showSinceNewest = typeof sinceNewest === 'number' && Math.abs(sinceNewest) >= MIN_OTHER_MOVEMENT

  const updatePage = (nextPage: number) => {
    setPageState({ scopeKey: matchScopeKey, page: Math.min(Math.max(1, nextPage), totalPages) })
  }

  return (
    <section className="mt-4 overflow-hidden rounded-lg border border-line bg-surface" aria-label="Recent form matches">
      <div className="grid grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 border-b border-line px-4 py-2 text-xs font-semibold text-muted [&>span:last-child]:text-right max-sm:hidden" aria-hidden="true">
        <span>Result</span>
        <span>Opponent</span>
        <span>Power after · change</span>
      </div>
      {showSinceNewest ? (
        <div className="grid grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 max-sm:grid-cols-[1.625rem_minmax(0,1fr)_auto]">
          <span aria-hidden="true" />
          <span className="min-w-0 text-xs text-muted">
            <b className="font-semibold text-text">Since last match</b> · {formatDate(newestMatch.date)} to now
          </span>
          <span className="whitespace-nowrap text-right tabular-nums" title="Change after the newest match that no match caused: rating decay over a break, the league's strength moving with other teams' results, or a roster change.">
            <strong className="block text-sm font-bold text-text">{formatRating(currentRating)}</strong>
            <small className={cn('block text-xs font-bold', { up: 'text-up', down: 'text-down', flat: 'text-muted' }[movementTone(sinceNewest)])}>{formatRatingMovement(sinceNewest)}</small>
          </span>
        </div>
      ) : null}
      {recentMatches.length > 0 ? (
        <div className={cn(showSinceNewest && 'border-t border-dotted border-line')}>
          {recentMatches.map((match, index) => {
            const opponent = opponentLookup.get(normalizeOpponentLookupKey(match.opponent))
            const outcomeSignal = matchOutcomeSignal(match)
            const tierChip = matchTierChip(match, eventWeights)
            return (
              <div
                className={cn('grid min-h-16 grid-cols-[2.75rem_minmax(0,1fr)_auto] items-start gap-3 border-t border-dotted border-line px-4 py-3 first:border-t-0 max-sm:grid-cols-[1.625rem_minmax(0,1fr)]', outcomeSignal?.tone === 'upset' && 'shadow-[inset_3px_0_0_color-mix(in_srgb,var(--text)_72%,transparent)]', outcomeSignal?.tone === 'miss' && 'shadow-[inset_3px_0_0_color-mix(in_srgb,var(--down)_72%,transparent)]')}
                key={`${match.date}-${match.event}-${match.opponent}-${index}`}
              >
                <span className={cn('grid size-[1.375rem] place-items-center rounded-full text-xs font-bold', match.result === 'W' ? 'bg-[var(--up-wash)] text-up' : match.result === 'L' ? 'bg-[var(--down-wash)] text-down' : 'bg-line text-muted')}>{match.result}</span>
                <div className="min-w-0">
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <b className="min-w-0 break-words text-sm font-bold text-text">vs {match.opponent}</b>
                    {opponent ? <span className="whitespace-nowrap text-xs font-semibold text-muted tabular-nums" title={typeof opponent.rank === 'number' ? 'Current opponent rank and power score in this scope' : 'Current opponent power score in this scope. The opponent is not ranked.'}>{formatOpponentContext(opponent)}</span> : null}
                  </span>
                  <small className="mt-0.5 block break-words text-xs text-muted">{formatTeamMatchMeta(match)}</small>
                  <span className="mt-1.5 flex flex-wrap items-center gap-1 [&>span]:inline-flex [&>span]:min-h-[1.125rem] [&>span]:max-w-full [&>span]:items-center [&>span]:rounded-[0.5625rem] [&>span]:border [&>span]:border-line [&>span]:bg-raised/72 [&>span]:px-1.5 [&>span]:py-px [&>span]:text-xs [&>span]:font-bold [&>span]:leading-[1.2] [&>span]:text-muted [&>span.miss]:border-[var(--down-edge)] [&>span.miss]:text-down [&>span.upset]:border-transparent [&>span.upset]:bg-raised [&>span.upset]:text-text" aria-label="Match context">
                    {tierChip ? <span title={tierChip.title}>{tierChip.label}</span> : null}
                    {typeof match.expectedWinProbability === 'number' ? (
                      <span title="Pregame expected series win probability for this team">
                        Expected {formatRatio(match.expectedWinProbability)}
                      </span>
                    ) : null}
                    {outcomeSignal ? <span className={outcomeSignal.tone} title={outcomeSignal.title}>{outcomeSignal.label}</span> : null}
                    {historyPending && !tierChip && typeof match.expectedWinProbability !== 'number' ? (
                      <LoadingState presentation="inline" announce={false} label="Loading context" />
                    ) : null}
                  </span>
                </div>
                <div className="whitespace-nowrap pt-px text-right tabular-nums [&_small]:mt-0.5 [&_small]:block [&_small]:text-xs [&_small]:font-bold [&_small]:text-muted [&_small.down]:text-down [&_small.flat]:text-muted [&_small.up]:text-up [&_strong]:block [&_strong]:text-sm [&_strong]:font-bold [&_strong]:text-text max-sm:col-start-2 max-sm:flex max-sm:flex-wrap max-sm:items-baseline max-sm:justify-self-start max-sm:gap-2 max-sm:text-left">
                  <span className="hidden text-xs text-muted max-sm:block">Post-match Power</span>
                  <strong>{formatRating(match.rating)}</strong>
                  {typeof match.matchImpact === 'number' ? (
                    <small className={movementTone(match.matchImpact)} title={`Recorded match impact ${formatRatingMovement(match.matchImpact)}`}>
                      {formatRatingMovement(match.matchImpact)}
                    </small>
                  ) : <small>Match impact unavailable</small>}
                  {typeof match.otherMovement === 'number' ? (
                    <small title="Rating change since the previous match that this match did not cause: the league's strength moving with other teams' results, rating decay over a break, or a roster change.">
                      {formatRatingMovement(match.otherMovement)} not from this match
                    </small>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
      {historyPending ? (
        <MatchHistorySkeleton rowCount={Math.max(0, RECENT_MATCH_PAGE_SIZE - recentMatches.length)} compact={recentMatches.length > 0} />
      ) : recentMatches.length === 0 ? (
        historyState.status === 'missing' || historyState.status === 'error'
          ? <LoadFailure className="px-4 py-4" failure={historyState} />
          : <p className="px-4 py-4 text-xs text-muted">No matches in this scope.</p>
      ) : null}
      {(historyState.status === 'missing' || historyState.status === 'error') && recentMatches.length > 0 ? (
        <LoadFailure className="border-t border-line px-4 py-3" failure={historyState} />
      ) : null}
      {totalMatches > RECENT_MATCH_PAGE_SIZE ? (
        <Pager
          label="Match results pagination"
          density="compact"
          page={currentPage}
          pageCount={totalPages}
          onPage={updatePage}
          rangeLabel={resultSummary}
          className="border-t border-line bg-raised/64 px-4 py-3"
        />
      ) : null}
    </section>
  )
}

function MatchHistorySkeleton({
  rowCount = RECENT_MATCH_PAGE_SIZE,
  compact = false,
}: {
  rowCount?: number
  compact?: boolean
}) {
  if (rowCount <= 0 && compact) return null
  return (
    <div className="recent-match-skeleton" aria-hidden="true">
      <p>{compact ? 'Loading remaining match context...' : 'Loading detailed match context...'}</p>
      {Array.from({ length: rowCount }, (_, index) => (
        <div className="recent-match-skeleton__row" key={index} aria-hidden="true">
          <span className="detail-skeleton detail-skeleton--result" />
          <span className="recent-match-skeleton__main">
            <span className="detail-skeleton detail-skeleton--line is-wide" />
            <span className="detail-skeleton detail-skeleton--line is-mid" />
            <span className="recent-match-skeleton__chips">
              <span className="detail-skeleton detail-skeleton--chip" />
              <span className="detail-skeleton detail-skeleton--chip is-short" />
            </span>
          </span>
          <span className="recent-match-skeleton__rating">
            <span className="detail-skeleton detail-skeleton--line is-score" />
            <span className="detail-skeleton detail-skeleton--line is-delta" />
          </span>
        </div>
      ))}
    </div>
  )
}

function matchesWithOtherMovement(matches: RecentMatchSource[]): RecentMatchListItem[] {
  let previousRating: number | undefined
  return matches.map((match) => {
    const otherMovement = typeof previousRating === 'number' && Number.isFinite(match.rating) && typeof match.matchImpact === 'number'
      ? match.rating - previousRating - match.matchImpact
      : undefined
    previousRating = Number.isFinite(match.rating) ? match.rating : previousRating
    return {
      ...match,
      ...(typeof otherMovement === 'number' && Math.abs(otherMovement) >= MIN_OTHER_MOVEMENT ? { otherMovement } : {}),
    }
  })
}

function recentMatchesFromHistorySeries(series?: TeamHistorySeries): RecentMatchSource[] {
  if (!series) return []
  return series.points
    .map(([date, rating, , context]): RecentMatchSource | null => {
      if (!context?.event || !context.opponent || !context.result) return null
      return {
        date,
        event: context.event,
        opponent: context.opponent,
        result: context.result,
        rating,
        matchImpact: typeof context.delta === 'number' && Number.isFinite(context.delta) ? context.delta : undefined,
        ...(typeof context.wins === 'number' ? { wins: context.wins } : {}),
        ...(typeof context.losses === 'number' ? { losses: context.losses } : {}),
        ...(typeof context.games === 'number' ? { games: context.games } : {}),
        ...(typeof context.bestOf === 'number' ? { bestOf: context.bestOf } : {}),
        ...(isEventTier(context.tier) ? { tier: context.tier } : {}),
        ...(typeof context.model?.e === 'number' && Number.isFinite(context.model.e) ? { expectedWinProbability: context.model.e } : {}),
        ...(typeof context.model?.w === 'number' && Number.isFinite(context.model.w) ? { eventWeight: context.model.w } : {}),
      }
    })
    .filter((match): match is RecentMatchSource => match !== null)
}

/** Series score first, so the sign of the match impact can be checked against the result. */
function formatTeamMatchMeta(match: RecentMatchSource) {
  const score = typeof match.wins === 'number' && typeof match.losses === 'number' ? formatRecord(match.wins, match.losses) : undefined
  const bestOf = typeof match.bestOf === 'number' && match.bestOf > 1 && typeof match.wins === 'number' && typeof match.losses === 'number'
    ? seriesFormat(match.bestOf, match.wins, match.losses) : undefined
  return [score, bestOf, formatDate(match.date), formatEventName(match.event)].filter(Boolean).join(' · ')
}

function opponentContextLookup(standings: readonly RankingSummaryStanding[]) {
  const lookup = new Map<string, OpponentContext>()
  for (const standing of standings) {
    const context: OpponentContext = {
      rank: teamRankFor(standing),
      rating: teamScoreFor(standing),
      code: standing.code,
      league: standing.league,
    }
    lookup.set(normalizeOpponentLookupKey(standing.team), context)
    if (standing.code) lookup.set(normalizeOpponentLookupKey(standing.code), context)
  }
  return lookup
}

function normalizeOpponentLookupKey(value: string) {
  return value.trim().toLocaleLowerCase('en')
}

function formatOpponentContext(opponent: OpponentContext) {
  return [
    typeof opponent.rank === 'number' ? formatRankValue(opponent.rank) : undefined,
    typeof opponent.rating === 'number' ? formatRating(opponent.rating) : undefined,
    opponent.league,
  ].filter(Boolean).join(' · ')
}

function matchTierChip(match: RecentMatchSource, eventWeights: boolean) {
  if (!match.tier) return undefined
  const config = eventTierText(match.tier)
  if (!eventWeights) return { label: config.label, title: config.description }
  const weight = typeof match.eventWeight === 'number' ? match.eventWeight : eventTierConfig[match.tier].weight
  return {
    label: `${config.label} ${formatEventWeight(weight)}`,
    title: `${config.description} Applied event weight ${formatEventWeight(weight)}.`,
  }
}

function matchOutcomeSignal(match: RecentMatchSource) {
  const expected = match.expectedWinProbability
  if (typeof expected !== 'number' || !Number.isFinite(expected)) return null
  if (match.result === 'W' && expected < UPSET_CHANCE) {
    return {
      label: 'Upset',
      tone: 'upset',
      title: `Won with ${formatRatio(expected)} expected win probability.`,
    }
  }
  if (match.result === 'L' && expected > 1 - UPSET_CHANCE) {
    return {
      label: 'Miss',
      tone: 'miss',
      title: `Lost with ${formatRatio(expected)} expected win probability.`,
    }
  }
  return null
}
