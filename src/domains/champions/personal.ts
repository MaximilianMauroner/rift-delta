import type { Role } from './types.ts'

/**
 * The personal lookup contract shared by the local lookup server and the /pool view.
 * A history holds one account's own ranked games. Other participants carry
 * only team, champion, role and result: no PUUIDs, Riot IDs or summoner names.
 */

export const PLATFORMS = ['BR1', 'EUN1', 'EUW1', 'JP1', 'KR', 'LA1', 'LA2', 'ME1', 'NA1', 'OC1', 'RU', 'SG2', 'TR1', 'TW2', 'VN2'] as const
export type Platform = typeof PLATFORMS[number]

const REGIONS: Record<Platform, string> = {
  BR1: 'BR', EUN1: 'EUNE', EUW1: 'EUW', JP1: 'JP', KR: 'KR', LA1: 'LAN', LA2: 'LAS', ME1: 'ME',
  NA1: 'NA', OC1: 'OCE', RU: 'RU', SG2: 'SG', TR1: 'TR', TW2: 'TW', VN2: 'VN',
}

export function regionName(platform: string): string {
  return isPlatform(platform) ? REGIONS[platform] : platform
}

export function regionLabel(label: string) {
  return label.replace(/\b[A-Z]{2,3}[12]\b/g, regionName)
}

type Regional = 'americas' | 'asia' | 'europe' | 'sea'

/** account-v1 serves americas, asia and europe; match-v5 also serves sea. */
const ROUTING: Record<Platform, { account: Exclude<Regional, 'sea'>; match: Regional }> = {
  BR1: { account: 'americas', match: 'americas' },
  EUN1: { account: 'europe', match: 'europe' },
  EUW1: { account: 'europe', match: 'europe' },
  JP1: { account: 'asia', match: 'asia' },
  KR: { account: 'asia', match: 'asia' },
  LA1: { account: 'americas', match: 'americas' },
  LA2: { account: 'americas', match: 'americas' },
  ME1: { account: 'europe', match: 'europe' },
  NA1: { account: 'americas', match: 'americas' },
  OC1: { account: 'americas', match: 'sea' },
  RU: { account: 'europe', match: 'europe' },
  SG2: { account: 'asia', match: 'sea' },
  TR1: { account: 'europe', match: 'europe' },
  TW2: { account: 'asia', match: 'sea' },
  VN2: { account: 'asia', match: 'sea' },
}

export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && (PLATFORMS as readonly string[]).includes(value)
}

export function platformRouting(platform: Platform) {
  return ROUTING[platform]
}

export interface RiotId {
  gameName: string
  tagLine: string
}

export type RiotIdParse = { ok: true; riotId: RiotId } | { ok: false; error: string }

/**
 * Parses `gameName#tagLine`. Game names hold 3 to 16 characters and may contain spaces;
 * tag lines hold 3 to 5 letters or digits. Splits at the last `#`.
 */
export function parseRiotId(input: string): RiotIdParse {
  const text = input.normalize('NFC').trim()
  const hash = text.lastIndexOf('#')
  if (hash < 0) return { ok: false, error: 'Enter the Riot ID as name#tag, for example Hide on bush#KR1.' }
  const gameName = text.slice(0, hash).trim().replace(/\s+/g, ' ')
  const tagLine = text.slice(hash + 1).trim()
  const nameLength = [...gameName].length
  if (nameLength < 3 || nameLength > 16) return { ok: false, error: 'The name before # must be 3 to 16 characters.' }
  if (/[#\p{Cc}]/u.test(gameName)) return { ok: false, error: 'The name before # contains a character Riot IDs do not allow.' }
  if (!/^[\p{L}\p{N}]{3,5}$/u.test(tagLine)) return { ok: false, error: 'The tag after # must be 3 to 5 letters or digits.' }
  return { ok: true, riotId: { gameName, tagLine } }
}

export function formatRiotId(riotId: RiotId): string {
  return `${riotId.gameName}#${riotId.tagLine}`
}

export interface PersonalParticipant {
  playerKey?: string
  duo?: boolean
  deaths?: number
  teamId: 100 | 200
  championId: number
  /** Riot teamPosition; null when absent or duplicated within the team. */
  role: Role | null
  won: boolean
}

export const POOL_QUEUES = ['Solo', 'Flex', 'Both'] as const
export type PoolQueue = typeof POOL_QUEUES[number]

export interface PersonalMatch {
  /** Before Flex support all saved matches were Solo. */
  queueId?: 420 | 440
  matchId: string
  /** Major.minor game version, e.g. 16.23. */
  patch: string
  startedAt: string
  durationSeconds: number
  winnerTeamId: 100 | 200
  participants: PersonalParticipant[]
  /** Index of the looked-up account in `participants`. */
  selfIndex: number
}

export interface PersonalHistoryExclusions {
  otherPlatform: number
  otherQueue: number
  remakeOrShort: number
  earlySurrender: number
  malformed: number
}

export interface PersonalHistory {
  version: 1
  account: RiotId & { platform: Platform }
  fetchedAt: string
  queue?: PoolQueue
  /** Most recent ranked match IDs requested across the selected queues. */
  requestedGames: number
  /** Match IDs Riot listed, before exclusions. */
  listedGames: number
  matches: PersonalMatch[]
  excluded: PersonalHistoryExclusions
}

/** Lines of the streamed lookup response. */
export type PoolLookupEvent =
  | { type: 'progress'; stage: 'account' | 'match-ids' | 'matches'; done: number; total: number; waitingMs: number }
  | { type: 'result'; history: PersonalHistory }
  | { type: 'error'; status: number; message: string }
