import type { MatchRecord, MatchRosterSnapshot, PlayerGameStats, Region, Role, RosterCompleteness, RosterPlayerAppearance, Side, TeamProfile } from '../../../src/domains/rankings/types.ts'
import {
  inferEventTier,
  regionForCompetitionSide,
  regionForLeague,
  resolveHomeLeagueForCompetition,
} from '../../../src/domains/rankings/evidence.ts'
import { canonicalTeamNameFor, teamCodeFor, teamIdentityFor } from '../../../src/domains/rankings/evidence.ts'
import { groupBy } from '../../../src/shared/groupBy.ts'
import { compareCodeUnits } from '../../../src/shared/codeUnitOrder.mjs'
import { championPicks, PICK_ROLES } from './championPicks.ts'
import { providerDate, providerDatetimeUtc } from './providerTime.ts'

type CsvRecord = {
  values: string[]
  headers: Map<string, number>
}

export type OracleDraftSlots = [string | null, string | null, string | null, string | null, string | null]

export type OracleTimestampMinute = 10 | 15 | 20 | 25

export type OracleTimestampSnapshot = {
  gold?: number
  xp?: number
  cs?: number
  oppGold?: number
  oppXp?: number
  oppCs?: number
  goldDiff?: number
  xpDiff?: number
  csDiff?: number
  kills?: number
  assists?: number
  deaths?: number
  oppKills?: number
  oppAssists?: number
  oppDeaths?: number
}

export type OracleTrajectoryMap = Partial<Record<OracleTimestampMinute, OracleTimestampSnapshot>>

export type OracleDraftRecord = {
  firstPickSide?: Side
  blueFirstPick?: boolean
  redFirstPick?: boolean
  blueBans?: OracleDraftSlots
  redBans?: OracleDraftSlots
  bluePickOrder?: OracleDraftSlots
  redPickOrder?: OracleDraftSlots
}

export type OracleTeamObjectives = {
  firstBlood?: boolean
  firstDragon?: boolean
  dragons?: number
  oppDragons?: number
  elementalDrakes?: number
  oppElementalDrakes?: number
  infernals?: number
  mountains?: number
  clouds?: number
  oceans?: number
  chemtechs?: number
  hextechs?: number
  dragonsTypeUnknown?: number
  elders?: number
  oppElders?: number
  firstHerald?: boolean
  heralds?: number
  oppHeralds?: number
  voidGrubs?: number
  oppVoidGrubs?: number
  firstBaron?: boolean
  barons?: number
  oppBarons?: number
  atakhans?: number
  oppAtakhans?: number
  firstTower?: boolean
  towers?: number
  oppTowers?: number
  firstMidTower?: boolean
  firstToThreeTowers?: boolean
  turretPlates?: number
  oppTurretPlates?: number
  inhibitors?: number
  oppInhibitors?: number
}

export type OracleTeamTelemetry = {
  teamId?: string
  firstPick?: boolean
  bans?: OracleDraftSlots
  pickOrder?: OracleDraftSlots
  objectives?: OracleTeamObjectives
  trajectory?: OracleTrajectoryMap
  deaths?: number
  assists?: number
  teamKills?: number
  teamDeaths?: number
  doubleKills?: number
  tripleKills?: number
  quadraKills?: number
  pentaKills?: number
  teamKpm?: number
  ckpm?: number
  damageToChampions?: number
  damagePerMinute?: number
  damageTakenPerMinute?: number
  damageMitigatedPerMinute?: number
  damageToTowers?: number
  wardsPlaced?: number
  wardsPlacedPerMinute?: number
  wardsKilled?: number
  wardsClearedPerMinute?: number
  controlWardsBought?: number
  visionScore?: number
  vspm?: number
  totalGold?: number
  earnedGold?: number
  earnedGpm?: number
  goldSpent?: number
  gspd?: number
  gpr?: number
  totalCs?: number
  minionKills?: number
  monsterKills?: number
  monsterKillsOwnJungle?: number
  monsterKillsEnemyJungle?: number
  csPerMinute?: number
}

export type OraclePlayerGameStats = PlayerGameStats & {
  participantId?: number
  doubleKills?: number
  tripleKills?: number
  quadraKills?: number
  pentaKills?: number
  firstBloodKill?: boolean
  firstBloodAssist?: boolean
  firstBloodVictim?: boolean
  damageToChampions?: number
  damageTakenPerMinute?: number
  damageMitigatedPerMinute?: number
  damageToTowers?: number
  wardsPlaced?: number
  wardsKilled?: number
  controlWardsBought?: number
  earnedGpm?: number
  goldSpent?: number
  gspd?: number
  totalCs?: number
  minionKills?: number
  monsterKills?: number
  monsterKillsOwnJungle?: number
  monsterKillsEnemyJungle?: number
  goldDiffAt10?: number
  xpDiffAt10?: number
  csDiffAt10?: number
  goldDiffAt20?: number
  xpDiffAt20?: number
  csDiffAt20?: number
  goldDiffAt25?: number
  xpDiffAt25?: number
  csDiffAt25?: number
  trajectory?: OracleTrajectoryMap
}

export type OracleRosterPlayerAppearance = Omit<RosterPlayerAppearance, 'stats'> & {
  stats?: OraclePlayerGameStats
}

export type OracleMatchRosterSnapshot = Omit<MatchRosterSnapshot, 'players'> & {
  players: OracleRosterPlayerAppearance[]
}

export type OracleMatchRecord = Omit<MatchRecord, 'teamARoster' | 'teamBRoster'> & {
  teamARoster?: OracleMatchRosterSnapshot
  teamBRoster?: OracleMatchRosterSnapshot
  oracleDraft?: OracleDraftRecord
  oracleTelemetry?: {
    blue: OracleTeamTelemetry
    red: OracleTeamTelemetry
  }
}

const TRAJECTORY_MINUTES: readonly OracleTimestampMinute[] = [10, 15, 20, 25]

const exactOraclePlayerIdAliases: Record<string, string> = {
  // Oracle split the same MVK/MGN top-laner across 2025/2026 LCP rows.
  'oe:player:fa6ab005227d25bf19d02ca58f00cab': 'oe:player:75019a36fdf85666fbd9396ae4fc7ec',
  // Oracle split the same New Meta top-laner across adjacent 2026 LJL splits.
  'oe:player:ec32405553073660d757af1100d45b7': 'oe:player:0a86dddc699c7e6fe7f1e43153a5cbe',
}

export type OracleImportResult = {
  matches: OracleMatchRecord[]
  teams: Record<string, TeamProfile>
  source: {
    name: string
    url?: string
    fileName?: string
    retrievedAt?: string
    gameCount: number
    attribution: string
  }
}

export function importOraclesElixirCsv(
  csvText: string,
  options: {
    sourceUrl?: string
    sourceFileName?: string
    retrievedAt?: string
  } = {},
): OracleImportResult {
  const byGame = groupBy(parseCsv(csvText), row => value(row, 'gameid'))

  const matches: OracleMatchRecord[] = []
  const teams: Record<string, TeamProfile> = {}

  for (const [gameId, rows] of byGame) {
    if (!gameId) continue
    const match = normalizeGame(gameId, rows, options)
    if (!match) continue
    matches.push(match)

    upsertTeam(teams, match.teamA, match.teamAHomeLeague ?? 'Unknown', match.teamARegion ?? 'International')
    upsertTeam(teams, match.teamB, match.teamBHomeLeague ?? 'Unknown', match.teamBRegion ?? 'International')
  }

  return {
    matches: matches.sort((a, b) => compareCodeUnits(a.date, b.date)),
    teams,
    source: {
      name: "Oracle's Elixir CSV",
      url: options.sourceUrl,
      fileName: options.sourceFileName,
      retrievedAt: options.retrievedAt,
      gameCount: matches.length,
      attribution: "Aggregated by Oracle's Elixir / Tim Sevenhuysen. Subject to Riot game-data policies.",
    },
  }
}

function normalizeGame(
  gameId: string,
  rows: CsvRecord[],
  options: { sourceUrl?: string; sourceFileName?: string },
): OracleMatchRecord | null {
  const first = rows[0]
  if (!first) return null

  const teamRows = rows.filter((row) => value(row, 'position').toLowerCase() === 'team')
  const sides = teamRows.length >= 2 ? teamRows : aggregateTeamRows(rows)
  const blue = sides.find((row) => value(row, 'side').toLowerCase() === 'blue') ?? sides[0]
  const red = sides.find((row) => value(row, 'side').toLowerCase() === 'red') ?? sides[1]
  if (!blue || !red) return null

  const blueTeam = canonicalTeamNameFor(value(blue, 'teamname'))
  const redTeam = canonicalTeamNameFor(value(red, 'teamname'))
  if (!blueTeam || !redTeam) return null

  const blueResult = numberValue(blue, 'result')
  const redResult = numberValue(red, 'result')
  const winner = blueResult === 1 ? blueTeam : redResult === 1 ? redTeam : ''
  if (!winner) return null

  const league = value(first, 'league') || 'Unknown'
  const year = numberValue(first, 'year') || yearFromDate(value(first, 'date'))
  const split = value(first, 'split')
  const event = [league, year || undefined, split].filter(Boolean).join(' ')
  const playoffs = numberValue(first, 'playoffs') === 1
  const patch = value(first, 'patch')
  const blueIdentity = teamIdentityFor(blueTeam)
  const redIdentity = teamIdentityFor(redTeam)
  const blueHomeLeague = resolveHomeLeagueForCompetition({
    competitionLeague: league,
    identityLeague: blueIdentity?.league,
  })
  const redHomeLeague = resolveHomeLeagueForCompetition({
    competitionLeague: league,
    identityLeague: redIdentity?.league,
  })
  const blueRegion = regionForCompetitionSide({
    competitionLeague: league,
    homeLeague: blueHomeLeague,
    identityRegion: blueIdentity?.region,
  })
  const redRegion = regionForCompetitionSide({
    competitionLeague: league,
    homeLeague: redHomeLeague,
    identityRegion: redIdentity?.region,
  })
  const rawDate = value(first, 'date')
  const date = providerDate(rawDate)
  const datetimeUtc = /[T ]\d{2}:\d{2}/.test(rawDate) ? providerDatetimeUtc(rawDate) : undefined
  const duration = gameLengthSeconds(value(first, 'gamelength'))
  const completedAt = new Date(datetimeUtc && duration !== undefined && Number.isFinite(duration) && duration > 0
    ? Date.parse(datetimeUtc) + duration * 1000 : NaN)
  const format = bestOfForGame(first, playoffs)
  const gameNumber = numberValue(first, 'game')
  const teamARoster = rosterForSide(rows, 'blue', date, winner === blueTeam)
  const teamBRoster = rosterForSide(rows, 'red', date, winner === redTeam)
  const bluePlayers = new Set(teamARoster?.players.map((player) => player.id))
  if (teamARoster && teamBRoster?.players.some((player) => bluePlayers.has(player.id))) {
    teamARoster.completeness = 'partial'
    teamBRoster.completeness = 'partial'
  }

  const oracleDraft = draftForGame(blue, red)
  const blueTelemetry = teamTelemetryFor(blue, duration)
  const redTelemetry = teamTelemetryFor(red, duration)
  const oracleTelemetry = blueTelemetry || redTelemetry
    ? { blue: blueTelemetry ?? {}, red: redTelemetry ?? {} }
    : undefined

  const record: OracleMatchRecord = {
    id: `oe-${gameId}`,
    sourceProvider: 'oracles-elixir',
    sourceGameId: gameId,
    gameNumber: Number.isInteger(gameNumber) && gameNumber >= 1 && gameNumber <= 5 ? gameNumber : undefined,
    sourceUrl: options.sourceUrl || value(first, 'url'),
    sourceFileName: options.sourceFileName,
    dataCompleteness: value(first, 'datacompleteness') || undefined,
    date,
    datetimeUtc,
    gameCompletedAtUtc: Number.isNaN(completedAt.getTime()) ? undefined : completedAt.toISOString(),
    season: year || new Date().getUTCFullYear(),
    event: event || league,
    phase: playoffs ? 'Playoffs' : 'Regular season',
    region: regionForLeague(league),
    league,
    teamAHomeLeague: blueHomeLeague,
    teamBHomeLeague: redHomeLeague,
    teamARegion: blueRegion,
    teamBRegion: redRegion,
    teamASide: 'blue',
    teamBSide: 'red',
    teamARoster,
    teamBRoster,
    teamAPicks: picksForSide(rows, 'blue'),
    teamBPicks: picksForSide(rows, 'red'),
    patch,
    bestOf: format.bestOf,
    bestOfBasis: format.basis,
    tier: inferEventTier({ league, event, playoffs }),
    teamA: blueTeam,
    teamB: redTeam,
    winner,
    teamAKills: numberValue(blue, 'kills') || numberValue(blue, 'teamkills') || 0,
    teamBKills: numberValue(red, 'kills') || numberValue(red, 'teamkills') || 0,
    teamAGold: numberValue(blue, 'totalgold') || numberValue(blue, 'earnedgold') || 0,
    teamBGold: numberValue(red, 'totalgold') || numberValue(red, 'earnedgold') || 0,
    teamATowers: optionalNumberValue(blue, 'towers'),
    teamBTowers: optionalNumberValue(red, 'towers'),
    teamADragons: optionalNumberValue(blue, 'dragons'),
    teamBDragons: optionalNumberValue(red, 'dragons'),
    teamABarons: optionalNumberValue(blue, 'barons'),
    teamBBarons: optionalNumberValue(red, 'barons'),
    gameLengthSeconds: duration,
  }
  if (oracleDraft) record.oracleDraft = oracleDraft
  if (oracleTelemetry) record.oracleTelemetry = oracleTelemetry
  return record
}

function rosterForSide(rows: CsvRecord[], side: string, observedAt: string, won: boolean): OracleMatchRosterSnapshot | undefined {
  const sideRows = rows.filter((row) => value(row, 'side').toLowerCase() === side.toLowerCase() && value(row, 'position').toLowerCase() !== 'team')
  const players: OracleRosterPlayerAppearance[] = []
  const seenRoles = new Set<Role>()

  for (const row of sideRows) {
    const role = roleForOraclePosition(value(row, 'position'))
    const name = value(row, 'playername')
    const id = canonicalOraclePlayerIdFor(row)
    if (!role || !id || seenRoles.has(role)) continue
    players.push({
      id,
      name: name || id,
      role,
      stats: playerStatsFor(row, side, won),
    })
    seenRoles.add(role)
  }

  if (players.length === 0) return undefined

  return {
    sourceProvider: 'oracles-elixir',
    teamId: value(sideRows[0] ?? {}, 'teamid') || undefined,
    observedAt,
    completeness: rosterCompleteness(players),
    players: players.sort((left, right) => roleOrder(left.role) - roleOrder(right.role)),
  }
}

function picksForSide(rows: CsvRecord[], side: string) {
  const championByRole = new Map<Role, string>()
  for (const row of rows) {
    if (value(row, 'side').toLowerCase() !== side) continue
    const role = roleForOraclePosition(value(row, 'position'))
    const champion = value(row, 'champion')
    if (role && champion && !championByRole.has(role)) championByRole.set(role, champion)
  }
  return championPicks(PICK_ROLES.map((role) => championByRole.get(role)))
}

function canonicalOraclePlayerIdFor(row: CsvRecord) {
  const sourceId = value(row, 'playerid')
  if (sourceId) return exactOraclePlayerIdAliases[sourceId] ?? sourceId
  return unresolvedPlayerIdFor(row)
}

function playerStatsFor(row: CsvRecord, side: string, won: boolean): OraclePlayerGameStats {
  const duration = gameLengthSeconds(value(row, 'gamelength'))
  const base: OraclePlayerGameStats = {
    side: side.toLowerCase() === 'blue' ? 'blue' as const : 'red' as const,
    champion: value(row, 'champion') || undefined,
    won,
    kills: countValue(row, 'kills'),
    deaths: countValue(row, 'deaths'),
    assists: countValue(row, 'assists'),
    totalGold: optionalNumberValue(row, 'totalgold'),
    earnedGold: optionalNumberValue(row, 'earnedgold'),
    damageShare: optionalNumberValue(row, 'damageshare'),
    earnedGoldShare: optionalNumberValue(row, 'earnedgoldshare'),
    visionScore: optionalNumberValue(row, 'visionscore'),
    vspm: optionalNumberValue(row, 'vspm'),
    gpr: optionalNumberValue(row, 'gpr'),
    killParticipation: killParticipationFor(row),
    goldDiffAt15: atMinuteValue(row, 'golddiffat15', 15, duration),
    xpDiffAt15: atMinuteValue(row, 'xpdiffat15', 15, duration),
    csDiffAt15: atMinuteValue(row, 'csdiffat15', 15, duration),
    damagePerMinute: nonnegativeValue(row, 'dpm'),
    csPerMinute: nonnegativeValue(row, 'cspm'),
    wardsPlacedPerMinute: nonnegativeValue(row, 'wpm'),
    wardsClearedPerMinute: nonnegativeValue(row, 'wcpm'),
  }
  const extra = compactDefined<Partial<OraclePlayerGameStats>>({
    participantId: countValue(row, 'participantid'),
    doubleKills: countValue(row, 'doublekills'),
    tripleKills: countValue(row, 'triplekills'),
    quadraKills: countValue(row, 'quadrakills'),
    pentaKills: countValue(row, 'pentakills'),
    firstBloodKill: flagValue(row, 'firstbloodkill'),
    firstBloodAssist: flagValue(row, 'firstbloodassist'),
    firstBloodVictim: flagValue(row, 'firstbloodvictim'),
    damageToChampions: nonnegativeValue(row, 'damagetochampions'),
    damageTakenPerMinute: nonnegativeValue(row, 'damagetakenperminute'),
    damageMitigatedPerMinute: nonnegativeValue(row, 'damagemitigatedperminute'),
    damageToTowers: nonnegativeValue(row, 'damagetotowers'),
    wardsPlaced: countValue(row, 'wardsplaced'),
    wardsKilled: countValue(row, 'wardskilled'),
    controlWardsBought: countValue(row, 'controlwardsbought'),
    earnedGpm: nonnegativeValue(row, 'earned gpm'),
    goldSpent: nonnegativeValue(row, 'goldspent'),
    gspd: optionalNumberValue(row, 'gspd'),
    totalCs: nonnegativeValue(row, 'total cs'),
    minionKills: nonnegativeValue(row, 'minionkills'),
    monsterKills: nonnegativeValue(row, 'monsterkills'),
    monsterKillsOwnJungle: nonnegativeValue(row, 'monsterkillsownjungle'),
    monsterKillsEnemyJungle: nonnegativeValue(row, 'monsterkillsenemyjungle'),
    goldDiffAt10: atMinuteValue(row, 'golddiffat10', 10, duration),
    xpDiffAt10: atMinuteValue(row, 'xpdiffat10', 10, duration),
    csDiffAt10: atMinuteValue(row, 'csdiffat10', 10, duration),
    goldDiffAt20: atMinuteValue(row, 'golddiffat20', 20, duration),
    xpDiffAt20: atMinuteValue(row, 'xpdiffat20', 20, duration),
    csDiffAt20: atMinuteValue(row, 'csdiffat20', 20, duration),
    goldDiffAt25: atMinuteValue(row, 'golddiffat25', 25, duration),
    xpDiffAt25: atMinuteValue(row, 'xpdiffat25', 25, duration),
    csDiffAt25: atMinuteValue(row, 'csdiffat25', 25, duration),
    trajectory: trajectoryFor(row, duration),
  })
  return extra ? { ...base, ...extra } : base
}

function draftSlotsFor(row: CsvRecord, prefix: 'ban' | 'pick'): OracleDraftSlots | undefined {
  const slots = ([1, 2, 3, 4, 5] as const).map((index) => {
    const champion = value(row, `${prefix}${index}`)
    return champion ? champion : null
  }) as OracleDraftSlots
  return slots.some((slot) => slot !== null) ? slots : undefined
}

function draftForGame(blue: CsvRecord, red: CsvRecord): OracleDraftRecord | undefined {
  const blueFirstPick = flagValue(blue, 'firstpick')
  const redFirstPick = flagValue(red, 'firstpick')
  const firstPickSide: Side | undefined = blueFirstPick === true
    ? 'blue'
    : redFirstPick === true
      ? 'red'
      : blueFirstPick === false
        ? 'red'
        : redFirstPick === false
          ? 'blue'
          : undefined
  return compactDefined<OracleDraftRecord>({
    firstPickSide,
    blueFirstPick,
    redFirstPick,
    blueBans: draftSlotsFor(blue, 'ban'),
    redBans: draftSlotsFor(red, 'ban'),
    bluePickOrder: draftSlotsFor(blue, 'pick'),
    redPickOrder: draftSlotsFor(red, 'pick'),
  })
}

function trajectoryFor(row: CsvRecord, duration?: number): OracleTrajectoryMap | undefined {
  const out: OracleTrajectoryMap = {}
  let populated = false
  for (const minute of TRAJECTORY_MINUTES) {
    if (duration !== undefined && duration < minute * 60) continue
    const snapshot = compactDefined<OracleTimestampSnapshot>({
      gold: optionalNumberValue(row, `goldat${minute}`),
      xp: optionalNumberValue(row, `xpat${minute}`),
      cs: optionalNumberValue(row, `csat${minute}`),
      oppGold: optionalNumberValue(row, `opp_goldat${minute}`),
      oppXp: optionalNumberValue(row, `opp_xpat${minute}`),
      oppCs: optionalNumberValue(row, `opp_csat${minute}`),
      goldDiff: optionalNumberValue(row, `golddiffat${minute}`),
      xpDiff: optionalNumberValue(row, `xpdiffat${minute}`),
      csDiff: optionalNumberValue(row, `csdiffat${minute}`),
      kills: countValue(row, `killsat${minute}`),
      assists: countValue(row, `assistsat${minute}`),
      deaths: countValue(row, `deathsat${minute}`),
      oppKills: countValue(row, `opp_killsat${minute}`),
      oppAssists: countValue(row, `opp_assistsat${minute}`),
      oppDeaths: countValue(row, `opp_deathsat${minute}`),
    })
    if (snapshot) {
      out[minute] = snapshot
      populated = true
    }
  }
  return populated ? out : undefined
}

function teamObjectivesFor(row: CsvRecord): OracleTeamObjectives | undefined {
  return compactDefined<OracleTeamObjectives>({
    firstBlood: flagValue(row, 'firstblood'),
    firstDragon: flagValue(row, 'firstdragon'),
    dragons: countValue(row, 'dragons'),
    oppDragons: countValue(row, 'opp_dragons'),
    elementalDrakes: countValue(row, 'elementaldrakes'),
    oppElementalDrakes: countValue(row, 'opp_elementaldrakes'),
    infernals: countValue(row, 'infernals'),
    mountains: countValue(row, 'mountains'),
    clouds: countValue(row, 'clouds'),
    oceans: countValue(row, 'oceans'),
    chemtechs: countValue(row, 'chemtechs'),
    hextechs: countValue(row, 'hextechs'),
    dragonsTypeUnknown: countValue(row, 'dragons (type unknown)'),
    elders: countValue(row, 'elders'),
    oppElders: countValue(row, 'opp_elders'),
    firstHerald: flagValue(row, 'firstherald'),
    heralds: countValue(row, 'heralds'),
    oppHeralds: countValue(row, 'opp_heralds'),
    voidGrubs: countValue(row, 'void_grubs'),
    oppVoidGrubs: countValue(row, 'opp_void_grubs'),
    firstBaron: flagValue(row, 'firstbaron'),
    barons: countValue(row, 'barons'),
    oppBarons: countValue(row, 'opp_barons'),
    atakhans: countValue(row, 'atakhans'),
    oppAtakhans: countValue(row, 'opp_atakhans'),
    firstTower: flagValue(row, 'firsttower'),
    towers: countValue(row, 'towers'),
    oppTowers: countValue(row, 'opp_towers'),
    firstMidTower: flagValue(row, 'firstmidtower'),
    firstToThreeTowers: flagValue(row, 'firsttothreetowers'),
    turretPlates: countValue(row, 'turretplates'),
    oppTurretPlates: countValue(row, 'opp_turretplates'),
    inhibitors: countValue(row, 'inhibitors'),
    oppInhibitors: countValue(row, 'opp_inhibitors'),
  })
}

function teamTelemetryFor(row: CsvRecord, duration?: number): OracleTeamTelemetry | undefined {
  const richObjectives = teamObjectivesFor(row)
  const hasExtendedObjective = richObjectives !== undefined && Object.keys(richObjectives).some(
    (key) => key !== 'towers' && key !== 'dragons' && key !== 'barons',
  )
  const trajectory = trajectoryFor(row, duration)
  return compactDefined<OracleTeamTelemetry>({
    teamId: value(row, 'teamid') || undefined,
    firstPick: flagValue(row, 'firstpick'),
    bans: draftSlotsFor(row, 'ban'),
    pickOrder: draftSlotsFor(row, 'pick'),
    objectives: hasExtendedObjective ? richObjectives : undefined,
    trajectory,
    deaths: countValue(row, 'deaths'),
    assists: countValue(row, 'assists'),
    teamKills: countValue(row, 'teamkills'),
    teamDeaths: countValue(row, 'teamdeaths'),
    doubleKills: countValue(row, 'doublekills'),
    tripleKills: countValue(row, 'triplekills'),
    quadraKills: countValue(row, 'quadrakills'),
    pentaKills: countValue(row, 'pentakills'),
    teamKpm: nonnegativeValue(row, 'team kpm'),
    ckpm: nonnegativeValue(row, 'ckpm'),
    damageToChampions: nonnegativeValue(row, 'damagetochampions'),
    damagePerMinute: nonnegativeValue(row, 'dpm'),
    damageTakenPerMinute: nonnegativeValue(row, 'damagetakenperminute'),
    damageMitigatedPerMinute: nonnegativeValue(row, 'damagemitigatedperminute'),
    damageToTowers: nonnegativeValue(row, 'damagetotowers'),
    wardsPlaced: countValue(row, 'wardsplaced'),
    wardsPlacedPerMinute: nonnegativeValue(row, 'wpm'),
    wardsKilled: countValue(row, 'wardskilled'),
    wardsClearedPerMinute: nonnegativeValue(row, 'wcpm'),
    controlWardsBought: countValue(row, 'controlwardsbought'),
    visionScore: nonnegativeValue(row, 'visionscore'),
    vspm: nonnegativeValue(row, 'vspm'),
    earnedGold: nonnegativeValue(row, 'earnedgold'),
    earnedGpm: nonnegativeValue(row, 'earned gpm'),
    goldSpent: nonnegativeValue(row, 'goldspent'),
    gspd: optionalNumberValue(row, 'gspd'),
    gpr: optionalNumberValue(row, 'gpr'),
    totalCs: nonnegativeValue(row, 'total cs'),
    minionKills: nonnegativeValue(row, 'minionkills'),
    monsterKills: nonnegativeValue(row, 'monsterkills'),
    monsterKillsOwnJungle: nonnegativeValue(row, 'monsterkillsownjungle'),
    monsterKillsEnemyJungle: nonnegativeValue(row, 'monsterkillsenemyjungle'),
    csPerMinute: nonnegativeValue(row, 'cspm'),
  })
}

function compactDefined<T extends Record<string, unknown>>(obj: T): T | undefined {
  const entries = Object.entries(obj).filter(([, item]) => item !== undefined)
  return entries.length > 0 ? Object.fromEntries(entries) as T : undefined
}

function flagValue(row: CsvRecord, key: string): boolean | undefined {
  const raw = value(row, key)
  if (raw === '') return undefined
  if (raw === '1' || raw.toLowerCase() === 'true') return true
  if (raw === '0' || raw.toLowerCase() === 'false') return false
  return undefined
}

function atMinuteValue(row: CsvRecord, key: string, minute: OracleTimestampMinute, duration?: number) {
  if (duration !== undefined && duration < minute * 60) return undefined
  return optionalNumberValue(row, key)
}

function countValue(row: CsvRecord, key: string) {
  const number = nonnegativeValue(row, key)
  return number !== undefined && Number.isSafeInteger(number) ? number : undefined
}

function killParticipationFor(row: CsvRecord) {
  const kills = countValue(row, 'kills')
  const assists = countValue(row, 'assists')
  const teamKills = countValue(row, 'teamkills')
  if (kills === undefined || assists === undefined || teamKills === undefined || teamKills === 0) return undefined
  const participation = (kills + assists) / teamKills
  return participation <= 1 ? participation : undefined
}

function nonnegativeValue(row: CsvRecord, key: string) {
  const number = optionalNumberValue(row, key)
  return number !== undefined && number >= 0 ? number : undefined
}

function unresolvedPlayerIdFor(row: CsvRecord) {
  const name = value(row, 'playername')
  if (!name) return ''
  const team = value(row, 'teamid') || canonicalTeamNameFor(value(row, 'teamname')) || value(row, 'teamname') || 'unknown-team'
  return `oe:player:unresolved:${stableHash(`${normalizeIdentityPart(name)}\u0000${normalizeIdentityPart(team)}`)}`
}

function normalizeIdentityPart(valueToNormalize: string) {
  return valueToNormalize.trim().toLowerCase().replace(/\s+/g, ' ')
}

function stableHash(input: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function roleForOraclePosition(position: string): Role | undefined {
  switch (position.toLowerCase()) {
    case 'top':
      return 'Top'
    case 'jng':
    case 'jun':
    case 'jungle':
      return 'Jungle'
    case 'mid':
      return 'Mid'
    case 'bot':
    case 'adc':
      return 'Bot'
    case 'sup':
    case 'support':
      return 'Support'
    default:
      return undefined
  }
}

function rosterCompleteness(players: RosterPlayerAppearance[]): RosterCompleteness {
  const roles = new Set(players.map((player) => player.role))
  return players.length === 5 && new Set(players.map((player) => player.id)).size === 5
    && ['Top', 'Jungle', 'Mid', 'Bot', 'Support'].every((role) => roles.has(role as Role))
    ? 'complete-five-role'
    : 'partial'
}

function roleOrder(role: Role) {
  return PICK_ROLES.indexOf(role)
}

function upsertTeam(teams: Record<string, TeamProfile>, teamName: string, league: string, region: Region) {
  const identity = teamIdentityFor(teamName)
  const hasSourcedLeague = league !== 'Unknown'
  const candidate = {
    name: teamName,
    code: identity?.code ?? makeTeamCode(teamName),
    region,
    league,
  }

  const current = teams[teamName]
  if (!current) {
    teams[teamName] = candidate
    return
  }

  if ((current.league === 'Unknown' || teamIdentityFor(teamName)?.league === current.league) && hasSourcedLeague) {
    teams[teamName] = candidate
  }
}

function aggregateTeamRows(rows: CsvRecord[]) {
  const sides = new Map<string, CsvRecord[]>()
  for (const row of rows) {
    const side = value(row, 'side')
    const position = value(row, 'position').toLowerCase()
    if (!side || position === 'team') continue
    const players = sides.get(side)
    if (players) players.push(row)
    else sides.set(side, [row])
  }

  return Array.from(sides.entries()).map(([side, sideRows]) => {
    const first = sideRows[0] ?? {}
    return {
      ...first,
      side,
      position: 'team',
      kills: sum(sideRows, 'kills').toString(),
      earnedgold: sum(sideRows, 'earnedgold').toString(),
      totalgold: sum(sideRows, 'totalgold').toString(),
      towers: value(first, 'towers'),
      dragons: value(first, 'dragons'),
      barons: value(first, 'barons'),
      result: value(first, 'result'),
      teamname: value(first, 'teamname'),
    }
  })
}

function parseCsvLineSlow(input: string, start: number): { cells: string[]; next: number } {
  const cells: string[] = []
  let field = ''
  let inQuotes = false
  let index = start
  const len = input.length
  while (index < len) {
    const char = input[index]
    if (inQuotes) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      const nextQuote = input.indexOf('"', index)
      if (nextQuote === -1) {
        field += input.slice(index)
        break
      }
      field += input.slice(index, nextQuote)
      index = nextQuote
      continue
    }
    if (char === '"') {
      inQuotes = true
      index += 1
      continue
    }
    if (char === ',') {
      cells.push(field.trim())
      field = ''
      index += 1
      continue
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && input[index + 1] === '\n') index += 2
      else index += 1
      cells.push(field.trim())
      return { cells, next: index }
    }
    field += char
    index += 1
  }
  cells.push(field.trim())
  return { cells, next: len }
}

function parseCsv(input: string): CsvRecord[] {
  const len = input.length
  if (len === 0) return []
  const rows: string[][] = []
  let pos = 0
  while (pos < len) {
    let lineEnd = input.indexOf('\n', pos)
    if (lineEnd === -1) lineEnd = len
    const nextPos = lineEnd < len ? lineEnd + 1 : len
    const effectiveEnd = lineEnd > pos && input.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd
    const line = input.slice(pos, effectiveEnd)
    if (line.includes('"') || line.includes('\r')) {
      const slow = parseCsvLineSlow(input, pos)
      pos = slow.next
      if (slow.cells.some((cell) => cell.length > 0)) rows.push(slow.cells)
      continue
    }
    if (effectiveEnd > pos) {
      const cells = line.split(',')
      let hasNonEmpty = false
      for (let i = 0; i < cells.length; i += 1) {
        const trimmed = cells[i].trim()
        cells[i] = trimmed
        if (trimmed.length > 0) hasNonEmpty = true
      }
      if (hasNonEmpty) rows.push(cells)
    }
    pos = nextPos
  }

  const [headerCells = []] = rows
  const headers = new Map<string, number>()
  for (let i = 0; i < headerCells.length; i += 1) {
    headers.set(headerCells[i].toLowerCase(), i)
  }

  const out = new Array<CsvRecord>(Math.max(0, rows.length - 1))
  for (let i = 1; i < rows.length; i += 1) {
    out[i - 1] = { values: rows[i], headers }
  }
  return out
}

function value(row: CsvRecord, key: string) {
  const index = row.headers.get(key)
  return index === undefined ? '' : (row.values[index] ?? '')
}

function numberValue(row: CsvRecord, key: string) {
  const parsed = Number(value(row, key))
  return Number.isFinite(parsed) ? parsed : 0
}

function optionalNumberValue(row: CsvRecord, key: string) {
  const raw = value(row, key)
  if (raw === '') return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : undefined
}

function sum(rows: CsvRecord[], key: string) {
  return rows.reduce((total, row) => total + numberValue(row, key), 0)
}

function yearFromDate(date: string) {
  const parsed = Number(providerDate(date).slice(0, 4))
  return Number.isFinite(parsed) ? parsed : 0
}

function bestOfForGame(row: CsvRecord, playoffs: boolean) {
  const explicit = numberValue(row, 'bestof') || numberValue(row, 'best_of') || numberValue(row, 'matchgames')
  if ([1, 2, 3, 5].includes(explicit)) return { bestOf: explicit, basis: 'provider' as const }
  return { bestOf: playoffs ? 5 : 1, basis: 'fallback' as const }
}

function makeTeamCode(teamName: string) {
  return teamCodeFor(teamName)
}

function gameLengthSeconds(raw: string) {
  if (!raw) return undefined
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw))
  const [minutes, seconds] = raw.split(':').map(Number)
  if (Number.isFinite(minutes) && Number.isFinite(seconds)) return minutes * 60 + seconds
  return undefined
}
