export {
  type LolEsportsReferenceEvent,
  type LolEsportsReferenceGame,
  type LolEsportsReferenceTeam,
  mergeCommunityMatchSources,
} from './internal/evidence/communitySources.ts'
export {
  formatCompetitionRegionLabel,
  inferEventTier,
  inferLeagueFromEvent,
  regionForCompetitionSide,
  regionForLeague,
  resolveHomeLeagueForCompetition,
} from './internal/evidence/competitionTaxonomy.ts'
export {
  type TournamentFilterValue,
  type TournamentInstanceId,
  canonicalScheduleReferences,
  deriveTournamentInstances,
  tournamentBoundaryLabel,
  tournamentEntriesForScope,
  tournamentIdFromFilter,
  tournamentInstanceForEvent,
} from './internal/evidence/internationalTournaments.ts'
export {
  filterPublishedRatingUniverseInput,
} from './internal/evidence/ratingUniverse.ts'
export {
  isSeasonHistoryLeadIn,
} from './internal/evidence/seasonHistory.ts'
export {
  canonicalSeriesForMatches,
  canonicalSeriesOutcomeForTeam,
  resolveCanonicalSeries,
} from './internal/evidence/seriesResolver.ts'
export {
  LEAGUEPEDIA_SOURCE_PREFIX,
  ORACLE_SOURCE_PREFIX,
  type ProviderFreshness,
  providerFreshness,
} from './internal/evidence/sourceFreshness.ts'
export {
  canonicalTeamNameFor,
  cleanDisplayName,
  knownTeamIdentities,
  teamCodeFor,
  teamIdentityFor,
} from './internal/evidence/teamIdentity.ts'
export {
  deriveTeamProfilesFromMatches,
  mergeTeamProfiles,
  resolveCompetitionHomeLeagues,
} from './internal/evidence/teamProfiles.ts'
export {
  type RatingContest,
  type RatingContestStatus,
  matchesUpcomingContestState,
  ratingContestStateVersion,
  ratingContestStatus,
} from './internal/scenarios/contest.ts'
