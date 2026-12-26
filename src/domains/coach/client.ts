import { itemNames } from './items.ts'
import type { z } from 'zod'
import { ROLES, type Role } from '../champions/types.ts'
import { previewDraft } from './draftPreview.ts'
import { previewReview } from './reviewPreview.ts'
import {
  analogsSchema, draftBoardSchema, draftRecommendationSchema, matchRequestSchema, matchReviewSchema, pillars,
  type CounterfactualRequest, type DraftBoardState, type DraftRecommendationResponse,
  type MatchReviewRequest, type MatchReviewResponse,
} from './types.ts'

export interface CoachResult<T> {
  source: 'Local preview' | 'Untrained preview' | 'Live model'
  data: T
  unavailableCode?: string
  /** Snapshot that actually answered this request, including requests that crossed a release. */
  reviewGeneration?: string
}

/** A real review snapshot answered the lookup, but does not contain this game yet. */
export class ReviewNotFound extends Error {
  readonly reviewGeneration: string
  constructor(message: string, generation: string) {
    super(message)
    this.reviewGeneration = generation
  }
}

export interface CoachCapabilities {
  /** Null when capabilities are unknown; requests then omit the patch and the server picks its newest one. */
  defaultPatch: string | null
  supportedPatches: string[]
  reviewEnabled: boolean
  /** Absent on flat releases, null while the incremental worker is stopped. */
  reviewGeneration?: string | null
  release: string | null
  mode: string | null
}

const DRAFT_ORDER = ['blue', 'red', 'red', 'blue', 'blue', 'red', 'red', 'blue', 'blue', 'red'] as const

const RUNE_NAMES: Record<number, string> = {
  8005: 'Press the Attack', 8009: 'Presence of Mind', 8010: 'Conqueror', 8014: 'Coup de Grace',
  8210: 'Transcendence', 8214: 'Summon Aery', 8226: 'Manaflow Band', 8233: 'Absolute Focus',
  8236: 'Gathering Storm', 8237: 'Scorch', 8242: 'Unflinching', 8299: 'Last Stand',
  8345: 'Biscuit Delivery', 8347: 'Cosmic Insight', 8437: 'Grasp of the Undying', 8439: 'Aftershock',
  8451: 'Overgrowth', 8453: 'Revitalize', 8463: 'Font of Life', 8473: 'Bone Plating',
  8446: 'Demolish', 9104: 'Legend: Alacrity', 9111: 'Triumph',
}
const SPELL_NAMES: Record<number, string> = {
  1: 'Cleanse', 3: 'Exhaust', 4: 'Flash', 6: 'Ghost', 7: 'Heal', 11: 'Smite',
  12: 'Teleport', 14: 'Ignite', 21: 'Barrier',
}

function setupLabel(value: string, names: Record<number, string>, category: string) {
  return /^\d+$/.test(value) ? names[Number(value)] ?? category + ' #' + value : shortText(value, category)
}

const ITEM_IDS_BY_NAME = new Map(Object.entries(itemNames).map(([id, label]) => [label.toLowerCase(), Number(id)]))

const ROLE_ALIASES: Record<string, Role> = {
  TOP: 'TOP', JUNGLE: 'JUNGLE', JG: 'JUNGLE', MIDDLE: 'MIDDLE', MID: 'MIDDLE',
  BOTTOM: 'BOTTOM', BOT: 'BOTTOM', ADC: 'BOTTOM', UTILITY: 'UTILITY', SUPPORT: 'UTILITY',
}

function clamp(value: unknown, min: number, max: number, fallback = min): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, num))
}

function shortText(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return (text || fallback).slice(0, 120)
}

function toCount(value: unknown): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0
  return Math.max(0, num)
}

function toConfidence(games: number): 'Low' | 'Medium' | 'High' {
  if (games >= 100) return 'High'
  if (games >= 20) return 'Medium'
  return 'Low'
}

function itemLabel(itemId: number): string {
  return itemNames[itemId] ?? `Item #${itemId}`
}

function resolveItemId(item: string): number | null {
  const trimmed = item.trim()
  const numeric = /^(?:Item\s*)?#?(\d+)$/i.exec(trimmed)
  if (numeric) return Number(numeric[1])
  return ITEM_IDS_BY_NAME.get(trimmed.toLowerCase()) ?? null
}

function resolveParticipantId(playerId: string): number {
  const match = /(\d+)$/.exec(playerId.trim())
  const parsed = match ? Number(match[1]) : NaN
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : 1
}

export function eligiblePool(board: DraftBoardState) {
  const members = new Set(board.pool.map(p => p.championId))
  if (!members.size) {
    for (const match of board.personalMatches ?? []) {
      if (!board.asOfMs || (match.gameCreation > 0 && (match.gameEndTimestamp ?? match.gameCreation) < board.asOfMs)) {
        members.add(match.championId)
      }
    }
  }
  return members
}

export function toServerDraftRequest(board: DraftBoardState, defaultPatch?: string | null) {
  const blueSlots = board.side === 'Blue' ? board.pickOrder : [1, 2, 3, 4, 5]
  const redSlots = board.side === 'Red' ? board.pickOrder : [1, 2, 3, 4, 5]
  let bIdx = 0
  let rIdx = 0
  const pickOrder = DRAFT_ORDER.map(side => ({
    side,
    slot: side === 'blue' ? blueSlots[bIdx++]! : redSlots[rIdx++]!,
  }))
  const mapTeam = (rows: DraftBoardState['Blue']) => rows.map(row => ({
    championId: row.championId,
    hover: row.hover,
    roleOverride: row.roleOverride ?? null,
    riotId: row.riotId ?? null,
  }))
  const patch = board.patch ?? defaultPatch ?? undefined
  return {
    version: 1,
    ...(patch ? { patch } : {}),
    ...(board.rank !== undefined ? { rank: board.rank } : {}),
    ...(board.asOfMs ? { asOfMs: board.asOfMs } : {}),
    ...(board.personalMatches ? { personalMatches: board.personalMatches } : {}),
    userRole: board.role,
    userSide: board.side.toLowerCase(),
    userPickSlot: board.pickSlot,
    pickOrder,
    bans: board.bans,
    blue: mapTeam(board.Blue),
    red: mapTeam(board.Red),
    pool: board.pool.map(entry => ({
      championId: entry.championId,
      role: board.role,
      games: entry.games,
      wins: entry.wins,
      ...(entry.recentGames !== undefined ? { recentGames: entry.recentGames, recentWins: entry.recentWins } : {}),
      ...(entry.daysSincePlayed !== undefined ? { daysSincePlayed: entry.daysSincePlayed } : {}),
    })),
  }
}

export function toServerReviewRequest(input: MatchReviewRequest) {
  const payload: Record<string, unknown> = { matchId: input.lookup }
  if (input.change) {
    payload.whatIf = toServerWhatIf(input.change)
  }
  return payload
}

function toServerWhatIf(change: CounterfactualRequest) {
  const participantId = resolveParticipantId(change.playerId)
  if (change.kind === 'champion') {
    return { participantId, championId: change.championId, minute: change.second / 60 }
  }
  const itemId = resolveItemId(change.replacement)
  if (change.itemId === undefined && Object.values(itemNames).filter(name =>
    name.toLowerCase() === change.item.trim().toLowerCase()).length > 1) {
    throw new Error('This replay is missing the purchase ID for an item with multiple versions. Reload the match to try again.')
  }
  const fromId = change.itemId ?? resolveItemId(change.item)
  if (!itemId) {
    throw new Error(`Unknown replacement item: ${change.replacement}`)
  }
  return {
    participantId,
    minute: change.second / 60,
    itemId,
    ...(fromId ? { from: fromId } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function modelScope(model: Record<string, unknown>, patch: unknown, fallback: string) {
  const version = shortText(model.version, fallback)
  if (model.checkpoint === false) return version + ' · No fitted checkpoint'
  const requested = shortText(patch, 'latest patch')
  const training = shortText(model.trainingPatch, '')
  if (!training) return version + ' · requested ' + requested
  return version + ' · trained on ' + training + (training === requested ? '' : ' · requested ' + requested)
}

function mapServerDraftResponse(raw: unknown, board: DraftBoardState): unknown {
  if (draftRecommendationSchema.safeParse(raw).success) return raw
  if (!isRecord(raw) || !Array.isArray(raw.ranking)) return raw

  const own = board[board.side][board.pickSlot - 1]!
  const locked = own.championId !== null && !own.hover
  const unavailable = new Set<number>([
    ...board.bans.filter((id): id is number => id !== null),
    ...board.Blue.concat(board.Red)
      .filter(row => (row !== own || !row.hover) && row.championId !== null)
      .map(row => row.championId!),
  ])

  const seen = new Set<number>()
  const ranking: DraftRecommendationResponse['ranking'] = []
  for (const entry of raw.ranking) {
    if (!isRecord(entry)) continue
    const championId = typeof entry.championId === 'number' ? entry.championId
      : typeof entry.champion === 'number' ? entry.champion : NaN
    if (!Number.isInteger(championId) || championId <= 0 || seen.has(championId) || unavailable.has(championId)) continue
    seen.add(championId)
    const drivers = isRecord(entry.drivers) ? entry.drivers : {}
    const sampleObj = isRecord(entry.sample) ? entry.sample : {}
    const games = toCount(sampleObj.games ?? entry.games)
    const rawScore = typeof entry.score === 'number' ? entry.score : 50
    const score = rawScore >= 0 && rawScore <= 1 ? clamp(rawScore * 100, 0, 100, 50) : clamp(rawScore, 0, 100, 50)
    ranking.push({
      championId,
      loadoutAnalogs: analogsSchema.optional().parse(entry.loadoutAnalogs),
      score: Math.round(score * 100) / 100,
      synergy: Math.round(clamp(drivers.synergy, -100, 100, 0) * 100) / 100,
      counter: Math.round(clamp(drivers.counter, -100, 100, 0) * 100) / 100,
      damageMix: Math.round(clamp(drivers.damageMix, -100, 100, 0) * 100) / 100,
      blindCvarPp: Math.round(clamp(entry.blindCvar, -100, 100, 0) * 100) / 100,
      reason: shortText(entry.reason, 'Live draft recommendation.'),
      confidence: toConfidence(games),
      games,
    })
  }

  const mapBan = (value: unknown): DraftRecommendationResponse['bestOverallBan'] => {
    if (!isRecord(value)) return null
    const championId = typeof value.championId === 'number' ? value.championId
      : typeof value.champion === 'number' ? value.champion : NaN
    if (!Number.isInteger(championId) || championId <= 0) return null
    const sampleObj = isRecord(value.sample) ? value.sample : {}
    const games = toCount(sampleObj.games ?? value.games)
    const reasons = Array.isArray(value.reasons) ? value.reasons : []
    const threatText = typeof value.threat === 'string' && value.threat.trim()
      ? value.threat
      : typeof reasons[0] === 'string' && reasons[0].trim()
        ? reasons[0]
        : `High-priority ban (${clamp(value.threat, 0, 100, 0).toFixed(1)} pp threat)`
    return {
      championId,
      threat: shortText(threatText, 'High-priority ban threat.'),
      pickRate: clamp(value.pickRate ?? value.enemy_pick_prob, 0, 1, 0),
      confidence: toConfidence(games),
      games,
    }
  }

  const bestOverallPick = ranking[0]?.championId ?? null
  const poolIds = eligiblePool(board)
  const rawPoolPickId = isRecord(raw.bestPoolPick) && typeof raw.bestPoolPick.championId === 'number'
    ? raw.bestPoolPick.championId : null
  const bestPoolPick = rawPoolPickId !== null && poolIds.has(rawPoolPickId) && seen.has(rawPoolPickId)
    ? rawPoolPickId
    : ranking.find(row => poolIds.has(row.championId))?.championId ?? null

  const history = isRecord(raw.history) ? raw.history : {}
  const sparseHistory = typeof history.sparse === 'boolean'
    ? history.sparse
    : board.pool.reduce((sum, entry) => sum + entry.games, 0) < 10

  const swapObj = isRecord(raw.pickOrderSwap) ? raw.pickOrderSwap : null
  const swapSlot = swapObj && typeof swapObj.teammateSlot === 'number' ? swapObj.teammateSlot : null
  const swapEv = swapObj && typeof swapObj.evDelta === 'number' ? swapObj.evDelta : 0
  const swap = !locked && swapSlot !== null && Number.isInteger(swapSlot) && swapSlot >= 1 && swapSlot <= 5
    ? { slot: swapSlot, deltaPp: clamp(swapEv, -100, 100, 0), recommended: swapEv > 0, isSimulatedOrder: swapObj?.isSimulatedOrder === true }
    : null

  let postLock: DraftRecommendationResponse['postLock'] = null
  if (own.championId !== null && !own.hover && isRecord(raw.postLock) && raw.postLock.championId === own.championId) {
    const runes = isRecord(raw.postLock.runes) ? raw.postLock.runes : null
    const build = isRecord(raw.postLock.build) ? raw.postLock.build : null
    const primaryList = runes && typeof runes.keystone === 'string' && Array.isArray(runes.primary)
      ? [runes.keystone, ...runes.primary.map(String)].slice(0, 4).map(item => setupLabel(item, RUNE_NAMES, 'Rune'))
      : null
    const secondaryList = runes && Array.isArray(runes.secondary)
      ? runes.secondary.map(String).slice(0, 2).map(item => setupLabel(item, RUNE_NAMES, 'Rune'))
      : null
    const shardList = runes && Array.isArray(runes.shards)
      ? runes.shards.map(String).slice(0, 3).map(item => shortText(item, 'Shard'))
      : null
    const spellsList = Array.isArray(raw.postLock.summonerSpells)
      ? raw.postLock.summonerSpells.map(String).slice(0, 2).map(item => setupLabel(item, SPELL_NAMES, 'Spell'))
      : null
    const buildList = build
      ? [
          ...(Array.isArray(build.starting) ? build.starting : []),
          ...(build.boots ? [build.boots] : []),
          ...(Array.isArray(build.core) ? build.core : []),
        ].map(item => setupLabel(String(item), itemNames, 'Item'))
      : []
    const previewChanges = isRecord(raw.postLockPreview) && Array.isArray(raw.postLockPreview.changedChoices)
      ? raw.postLockPreview.changedChoices : []
    const firstChange = isRecord(previewChanges[0]) ? previewChanges[0] : null
    if (primaryList?.length === 4 && secondaryList?.length === 2 && shardList?.length === 3
      && spellsList?.length === 2 && buildList.length >= 1) {
      postLock = {
        championId: own.championId,
        primary: primaryList,
        secondary: secondaryList,
        shards: shardList,
        spells: spellsList,
        build: buildList,
        reason: isRecord(raw.postLockPreview) && raw.postLockPreview.trained === true
          ? shortText(firstChange?.reason, 'Setup from the fitted build model.')
          : 'Template preview. No fitted build for this champion, patch and region.',
      }
    }
  }

  const model = isRecord(raw.model) ? raw.model : {}
  const scope = modelScope(model, model.patch, 'draft')
  return {
    scope,
    roleInference: raw.roleInference,
    personalization: raw.personalization,
    loadoutAnalogs: raw.loadoutAnalogs,
    bestOverallBan: mapBan(raw.bestOverallBan),
    bestLaneBan: mapBan(raw.bestLaneBan),
    bestPoolPick,
    bestOverallPick,
    sparseHistory,
    ranking,
    swap,
    postLock,
  }
}

function formatCrossMap(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return shortText(value, 'No cross-map trade recorded.')
  if (!isRecord(value)) return 'No cross-map trade recorded.'
  const blue = Array.isArray(value.blueGained) ? value.blueGained.map(String).filter(Boolean) : []
  const red = Array.isArray(value.redGained) ? value.redGained.map(String).filter(Boolean) : []
  const parts: string[] = []
  if (blue.length) parts.push(`Blue: ${blue.join(', ')}`)
  if (red.length) parts.push(`Red: ${red.join(', ')}`)
  return shortText(parts.join(' · '), 'No cross-map trade recorded.')
}

function normalizeCurve(rawPoints: unknown[]): MatchReviewResponse['timelineCurve'] {
  const bySecond = new Map<number, { second: number; blueProb: number; event?: string }>()
  for (const pt of rawPoints) {
    if (!isRecord(pt)) continue
    const minute = typeof pt.minute === 'number' ? pt.minute : NaN
    const prob = typeof pt.blueWinProb === 'number' ? pt.blueWinProb
      : typeof pt.winProbability === 'number' ? pt.winProbability : NaN
    if (!Number.isFinite(minute) || !Number.isFinite(prob)) continue
    const second = Math.max(0, Math.round(minute * 60))
    const event = typeof pt.event === 'string' && pt.event.trim() ? shortText(pt.event, 'Event') : undefined
    bySecond.set(second, { second, blueProb: clamp(prob, 0, 1, 0.5), ...(event ? { event } : {}) })
  }
  const sorted = [...bySecond.values()].sort((a, b) => a.second - b.second)
  if (sorted.length > 0 && sorted[0]!.second !== 0) {
    sorted.unshift({ second: 0, blueProb: sorted[0]!.blueProb })
  }
  return sorted
}

// Some retained kills list the victim as an assist too. C5 splits the swing
// over all entries and returns two identical Death shares for that victim.
// Present their sum once, preserving the model's total and the original ID.
function combineDeathShares(raw: Record<string, unknown>): unknown {
  const parsed = matchReviewSchema.shape.players.safeParse(raw.players)
  if (!parsed.success) return raw
  for (const player of parsed.data) {
    const seen = new Map<string, number>()
    const events: typeof player.impact.events = []
    for (const entry of player.impact.events) {
      const { eventId, deltaPp, evidence } = entry
      const index = seen.get(eventId)
      if (index === undefined) {
        seen.set(eventId, events.length)
        events.push(entry)
      } else {
        const first = events[index]
        if (!first || evidence !== 'Death' || first.evidence !== evidence || first.deltaPp !== deltaPp
          || !/^\d+-(?:[1-9]|10)$/.test(eventId) || eventId.split('-')[1] !== player.playerId) return raw
        first.deltaPp += deltaPp
        seen.set(eventId, -1) // A third entry is never a victim/assist pair.
      }
    }
    player.impact.events = events
  }
  return { ...raw, players: parsed.data }
}

function mapServerReviewResponse(raw: unknown, body: MatchReviewRequest): unknown {
  if (isRecord(raw) && raw.scope === 'C5 · C2 replay' && isRecord(raw.ledger)) {
    return matchReviewSchema.safeParse(raw).success ? raw : combineDeathShares(raw)
  }
  if (!isRecord(raw) || !Array.isArray(raw.participants) || raw.participants.length !== 10) return raw
  const timelineObj = isRecord(raw.timelineCurve) ? raw.timelineCurve : null
  const rawPoints = timelineObj && Array.isArray(timelineObj.points)
    ? timelineObj.points
    : Array.isArray(raw.timeline) ? raw.timeline : null
  if (!rawPoints || rawPoints.length < 2) return raw

  const timelineCurve = normalizeCurve(rawPoints)
  if (timelineCurve.length < 2) return raw
  const end = timelineCurve[timelineCurve.length - 1]!.second
  const curveSeconds = new Set(timelineCurve.map(pt => pt.second))

  const missingSet = new Set<number>(
    Array.isArray(raw.missingHistory) ? raw.missingHistory.filter((n): n is number => typeof n === 'number') : [],
  )
  const ratingsByPid = new Map<number, Record<string, unknown>>()
  if (Array.isArray(raw.ratings)) {
    for (const r of raw.ratings) {
      if (isRecord(r) && typeof r.participantId === 'number') ratingsByPid.set(r.participantId, r)
    }
  }
  const summariesByPid = new Map<number, Record<string, unknown>>()
  if (Array.isArray(raw.players)) {
    for (const p of raw.players) {
      if (isRecord(p) && typeof p.participantId === 'number') summariesByPid.set(p.participantId, p)
    }
  }
  const purchasesByPid = new Map<number, MatchReviewResponse['players'][number]['purchases']>()
  if (Array.isArray(raw.purchases)) {
    for (const entry of raw.purchases) {
      if (!isRecord(entry) || typeof entry.participantId !== 'number' || typeof entry.itemId !== 'number') continue
      const minute = typeof entry.minute === 'number' ? entry.minute : 0
      const second = Math.max(0, Math.floor(minute * 60))
      if (second > end) continue
      const list = purchasesByPid.get(entry.participantId) ?? []
      list.push({ second, itemId: entry.itemId, item: itemLabel(entry.itemId) })
      purchasesByPid.set(entry.participantId, list)
    }
  }

  const usedRoles = { Blue: new Set<Role>(), Red: new Set<Role>() }
  const players: MatchReviewResponse['players'] = []
  for (const participant of raw.participants) {
    if (!isRecord(participant) || typeof participant.participantId !== 'number' || typeof participant.championId !== 'number') {
      return raw
    }
    const pid = participant.participantId
    const side: 'Blue' | 'Red' = String(participant.side).toLowerCase() === 'red' ? 'Red' : 'Blue'
    const rawRole = ROLE_ALIASES[String(participant.role ?? '').toUpperCase()]
    const role: Role = rawRole && !usedRoles[side].has(rawRole)
      ? rawRole
      : ROLES.find(r => !usedRoles[side].has(r)) ?? ROLES[(pid - 1) % 5]!
    usedRoles[side].add(role)

    const rating = ratingsByPid.get(pid)
    const summary = summariesByPid.get(pid)
    const perfObj = rating && isRecord(rating.performance) ? rating.performance : null
    const rawPillars = perfObj && isRecord(perfObj.pillars) ? perfObj.pillars : {}
    const pillarRecord = {} as MatchReviewResponse['players'][number]['performance']['pillars']
    for (const pillar of pillars) {
      const lowerKey = pillar.toLowerCase()
      const pEntry = isRecord(rawPillars[lowerKey]) ? rawPillars[lowerKey] : {}
      pillarRecord[pillar] = {
        score: clamp(pEntry.score, 0, 100, 50),
        evidence: shortText(pEntry.evidence, 'Role-conditioned peer baseline.'),
      }
    }
    const impactObj = rating && isRecord(rating.impact) ? rating.impact : null
    const peers = isRecord(perfObj?.baselineMeta) ? perfObj.baselineMeta : {}
    const contributions = Array.isArray(impactObj?.contributions)
      ? impactObj.contributions.filter(isRecord).filter(event => event.component !== 'economy' && !event.shared)
      : []
    const highlights = perfObj && Array.isArray(perfObj.highlights) ? perfObj.highlights : []
    const fallbackRate = typeof summary?.usedFallback === 'boolean'
      ? Number(summary.usedFallback)
      : clamp(raw.fallbackRate, 0, 1, 0)

    players.push({
      playerId: typeof participant.riotId === 'string' && participant.riotId.trim()
        ? shortText(participant.riotId, `P${pid}`)
        : `P${pid}`,
      championId: participant.championId,
      side,
      role,
      missingHistory: missingSet.has(pid),
      performance: {
        score: clamp(perfObj?.score ?? summary?.performance, 0, 100, 50),
        fallbackRate,
        peerGames: toCount(peers.champion_role_support) || toCount(peers.role_support),
        pillars: pillarRecord,
      },
      impact: {
        score: clamp(impactObj?.score ?? summary?.impact, 0, 100, 50),
        economyPp: clamp(impactObj?.economicPp, -100, 100, 0),
        events: contributions.length ? contributions.map(event => ({
          eventId: `p${pid}-${String(event.eventId)}-${String(event.component)}`,
          deltaPp: clamp(event.deltaPp, -100, 100, 0),
          evidence: shortText(event.component, 'Recorded event'),
        })) : [{
          eventId: `p${pid}-impact`,
          deltaPp: clamp(impactObj?.eventPp, -100, 100, 0),
          evidence: shortText(highlights[0], 'Role-adjusted event impact.'),
        }],
      },
      purchases: purchasesByPid.get(pid) ?? [],
    })
  }

  const rawShared = Array.isArray(raw.sharedImpact) ? raw.sharedImpact : []
  const sharedTeamImpact: MatchReviewResponse['sharedTeamImpact'] = rawShared
    .filter(isRecord)
    .map((entry, idx) => {
      const side: 'Blue' | 'Red' = String(entry.side).toLowerCase() === 'red' ? 'Red' : 'Blue'
      return {
        side,
        eventId: `shared-${side.toLowerCase()}-${idx}`,
        deltaPp: clamp(entry.totalPp, -100, 100, 0),
        evidence: 'Shared team objective and combat impact.',
      }
    })

  const rawMoments = Array.isArray(raw.decisiveMoments) ? raw.decisiveMoments : []
  const usedSeconds = new Set<number>()
  const moments: MatchReviewResponse['decisiveMoments'] = []
  for (const m of rawMoments) {
    if (!isRecord(m)) continue
    const minute = typeof m.minute === 'number' ? m.minute : NaN
    const second = Math.max(0, Math.round(minute * 60))
    if (!Number.isFinite(minute) || !curveSeconds.has(second) || usedSeconds.has(second)) continue
    usedSeconds.add(second)
    moments.push({
      second,
      title: shortText(m.title, 'Gold and objective swing'),
      deltaPp: clamp(m.deltaBlue ?? m.swingPp, -100, 100, 0),
      deathCostPp: clamp(m.deathCostPp, 0, 100, 0),
      crossMap: formatCrossMap(m.crossMap),
    })
  }
  moments.sort((a, b) => Math.abs(b.deltaPp) - Math.abs(a.deltaPp))
  for (const pt of timelineCurve) {
    if (moments.length >= 3) break
    if (usedSeconds.has(pt.second)) continue
    usedSeconds.add(pt.second)
    moments.push({
      second: pt.second,
      title: 'Timeline checkpoint',
      deltaPp: 0,
      deathCostPp: 0,
      crossMap: 'No cross-map trade recorded.',
    })
  }
  const decisiveMoments = moments.slice(0, 3)

  const champProbObj = isRecord(raw.championOnlyProb) ? raw.championOnlyProb : null
  const pregameProbObj = isRecord(raw.pregameWithHistoryProb) ? raw.pregameWithHistoryProb : null
  const championOnlyProb = clamp(champProbObj?.blueWinProb, 0, 1, timelineCurve[0]!.blueProb)
  const pregameWithHistoryProb = players.every(p => p.missingHistory)
    ? null
    : clamp(pregameProbObj?.blueWinProb, 0, 1, timelineCurve[0]!.blueProb)

  const convObj = isRecord(raw.conversion) ? raw.conversion : {}
  const goldLead = isRecord(convObj.goldLead) ? convObj.goldLead : {}
  const duoKill = isRecord(convObj.duoKill) ? convObj.duoKill : {}
  const leads = toCount(convObj.leads ?? goldLead.opportunities)
  const objectives = Math.min(leads, toCount(convObj.objectives ?? goldLead.converted))
  const duoKills = toCount(convObj.duoKills ?? duoKill.duoKills)
  const gain = convObj.followUpGold ?? duoKill.followUpGold
  const followUpGold = duoKills === 0
    ? null
    : (typeof gain === 'number' && Number.isFinite(gain) ? gain : null)

  const matchMeta = isRecord(raw.match) ? raw.match : {}
  const modelMeta = isRecord(raw.model) ? raw.model : {}
  const matchId = shortText(matchMeta.matchId, body.lookup)
  const scope = modelScope(modelMeta, matchMeta.patch, 'world_model')

  let simulation: MatchReviewResponse['simulation']
  const reqChange = body.change
  if (reqChange && isRecord(raw.simulation) && Array.isArray(raw.simulation.timeline)) {
    let resolvedChange = reqChange
    if (reqChange.kind === 'item') {
      const targetPlayer = players.find(p => p.playerId === reqChange.playerId)
      const matchedPurchase = targetPlayer?.purchases
        .filter(p => p.item === reqChange.item && (reqChange.itemId === undefined || p.itemId === reqChange.itemId)
          && Math.abs(p.second - reqChange.second) <= 3)
        .sort((a, b) => Math.abs(a.second - reqChange.second) - Math.abs(b.second - reqChange.second))[0]
      if (matchedPurchase && matchedPurchase.second !== reqChange.second) {
        resolvedChange = { ...reqChange, second: matchedPurchase.second }
      }
    }
    const simBySecond = new Map<number, number>()
    for (const pt of raw.simulation.timeline) {
      if (!isRecord(pt) || typeof pt.minute !== 'number') continue
      const prob = typeof pt.winProbability === 'number' ? pt.winProbability
        : typeof pt.blueWinProb === 'number' ? pt.blueWinProb : NaN
      if (Number.isFinite(prob)) simBySecond.set(Math.max(0, Math.round(pt.minute * 60)), clamp(prob, 0, 1, 0.5))
    }
    const simCurve = timelineCurve.map(pt => ({
      second: pt.second,
      blueProb: pt.second < resolvedChange.second ? pt.blueProb : (simBySecond.get(pt.second) ?? pt.blueProb),
    }))
    simulation = {
      label: 'Simulation',
      change: resolvedChange,
      timelineCurve: simCurve,
    }
  }

  return {
    matchId,
    scope,
    championOnlyProb,
    pregameWithHistoryProb,
    timelineCurve,
    players,
    sharedTeamImpact,
    decisiveMoments,
    conversion: { leads, objectives, duoKills, followUpGold, bySide: convObj.bySide },
    ...(simulation ? { simulation } : {}),
  }
}

/**
 * `requestTimeoutMs` is how long a model request may take before the client
 * falls back to the local preview. Tests that run the real model server on a
 * busy machine pass a longer budget.
 */
export function coachClient(
  request: (url: string, init: RequestInit) => Promise<Response>,
  { requestTimeoutMs = 6000 }: { requestTimeoutMs?: number } = {},
) {
  let cachedCapabilities: CoachCapabilities | null = null
  let expiresAt = 0
  let pendingCapabilities: Promise<CoachCapabilities> | null = null

  function capabilities(signal?: AbortSignal): Promise<CoachCapabilities> {
    signal?.throwIfAborted()
    if (cachedCapabilities && Date.now() < expiresAt) return Promise.resolve(cachedCapabilities)
    // Concurrent callers share one lookup. Only a successful answer is cached, so a failed lookup is retried.
    pendingCapabilities ??= loadCapabilities().finally(() => { pendingCapabilities = null })
    const pending = pendingCapabilities
    if (!signal) return pending
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      void pending.then(resolve).finally(() => signal.removeEventListener('abort', onAbort))
    })
  }

  async function loadCapabilities(): Promise<CoachCapabilities> {
    const timeout = AbortSignal.timeout(2000)
    const fallback: CoachCapabilities = {
      defaultPatch: null,
      supportedPatches: [],
      reviewEnabled: false,
      release: null,
      mode: null,
    }
    try {
      const response = await request('/api/models/capabilities', { method: 'GET', signal: timeout, cache: 'no-store' })
      if (!response.ok) return fallback
      const raw = await response.json()
      if (!isRecord(raw) || typeof raw.defaultPatch !== 'string' || !/^\d+\.\d+$/.test(raw.defaultPatch)) {
        return fallback
      }
      const supportedPatches = Array.isArray(raw.supportedPatches)
        ? raw.supportedPatches.filter((entry): entry is string => typeof entry === 'string' && /^\d+\.\d+$/.test(entry))
        : [raw.defaultPatch]
      const parsed: CoachCapabilities = {
        defaultPatch: raw.defaultPatch,
        supportedPatches: supportedPatches.length > 0 ? supportedPatches : [raw.defaultPatch],
        reviewEnabled: raw.reviewEnabled === true,
        ...('reviewGeneration' in raw ? {
          reviewGeneration: typeof raw.reviewGeneration === 'string' && /^[a-f0-9]{64}$/.test(raw.reviewGeneration)
            ? raw.reviewGeneration : null,
        } : {}),
        release: typeof raw.release === 'string' ? raw.release : null,
        mode: typeof raw.mode === 'string' ? raw.mode : null,
      }
      // Dynamic snapshots can change without a model restart. Coalesce only
      // concurrent lookups for them, and bound the old static patch cache too.
      cachedCapabilities = parsed.reviewGeneration === undefined ? parsed : null
      expiresAt = Date.now() + 60_000
      return parsed
    } catch {
      return fallback
    }
  }

  async function post<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    preview: () => T,
    mapResponse: (raw: unknown) => unknown,
    signal?: AbortSignal,
  ): Promise<CoachResult<T>> {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(requestTimeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response: Response | undefined
    try {
      response = await request('/api/coach/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: combined,
      })
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof TypeError) && !timeout.aborted) throw error
    }
    signal?.throwIfAborted()
    const header = path === 'review/match' && response?.headers.get('x-rift-review-generation')
    const generation = header && /^[a-f0-9]{64}$/.test(header) ? header : undefined
    if (generation) cachedCapabilities = null
    if (!response || [404, 405, 502, 503, 504].includes(response.status)) {
      let unavailableCode: string | undefined
      if (response && response.status === 503) {
        try {
          const payload = await response.json()
          if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.code === 'string') {
            unavailableCode = payload.error.code
          }
        } catch {
          // Empty or non-JSON 503 body falls back cleanly.
        }
      }
      let data: T
      try {
        data = schema.parse(preview())
      } catch (error) {
        // Keep the normal sample fallback. For a real game that hasn't arrived,
        // a versioned miss can subscribe just like an existing review.
        if (generation && response?.status === 404 && error instanceof Error) {
          const payload: unknown = await response.json().catch(() => null)
          signal?.throwIfAborted()
          if (isRecord(payload) && payload.code === 'match_not_found') {
            throw new ReviewNotFound(error.message, generation)
          }
        }
        throw error
      }
      return {
        source: 'Local preview',
        data,
        ...(unavailableCode ? { unavailableCode } : {}),
      }
    }
    if (!response.ok) throw new Error(response.status === 401 ? 'Your Coach session has ended. Sign in again.'
      : response.status === 429 ? 'The coach is busy. Wait a moment, then retry.'
      : 'The coach could not answer. Retry in a moment.')
    const raw = await response.json()
    signal?.throwIfAborted()
    const result = schema.safeParse(mapResponse(raw))
    if (!result.success) throw new Error('Coach returned incomplete data. Please retry.')
    const untrained = isRecord(raw) && isRecord(raw.model) && raw.model.checkpoint === false
    return {
      source: untrained ? 'Untrained preview' : 'Live model',
      data: result.data,
      ...(generation ? { reviewGeneration: generation } : {}),
    }
  }
  return {
    capabilities,
    /** A notification only. No inference slot, no cold start, and no effect on requestTimeoutMs. */
    async waitForReviewUpdate(current: string, signal: AbortSignal) {
      if (!/^[a-f0-9]{64}$/.test(current)) throw new Error('Invalid review generation')
      signal.throwIfAborted()
      const response = await request('/api/coach/review/updates?after=' + current, {
        method: 'GET', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      })
      if (!response.ok) throw new Error('Review updates unavailable')
      const body: unknown = await response.json()
      signal.throwIfAborted()
      if (!isRecord(body)) return null
      const next = body.reviewGeneration
      if (next === null && body.refreshPending === true) return { generation: null }
      return typeof next === 'string' && next !== current && /^[a-f0-9]{64}$/.test(next) ? { generation: next } : null
    },
    async recommend(board: DraftBoardState, signal?: AbortSignal) {
      const body = draftBoardSchema.parse(board)
      // Resolve the served release's patch before the first request, so a patch rollover never pins an old one.
      const { defaultPatch } = body.patch ? { defaultPatch: null } : await capabilities(signal)
      const wireBody = toServerDraftRequest(body, defaultPatch)
      const result = await post(
        'draft/recommend',
        wireBody,
        draftRecommendationSchema,
        () => previewDraft(body),
        raw => mapServerDraftResponse(raw, body),
        signal,
      )
      const { bestPoolPick, postLock, ranking } = result.data
      const own = body[body.side][body.pickSlot - 1]
      const unavailable = new Set([...body.bans, ...body.Blue.concat(body.Red)
        .filter(row => row !== own || !row.hover).map(row => row.championId)])
      if (ranking.some(row => unavailable.has(row.championId))
        || (bestPoolPick !== null && !eligiblePool(body).has(bestPoolPick))
        || (postLock && (own.hover || postLock.championId !== own.championId))) {
        throw new Error('Coach returned advice for a different draft. Please retry.')
      }
      return result
    },
    async review(input: MatchReviewRequest, signal?: AbortSignal) {
      const body = matchRequestSchema.parse(input)
      const wireBody = toServerReviewRequest(body)
      const result = await post(
        'review/match',
        wireBody,
        matchReviewSchema,
        () => previewReview(body),
        raw => mapServerReviewResponse(raw, body),
        signal,
      )
      const actualChange = result.data.simulation?.change
      const requestedChange = body.change
      const matchesRequested = requestedChange === undefined
        ? actualChange === undefined
        : actualChange !== undefined
          && actualChange.kind === requestedChange.kind
          && actualChange.playerId === requestedChange.playerId
          && (requestedChange.kind === 'champion'
            ? actualChange.kind === 'champion'
              && actualChange.championId === requestedChange.championId
              && actualChange.second === requestedChange.second
            : actualChange.kind === 'item'
              && actualChange.item === requestedChange.item
              && (requestedChange.itemId === undefined || actualChange.itemId === requestedChange.itemId)
              && actualChange.replacement === requestedChange.replacement
              && Math.abs(actualChange.second - requestedChange.second) <= 3)
      if (!matchesRequested) {
        throw new Error('The simulation does not match the requested change.')
      }
      return result
    },
  }
}
