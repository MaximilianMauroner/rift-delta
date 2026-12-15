import { reportEditionPattern, splitEdition } from '../../../../shared/competition.ts'
import type { PublicArtifactFamily } from '../published/writePlan.ts'
import type { MatchRecord, TeamProfile } from '../../types.ts'
import { teamIdFor } from '../published/schema.ts'
import { tournamentInstanceForEvent } from '../evidence/internationalTournaments.ts'
import { isResultOnlyGapFill } from '../evidence/communitySources.ts'
import {
  createPlayerPerformanceAccumulator,
  playerPerformanceMetricKeys,
  recordPlayerPerformance,
  summarizePlayerPerformance,
} from '../players/playerPerformance.ts'
import { stableDigest } from '../replay/incremental/types.ts'
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'
import {
  REPORT_ROLES,
  parseTournamentReport,
  parseTournamentReportIndex,
  reportPlayerKey,
  type TournamentReport,
  type TournamentReportIndex,
  type TournamentReportMatch,
  type TournamentReportPlayer,
  type TournamentReportTeam,
} from '../../tournament-reports.ts'

export const TOURNAMENT_REPORT_INDEX_PATH = 'tournament-reports/index.json'
export const TOURNAMENT_REPORT_SHARD_DIR = 'tournament-reports/events'
export type TournamentReportInput = {
  matches: MatchRecord[]
  teams: Record<string, TeamProfile>
}

function reportIdentity(match: MatchRecord) {
  if (match.tier === 'qualifier' || /\b(?:qualifiers?|regional finals?|road to)\b/i.test(`${match.event} ${match.phase}`)) return
  const international = tournamentInstanceForEvent(match.event, match.season)
  if (international) return international
  if (!match.league || match.region === 'International') return
  const id = splitEdition(match.league, match.season, match.event)
  if (!id) return
  const split = id.split(':')[2]!.replace('-', ' ')
  const label = `${match.league} ${match.season} ${split[0]!.toUpperCase()}${split.slice(1)}`
  return { id, label, season: String(match.season) }
}

export function retainTournamentReportInput(
  matches: readonly MatchRecord[],
  teams: Record<string, TeamProfile>,
): TournamentReportInput {
  const retained = matches.filter(reportIdentity)
  const names = new Set(retained.flatMap((match) => [match.teamA, match.teamB]))
  return {
    matches: retained,
    teams: Object.fromEntries(
      Object.entries(teams).filter(([name]) => names.has(name)),
    ),
  }
}

function tournamentReportShardPath(id: string) {
  if (!reportEditionPattern.test(id)) throw new Error('Invalid report edition')
  return `${TOURNAMENT_REPORT_SHARD_DIR}/${id.replaceAll(':', '-')}.json`
}

type ReportBuildInput = {
  observed: TournamentReportInput
  ratedMatches: MatchRecord[]
  ratedTeams: Record<string, TeamProfile>
  dataMode: string
  modelVersion: string
  modelConfigHash: string
}

export function buildTournamentReports(
  input: ReportBuildInput,
  urlForPath: (path: string) => string,
) {
  const byEdition = new Map<string, MatchRecord[]>()
  const profiles = { ...input.ratedTeams, ...input.observed.teams }
  const ratedIds = new Set(input.ratedMatches.map(match => match.id))
  for (const match of input.observed.matches) {
    const id = reportIdentity(match)?.id
    if (!id) continue
    const games = byEdition.get(id) ?? []
    games.push(match)
    byEdition.set(id, games)
  }
  const shards: Record<string, TournamentReport> = {}
  const index: TournamentReportIndex = {
    artifactKind: 'tournament-report-index',
    version: 1,
    modelVersion: input.modelVersion,
    modelConfigHash: input.modelConfigHash,
    tournaments: [],
  }
  for (const [, matches] of [...byEdition].sort(([a], [b]) =>
    compareCodeUnits(b, a),
  )) {
    matches.sort(
      (a, b) =>
        compareCodeUnits(a.date, b.date) ||
        compareCodeUnits(a.datetimeUtc ?? '', b.datetimeUtc ?? '') ||
        (a.gameNumber ?? 0) - (b.gameNumber ?? 0) ||
        compareCodeUnits(a.id, b.id),
    )
    if (new Set(matches.map((match) => match.id)).size !== matches.length)
      throw new Error('Duplicate tournament report game')
    const identity = reportIdentity(matches[0]!)!
    const since = matches[0]!.date
    const through = matches.at(-1)!.date
    const { teams, teamIds } = observedTeams(matches, profiles)
    const rated = matches.filter((match) => ratedIds.has(match.id))
    const report: TournamentReport = {
      artifactKind: 'tournament-report',
      version: 2,
      modelVersion: input.modelVersion,
      modelConfigHash: input.modelConfigHash,
      id: identity.id,
      label: identity.label,
      season: identity.season,
      coverage: {
        observedGames: matches.length,
        ratedGames: rated.length,
        observedTeams: teams.length,
        ratedTeams: new Set(
          rated.flatMap((match) => [teamIds.get(match.teamA), teamIds.get(match.teamB)]),
        ).size,
        participants: teams.reduce((count, team) => count + team.participants.length, 0),
        scoredParticipants: 0,
        since,
        through,
        officialCompletion: 'unknown',
      },
      provenance: {
        dataMode: input.dataMode,
        inputDigest: stableDigest({
          matches,
          teams: teams.map(team => profiles[team.name]),
          rated: rated.map(match => match.id),
        }),
        providers: [
          ...new Set(matches.map((match) => match.sourceProvider ?? 'unknown')),
        ].sort(compareCodeUnits),
        files: [
          ...new Set(matches.flatMap((match) => match.sourceFileName ?? [])),
        ].sort(compareCodeUnits),
      },
      method: { version: 'observed-games-v1' },
      teams,
      games: matches.map((match) => reportMatch(match, teamIds)),
    }
    const path = tournamentReportShardPath(report.id)
    shards[path] = report
    index.tournaments.push({
      id: report.id,
      label: report.label,
      season: report.season,
      coverage: report.coverage,
      provenance: report.provenance,
      method: report.method,
      url: urlForPath(path),
    })
  }
  index.tournaments.sort((a, b) => compareCodeUnits(b.coverage.through, a.coverage.through))
  return { index, shards }
}

function reportMatch(
  match: MatchRecord,
  teamIds: ReadonlyMap<string, string>,
): TournamentReportMatch {
  const resultOnly = isResultOnlyGapFill(match)
  const side = (key: 'A' | 'B') => {
    const players = match[`team${key}Roster`]?.players ?? []
    const name = match[`team${key}`]
    const teamId = teamIds.get(name)
    if (!teamId) throw new Error(`Tournament report game ${match.id} has unobserved team ${JSON.stringify(name)}`)
    return {
      teamId,
      side:
        match[`team${key}Side`] ??
        players.find((player) => player.stats?.side)?.stats?.side ??
        null,
      kills: resultOnly ? null : match[`team${key}Kills`],
      gold: resultOnly ? null : match[`team${key}Gold`],
      towers: match[`team${key}Towers`] ?? null,
      dragons: match[`team${key}Dragons`] ?? null,
      barons: match[`team${key}Barons`] ?? null,
      champions: (
        match[`team${key}Picks`] ??
        players.map((player) => player.stats?.champion)
      ).filter((champion): champion is string => Boolean(champion)),
    }
  }
  return {
    matchId: match.id,
    date: match.date,
    gameNumber: match.gameNumber ?? null,
    phase: match.phase || null,
    patch: match.patch || null,
    lengthSeconds: match.gameLengthSeconds || null,
    winnerId: teamIds.get(match.winner) ?? null,
    sides: [side('A'), side('B')],
  }
}

function observedTeams(
  matches: MatchRecord[],
  profiles: Record<string, TeamProfile>,
): { teams: TournamentReportTeam[]; teamIds: Map<string, string> } {
  const teams = new Map<string, TournamentReportTeam>()
  const byName = new Map<string, TournamentReportTeam>()
  const teamsByPlayerRole = new Map<string, Set<string>>()
  const stints = new Map<string, {
    team: TournamentReportTeam
    player: Pick<TournamentReportPlayer, 'key' | 'playerId' | 'name' | 'role' | 'teamId'>
    teamIds: Set<string>
    totals: ReturnType<typeof createPlayerPerformanceAccumulator>
    games: TournamentReportPlayer['games']
  }>()
  const getTeam = (name: string) => {
    const existing = byName.get(name)
    if (existing) return existing
    const profile = profiles[name]
    const id = teamIdFor({
      team: name,
      region: profile?.region,
      code: profile?.code,
    })
    let team = teams.get(id)
    if (!team) {
      team = {
        id,
        name,
        code: profile?.code ?? name,
        league: profile?.league ?? 'Unknown',
        region: profile?.region ?? 'International',
        observedGames: 0,
        wins: 0,
        losses: 0,
        participants: [],
      }
      teams.set(id, team)
    }
    byName.set(name, team)
    return team
  }
  for (const match of matches) {
    for (const side of ['A', 'B'] as const) {
      const team = getTeam(match[`team${side}`])
      const opponent = getTeam(match[side === 'A' ? 'teamB' : 'teamA'])
      team.observedGames++
      if (match.winner === team.name) team.wins++
      if (match.winner === opponent.name) team.losses++
      for (const appearance of match[`team${side}Roster`]?.players ?? []) {
        const key = reportPlayerKey(team.id, appearance.id, appearance.role)
        let stint = stints.get(key)
        if (!stint) {
          const playerRole = appearance.id + '|' + appearance.role
          const teamIds = teamsByPlayerRole.get(playerRole) ?? new Set<string>()
          teamIds.add(team.id)
          teamsByPlayerRole.set(playerRole, teamIds)
          stint = {
            team,
            player: { key, playerId: appearance.id, name: appearance.name, role: appearance.role, teamId: team.id },
            teamIds,
            totals: createPlayerPerformanceAccumulator(),
            games: [],
          }
          stints.set(key, stint)
        }
        const values = recordPlayerPerformance(stint.totals, appearance.stats)
        const metrics = {} as TournamentReportPlayer['games'][number]['metrics']
        for (const metric of playerPerformanceMetricKeys) metrics[metric] = values[metric] ?? null
        stint.games.push({
          matchId: match.id,
          sourceProvider: match.sourceProvider ?? 'unknown',
          sourceGameId: match.sourceGameId || null,
          sourceMatchId: match.sourceMatchId || null,
          officialGameId: match.officialGameId || null,
          sourceFileName: match.sourceFileName || null,
          sourceUrl: match.sourceUrl || null,
          date: match.date,
          datetimeUtc: match.datetimeUtc || null,
          gameNumber: match.gameNumber ?? null,
          event: match.event,
          opponentId: opponent.id,
          opponent: opponent.name,
          result:
            match.winner === team.name
              ? 'W'
              : match.winner === opponent.name
                ? 'L'
                : 'T',
          champion: appearance.stats?.champion || null,
          metrics,
        })
      }
    }
  }
  for (const { team, player, teamIds, totals, games } of stints.values()) {
    team.participants.push({
      ...player,
      scoreTeamIds: [...teamIds].sort(compareCodeUnits),
      statsPower: null,
      performance: summarizePlayerPerformance(totals, games.length),
      games,
    })
  }
  for (const team of teams.values()) {
    team.participants.sort(
      (a, b) =>
        REPORT_ROLES.indexOf(a.role) - REPORT_ROLES.indexOf(b.role) ||
        compareCodeUnits(a.name, b.name) ||
        compareCodeUnits(a.key, b.key),
    )
  }
  return {
    teams: [...teams.values()].sort((a, b) => compareCodeUnits(a.name, b.name)),
    // Every observed spelling, so alias names merged into one team still resolve.
    teamIds: new Map([...byName].map(([name, team]) => [name, team.id])),
  }
}

export function tournamentReportFamily(
  input: ReportBuildInput,
): PublicArtifactFamily {
  return {
    indexPath: TOURNAMENT_REPORT_INDEX_PATH,
    shardDir: TOURNAMENT_REPORT_SHARD_DIR,
    manifestUrlKey: 'tournamentReportIndexUrl',
    create: (urlForPath) => buildTournamentReports(input, urlForPath),
    validateIndex: parseTournamentReportIndex,
    validateShard: (index) => {
      const byId = new Map((index as TournamentReportIndex).tournaments.map(entry => [entry.id, entry]))
      return value => {
        const id = value && typeof value === 'object' && 'id' in value ? value.id : undefined
        const entry = typeof id === 'string' && byId.get(id)
        if (!entry) throw new Error('Report has no catalog entry')
        return parseTournamentReport(value, entry)
      }
    },
  }
}
