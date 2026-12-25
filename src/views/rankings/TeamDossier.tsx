import { SectionSummary } from '../../components/ui/text-toggle'
import { leadReading } from './leadReading'
import { isStateSpacePower } from './powerModel'
import { ChevronLeft, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useRef, type CSSProperties } from 'react'
import type {
  TeamHistoryArtifactState
} from '../../browser/rankings/usePublicArtifacts'
import type { ChartEvent, ChartSeries } from '../../components/LineChart'
import { TeamMark } from '../../components/TeamMark'
import { FormDots } from '../../components/ui/form-dots'
import { RegionBadge } from '../../components/ui/league'
import { TierChip } from '../../components/ui/badge'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { LoadingState } from '../../components/ui/loading'
import {
  tournamentBoundaryLabel
} from '../../domains/rankings/evidence'
import { eventTierConfig } from '../../domains/rankings/policy'
import type { RankingTierLabel } from '../../domains/rankings/read'
import { estimatePublicMatchup, NEAR_TIE_WIN_PROBABILITY, nearTieGroups, type PublicMatchupModel } from '../../domains/rankings/read'
import type { CompactPlayer, PublicCurrentLineup, PublicTournamentMovementShard, PublicTournamentMovementTeam, RankingSummaryStanding, TeamHistorySeries } from '../../domains/rankings/types'
import { formatDate, formatEventName, formatModelVersion, formatNumber, formatRating, formatRatio, formatRecord, teamKey } from '../../shared/display'
import { LoadFailure } from '../../components/ui/load-failure'
import { leagueColor } from '../../shared/teamColor'
import { cn } from '../../shared/utils'
import { activeMovement, eligibilitySummary, formatEventWeight, formatRankMovementLabel, formatRankValue, formatRatingMovement, formatUncertaintyBand, isEventTier, isUnranked, movementTone, rankMovementTone, recordBasisLabel, scoreFamilyLabel, teamRankFor, teamScoreFor } from './boardFormat'
import { LazyTeamHistoryLineChart } from './historyChart'
import { RecentMatches } from './RecentMatches'
import { teamPowerPoints } from './teamHistoryChart'
import { powerTimeline } from './trajectory'
import { type PlayerLoadState } from './types'

// The bodies of closed sections load with the first dossier, not with the board.
const ComponentBreakdown = lazy(() => import('./PlayerDisclosure').then(module => ({ default: module.ComponentBreakdown })))
const PlayerRankingCard = lazy(() => import('./PlayerDisclosure').then(module => ({ default: module.PlayerRankingCard })))
const ProfileDetails = lazy(() => import('./ProfileDetails').then(module => ({ default: module.ProfileDetails })))
const TeamLeagueProfile = lazy(() => import('./TeamLeagueProfile').then(module => ({ default: module.TeamLeagueProfile })))

type RankEvidenceSummary = {
  /** Absent for a team that is not ranked. */
  label?: string
  detail: string
  range: string
}

function summarizeRankEvidence(team: RankingSummaryStanding, standings: readonly RankingSummaryStanding[]): RankEvidenceSummary | null {
  const score = teamScoreFor(team)
  const uncertainty = team.ratingComponents?.uncertainty ?? team.uncertainty
  if (typeof score !== 'number' || typeof uncertainty !== 'number' || !Number.isFinite(score) || !Number.isFinite(uncertainty)) {
    return null
  }

  const teamKeyValue = teamKey(team)
  const rankedRows = standings.filter((standing) => {
    if (team.eligibility?.eligible !== false && standing.eligibility?.eligible === false) return false
    return typeof teamScoreFor(standing) === 'number' && Number.isFinite(teamScoreFor(standing))
  })
  const high = score + Math.max(0, uncertainty)
  const low = score - Math.max(0, uncertainty)
  const bestRank = 1 + rankedRows.filter((standing) => teamKey(standing) !== teamKeyValue && (teamScoreFor(standing) ?? -Infinity) > high).length
  const worstRank = Math.max(bestRank, 1 + rankedRows.filter((standing) => teamKey(standing) !== teamKeyValue && (teamScoreFor(standing) ?? -Infinity) > low).length)
  const label = isUnranked(team) ? undefined : bestRank === worstRank
    ? formatRankValue(bestRank)
    : `${formatRankValue(bestRank)}–${formatRankValue(worstRank)}`
  return {
    label,
    detail: `from the ${formatUncertaintyBand(uncertainty)} model evidence band`,
    range: `Power band ${formatRating(low)} to ${formatRating(high)}`,
  }
}

type MatchWeightSummary = {
  label: string
  detail: string
}

/** Every event whose series reached the highest weight, as shown to one decimal. */
function summarizeTeamMatchWeights(series?: TeamHistorySeries): MatchWeightSummary | null {
  const weighted = (series?.points ?? []).flatMap((point) => {
    const tier = point[3]?.tier
    if (!isEventTier(tier)) return []
    const applied = point[3]?.model?.w
    return [{ event: point[3]?.event, weight: typeof applied === 'number' ? applied : eventTierConfig[tier].weight }]
  })
  if (weighted.length === 0) return null
  const label = formatEventWeight(Math.max(...weighted.map((entry) => entry.weight)))
  const top = weighted.filter((entry) => formatEventWeight(entry.weight) === label)
  const events = [...new Set(top.flatMap((entry) => entry.event ? [formatEventName(entry.event)] : []))]
  return {
    label: `Up to ${label}`,
    detail: [events.join(', '), `${formatNumber(top.length)} series`].filter(Boolean).join(' · '),
  }
}

const tournamentDataNoteClassName = 'border-t border-line pt-3 text-xs leading-[1.5] text-muted'
const sectionClassName = 'grid gap-3 border-t border-line px-4 py-4'
const disclosureClassName = 'border-t border-line px-4 py-3'

export type DossierNeighbours = {
  position: number
  count: number
  previous?: RankingSummaryStanding
  next?: RankingSummaryStanding
}

/**
 * One team's dossier. Beside the board on wide screens, and its own screen
 * below that, with Back, Previous and Next. Every fact the old drawer held is
 * here: the header, the facts row, the season line, the league strips, the
 * recent series and the disclosures for odds, score build and players.
 */
export function TeamDossier({
  team,
  standings,
  rankedStandings,
  model,
  tier,
  series,
  historyState,
  tournament,
  tournamentMovement,
  players,
  currentLineup,
  playerLoadState,
  playerScopeLabel,
  onRequestPlayers,
  seeded,
  events,
  neighbours,
  matchesHref,
  onClose,
  onShow,
}: {
  team: RankingSummaryStanding
  standings: readonly RankingSummaryStanding[]
  rankedStandings: readonly RankingSummaryStanding[]
  model?: PublicMatchupModel
  tier?: RankingTierLabel
  series?: TeamHistorySeries
  historyState: TeamHistoryArtifactState
  tournament?: PublicTournamentMovementShard
  tournamentMovement?: PublicTournamentMovementTeam
  players: CompactPlayer[]
  currentLineup?: PublicCurrentLineup
  playerLoadState: PlayerLoadState
  playerScopeLabel?: string
  onRequestPlayers?: () => void
  seeded: boolean
  /** International events to mark on the season chart. */
  events: ChartEvent[]
  /** Where the team sits in the board's current order, for Previous and Next. */
  neighbours?: DossierNeighbours
  matchesHref: string
  onClose: () => void
  onShow: (team: RankingSummaryStanding) => void
}) {
  const color = leagueColor(team.league)
  const trendSeries = useMemo<ChartSeries[]>(() => {
    if (!series || series.points.length < 2) return []
    return [{
      id: teamKey(team),
      label: team.code ?? team.team,
      color,
      points: teamPowerPoints(series, Boolean(tournament)),
    }]
  }, [color, series, team, tournament])

  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const key = teamKey(team)
  useEffect(() => {
    headingRef.current?.closest('.team-dossier')?.scrollTo(0, 0)
    headingRef.current?.focus({ preventScroll: true })
  }, [key])

  const totalGames = team.wins + team.losses
  const opponentFactor = Math.round((team.factors?.opponent ?? 0) * 100)
  const trendSummary = useMemo(() => summarizeTeamTrend(series), [series])
  const score = teamScoreFor(team)
  const rank = teamRankFor(team)
  const unranked = isUnranked(team)
  // An event board publishes no uncertainty for its end date, so the dossier shows none either.
  const uncertainty = tournament ? undefined : team.ratingComponents?.uncertainty ?? team.uncertainty
  const rankEvidence = useMemo(() => tournament ? null : summarizeRankEvidence(team, standings), [team, standings, tournament])
  // P1 Power applies no event multiplier, so stored legacy event weights stay off this page.
  const stateSpace = isStateSpacePower(model?.version)
  const weightSummary = useMemo(() => stateSpace ? null : summarizeTeamMatchWeights(series), [series, stateSpace])
  const nearTie = useMemo(() => nearTieFact(team, rankedStandings, model), [model, rankedStandings, team])
  const movement = activeMovement(team)
  const opponents = useMemo(() => wouldBeatOdds(team, rankedStandings, model), [team, rankedStandings, model])
  const dossierLoading = [
    historyState.status === 'loading' ? 'rating and match history' : '',
    playerLoadState.status === 'loading' ? 'player stats' : '',
  ].filter(Boolean).join(' and ')

  return (
    <section
      className="team-dossier"
      aria-label="Team details"
      style={{ '--league-color': color } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        onClose()
      }}
    >
      {dossierLoading ? <p className="sr-only" role="status" aria-live="polite">Loading {dossierLoading} for {team.team}.</p> : null}
      <nav className="team-dossier__nav" aria-label="Team pages">
        <Button type="button" variant="ghost" size="sm" className="team-dossier__back -ml-2 h-control gap-1 px-2 font-semibold text-focus" onClick={onClose} aria-label="Back to rankings">
          <ChevronLeft size={16} aria-hidden="true" />
          Rankings
        </Button>
        {neighbours ? (
          <>
            <span className="text-sm text-muted tabular-nums" aria-live="polite">
              <span className="sr-only">{team.team}, </span>{formatNumber(neighbours.position)} of {formatNumber(neighbours.count)}
            </span>
            <span className="ml-auto flex items-center gap-1">
              <Button type="button" variant="ghost" size="sm" className="h-control px-2" disabled={!neighbours.previous} onClick={() => neighbours.previous && onShow(neighbours.previous)} aria-label={neighbours.previous ? `Previous team, ${neighbours.previous.team}` : 'Previous team'}>
                Previous
              </Button>
              <Button type="button" variant="ghost" size="sm" className="h-control px-2" disabled={!neighbours.next} onClick={() => neighbours.next && onShow(neighbours.next)} aria-label={neighbours.next ? `Next team, ${neighbours.next.team}` : 'Next team'}>
                Next
              </Button>
            </span>
          </>
        ) : <span className="ml-auto" />}
        <Button type="button" variant="ghost" size="icon-sm" className="team-dossier__close" aria-label="Close" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </Button>
      </nav>

      <article className="team-dossier__card">
        <header className="flex items-start gap-4 px-4 pt-4 pb-4">
          <TeamMark team={team.team} code={team.code} className="size-12 border-0 bg-transparent max-sm:size-10" />
          <div className="mr-auto grid min-w-0 gap-1.5">
            <h2 ref={headingRef} tabIndex={-1} data-first-answer="team-detail" className="section-title outline-none">{team.team}</h2>
            <span className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <RegionBadge region={team.league} />
              {tier ? <TierChip tier={tier} /> : null}
              <span className="tabular-nums">{unranked ? 'Unranked' : `Rank ${typeof rank === 'number' ? formatNumber(rank) : '—'}`}</span>
              {seeded ? <Badge>Sample data</Badge> : null}
            </span>
          </div>
          <div className="grid shrink-0 justify-items-end leading-none">
            <span className="text-3xl font-bold text-text tabular-nums">{formatRating(score)}</span>
            <span className="mt-1.5 text-xs text-muted tabular-nums">{typeof uncertainty === 'number' ? `${formatUncertaintyBand(uncertainty)} Power` : 'Power'}</span>
          </div>
        </header>

        <dl className="team-dossier__facts" aria-label={`${team.team} key facts`}>
          {tournament && tournamentMovement ? (
            <>
              <div><dt>Opening</dt><dd><b>{unranked ? '' : `${formatRankValue(tournamentMovement.startRank)}, `}{formatRating(tournamentMovement.startRating)}</b><small>{formatDate(tournament.startDate)}</small></dd></div>
              <div><dt>{tournamentBoundaryLabel(tournament.status)}</dt><dd><b>{unranked ? '' : `${formatRankValue(tournamentMovement.endRank)}, `}{formatRating(tournamentMovement.endRating)}</b><small>{formatDate(tournament.boundaryDate)}</small></dd></div>
              <div><dt>Record in event</dt><dd><b>{formatRecord(team.wins, team.losses)}</b><small>{formatRatio(totalGames > 0 ? team.wins / totalGames : undefined)} of scored series</small></dd></div>
              <MovementFact label="Net movement" places={unranked ? undefined : tournamentMovement.rankMovement} ratingDelta={tournamentMovement.ratingDelta} />
            </>
          ) : (
            <>
              <div><dt>Likely rank</dt><dd><b>{unranked ? 'Unranked' : rankEvidence?.label ?? 'Unavailable'}</b><small>{unranked ? eligibilitySummary(team) : rankEvidence?.range ?? 'range its results support'}</small></dd></div>
              {movement
                ? <MovementFact label="Last 30 days" places={unranked ? undefined : movement.rankMovement ?? undefined} ratingDelta={movement.ratingDelta ?? 0} detail={`${unranked ? '' : `, #${movement.baselineRank} to #${movement.currentRank}`} over ${formatNumber(movement.scoredSeries)} series`} unranked={unranked} />
                : <div><dt>Last 30 days</dt><dd><b>No series</b><small>no scored matches</small></dd></div>}
              <div><dt>Record</dt><dd><b>{formatRecord(team.wins, team.losses)}</b><small>{formatRatio(totalGames > 0 ? team.wins / totalGames : undefined)} of series won</small></dd></div>
              {nearTie ? <div><dt>Nearest team</dt><dd><b>{nearTie.label}</b><small>{nearTie.detail}</small></dd></div> : null}
            </>
          )}
        </dl>

        <section className={sectionClassName} aria-label="Power over time">
          <h3 className="text-sm font-semibold text-text">{tournament ? `${tournament.label} movement` : 'Power this season'}</h3>
          {trendSeries.length > 0 ? (
            <div className="-mx-2 [&_.chart_svg]:min-h-[200px]">
              <Suspense fallback={<TrendChartSkeleton />}>
                <LazyTeamHistoryLineChart series={trendSeries} curve="monotoneX" height={220} yLabel="Power" events={tournament ? undefined : events} />
              </Suspense>
            </div>
          ) : historyState.status === 'loading' ? (
            <TrendChartSkeleton />
          ) : historyState.status === 'missing' || historyState.status === 'error' ? (
            <LoadFailure failure={historyState} />
          ) : (
            <p className="text-sm text-muted">{historyState.status === 'idle' ? 'Rating history loads when this panel opens.' : 'Not enough history to chart this team yet.'}</p>
          )}
          {trendSummary ? (
            <p className="text-xs leading-[1.5] text-muted tabular-nums">
              {formatRating(trendSummary.opening)} → {formatRating(trendSummary.current)} · <b className={cn('font-semibold', trendSummary.netChange >= 0 ? 'text-up' : 'text-down')}>{formatRatingMovement(trendSummary.netChange)}</b> · Peak {formatRating(trendSummary.peak.value)}{!unranked && typeof trendSummary.bestRank === 'number' ? `, best rank #${trendSummary.bestRank}` : ''}.
            </p>
          ) : null}
          {tournament ? (
            <p className={tournamentDataNoteClassName}>
              {tournamentBoundaryLabel(tournament.status)} {formatDate(tournament.boundaryDate)}, rated through {formatDate(tournament.ratedThroughDate)}
              {tournament.scheduledEndDate ? `, scheduled end ${formatDate(tournament.scheduledEndDate)}` : ''}
              {tournament.dataLag ? '. Schedule results are ahead of rated evidence' : ''}
              {`. Model ${formatModelVersion(tournament.modelVersion)}.`}
            </p>
          ) : null}
        </section>

        {tournament ? null : <Suspense fallback={<LoadingState presentation="inline" label="Loading league profile" />}><TeamLeagueProfile team={team} standings={standings} /></Suspense>}

        <section className={sectionClassName} aria-label="Match results">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-text">Recent series</h3>
            <FormDots form={team.form} />
          </div>
          <RecentMatches
            matches={team.recentMatches}
            series={series}
            standings={standings}
            historyState={historyState}
            seriesOnly={Boolean(tournament)}
            currentRating={tournament ? undefined : score}
            eventWeights={!stateSpace}
          />
          <a className="w-fit text-sm font-semibold text-focus underline-offset-2 hover:underline" href={matchesHref}>All {team.team} series in Matches</a>
        </section>

        <TeamDependencies team={team} />

        {opponents.length > 0 ? (
          <details className={disclosureClassName}>
            <SectionSummary>Chance to beat the top teams</SectionSummary>
            <p className="mt-2 text-xs text-muted">Best of three, neutral side, model {formatModelVersion(model?.version)}.</p>
            <ul className="mt-3 grid gap-2" aria-label={`${team.code ?? team.team} against the top teams`}>
              {opponents.map(({ opponent, chance }) => (
                <li className="grid grid-cols-[3.5rem_minmax(0,1fr)_2.75rem] items-center gap-3 text-sm" key={teamKey(opponent)}>
                  <b className="truncate font-bold text-text">{opponent.code ?? opponent.team}<span className="sr-only">: {chance}% for {team.code ?? team.team} to win a best of three</span></b>
                  <span className="relative h-2.5 overflow-hidden rounded-full bg-raised" aria-hidden="true">
                    <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${chance}%`, background: color }} />
                    <span className="absolute inset-y-[-2px] left-1/2 w-px bg-muted" />
                  </span>
                  <b className="text-right font-semibold text-text tabular-nums" aria-hidden="true">{chance}%</b>
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <details className={disclosureClassName}>
          <SectionSummary>How the score is built</SectionSummary>
          <p className="mt-3 text-sm text-muted">League strength plus this team's results, roster and form. {typeof uncertainty === 'number' ? `Evidence band ${formatUncertaintyBand(uncertainty)}` : 'No evidence band for this date'}{rankEvidence?.label ? `, so its likely rank is ${rankEvidence.label}` : ''}. Score family {scoreFamilyLabel(team.scoreFamily)}. The record counts the {recordBasisLabel(team.recordBasis)}.</p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 [&_small]:block [&_small]:text-xs [&_small]:text-muted [&_b]:block [&_em]:block [&_em]:text-xs [&_em]:not-italic [&_em]:text-muted">
            {stateSpace ? null : <span>
              <small>Most important events</small>
              <b>{weightSummary?.label ?? 'Pending'}</b>
              <em>{weightSummary ? `${weightSummary.detail} at this weight. Other matches count for less.` : 'match rows show each event weight'}</em>
            </span>}
            {!tournament ? (
              <span>
                <small>Schedule strength</small>
                <b>{opponentFactor}%</b>
                <em>of the strongest possible schedule, from normalized opponent strength</em>
              </span>
            ) : null}
            {!tournament ? (
              <span>
                <small>Roster coverage</small>
                <b>{team.deservedStanding ? formatRatio(team.deservedStanding.rosterValidity) : 'Match-based'}</b>
                <em>{team.deservedStanding?.eligibility ?? (team.eligibility?.eligible === false ? 'Limited evidence' : 'Enough evidence to rank')}</em>
              </span>
            ) : null}
            {tournamentMovement ? (
              <span>
                <small>Endpoint eligibility</small>
                <b>{tournamentMovement.eligible ? 'Ranked' : 'Unranked'}</b>
                <em>{tournamentMovement.eligibilityReasons.join(', ') || 'ranking checks passed'}</em>
              </span>
            ) : null}
          </div>
          {tournament ? null : <div className="mt-3"><Suspense fallback={<LoadingState presentation="inline" label="Loading score breakdown" announce={false} />}><ComponentBreakdown team={team} /></Suspense></div>}
        </details>
        <details className={disclosureClassName} onToggle={(event) => {
          if (event.currentTarget.open) onRequestPlayers?.()
        }}>
          <SectionSummary>Players</SectionSummary>
          <Suspense fallback={<LoadingState presentation="inline" label="Loading players" announce={false} />}>
            {team.teamId ? <ProfileDetails key={team.teamId} id={team.teamId} className="mb-3" /> : null}
            <PlayerRankingCard team={team} players={players} currentLineup={currentLineup} loadState={playerLoadState} playerScopeLabel={playerScopeLabel} />
          </Suspense>
        </details>
      </article>
    </section>
  )
}

/** `places` is absent for a team that is not ranked: the fact then leads with its Power. */
function MovementFact({ label, places, ratingDelta, detail = '', unranked = places === undefined }: {
  label: string
  places?: number
  ratingDelta: number
  detail?: string
  unranked?: boolean
}) {
  const tone = unranked ? movementTone(ratingDelta) : rankMovementTone(places)
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <b className={cn(tone === 'up' && 'text-up!', tone === 'down' && 'text-down!')}>{unranked ? `${formatRatingMovement(ratingDelta)} Power` : formatRankMovementLabel(places)}</b>
        <small>{unranked ? detail.trim() || 'Unranked, so no places' : `${formatRatingMovement(ratingDelta)} Power${detail}`}</small>
      </dd>
    </div>
  )
}

type NearTieFact = { label: string; detail: string }

/** The near tie with the ranked team above or below, by the board's own Bo1 rule. */
function nearTieFact(team: RankingSummaryStanding, ranked: readonly RankingSummaryStanding[], model?: PublicMatchupModel): NearTieFact | undefined {
  const index = ranked.findIndex((entry) => teamKey(entry) === teamKey(team))
  if (index < 0) return undefined
  const above = ranked[index - 1]
  const below = ranked[index + 1]
  const ties = (higher?: RankingSummaryStanding, lower?: RankingSummaryStanding) => Boolean(higher && lower && nearTieGroups([higher, lower], model).length === 1)
  const tied = [ties(above, team) ? above : undefined, ties(team, below) ? below : undefined].filter((entry): entry is RankingSummaryStanding => Boolean(entry))
  const name = (entry: RankingSummaryStanding) => entry.code ?? entry.team
  const gap = (higher: RankingSummaryStanding, lower: RankingSummaryStanding) => formatRating(Math.abs(higher.rating - lower.rating))
  const distance = (entry: RankingSummaryStanding) => Math.abs(entry.rating - team.rating)
  const nearest = (entries: readonly (RankingSummaryStanding | undefined)[]) => entries
    .filter((entry): entry is RankingSummaryStanding => Boolean(entry))
    .reduce<RankingSummaryStanding | undefined>((best, entry) => !best || distance(entry) < distance(best) ? entry : best, undefined)
  const neighbour = nearest(tied) ?? nearest([above, below])
  if (!neighbour) return { label: 'None', detail: 'No ranked team above or below' }
  // Plain words: the gap to the nearest ranked team, then whether it is close enough to call a tie.
  return {
    label: `${gap(team, neighbour)} Power ${neighbour === above ? 'behind' : 'ahead of'} ${name(neighbour)}`,
    detail: tied.length > 0
      ? `Too close to call with ${tied.map(name).join(' and ')}: the stronger side wins under ${Math.round(NEAR_TIE_WIN_PROBABILITY * 100)}% of games`
      : notNearTie(leadReading(team, neighbour, model)),
  }
}

function notNearTie({ higher, lower, chance }: ReturnType<typeof leadReading>) {
  const name = (entry: RankingSummaryStanding) => entry.code ?? entry.team
  return `Not a near tie: ${name(higher)} win ${chance}% of games against ${name(lower)}`
}

/** Best-of-three chances against the top five ranked teams other than this one. */
function wouldBeatOdds(team: RankingSummaryStanding, rankedStandings: readonly RankingSummaryStanding[], model?: PublicMatchupModel) {
  if (team.eligibility?.eligible === false) return []
  return rankedStandings
    .filter((other) => teamKey(other) !== teamKey(team))
    .slice(0, 5)
    .map((opponent) => ({
      opponent,
      chance: Math.round(estimatePublicMatchup(team, opponent, model, { bestOf: 3 }).homeSeriesWinProbability * 100),
    }))
}

function TrendChartSkeleton() {
  return <LoadingState presentation="chart" className="trend-chart-skeleton" label="Loading rating trajectory" announce={false} />
}

type TeamTrendSummary = {
  opening: number
  current: number
  netChange: number
  startDate: string
  endDate: string
  pointCount: number
  peak: { value: number; date: string }
  bestRank?: number
}

function summarizeTeamTrend(series?: TeamHistorySeries): TeamTrendSummary | null {
  if (!series || series.points.length < 2) return null
  const points = powerTimeline(series)
  const first = points[0]
  const last = points.at(-1)!
  let peak = { value: first[1], date: first[0] }
  let bestRank: number | undefined
  for (const point of points) {
    if (point[1] > peak.value) peak = { value: point[1], date: point[0] }
    const rank = point[2]
    if (Number.isFinite(rank) && rank > 0) bestRank = typeof bestRank === 'number' ? Math.min(bestRank, rank) : rank
  }
  return {
    opening: first[1],
    current: last[1],
    netChange: last[1] - first[1],
    startDate: first[0],
    endDate: last[0],
    pointCount: points.length,
    peak,
    bestRank,
  }
}

type SideGame = { side: 'blue' | 'red'; won: boolean; expected: number; choseSide?: boolean }
type TeamEvidence = {
  through: string
  sideGames?: SideGame[]
  transfer?: {
    before: string[]; after: string[]
    comparisons: { opponent: string; before: number; after: number }[]
  }
  replacements?: {
    player: string; role: string; games: number
    estimate: { drop: number; credible95: [number, number] } | null
  }[]
}

function probability(value: number) {
  return Number.isFinite(value) && value >= 0 && value <= 1
}

function points(value: number) {
  return (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value * 100).toFixed(1) + ' pp'
}

function sideDependency(games: readonly SideGame[]) {
  return (['blue', 'red'] as const).map(side => {
    const rows = games.filter(game => game.side === side && probability(game.expected) && typeof game.won === 'boolean')
    if (!rows.length) return null
    const wins = rows.filter(game => game.won).length
    const expected = rows.reduce((sum, game) => sum + game.expected, 0) / rows.length
    const recorded = rows.filter(game => typeof game.choseSide === 'boolean')
    return { side, games: rows.length, wins, expected, difference: wins / rows.length - expected,
      recorded: recorded.length, chosen: recorded.filter(game => game.choseSide).length }
  })
}

export function TeamDependencies({ team }: { team: RankingSummaryStanding & { dependencies?: TeamEvidence } }) {
  const evidence = team.dependencies
  const [blue, red] = sideDependency(evidence?.sideGames ?? [])
  const transfer = evidence?.transfer
  const swaps = transfer?.after.filter(player => !transfer.before.includes(player)) ?? []
  const comparisons = transfer?.comparisons.filter(row => probability(row.before) && probability(row.after)) ?? []
  const mean = (key: 'before' | 'after') => comparisons.reduce((sum, row) => sum + row[key], 0) / comparisons.length
  return <details className={disclosureClassName}>
    <SectionSummary>Roster changes, player and side dependency</SectionSummary>
    <div className="mt-3 grid gap-3 text-sm tabular-nums">
      {evidence && <p className="text-xs text-muted">Through {evidence.through} · {team.team}</p>}
      <section>
        <h4 className="font-semibold">Roster transfer impact</h4>
        {transfer && swaps.length && comparisons.length ? <>
          <p>{transfer.before.join(', ')} → {transfer.after.join(', ')}</p>
          <p>Win chance {formatRatio(mean('before'))} → {formatRatio(mean('after'))} ({points(mean('after') - mean('before'))})</p>
          <p className="text-xs text-muted">Same conditions across {comparisons.length} matched comparisons against {[...new Set(comparisons.map(row => row.opponent))].join(', ')}.</p>
          {swaps.length > 1 && <p className="text-xs text-muted">{swaps.length} simultaneous changes. These players moved together, so individual effects cannot be separated.</p>}
        </> : <p className="text-muted">No old and new lineups evaluated against the same opponents.</p>}
      </section>
      <section>
        <h4 className="font-semibold">Player dependency</h4>
        <p className="text-xs text-muted">Estimated win probability drop with a league-average replacement in the same role, holding the other starters fixed.</p>
        {evidence?.replacements?.length ? evidence.replacements.map(({ player, role, games, estimate }) =>
          <p key={role + player}>{player} · {role} · {games} games · {estimate && games > 0 && [estimate.drop, ...estimate.credible95].every(value => probability(Math.abs(value))) && estimate.credible95[0] <= estimate.credible95[1]
            ? `${points(estimate.drop)} (95% credible interval ${points(estimate.credible95[0])} to ${points(estimate.credible95[1])})`
            : 'Too little independent lineup evidence.'}</p>) : <p className="text-muted">No replacement estimates with uncertainty.</p>}
      </section>
      <section>
        <h4 className="font-semibold">Blue vs. red side dependency</h4>
        {blue && red && <p>Blue minus red after opponent adjustment · {points(blue.difference - red.difference)}</p>}
        {[blue, red].map((row, i) => <div key={i} className="mt-1">
          <b>{i ? 'Red' : 'Blue'}</b> · {row ? <>
            {row.wins}/{row.games} wins ({formatRatio(row.wins / row.games)}) · Expected {formatRatio(row.expected)} · {points(row.difference)}
            <p className="text-xs text-muted">{row.recorded ? `Team chose this side in ${row.chosen} of ${row.recorded} games with selection recorded.` : 'Side selection unrecorded.'}</p>
          </> : 'No games with opponent-adjusted expectations.'}
        </div>)}
        {(blue || red) && <p className="text-xs text-muted">Small samples and side selection can affect this comparison.</p>}
      </section>
    </div>
  </details>
}
