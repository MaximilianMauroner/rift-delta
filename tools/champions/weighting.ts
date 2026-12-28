/**
 * Ladder-population rank weighting for champion statistics.
 *
 * Target estimand: the region's real ranked solo-queue game distribution across 26 unified strata
 * (IRON pooling Iron IV-I, 24 divisions Bronze IV through Diamond I, and APEX pooling Master,
 * Grandmaster, Challenger, plus unlabelled Master+ archive games).
 *
 * Statistical design:
 * 1. Finished-seed play rates: active account counts N_s come from converged pageBound in state.json
 *    (full pages hold 205 entries, final page averages half a page) and archived rank-polls/ for apex
 *    tiers. To avoid mixing finished and unfinished seeds, forward-window appearances exclude seeds
 *    still active in state.json ("seeds"), so numerator and denominator (seedsPolled) are counted over
 *    the exact same set of finished seeds. A game counts once per seed, however many checks find it.
 *    Seed-stratum game volume is V_seed(s) = N_s * r_s.
 * 2. Consistent target & classification (L / S split):
 *    - L (lobby-classified games, >= 6 ranked players in lobby-ranks/): classified by lobby median rank
 *      (mapped to the 26 strata), post-stratified to T_median(m) = sum_s T_seed(s) * P(median = m | forward seed in s),
 *      where the transition matrix P is estimated strictly from forward_stratified appearances of
 *      finished seeds that have both labels (refusing if any seed stratum has fewer than MIN_TRANSITION_ROW
 *      labeled appearances).
 *    - S (seed-only games without lobby ranks, including unlabelled apex-ladder-seeded games as APEX):
 *      classified by seed stratum (mapped to the 26 strata), post-stratified to T_seed(k).
 *    - When both L and S have >= minStratumGames in all 26 strata, they are combined using fixed
 *      inverse-variance shares proportional to their Kish effective sample sizes (nEffL, nEffS),
 *      independent of outcomes, then normalized to mean weight 1.
 *    - When only L or only S has full 26-stratum support, only the supported subset enters the weighted
 *      rates and the excluded count is explicitly recorded in metadata (never dropped silently).
 *    - When neither subset has full support (e.g. EUW1 16.22/16.23), the period is published unweighted.
 * 3. All-ranks coverage start: computes the earliest UTC day where non-apex games reach active
 *    collection volume (>= 5% of the period's typical daily non-apex count, floor 10), so UI and
 *    metadata disclose any historical time gap without hardcoding regions or dates.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { compareCodeUnits } from '../../src/shared/codeUnitOrder.mjs'
import type { PublishedWeighting } from '../../src/domains/champions/published.ts'
import type { Archive, StoredGame } from './games.ts'

export const DIVISION_TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND'] as const
export const DIVISIONS = ['IV', 'III', 'II', 'I'] as const
export const APEX_TIERS = ['MASTER', 'GRANDMASTER', 'CHALLENGER'] as const
export const DIVISION_STRATA = DIVISION_TIERS.flatMap(tier => DIVISIONS.map(div => `${tier}_${div}`))
export const STRATA = [...DIVISION_STRATA, ...APEX_TIERS] as const
export const STRATUM_INDEX = new Map<string, number>(STRATA.map((s, i) => [s, i]))

export const IRON_POOL_KEY = 'IRON'
export const APEX_POOL_KEY = 'APEX'
export const POSTSTRAT_STRATA: readonly string[] = [
  IRON_POOL_KEY,
  ...DIVISION_TIERS.slice(1).flatMap(tier => DIVISIONS.map(div => `${tier}_${div}`)),
  APEX_POOL_KEY,
]

export function toPoststratStratum(stratum: string): string {
  if (stratum === IRON_POOL_KEY || stratum.startsWith('IRON_')) return IRON_POOL_KEY
  if (stratum === APEX_POOL_KEY || (APEX_TIERS as readonly string[]).includes(stratum)) return APEX_POOL_KEY
  return stratum
}

/** Riot League-V4 entries endpoint page size for full division pages. */
export const LEAGUE_PAGE_SIZE = 205
/** Riot masterleagues endpoint cap; when count hits this with minLP > 0, lower-LP Master players are truncated. */
const MASTER_API_CAP = 10_000
const MIN_LOBBY_RANKED_PLAYERS = 6
export const DEFAULT_MIN_STRATUM_GAMES = 10
export const DEFAULT_MIN_TRANSITION_ROW = 50
const MAX_UNLABELLED_SHARE = 0.05
const DAY_MS = 86_400_000
/** Raise when the target or the strata change, so finished patches take a new target too. */
const WEIGHTING_METHOD = 'ladder-game-poststrat-v4'
/** Older saved estimates are not used in place of a missing current one. */
const MAX_POPULATION_AGE_DAYS = 7

const run = promisify(execFile)
const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']

export interface StratumPopulation {
  stratum: string
  players: number
  playRate: number
  gameVolume: number
  targetShare: number
  seedsPolled: number
  forwardAppearances: number
  pageLo?: number
}

export interface LadderPopulation {
  platform: string
  stateUpdatedAt: string | null
  pageSize: number
  /** Full 31-stratum seed-based population estimates (finished seeds only). */
  strata: Record<string, StratumPopulation>
  /** 26-stratum target shares for seed-classified games (IRON + 24 divisions + APEX). */
  seedTarget26: Record<string, number>
  /**
   * 26-stratum target shares for lobby-median-classified games:
   * T_median(m) = sum_s T_seed(s) * P(median = m | forward seed in s).
   * Null when any seed stratum's transition row had fewer than minTransitionRow observations.
   */
  medianTarget26: Record<string, number> | null
  medianTargetReason: string | null
  minTransitionRowCount: number
  excludedActiveSeedAppearances: number
  totalPlayers: number
  totalGameVolume: number
  masterCapped: boolean
  masterMinLp: number | null
  limits: string | null
}

export interface MatchRankSources {
  /** matchId -> { stratum (31-stratum), regime } from samples/*.jsonl kind === 'archive'. */
  sampleStratum: Map<string, { stratum: string; regime: string }>
  /** matchId -> lower-median 31-stratum from lobby-ranks/*.jsonl (>= 6 ranked participants). */
  lobbyStratum: Map<string, string>
  /** Finished-seed forward-window appearances per 31-stratum (archive + alsoDiscoveredBy + rediscovery). */
  forwardAppearances: Map<string, number>
  /** Unfinished (still-active in state.seeds) forward appearances excluded from forwardAppearances. */
  excludedActiveSeedAppearances: number
  /**
   * Empirical transition counts from finished-seed forward_stratified appearances that also have a
   * lobby median: seedStratum (31) -> poststratMedianStratum (26) -> count.
   */
  transitionCounts: Map<string, Map<string, number>>
  /** Total finished-seed forward_stratified appearances with lobby median per 31-stratum seed. */
  transitionRowTotals: Map<string, number>
}

export interface PeriodWeightingResult {
  weighted: boolean
  /**
   * Map from matchId -> positive post-stratification weight (mean 1.0 over included games),
   * or null when unweighted. When only L or only S has support, only included match IDs appear
   * in this map and `summary.excludedGames` records how many period games were left out.
   */
  weightsByMatchId: Map<string, number> | null
  /** Stable fingerprint of the weighting inputs for cache invalidation. */
  weightsHash: string
  reason: string | null
  summary: PublishedWeighting
}

interface ApexPollSummary {
  count: number
  minLp: number
  at: string | null
}

function normalizeStratum(tier: unknown, division: unknown): string | null {
  if (typeof tier !== 'string') return null
  const t = tier.trim().toUpperCase()
  if ((APEX_TIERS as readonly string[]).includes(t)) return t
  if (!(DIVISION_TIERS as readonly string[]).includes(t)) return null
  if (typeof division !== 'string') return null
  const d = division.trim().toUpperCase()
  if (!(DIVISIONS as readonly string[]).includes(d)) return null
  return `${t}_${d}`
}

function parseApexPollObject(obj: unknown): { tier: (typeof APEX_TIERS)[number]; summary: ApexPollSummary } | null {
  if (!obj || typeof obj !== 'object') return null
  const pages = (obj as { pages?: unknown }).pages
  if (!Array.isArray(pages) || pages.length === 0) return null
  const p0 = pages[0] as { tier?: unknown; receivedAt?: unknown; response?: { entries?: unknown } }
  if (!p0 || typeof p0 !== 'object' || !p0.response || Array.isArray(p0.response)) return null
  const entries = p0.response.entries
  if (!Array.isArray(entries)) return null
  const tier = typeof p0.tier === 'string' ? p0.tier.trim().toUpperCase() : ''
  if (!(APEX_TIERS as readonly string[]).includes(tier)) return null
  let minLp = Infinity
  for (const e of entries) {
    const lp = typeof (e as { leaguePoints?: unknown })?.leaguePoints === 'number'
      ? (e as { leaguePoints: number }).leaguePoints
      : 0
    if (lp < minLp) minLp = lp
  }
  return {
    tier: tier as (typeof APEX_TIERS)[number],
    summary: {
      count: entries.length,
      minLp: Number.isFinite(minLp) ? minLp : 0,
      at: typeof p0.receivedAt === 'string' ? p0.receivedAt : null,
    },
  }
}

async function readApexCountsFromLocalDir(rankPollsDir: string): Promise<Partial<Record<(typeof APEX_TIERS)[number], ApexPollSummary>>> {
  const found: Partial<Record<(typeof APEX_TIERS)[number], ApexPollSummary>> = {}
  if (!existsSync(rankPollsDir)) return found
  const files = (await readdir(rankPollsDir)).filter(f => f.endsWith('.json.gz') || f.endsWith('.json')).sort()
  for (let i = files.length - 1; i >= 0 && Object.keys(found).length < APEX_TIERS.length; i--) {
    const file = files[i]!
    const full = join(rankPollsDir, file)
    try {
      const raw = await readFile(full)
      if (raw.length < 15_000) continue
      const text = file.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
      const parsed = parseApexPollObject(JSON.parse(text))
      if (parsed && !found[parsed.tier]) found[parsed.tier] = parsed.summary
    } catch {
      continue
    }
  }
  return found
}

async function readApexCounts(
  archive: Archive,
  platform: string,
  stateUpdatedAt: string | null,
  cacheDir?: string,
): Promise<Partial<Record<(typeof APEX_TIERS)[number], ApexPollSummary>>> {
  const localDir = join(resolve(archive.dir), 'rank-polls')
  const found = await readApexCountsFromLocalDir(localDir)
  if (APEX_TIERS.every(t => found[t])) return found

  if (!archive.remote) return found

  const cachePath = cacheDir ? join(cacheDir, `ladder-apex-${platform}.json`) : null
  if (cachePath && stateUpdatedAt && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8')) as {
        stateUpdatedAt?: string
        apex?: Partial<Record<(typeof APEX_TIERS)[number], ApexPollSummary>>
      }
      if (cached.stateUpdatedAt === stateUpdatedAt && cached.apex) {
        for (const tier of APEX_TIERS) {
          if (!found[tier] && cached.apex[tier]) found[tier] = cached.apex[tier]
        }
        if (APEX_TIERS.every(t => found[t])) return found
      }
    } catch {
      // Ignore corrupt cache and re-query remote.
    }
  }

  const sepIdx = archive.remote.indexOf(':')
  const host = archive.remote.slice(0, sepIdx)
  const root = archive.remote.slice(sepIdx + 1)
  if (!/^[\w.-]+$/.test(host) || !/^\/[\w./-]+$/.test(root)) {
    throw new Error(`Invalid remote archive ${archive.remote}`)
  }

  const remoteScript = `
const fs = require('fs'), zlib = require('zlib'), path = require('path');
const dir = process.argv[1];
const files = fs.readdirSync(dir).filter(f => f.endsWith('.json.gz') || f.endsWith('.json')).sort();
const found = {};
for (let i = files.length - 1; i >= 0 && Object.keys(found).length < 3; i--) {
  const full = path.join(dir, files[i]);
  let st;
  try { st = fs.statSync(full); } catch { continue; }
  if (st.size < 15000) continue;
  let obj;
  try {
    const raw = fs.readFileSync(full);
    obj = JSON.parse((files[i].endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString('utf8'));
  } catch { continue; }
  const p0 = obj.pages && obj.pages[0];
  if (!p0 || !p0.response || Array.isArray(p0.response) || !Array.isArray(p0.response.entries)) continue;
  const tier = String(p0.tier || '').toUpperCase();
  if (!['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(tier) || found[tier]) continue;
  let minLp = Infinity;
  for (const e of p0.response.entries) {
    const lp = typeof e.leaguePoints === 'number' ? e.leaguePoints : 0;
    if (lp < minLp) minLp = lp;
  }
  found[tier] = { count: p0.response.entries.length, minLp: Number.isFinite(minLp) ? minLp : 0, at: p0.receivedAt || null };
}
process.stdout.write(JSON.stringify(found));
`
  const b64 = Buffer.from(remoteScript, 'utf8').toString('base64')
  const remoteCmd = `/usr/local/bin/node -e 'eval(Buffer.from("${b64}","base64").toString())' -- '${root}/rank-polls'`
  const { stdout } = await run('ssh', [...ssh, host, remoteCmd], {
    maxBuffer: 4 * 1024 * 1024,
  })
  const remoteFound = JSON.parse(stdout) as Partial<Record<(typeof APEX_TIERS)[number], ApexPollSummary>>
  for (const tier of APEX_TIERS) {
    if (!found[tier] && remoteFound[tier]) found[tier] = remoteFound[tier]
  }
  if (cachePath && stateUpdatedAt && APEX_TIERS.every(t => found[t])) {
    await mkdir(cacheDir!, { recursive: true })
    await writeFile(cachePath, JSON.stringify({ stateUpdatedAt, apex: found }, null, 2) + '\n', 'utf8')
  }
  return found
}

interface ActiveSeedEntry {
  puuid?: unknown
  rankPoll?: unknown
}

/**
 * Streams the rows of an append-only collector file. A hard stop of the machine can leave a run of NUL bytes
 * where unsaved data was, and the collector then appends its next row to the same line. JSON never contains a
 * raw NUL, so the row after the last one is complete. Any other damage still stops the build.
 */
async function* readCollectorRows(path: string): AsyncGenerator<unknown> {
  let lineNumber = 0
  let damaged = 0
  for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
    lineNumber++
    const lastNul = line.lastIndexOf('\0')
    if (lastNul >= 0) damaged++
    const text = line.slice(lastNul + 1)
    if (!text.trim()) continue
    let row: unknown
    try {
      row = JSON.parse(text)
    } catch {
      // The row holds player identifiers, so the message names only its place.
      throw new Error(`${path}:${lineNumber} is not JSON`)
    }
    yield row
  }
  if (damaged) console.warn(`${path}: skipped NUL bytes from a machine crash in ${damaged} line(s)`)
}

/**
 * Streams lobby-ranks/*.jsonl and samples/*.jsonl once per platform archive.
 * Reads state.json "seeds" so unfinished (still-active) seeds are excluded from forwardAppearances
 * and transitionCounts, matching the finished-seed denominator `seedsPolled`.
 */
export async function loadMatchRankSources(archiveDir: string): Promise<MatchRankSources> {
  const root = resolve(archiveDir)

  // Identify unfinished seeds currently awaiting checks in state.json so numerator and denominator
  // for forward play rates are computed over the exact same set of finished seeds.
  const activeSeedKeys = new Set<string>()
  const statePath = join(root, 'state.json')
  if (existsSync(statePath)) {
    try {
      const state = JSON.parse(await readFile(statePath, 'utf8')) as { seeds?: ActiveSeedEntry[] }
      if (Array.isArray(state.seeds)) {
        for (const seed of state.seeds) {
          if (typeof seed?.puuid === 'string' && typeof seed?.rankPoll === 'string') {
            activeSeedKeys.add(`${seed.puuid}\0${seed.rankPoll}`)
          }
        }
      }
    } catch {
      // Malformed state.json will be caught by loadLadderPopulation.
    }
  }

  // Load lobby-ranks first so we can build the exact forward seed -> lobby median transition matrix
  // in a single streaming pass over samples/*.jsonl.
  const lobbyRanksDir = join(root, 'lobby-ranks')
  // A crash can make the collector write the same lookup twice, so keep one rank per player and game.
  const lobbyPlayers = new Map<string, Map<string, { index: number; lag: number }>>()
  if (existsSync(lobbyRanksDir)) {
    const files = (await readdir(lobbyRanksDir)).filter(f => f.endsWith('.jsonl')).sort()
    for (const file of files) {
      for await (const value of readCollectorRows(join(lobbyRanksDir, file))) {
        const row = value as {
          matchId?: unknown
          puuid?: unknown
          lagMs?: unknown
          entry?: { tier?: unknown; rank?: unknown } | null
        }
        if (typeof row.matchId !== 'string' || typeof row.puuid !== 'string' || !row.entry) continue
        const stratum = normalizeStratum(row.entry.tier, row.entry.rank)
        if (!stratum) continue
        const idx = STRATUM_INDEX.get(stratum)
        if (idx === undefined) continue
        let players = lobbyPlayers.get(row.matchId)
        if (!players) {
          players = new Map()
          lobbyPlayers.set(row.matchId, players)
        }
        // The rank seen closest to the end of the game describes that game best.
        const lag = typeof row.lagMs === 'number' ? Math.abs(row.lagMs) : Infinity
        const seen = players.get(row.puuid)
        if (!seen || lag < seen.lag) players.set(row.puuid, { index: idx, lag })
      }
    }
  }

  const lobbyStratum = new Map<string, string>()
  for (const [matchId, players] of lobbyPlayers) {
    if (players.size < MIN_LOBBY_RANKED_PLAYERS) continue
    const indices = Array.from(players.values(), player => player.index)
    indices.sort((a, b) => a - b)
    const medianIdx = indices[Math.floor((indices.length - 1) / 2)]!
    lobbyStratum.set(matchId, STRATA[medianIdx]!)
  }

  const sampleStratum = new Map<string, { stratum: string; regime: string }>()
  const forwardAppearances = new Map<string, number>()
  const transitionCounts = new Map<string, Map<string, number>>()
  const transitionRowTotals = new Map<string, number>()
  let excludedActiveSeedAppearances = 0
  // A seed's checks all ask for the same window, so a game archived after the first check is found again.
  const countedAppearances = new Set<string>()

  const recordForwardAppearance = (
    stratum: string | null,
    matchId: string | null,
    seedPuuid: unknown,
    rankPoll: unknown,
  ) => {
    if (!stratum) return
    if (typeof seedPuuid === 'string' && typeof rankPoll === 'string') {
      const seedKey = `${seedPuuid}\0${rankPoll}`
      if (activeSeedKeys.has(seedKey)) {
        excludedActiveSeedAppearances++
        return
      }
      if (matchId) {
        const appearance = `${matchId}\0${seedKey}`
        if (countedAppearances.has(appearance)) return
        countedAppearances.add(appearance)
      }
    }
    forwardAppearances.set(stratum, (forwardAppearances.get(stratum) ?? 0) + 1)
    if (matchId) {
      const lobby = lobbyStratum.get(matchId)
      if (lobby) {
        const target26 = toPoststratStratum(lobby)
        let row = transitionCounts.get(stratum)
        if (!row) {
          row = new Map<string, number>()
          transitionCounts.set(stratum, row)
        }
        row.set(target26, (row.get(target26) ?? 0) + 1)
        transitionRowTotals.set(stratum, (transitionRowTotals.get(stratum) ?? 0) + 1)
      }
    }
  }

  const samplesDir = join(root, 'samples')
  if (existsSync(samplesDir)) {
    const files = (await readdir(samplesDir)).filter(f => f.endsWith('.jsonl')).sort()
    for (const file of files) {
      for await (const value of readCollectorRows(join(samplesDir, file))) {
        const row = value as {
          kind?: unknown
          matchId?: unknown
          regime?: unknown
          stratum?: unknown
          tier?: unknown
          division?: unknown
          seedPuuid?: unknown
          rankPoll?: unknown
          alsoDiscoveredBy?: Array<{
            regime?: unknown
            stratum?: unknown
            tier?: unknown
            division?: unknown
            seedPuuid?: unknown
            rankPoll?: unknown
          }>
        }
        const stratum = typeof row.stratum === 'string' && STRATUM_INDEX.has(row.stratum)
          ? row.stratum
          : normalizeStratum(row.tier, row.division)
        const matchId = typeof row.matchId === 'string' ? row.matchId : null
        if (row.kind === 'archive' && matchId) {
          if (stratum) {
            sampleStratum.set(matchId, { stratum, regime: typeof row.regime === 'string' ? row.regime : 'unknown' })
          }
          if (row.regime === 'forward_stratified') {
            recordForwardAppearance(stratum, matchId, row.seedPuuid, row.rankPoll)
          }
          if (Array.isArray(row.alsoDiscoveredBy)) {
            for (const also of row.alsoDiscoveredBy) {
              if (also?.regime !== 'forward_stratified') continue
              const alsoStratum = typeof also.stratum === 'string' && STRATUM_INDEX.has(also.stratum)
                ? also.stratum
                : normalizeStratum(also.tier, also.division)
              recordForwardAppearance(alsoStratum, matchId, also.seedPuuid, also.rankPoll)
            }
          }
        } else if (row.kind === 'rediscovery' && row.regime === 'forward_stratified') {
          recordForwardAppearance(stratum, matchId, row.seedPuuid, row.rankPoll)
        }
      }
    }
  }

  return {
    sampleStratum,
    lobbyStratum,
    forwardAppearances,
    excludedActiveSeedAppearances,
    transitionCounts,
    transitionRowTotals,
  }
}

interface CollectorStateForWeighting {
  schemaVersion?: unknown
  updatedAt?: unknown
  strata?: Record<string, { seedsPolled?: unknown; pageBound?: { lo?: unknown; hi?: unknown } }>
}

/**
 * Estimates each stratum's active ranked player count, finished-seed forward play rate, 26-stratum
 * seed target T_seed, and transition-adjusted 26-stratum lobby-median target T_median from retained
 * collector state, archived rank-polls, samples, and lobby-ranks.
 */
export async function loadLadderPopulation(options: {
  archive: Archive
  platform: string
  rankSources: MatchRankSources
  cacheDir?: string
  minTransitionRow?: number
}): Promise<{ population: LadderPopulation | null; reason: string | null }> {
  const { archive, platform, rankSources, cacheDir } = options
  const minTransitionRow = options.minTransitionRow ?? DEFAULT_MIN_TRANSITION_ROW
  const statePath = join(resolve(archive.dir), 'state.json')
  if (!existsSync(statePath)) {
    return { population: null, reason: `No collector state.json in ${archive.dir}; cannot derive ladder population.` }
  }
  const state = JSON.parse(await readFile(statePath, 'utf8')) as CollectorStateForWeighting
  if (typeof state.schemaVersion !== 'string' || !state.schemaVersion.startsWith('riot-stratified-collector')) {
    return { population: null, reason: `Archive ${archive.dir} is not from the stratified collector.` }
  }
  if (!state.strata || typeof state.strata !== 'object') {
    return { population: null, reason: `Collector state in ${archive.dir} is missing stratum bounds.` }
  }

  const stateUpdatedAt = typeof state.updatedAt === 'string' ? state.updatedAt : null
  const apexCounts = await readApexCounts(archive, platform, stateUpdatedAt, cacheDir)
  const missingApex = APEX_TIERS.filter(t => !apexCounts[t])
  if (missingApex.length > 0) {
    return {
      population: null,
      reason: `Missing archived apex league polls for ${platform}: ${missingApex.join(', ')}.`,
    }
  }

  const strataOut: Record<string, StratumPopulation> = {}
  let totalPlayers = 0
  let totalGameVolume = 0

  for (const s of STRATA) {
    const info = state.strata[s]
    const seedsPolled = typeof info?.seedsPolled === 'number' ? info.seedsPolled : 0
    const fwdAppearances = rankSources.forwardAppearances.get(s) ?? 0
    if (!(seedsPolled > 0) || !(fwdAppearances > 0)) {
      return {
        population: null,
        reason: `Stratum ${s} on ${platform} has insufficient finished-seed forward sampling data (seedsPolled=${seedsPolled}, forwardAppearances=${fwdAppearances}).`,
      }
    }

    let players: number
    let pageLo: number | undefined
    if ((APEX_TIERS as readonly string[]).includes(s)) {
      players = apexCounts[s as (typeof APEX_TIERS)[number]]!.count
    } else {
      const lo = Number.isInteger(info?.pageBound?.lo) ? info!.pageBound!.lo as number : 0
      const hi = info?.pageBound?.hi
      // The last page is known only once the page right after it was seen empty.
      if (!(lo > 0) || hi !== lo + 1) {
        return {
          population: null,
          reason: `Division ${s} on ${platform} has an unconverged pageBound (lo=${String(lo)}, hi=${String(hi)}).`,
        }
      }
      pageLo = lo
      // Full pages hold LEAGUE_PAGE_SIZE (205) entries; the final page averages half a page.
      players = (lo - 1) * LEAGUE_PAGE_SIZE + Math.round(LEAGUE_PAGE_SIZE / 2)
    }

    const playRate = fwdAppearances / seedsPolled
    const gameVolume = players * playRate
    totalPlayers += players
    totalGameVolume += gameVolume
    strataOut[s] = {
      stratum: s,
      players,
      playRate,
      gameVolume,
      targetShare: 0,
      seedsPolled,
      forwardAppearances: fwdAppearances,
      ...(pageLo !== undefined ? { pageLo } : {}),
    }
  }

  const seedTarget26: Record<string, number> = Object.fromEntries(POSTSTRAT_STRATA.map(k => [k, 0]))
  for (const s of STRATA) {
    const share = strataOut[s]!.gameVolume / totalGameVolume
    strataOut[s]!.targetShare = share
    const k26 = toPoststratStratum(s)
    seedTarget26[k26] = (seedTarget26[k26] ?? 0) + share
  }

  // Estimate T_median(m) = sum_s T_seed(s) * P(median = m | forward seed in s) strictly from
  // forward_stratified appearances (finished seeds) that have both seed and lobby median labels.
  const thinTransition: string[] = []
  let minTransitionRowCount = Infinity
  for (const s of STRATA) {
    const rowTotal = rankSources.transitionRowTotals.get(s) ?? 0
    if (rowTotal < minTransitionRowCount) minTransitionRowCount = rowTotal
    if (rowTotal < minTransitionRow) thinTransition.push(`${s} (${rowTotal})`)
  }
  if (!Number.isFinite(minTransitionRowCount)) minTransitionRowCount = 0

  let medianTarget26: Record<string, number> | null = null
  let medianTargetReason: string | null = null
  if (thinTransition.length > 0) {
    medianTargetReason = `Lobby-median transition matrix is too thin: ${thinTransition.length} of ${STRATA.length} seed strata have fewer than ${minTransitionRow} forward appearances with lobby ranks (e.g. ${thinTransition.slice(0, 5).join(', ')}).`
  } else {
    const med: Record<string, number> = Object.fromEntries(POSTSTRAT_STRATA.map(k => [k, 0]))
    for (const s of STRATA) {
      const seedShare = strataOut[s]!.targetShare
      const rowTotal = rankSources.transitionRowTotals.get(s)!
      const row = rankSources.transitionCounts.get(s)!
      for (const [m26, count] of row) {
        med[m26] = (med[m26] ?? 0) + seedShare * (count / rowTotal)
      }
    }
    medianTarget26 = med
  }

  const master = apexCounts.MASTER!
  const masterCapped = master.count >= MASTER_API_CAP && master.minLp > 0
  const limits = masterCapped
    ? `Riot's masterleagues endpoint caps at ${MASTER_API_CAP.toLocaleString('en-US')} entries (min ${master.minLp} LP on ${platform}), so lower-LP Master players are omitted from the Master poll count; Master+ still accounts for a small share of all ranked games. Retrospective and history-backfill games are included via stratum post-stratification.`
    : 'Retrospective and history-backfill games are included via stratum post-stratification.'

  return {
    population: {
      platform,
      stateUpdatedAt,
      pageSize: LEAGUE_PAGE_SIZE,
      strata: strataOut,
      seedTarget26,
      medianTarget26,
      medianTargetReason,
      minTransitionRowCount,
      excludedActiveSeedAppearances: rankSources.excludedActiveSeedAppearances,
      totalPlayers,
      totalGameVolume,
      masterCapped,
      masterMinLp: master.minLp,
      limits,
    },
    reason: null,
  }
}

interface SavedPopulation { method: string; savedAt: string; population: LadderPopulation }

async function readPopulation(path: string): Promise<SavedPopulation | null> {
  if (!existsSync(path)) return null
  const saved = JSON.parse(await readFile(path, 'utf8')) as SavedPopulation
  return saved.method === WEIGHTING_METHOD ? saved : null
}

async function savePopulation(path: string, population: LadderPopulation, now: number) {
  const temporary = `${path}.tmp-${process.pid}`
  const saved: SavedPopulation = { method: WEIGHTING_METHOD, savedAt: new Date(now).toISOString(), population }
  await writeFile(temporary, JSON.stringify(saved, null, 2) + '\n', 'utf8')
  await rename(temporary, path)
}

/**
 * Returns the current ladder estimate, or the last one when the collectors cannot give one right now.
 * They lose a division's size for some minutes whenever it grows past its last known page, and a
 * build in those minutes would otherwise publish the whole region without weights.
 */
export async function latestLadderPopulation(
  cacheDir: string,
  platform: string,
  population: LadderPopulation | null,
  now = Date.now(),
): Promise<LadderPopulation | null> {
  const path = join(cacheDir, `ladder-latest-${platform}.json`)
  if (population) {
    await savePopulation(path, population, now)
    return population
  }
  const saved = await readPopulation(path)
  return saved && now - Date.parse(saved.savedAt) <= MAX_POPULATION_AGE_DAYS * DAY_MS ? saved.population : null
}

/**
 * Keeps the ladder target of a finished patch as it was when the patch first counted as finished.
 * The ladder estimate moves whenever the collectors run, so without this an unchanged patch would
 * get slightly different rates, and a full rebuild, every night.
 */
export async function freezeLadderPopulation(
  cacheDir: string,
  platform: string,
  patch: string,
  population: LadderPopulation | null,
): Promise<LadderPopulation | null> {
  const path = join(cacheDir, `ladder-final-${platform}-${patch}.json`)
  const frozen = await readPopulation(path)
  if (frozen) return frozen.population
  if (population) await savePopulation(path, population, Date.now())
  return population
}

/**
 * Computes the earliest ISO timestamp in the period from which non-apex (all-ranks) games are
 * actively represented. Groups non-apex games by UTC day and finds the earliest day whose non-apex
 * count is at least 5% of the period's typical daily non-apex count (floor 10), returning the
 * earliest non-apex game timestamp on that day. Completely generic across regions and dates.
 */
export function computeAllRanksSince(
  games: ReadonlyArray<{ start?: number }>,
  nonApexMask: ReadonlyArray<boolean>,
): string | undefined {
  const dayCounts = new Map<number, { count: number; minStart: number }>()
  for (let i = 0; i < games.length; i++) {
    if (!nonApexMask[i]) continue
    const start = games[i]!.start
    if (typeof start !== 'number' || !Number.isFinite(start)) continue
    const dayKey = Math.floor(start / DAY_MS)
    const entry = dayCounts.get(dayKey)
    if (!entry) {
      dayCounts.set(dayKey, { count: 1, minStart: start })
    } else {
      entry.count++
      if (start < entry.minStart) entry.minStart = start
    }
  }
  if (dayCounts.size === 0) return undefined

  const countsDesc = [...dayCounts.values()].map(d => d.count).sort((a, b) => b - a)
  // Typical daily volume: median of the top half of active days (robust to ramp-up tail days).
  const topHalf = countsDesc.slice(0, Math.max(1, Math.ceil(countsDesc.length / 2)))
  const typicalDaily = topHalf[Math.floor(topHalf.length / 2)]!
  const threshold = Math.max(10, Math.round(typicalDaily * 0.05))

  const sortedDays = [...dayCounts.entries()].sort((a, b) => a[0] - b[0])
  for (const [, entry] of sortedDays) {
    if (entry.count >= threshold) {
      return new Date(entry.minStart).toISOString()
    }
  }
  return new Date(sortedDays[0]![1].minStart).toISOString()
}

function checkSupport(
  counts: ReadonlyMap<string, number>,
  targets: Readonly<Record<string, number>>,
  minStratumGames: number,
): string[] {
  const thin: string[] = []
  for (const k of POSTSTRAT_STRATA) {
    const share = targets[k] ?? 0
    const n = counts.get(k) ?? 0
    if (!(share > 0)) {
      // These games would get weight zero while still counting as used.
      if (n > 0) thin.push(`${k} (${n} games, no ladder share)`)
      continue
    }
    if (n < minStratumGames) thin.push(`${k} (${n})`)
  }
  return thin
}

function kishEffForSubset(
  counts: ReadonlyMap<string, number>,
  targets: Readonly<Record<string, number>>,
): number {
  let inv = 0
  for (const k of POSTSTRAT_STRATA) {
    const share = targets[k] ?? 0
    if (!(share > 0)) continue
    const n = counts.get(k) ?? 0
    if (n > 0) inv += (share * share) / n
  }
  return inv > 0 ? 1 / inv : 0
}

/**
 * Computes consistent post-stratification weights over the 26 unified strata (IRON, 24 divisions,
 * APEX) by splitting each period into L (lobby median known, target T_median) and S (seed label
 * only, including unlabelled Master+ archive as APEX, target T_seed), combining them by their
 * Kish effective sample sizes (outcome-independent), and normalizing mean weight to 1.
 *
 * When only L or only S has full 26-stratum support, only that subset receives weights (and the
 * excluded game count is explicitly disclosed in `summary.excludedGames`). When neither subset
 * has support, weighting is refused and the period is published unweighted.
 */
export function computePeriodWeights(params: {
  games: ReadonlyArray<{ id: string; design: StoredGame['design']; start?: number }>
  population: LadderPopulation | null
  populationReason?: string | null
  rankSources: MatchRankSources | null
  minStratumGames?: number
}): PeriodWeightingResult {
  const { games, population, populationReason, rankSources } = params
  const minStratumGames = params.minStratumGames ?? DEFAULT_MIN_STRATUM_GAMES

  const unweighted = (reason: string, allRanksSince?: string): PeriodWeightingResult => ({
    weighted: false,
    weightsByMatchId: null,
    weightsHash: createHash('sha256').update(`unweighted-v2:${reason}:${allRanksSince ?? ''}`).digest('hex'),
    reason,
    summary: {
      weighted: false,
      method: 'Unweighted.',
      estimand: 'Unweighted sample average over distinct archived games.',
      designEffect: 1,
      effectiveGames: games.length,
      rawPeriodGames: games.length,
      gamesUsed: games.length,
      excludedGames: 0,
      ...(allRanksSince ? { allRanksSince } : {}),
      limits: reason,
    },
  })

  if (!games.length) return unweighted('No eligible games.')
  if (!population || !rankSources) {
    return unweighted(populationReason ?? 'No ladder population data available for this cohort.')
  }

  // Partition period games into L (lobby median), S (seed stratum only or apex-ladder-seeded), U (unlabelled).
  const part = new Array<'L' | 'S' | 'U'>(games.length)
  const stratum26 = new Array<string>(games.length)
  const nonApexMask = new Array<boolean>(games.length)
  const countsL = new Map<string, number>()
  const countsS = new Map<string, number>()
  let countL = 0
  let countS = 0
  let countApexArchive = 0
  let countU = 0

  for (let i = 0; i < games.length; i++) {
    const g = games[i]!
    const byLobby = rankSources.lobbyStratum.get(g.id)
    if (byLobby) {
      const k = toPoststratStratum(byLobby)
      part[i] = 'L'
      stratum26[i] = k
      nonApexMask[i] = k !== APEX_POOL_KEY
      countsL.set(k, (countsL.get(k) ?? 0) + 1)
      countL++
      continue
    }
    const bySample = rankSources.sampleStratum.get(g.id)?.stratum
    if (bySample) {
      const k = toPoststratStratum(bySample)
      part[i] = 'S'
      stratum26[i] = k
      nonApexMask[i] = k !== APEX_POOL_KEY
      countsS.set(k, (countsS.get(k) ?? 0) + 1)
      countS++
      continue
    }
    if (g.design === 'apex-ladder-seeded') {
      part[i] = 'S'
      stratum26[i] = APEX_POOL_KEY
      nonApexMask[i] = false
      countsS.set(APEX_POOL_KEY, (countsS.get(APEX_POOL_KEY) ?? 0) + 1)
      countS++
      countApexArchive++
      continue
    }
    part[i] = 'U'
    stratum26[i] = 'UNLABELLED'
    nonApexMask[i] = false
    countU++
  }

  const allRanksSince = computeAllRanksSince(games, nonApexMask)

  if (countU / games.length > MAX_UNLABELLED_SHARE) {
    return unweighted(
      `${countU} of ${games.length} games lack rank labels (exceeds ${Math.round(MAX_UNLABELLED_SHARE * 100)}% limit).`,
      allRanksSince,
    )
  }

  const thinL = population.medianTarget26
    ? checkSupport(countsL, population.medianTarget26, minStratumGames)
    : ['transition matrix too thin']
  const thinS = checkSupport(countsS, population.seedTarget26, minStratumGames)
  const useL = population.medianTarget26 !== null && thinL.length === 0
  const useS = thinS.length === 0

  if (!useL && !useS) {
    const detail = countL === 0
      ? `seed-only subset has ${thinS.length} of ${POSTSTRAT_STRATA.length} strata below ${minStratumGames} games (e.g. ${thinS.slice(0, 5).join(', ')})`
      : `neither lobby-ranked (${population.medianTargetReason ?? `${thinL.length} strata below ${minStratumGames}: ${thinL.slice(0, 3).join(', ')}`}) nor seed-only (${thinS.length} strata below ${minStratumGames}: ${thinS.slice(0, 3).join(', ')}) covers all ${POSTSTRAT_STRATA.length} strata`
    return unweighted(`Cannot weight to the full ranked ladder: ${detail}.`, allRanksSince)
  }

  // Fixed, outcome-independent Kish inverse-variance combination of supported subsets.
  const nEffL = useL ? kishEffForSubset(countsL, population.medianTarget26!) : 0
  const nEffS = useS ? kishEffForSubset(countsS, population.seedTarget26) : 0
  const totalEffParts = nEffL + nEffS
  const alphaL = useL ? nEffL / totalEffParts : 0
  const alphaS = useS ? nEffS / totalEffParts : 0

  // Determine included games and compute raw target-normalized weights (before scaling to mean 1).
  const includedMask = new Array<boolean>(games.length)
  let gamesUsed = 0
  for (let i = 0; i < games.length; i++) {
    const p = part[i]!
    const include = (p === 'L' && useL) || (p === 'S' && useS)
    includedMask[i] = include
    if (include) gamesUsed++
  }
  const excludedGames = games.length - gamesUsed
  const includedNonApexMask = games.map((_, i) => Boolean(includedMask[i] && nonApexMask[i]))
  const usedAllRanksSince = computeAllRanksSince(games, includedNonApexMask) ?? allRanksSince

  const weightsByMatchId = new Map<string, number>()
  const weightPerL = new Map<string, number>()
  const weightPerS = new Map<string, number>()
  for (const k of POSTSTRAT_STRATA) {
    if (useL) {
      const n = countsL.get(k) ?? 0
      const share = population.medianTarget26![k] ?? 0
      weightPerL.set(k, n > 0 ? gamesUsed * alphaL * share / n : 0)
    }
    if (useS) {
      const n = countsS.get(k) ?? 0
      const share = population.seedTarget26[k] ?? 0
      weightPerS.set(k, n > 0 ? gamesUsed * alphaS * share / n : 0)
    }
  }

  let sumW = 0
  let sumW2 = 0
  const usedCountByStratum = new Map<string, number>()
  const usedWeightByStratum = new Map<string, number>()
  for (let i = 0; i < games.length; i++) {
    if (!includedMask[i]) continue
    const p = part[i]!
    const k = stratum26[i]!
    const w = p === 'L' ? weightPerL.get(k)! : weightPerS.get(k)!
    weightsByMatchId.set(games[i]!.id, w)
    sumW += w
    sumW2 += w * w
    usedCountByStratum.set(k, (usedCountByStratum.get(k) ?? 0) + 1)
    usedWeightByStratum.set(k, (usedWeightByStratum.get(k) ?? 0) + w)
  }

  // Exact normalization to mean weight 1.0 over gamesUsed.
  if (sumW > 0 && Math.abs(sumW - gamesUsed) > 1e-9) {
    const scale = gamesUsed / sumW
    sumW = 0
    sumW2 = 0
    for (const [id, w] of weightsByMatchId) {
      const nw = w * scale
      weightsByMatchId.set(id, nw)
      sumW += nw
      sumW2 += nw * nw
    }
    for (const [k, w] of usedWeightByStratum) {
      usedWeightByStratum.set(k, w * scale)
    }
  }

  const designEffect = gamesUsed * sumW2 / (sumW * sumW)
  const effectiveGames = gamesUsed / designEffect

  const strataSummary = POSTSTRAT_STRATA.map(stratum => {
    const sampleGames = usedCountByStratum.get(stratum) ?? 0
    const targetShare = (useL ? alphaL * (population.medianTarget26![stratum] ?? 0) : 0)
      + (useS ? alphaS * (population.seedTarget26[stratum] ?? 0) : 0)
    const meanWeight = sampleGames > 0 ? (usedWeightByStratum.get(stratum) ?? 0) / sampleGames : 0
    return {
      stratum,
      sampleGames,
      targetShare: Math.round(targetShare * 1e6) / 1e6,
      sampleShare: Math.round((sampleGames / gamesUsed) * 1e6) / 1e6,
      weightPerGame: Math.round(meanWeight * 1e5) / 1e5,
    }
  })

  const hash = createHash('sha256')
  hash.update(`${WEIGHTING_METHOD}:${population.platform}:${useL ? 'L' : ''}${useS ? 'S' : ''}:${gamesUsed}:${excludedGames}:${usedAllRanksSince ?? ''}\n`)
  for (const row of strataSummary) {
    hash.update(`${row.stratum}\t${row.sampleGames}\t${row.targetShare}\t${row.weightPerGame}\n`)
  }
  // Two games can swap strata without changing any total above, but the rates change.
  for (const id of [...weightsByMatchId.keys()].sort(compareCodeUnits)) hash.update(`${id}\t${weightsByMatchId.get(id)}\n`)
  hash.update(`shares:${alphaL.toFixed(6)}:${alphaS.toFixed(6)}:L=${countL}:S=${countS}:apex=${countApexArchive}:U=${countU}\n`)

  const subsetNote = useL && useS
    ? `Combines ${countL.toLocaleString('en-US')} lobby-median games (target T_median, ${(alphaL * 100).toFixed(1)}% Kish share) and ${countS.toLocaleString('en-US')} seed-only games${countApexArchive > 0 ? ` (including ${countApexArchive.toLocaleString('en-US')} Master+ archive games as APEX)` : ''} (target T_seed, ${(alphaS * 100).toFixed(1)}% Kish share).`
    : useL
      ? `Uses ${countL.toLocaleString('en-US')} lobby-median games (target T_median); ${excludedGames.toLocaleString('en-US')} other games (${countS.toLocaleString('en-US')} seed-only${countU > 0 ? `, ${countU.toLocaleString('en-US')} unlabelled` : ''}) left out of rates because seed-only strata lacked ≥${minStratumGames} games (${thinS.slice(0, 3).join(', ')}).`
      : `Uses ${countS.toLocaleString('en-US')} seed-classified games (target T_seed); ${excludedGames.toLocaleString('en-US')} other games${countL > 0 ? ` (${countL.toLocaleString('en-US')} lobby-ranked lacking full support: ${thinL.slice(0, 3).join(', ')})` : ''} left out of rates.`

  const method = `Post-stratified across ${POSTSTRAT_STRATA.length} ladder strata (IRON, 24 divisions Bronze IV–Diamond I, APEX) to finished-seed ranked game volume (active accounts × finished-seed forward play rate). ${subsetNote}`

  const limitParts = [
    population.limits,
    excludedGames > 0
      ? `${excludedGames.toLocaleString('en-US')} of ${games.length.toLocaleString('en-US')} period games were excluded from weighted rates because their label subset lacked full stratum support.`
      : null,
  ].filter(Boolean)

  return {
    weighted: true,
    weightsByMatchId,
    weightsHash: hash.digest('hex'),
    reason: null,
    summary: {
      weighted: true,
      method,
      estimand: `Estimated ${population.platform} ranked solo-queue game population (Iron through Challenger, 26 unified strata).`,
      designEffect: Math.round(designEffect * 100_000) / 100_000,
      effectiveGames: Math.round(effectiveGames * 100) / 100,
      rawPeriodGames: games.length,
      gamesUsed,
      excludedGames,
      ...(usedAllRanksSince ? { allRanksSince: usedAllRanksSince } : {}),
      ladderGameVolume: Math.round(population.totalGameVolume),
      ladderPlayers: population.totalPlayers,
      limits: limitParts.join(' ') || undefined,
      strata: strataSummary,
    },
  }
}
