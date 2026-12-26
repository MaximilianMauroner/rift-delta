import type { MatchRecord } from '../../types.ts'
import { eventTierRank, inferEventTier } from './competitionTaxonomy.ts'
import { canonicalTeamNameFor } from './teamIdentity.ts'
import { tournamentFamilyForEvent } from './internationalTournaments.ts'
import { sourceMatchSeriesId, sourceMatchSeriesKey, withSeriesStartDates } from './seriesResolver.ts'
export type LolEsportsReferenceTeam = {
  id?: string
  name: string
  code?: string
  image?: string
  side?: 'blue' | 'red'
  gameWins?: number
  outcome?: string
  record?: {
    wins?: number
    losses?: number
  }
}

export type LolEsportsReferenceGame = {
  id: string
  number?: number
  state?: string
  teams: Array<{
    id?: string
    side?: 'blue' | 'red'
  }>
}

export type LolEsportsReferenceEvent = {
  sourceProvider: 'lol-esports-api'
  matchId: string
  tournamentId?: string
  leagueId?: string
  leagueName?: string
  leagueSlug?: string
  startTime?: string
  date?: string
  state?: string
  type?: string
  blockName?: string
  strategy?: {
    type?: string
    count?: number
  }
  teams: LolEsportsReferenceTeam[]
  gameIds: string[]
  games: LolEsportsReferenceGame[]
}
import { compareCodeUnits } from '../../../../shared/codeUnitOrder.mjs'

type SeenMatch = { source: MatchRecord; retained: MatchRecord }

export function mergeCommunityMatchSources({
  oracleMatches,
  leaguepediaMatches,
  lolEsportsReferences = [],
}: {
  oracleMatches: MatchRecord[]
  leaguepediaMatches: MatchRecord[]
  lolEsportsReferences?: LolEsportsReferenceEvent[]
}) {
  const merged: MatchRecord[] = []
  const seen = new Map<string, SeenMatch>()
  const seenByRetained = new Map<MatchRecord, SeenMatch>()
  const oracleOutcomeMatches = new Map<string, MatchRecord[]>()
  const oracleStatOutcomeMatches = new Map<string, MatchRecord[]>()
  const seenOracleGames = new Map<string, MatchRecord>()

  for (const match of oracleMatches) {
    const retainedMatch = { ...match }
    const duplicateKeys = oracleGameDuplicateKeys(retainedMatch)
    if (duplicateKeys.some((key) => {
      const candidate = seenOracleGames.get(key)
      return candidate !== undefined && compatibleGameIdentities(candidate, retainedMatch)
    })) continue
    duplicateKeys.forEach((key) => seenOracleGames.set(key, retainedMatch))
    merged.push(retainedMatch)
    registerMatchKeys(seen, seenByRetained, retainedMatch, retainedMatch)
    appendMatch(oracleOutcomeMatches, matchOutcomeKey(retainedMatch), retainedMatch)
    appendMatch(oracleStatOutcomeMatches, matchStatOutcomeKey(retainedMatch), retainedMatch)
  }

  const singleGameStages = completedSingleGameGroupStages(leaguepediaMatches)
  const verifiedLeaguepediaLinks = uniqueLeaguepediaGameLinks(merged, leaguepediaMatches)
  const verifiedOracleByLeaguepediaGame = new Map([...verifiedLeaguepediaLinks].map(([oracle, leaguepedia]) => [leaguepedia.sourceGameId ?? leaguepedia.id, oracle]))
  for (const match of leaguepediaMatches) {
    const canConsumeOracle = (candidate: MatchRecord) => !verifiedLeaguepediaLinks.has(candidate)
      && compatibleGameIdentities(seenByRetained.get(candidate)?.source ?? candidate, match)
    const oracleStatDuplicate = consumeOracleDuplicate(oracleStatOutcomeMatches, matchStatOutcomeKey(match),
      verifiedOracleByLeaguepediaGame.get(match.sourceGameId ?? match.id), canConsumeOracle)
    if (oracleStatDuplicate) {
      enrichRetainedOracleMatch(oracleStatDuplicate, match, singleGameStages, verifiedLeaguepediaLinks.get(oracleStatDuplicate))
      registerMatchKeys(seen, seenByRetained, match, oracleStatDuplicate)
      continue
    }

    const seenDuplicate = matchKeys(match).map((key) => seen.get(key))
      .find((candidate): candidate is SeenMatch => {
        if (!candidate || !compatibleGameIdentities(candidate.source, match)) return false
        const reservedSource = verifiedLeaguepediaLinks.get(candidate.retained)
        return !reservedSource || !match.sourceGameId
          || (reservedSource.sourceGameId ?? reservedSource.id) === match.sourceGameId
      })
    if (seenDuplicate) {
      enrichRetainedOracleMatch(seenDuplicate.retained, match, singleGameStages, verifiedLeaguepediaLinks.get(seenDuplicate.retained))
      registerMatchKeys(seen, seenByRetained, match, seenDuplicate.retained)
      continue
    }

    if (isResultOnlyGapFill(match)) {
      const oracleOutcomeDuplicate = consumeOracleDuplicate(oracleOutcomeMatches, matchOutcomeKey(match), undefined, canConsumeOracle)
      if (oracleOutcomeDuplicate) {
        enrichRetainedOracleMatch(oracleOutcomeDuplicate, match, singleGameStages, verifiedLeaguepediaLinks.get(oracleOutcomeDuplicate))
        registerMatchKeys(seen, seenByRetained, match, oracleOutcomeDuplicate)
        continue
      }
    }

    merged.push(match)
    registerMatchKeys(seen, seenByRetained, match, match)
  }

  const reconciled = reconcileSharedSeriesGames(merged, verifiedLeaguepediaLinks)
  enrichWithLolEsportsReferences(reconciled, lolEsportsReferences)
  return withSeriesStartDates(reconciled).sort((a, b) => compareCodeUnits(a.date, b.date))
}

function registerMatchKeys(seen: Map<string, SeenMatch>, seenByRetained: Map<MatchRecord, SeenMatch>, match: MatchRecord, retained: MatchRecord) {
  const entry = seenByRetained.get(retained) ?? { source: match, retained }
  // Share an established game ID across every alias, including older Oracle keys.
  if (!entry.source.sourceGameId || match.sourceGameId) entry.source = match
  seenByRetained.set(retained, entry)
  for (const key of matchKeys(match)) seen.set(key, entry)
}

function reconcileSharedSeriesGames(matches: MatchRecord[], verifiedLinks: Map<MatchRecord, MatchRecord>) {
  const sharedSeries = new Set([...verifiedLinks.values()].map((match) => sharedSeriesIdentity(match)?.seriesKey))
  const groups = new Map<string, MatchRecord[]>()
  const ungrouped: MatchRecord[] = []

  for (const match of matches) {
    const identity = sharedSeriesIdentity(match)
    if (!identity) {
      ungrouped.push(match)
      continue
    }
    const key = sharedSeries.has(identity.seriesKey) ? identity.seriesKey : identity.key
    groups.set(key, [...(groups.get(key) ?? []), match])
  }

  const reconciled = [...ungrouped]
  for (const group of groups.values()) {
    if (new Set(group.map((match) => match.sourceProvider)).size < 2) {
      reconciled.push(...group)
      continue
    }

    const strongestBestOf = Math.max(...group.map((match) => match.bestOf))
    const seriesReference = group.find((match) => match.sourceProvider === 'oracles-elixir') ?? group[0]
    const phase = group.map((match) => match.phase).sort((left, right) => phaseSpecificity(right) - phaseSpecificity(left))[0] ?? seriesReference.phase
    const byGame = new Map<number, MatchRecord>()
    for (const match of group) {
      const gameNumber = sharedSeriesIdentity(match)?.gameNumber
      if (!gameNumber) {
        reconciled.push(match)
        continue
      }
      const current = byGame.get(gameNumber)
      if (!current || richerMatch(match, current)) byGame.set(gameNumber, match)
    }

    for (const match of byGame.values()) {
      const identity = sharedSeriesIdentity(match)
      if (!identity) continue
      reconciled.push({
        ...match,
        sourceMatchId: identity.gameId,
        gameNumber: identity.gameNumber,
        event: seriesReference.event,
        phase,
        region: seriesReference.region,
        league: seriesReference.league,
        tier: seriesReference.tier,
        bestOf: strongestBestOf,
        bestOfBasis: strongestBestOf > match.bestOf ? 'provider' : match.bestOfBasis,
      })
    }
  }
  return reconciled
}

function sharedSeriesIdentity(match: MatchRecord) {
  if (match.sourceMatchId && sourceMatchSeriesId(match.sourceMatchId) === match.sourceMatchId) return undefined
  for (const value of [match.sourceMatchId, match.sourceGameId]) {
    if (!value) continue
    const parsed = value.match(/^(.*?)[_-](?:game[_-]?)?([1-5])$/i)
    if (!parsed?.[1] || !parsed[2]) continue
    const teams = [canonicalTeamNameFor(match.teamA), canonicalTeamNameFor(match.teamB)].sort(compareCodeUnits)
    const seriesKey = JSON.stringify([parsed[1], ...teams])
    return {
      key: `${match.date}::${seriesKey}`,
      seriesKey,
      gameId: value,
      gameNumber: Number(parsed[2]),
    }
  }
  return undefined
}

function richerMatch(candidate: MatchRecord, current: MatchRecord) {
  if (candidate.sourceProvider === current.sourceProvider) return false
  return candidate.sourceProvider === 'oracles-elixir'
}

function enrichWithLolEsportsReferences(matches: MatchRecord[], references: LolEsportsReferenceEvent[]) {
  if (references.length === 0 || matches.length === 0) return
  const bo1ReferencesByOutcome = uniqueReferenceMap(references.filter((reference) => strategyCount(reference) <= 1), referenceOutcomeKeys)
  const seriesReferencesByTeams = uniqueReferenceMap(references, referenceTeamKeys)
  const seriesStartDates = new Map<string, string>()
  for (const match of matches) {
    const seriesKey = sourceMatchSeriesKey(match) ?? sharedSeriesIdentity(match)?.seriesKey
    if (!seriesKey) continue
    const startDate = seriesStartDates.get(seriesKey)
    if (!startDate || match.date < startDate) seriesStartDates.set(seriesKey, match.date)
  }

  for (const match of matches) {
    const seriesKey = sourceMatchSeriesKey(match) ?? sharedSeriesIdentity(match)?.seriesKey
    const seriesDate = seriesKey ? seriesStartDates.get(seriesKey) : match.date
    const seriesReference = seriesReferencesByTeams.get(matchTeamDateKey(match, seriesDate))
    if (seriesReference && strategyCount(seriesReference) > 1) {
      enrichWithLolEsportsReference(match, seriesReference, { includeGameId: false })
      continue
    }

    const bo1Reference = bo1ReferencesByOutcome.get(matchOutcomeKey(match))
    if (bo1Reference) {
      enrichWithLolEsportsReference(match, bo1Reference, { includeGameId: bo1Reference.gameIds.length === 1 })
      continue
    }

    // A late series can run past UTC midnight, so its last games carry the next date.
    const spilledReference = seriesReferencesByTeams.get(matchTeamDateKey(match, previousUtcDate(seriesDate ?? match.date)))
    if (spilledReference && strategyCount(spilledReference) > 1 && startsLateInUtcDay(spilledReference)) {
      enrichWithLolEsportsReference(match, spilledReference, { includeGameId: false })
    }
  }
}

const LATE_SERIES_START_UTC_HOUR = 16

function previousUtcDate(date: string) {
  const time = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(time) ? new Date(time - 86_400_000).toISOString().slice(0, 10) : date
}

function startsLateInUtcDay(reference: LolEsportsReferenceEvent) {
  const start = reference.startTime ? new Date(reference.startTime) : undefined
  return Boolean(start && Number.isFinite(start.getTime()) && start.getUTCHours() >= LATE_SERIES_START_UTC_HOUR)
}

function enrichWithLolEsportsReference(
  match: MatchRecord,
  reference: LolEsportsReferenceEvent,
  options: { includeGameId: boolean },
) {
  match.officialEventId = reference.matchId
  match.officialMatchId = reference.matchId
  match.officialScheduleState = reference.state
  if (reference.blockName && phaseSpecificity(reference.blockName) > phaseSpecificity(match.phase)) {
    match.phase = reference.blockName
    match.tier = inferEventTier({ league: match.league, event: match.event, phase: match.phase })
  }
  match.datetimeUtc = reference.startTime ?? match.datetimeUtc
  const officialBestOf = reference.strategy?.count
  if (officialBestOf !== undefined && [1, 2, 3, 5].includes(officialBestOf)) {
    match.bestOf = officialBestOf
    match.bestOfBasis = 'official'
  }
  if (options.includeGameId) match.officialGameId = reference.gameIds[0]
}

function phaseSpecificity(phase: string) {
  const normalized = phase.toLowerCase()
  if (/\b(?:grand|upper|lower) finals?\b|\bsemi ?finals?\b|\bquarter ?finals?\b/.test(normalized)) return 4
  if (/\bfinals?\b|\bswiss\b|\bknockout\b|\bbracket\b|\bplay[ -]?ins?\b/.test(normalized)) return 3
  if (/\bgroup\b|\bmain stage\b|\b(?:round|stage)\s*(?:of\s*)?\d+\b/.test(normalized)) return 2
  return 1
}

function uniqueReferenceMap(
  references: LolEsportsReferenceEvent[],
  keysFor: (reference: LolEsportsReferenceEvent) => string[],
) {
  const referencesByKey = new Map<string, LolEsportsReferenceEvent | undefined>()
  for (const reference of references) {
    for (const key of keysFor(reference)) {
      if (!key) continue
      const existing = referencesByKey.get(key)
      if (!referencesByKey.has(key)) referencesByKey.set(key, reference)
      else if (existing?.matchId !== reference.matchId) referencesByKey.set(key, undefined)
    }
  }
  for (const [key, reference] of referencesByKey.entries()) {
    if (!reference) referencesByKey.delete(key)
  }
  return referencesByKey as Map<string, LolEsportsReferenceEvent>
}

function referenceOutcomeKeys(reference: LolEsportsReferenceEvent) {
  const winner = referenceWinner(reference)
  if (!winner) return []
  return referenceTeamKeys(reference).map((key) => `${key}::${normalizeTeamName(winner)}`)
}

function referenceTeamKeys(reference: LolEsportsReferenceEvent) {
  if (!reference.date || reference.teams.length < 2) return []
  const teams = reference.teams
    .map((team) => normalizeTeamName(team.name))
    .filter(Boolean)
    .sort()
    .join('::')
  return teams ? [`${reference.date}::${teams}`] : []
}

function matchTeamDateKey(match: MatchRecord, date = match.date) {
  const teams = [normalizeTeamName(match.teamA), normalizeTeamName(match.teamB)].sort().join('::')
  return `${date}::${teams}`
}

function referenceWinner(reference: LolEsportsReferenceEvent) {
  const explicitWinner = reference.teams.find((team) => team.outcome === 'win')?.name
  if (explicitWinner) return explicitWinner
  const [leader, runnerUp] = reference.teams
    .filter((team) => typeof team.gameWins === 'number')
    .sort((left, right) => (right.gameWins ?? 0) - (left.gameWins ?? 0))
  if (!leader || !runnerUp || leader.gameWins === runnerUp.gameWins) return undefined
  return leader.name
}

function strategyCount(reference: LolEsportsReferenceEvent) {
  return reference.strategy?.count ?? reference.gameIds.length
}

function consumeOracleDuplicate(matches: Map<string, MatchRecord[]>, key: string, preferred: MatchRecord | undefined,
  canConsume: (candidate: MatchRecord) => boolean) {
  const candidates = matches.get(key) ?? []
  if (preferred) {
    const index = candidates.indexOf(preferred)
    if (index >= 0) candidates.splice(index, 1)
    return preferred
  }
  const index = candidates.findIndex(canConsume)
  return index < 0 ? undefined : candidates.splice(index, 1)[0]
}

function compatibleGameIdentities(left: MatchRecord, right: MatchRecord) {
  return left.sourceProvider !== right.sourceProvider || !left.sourceGameId || !right.sourceGameId
    || left.sourceGameId === right.sourceGameId
}

// Providers can record different game-start moments, even when the exact scoreboard agrees.
const CLOCK_TOLERANCE_MS = 5 * 60_000
// Remakes and corrections move a start further. The same slot with the same kills and gold is still one game.
const EXACT_GAME_CLOCK_TOLERANCE_MS = 60 * 60_000

function uniqueLeaguepediaGameLinks(oracleMatches: MatchRecord[], leaguepediaMatches: MatchRecord[]) {
  const links = new Map<MatchRecord, MatchRecord>()
  for (const { keyFor, clockTolerance } of [
    { keyFor: matchStatOutcomeKey, clockTolerance: CLOCK_TOLERANCE_MS },
    { keyFor: declaredGameSlotKey, clockTolerance: CLOCK_TOLERANCE_MS },
    { keyFor: exactGameSlotKey, clockTolerance: EXACT_GAME_CLOCK_TOLERANCE_MS },
  ]) {
    const reservedIdentities = new Set([...links.values()].map((match) => match.sourceGameId ?? match.id))
    const oracleByKey = new Map<string, MatchRecord[]>()
    const leaguepediaByKey = new Map<string, MatchRecord[]>()
    for (const match of oracleMatches) {
      const key = keyFor(match)
      if (key && !links.has(match) && !isResultOnlyGapFill(match)) appendMatch(oracleByKey, key, match)
    }
    for (const match of leaguepediaMatches) {
      const key = keyFor(match)
      if (key && !reservedIdentities.has(match.sourceGameId ?? match.id)
        && (keyFor === declaredGameSlotKey || !isResultOnlyGapFill(match))) {
        appendMatch(leaguepediaByKey, key, match)
      }
    }
    const proposed = new Map<MatchRecord, MatchRecord>()
    for (const [key, oracleCandidates] of oracleByKey) for (const match of oracleCandidates) {
      const candidates = (leaguepediaByKey.get(key) ?? []).filter((candidate) => gameTimesCompatible(match, candidate, clockTolerance))
      const identities = new Set(candidates.map((candidate) => candidate.sourceGameId ?? candidate.id))
      if (identities.size !== 1) continue
      const duplicate = candidates[0]
      const identityRows = (leaguepediaByKey.get(key) ?? []).filter((candidate) =>
        (candidate.sourceGameId ?? candidate.id) === (duplicate.sourceGameId ?? duplicate.id))
      const reverseCandidates = oracleCandidates.filter((candidate) =>
        identityRows.some((row) => gameTimesCompatible(candidate, row, clockTolerance)))
      if (reverseCandidates.length === 1 && reverseCandidates[0] === match) proposed.set(match, duplicate)
    }
    const linksPerIdentity = new Map<string, number>()
    for (const duplicate of proposed.values()) {
      const identity = duplicate.sourceGameId ?? duplicate.id
      linksPerIdentity.set(identity, (linksPerIdentity.get(identity) ?? 0) + 1)
    }
    for (const [oracle, duplicate] of proposed) {
      if (linksPerIdentity.get(duplicate.sourceGameId ?? duplicate.id) === 1) links.set(oracle, duplicate)
    }
  }
  return links
}

function declaredGameSlotKey(match: MatchRecord) {
  const gameNumber = match.sourceProvider === 'oracles-elixir' ? match.gameNumber : sharedSeriesIdentity(match)?.gameNumber
  const league = normalizeText(match.league)
  if (!gameNumber || !Number.isInteger(gameNumber) || gameNumber < 1 || gameNumber > 5 || !league || league === 'unknown') return undefined
  return `${matchOutcomeKey(match)}::${league}::${match.season}::${gameNumber}`
}

function exactGameSlotKey(match: MatchRecord) {
  if (isResultOnlyGapFill(match)) return undefined
  // Without the date: the two start times can fall on either side of UTC midnight.
  const undated = { ...match, date: '' }
  const slot = declaredGameSlotKey(undated)
  return slot ? `${slot}::${matchStatOutcomeKey(undated)}` : undefined
}

function gameTimesCompatible(left: MatchRecord, right: MatchRecord, clockTolerance: number) {
  if ((isResultOnlyGapFill(left) || isResultOnlyGapFill(right))
    && (!left.datetimeUtc || !right.datetimeUtc || !Number.isFinite(left.gameLengthSeconds)
      || (left.gameLengthSeconds ?? 0) <= 0 || left.gameLengthSeconds !== right.gameLengthSeconds)) return false
  if (left.date !== right.date && (!left.datetimeUtc || !right.datetimeUtc)) return false
  if (left.datetimeUtc && right.datetimeUtc) {
    const difference = Math.abs(Date.parse(left.datetimeUtc) - Date.parse(right.datetimeUtc))
    if (!Number.isFinite(difference) || difference > clockTolerance) return false
  }
  return left.gameLengthSeconds === undefined || right.gameLengthSeconds === undefined || left.gameLengthSeconds === right.gameLengthSeconds
}

function enrichRetainedOracleMatch(retainedMatch: MatchRecord, duplicateMatch: MatchRecord,
  singleGameStages: ReadonlySet<string>, verifiedDuplicate?: MatchRecord) {
  if (retainedMatch.sourceProvider !== 'oracles-elixir' || duplicateMatch.sourceProvider !== 'leaguepedia-cargo') return
  mergeFormatProvenance(retainedMatch, duplicateMatch, singleGameStages)
  const verifiedLink = verifiedDuplicate !== undefined
    && (verifiedDuplicate.sourceGameId ?? verifiedDuplicate.id) === (duplicateMatch.sourceGameId ?? duplicateMatch.id)
  const identity = sharedSeriesIdentity(duplicateMatch)
  if (!retainedMatch.sourceMatchId && verifiedLink && identity) {
    retainedMatch.sourceMatchId = identity.gameId
    retainedMatch.gameNumber = identity.gameNumber
  }
  if (
    (isQualifierMetadata(duplicateMatch) && retainedMatch.tier !== 'qualifier')
    || isRegionalFinalMislabel(retainedMatch, duplicateMatch)
  ) {
    retainedMatch.event = duplicateMatch.event
    retainedMatch.league = duplicateMatch.league
    retainedMatch.region = duplicateMatch.region
    retainedMatch.phase = duplicateMatch.phase
    retainedMatch.tier = duplicateMatch.tier
    if (verifiedLink) retainedMatch.sourceMatchId = identity?.gameId ?? duplicateMatch.sourceGameId
    return
  }

  if (!hasStrongerCompetitionMetadata(retainedMatch, duplicateMatch)) return
  retainedMatch.phase = duplicateMatch.phase
  retainedMatch.tier = duplicateMatch.tier
  if (verifiedLink) retainedMatch.sourceMatchId = identity?.gameId ?? duplicateMatch.sourceGameId
}

function leaguepediaStage(match: MatchRecord) {
  const [, stage, game] = match.sourceGameId?.match(/^(.+_.+)_\d+_([1-5])$/) ?? []
  return stage && game ? { stage, game: Number(game) } : undefined
}

/** Group stages where every match has one game and the event has already moved on to a later stage. */
function completedSingleGameGroupStages(matches: MatchRecord[]) {
  const stages = new Map<string, { event: string; group: boolean; lastGame: number; start: number; end: number }>()
  for (const match of matches) {
    const parsed = leaguepediaStage(match)
    if (!parsed) continue
    // A game without a time still counts. It may have been played at any moment of its day.
    const time = Date.parse(match.datetimeUtc ?? '')
    const start = Number.isFinite(time) ? time : Date.parse(`${match.date}T00:00:00Z`)
    const end = Number.isFinite(time) ? time : start + 86_399_999
    const stage = stages.get(parsed.stage)
    if (!stage) {
      stages.set(parsed.stage, { event: match.event, group: match.phase === 'Group Stage', lastGame: parsed.game, start, end })
      continue
    }
    stage.lastGame = Math.max(stage.lastGame, parsed.game)
    // An unreadable date gives NaN here, and then no comparison below proves progress.
    stage.start = Math.min(stage.start, start)
    stage.end = Math.max(stage.end, end)
  }
  return new Set([...stages].filter(([, stage]) => stage.group && stage.lastGame === 1
    && [...stages.values()].some((later) => later.event === stage.event && later.start > stage.end))
    .map(([key]) => key))
}

function mergeFormatProvenance(retainedMatch: MatchRecord, duplicateMatch: MatchRecord, singleGameStages: ReadonlySet<string>) {
  const basisRank = { fallback: 0, provider: 1, official: 2 } as const
  const retainedRank = retainedMatch.bestOfBasis ? basisRank[retainedMatch.bestOfBasis] : 1
  const duplicateRank = duplicateMatch.bestOfBasis ? basisRank[duplicateMatch.bestOfBasis] : 1
  if (duplicateRank < retainedRank) return
  // Oracle's playoffs flag guesses a best-of-five. A finished group stage of single games is better evidence.
  const provenBo1 = retainedRank === 0 && duplicateMatch.bestOf === 1
    && singleGameStages.has(leaguepediaStage(duplicateMatch)?.stage ?? '')
  if (duplicateRank === retainedRank && !provenBo1 && duplicateMatch.bestOf <= retainedMatch.bestOf) return
  retainedMatch.bestOf = duplicateMatch.bestOf
  retainedMatch.bestOfBasis = duplicateMatch.bestOfBasis
}

function isRegionalFinalMislabel(retainedMatch: MatchRecord, duplicateMatch: MatchRecord) {
  return /\b(?:wlds|worlds|world championship)\b/i.test(retainedMatch.event)
    && /\bregional finals?\b/i.test(`${duplicateMatch.event} ${duplicateMatch.phase}`)
}

function isQualifierMetadata(match: MatchRecord) {
  return match.tier === 'qualifier' && /\bqualifier/i.test(`${match.event} ${match.phase}`)
}

function hasStrongerCompetitionMetadata(retainedMatch: MatchRecord, duplicateMatch: MatchRecord) {
  if (eventTierRank(duplicateMatch.tier) <= eventTierRank(retainedMatch.tier)) return false
  if (duplicateMatch.region === 'International' && retainedMatch.region !== 'International') return false
  return duplicateMatch.region === 'International' || retainedMatch.region === 'International'
}

function matchKeys(match: MatchRecord) {
  const teamStats = [
    teamStatKey(match.teamA, match.teamAKills, match.teamAGold),
    teamStatKey(match.teamB, match.teamBKills, match.teamBGold),
  ].sort().join('::')
  const teams = [normalizeTeamName(match.teamA), normalizeTeamName(match.teamB)].sort().join('::')
  const sourceProvider = match.sourceProvider ?? 'unknown'
  const keys = [
    match.sourceGameId ? `game:${match.sourceGameId}` : '',
    match.sourceMatchId ? `${sourceProvider}:match:${normalizeText(match.sourceMatchId)}` : '',
    `${match.date}::${canonicalEventKey(match)}::${normalizeTeamName(match.winner)}::${normalizeText(match.patch)}::${teamStats}::${match.gameLengthSeconds ?? 'unknown-length'}`,
  ].filter(Boolean)
  if (sourceProvider !== 'leaguepedia-cargo' || isResultOnlyGapFill(match)) {
    keys.push(`${match.date}::${teams}::${normalizeTeamName(match.winner)}::result-only-gapfill`)
  }
  return keys
}

function oracleGameDuplicateKeys(match: MatchRecord) {
  const teams = [normalizeTeamName(match.teamA), normalizeTeamName(match.teamB)].sort().join('::')
  const stats = [
    teamStatKey(match.teamA, match.teamAKills, match.teamAGold),
    teamStatKey(match.teamB, match.teamBKills, match.teamBGold),
  ].sort().join('::')
  return [
    match.sourceGameId ? `source-game:${match.sourceGameId}` : '',
    `fingerprint:${match.date}::${canonicalEventKey(match)}::${teams}::${normalizeTeamName(match.winner)}::${stats}::${match.gameLengthSeconds ?? 'unknown-length'}::${normalizeText(match.patch)}::${match.datetimeUtc ?? 'unknown-time'}`,
  ].filter(Boolean)
}

function canonicalEventKey(match: MatchRecord) {
  const family = tournamentFamilyForEvent(match.event)
  return family ? `${family}:${match.season}` : normalizeText(match.event)
}

function matchOutcomeKey(match: MatchRecord) {
  return `${matchTeamDateKey(match)}::${normalizeTeamName(match.winner)}`
}

function matchStatOutcomeKey(match: MatchRecord) {
  const teamStats = [
    teamStatKey(match.teamA, match.teamAKills, match.teamAGold),
    teamStatKey(match.teamB, match.teamBKills, match.teamBGold),
  ].sort().join('::')
  return `${matchOutcomeKey(match)}::${teamStats}`
}

function normalizeTeamName(value: string) {
  return canonicalTeamNameFor(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
}

function teamStatKey(team: string, kills: number, gold: number) {
  return `${normalizeTeamName(team)}:${kills}:${gold}`
}

function normalizeText(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function appendMatch(matches: Map<string, MatchRecord[]>, key: string, match: MatchRecord) {
  matches.set(key, [...(matches.get(key) ?? []), match])
}

export function isResultOnlyGapFill(match: MatchRecord) {
  return match.dataCompleteness === 'match-result-only' || (match.teamAKills === 0 && match.teamBKills === 0 && match.teamAGold === 0 && match.teamBGold === 0)
}
