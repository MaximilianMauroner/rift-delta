import { createHmac, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { PublishedSamplingFrame } from '../../src/domains/champions/published.ts'

/** How an archive chose its matches. The population label never comes from the platform name. */
export type SamplingFrame = PublishedSamplingFrame

interface ApexPoll {
  atMs: number
  puuids: Set<string>
}

export interface LadderIndex {
  polls: ApexPoll[]
  /** True or false for the latest poll at or before startMs; null when no poll precedes the game. */
  onLadderAt: (puuid: string, startMs: number) => boolean | null
}

interface CollectorState {
  schemaVersion?: unknown
  allocation?: unknown
  seedPuuids?: unknown
}

/** The collector state, or null when the archive has none. A file that cannot be read or parsed throws. */
async function readState(archiveDir: string): Promise<CollectorState | null> {
  const path = join(archiveDir, 'state.json')
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    return JSON.parse(text) as CollectorState
  } catch (error) {
    throw new Error(`Collector state ${path} is not valid JSON`, { cause: error })
  }
}

async function readApexPolls(archiveDir: string, platform: string): Promise<ApexPoll[]> {
  const dir = join(archiveDir, 'rank-polls')
  if (!existsSync(dir)) return []
  const polls: ApexPoll[] = []
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.json.gz') || n.endsWith('.json')).sort()) {
    const buffer = await readFile(join(dir, name))
    const poll = JSON.parse((name.endsWith('.gz') ? gunzipSync(buffer) : buffer).toString('utf8')) as {
      regime?: unknown
      platformRegion?: unknown
      pages?: Array<{ receivedAt?: unknown; response?: { entries?: Array<{ puuid?: unknown }> } }>
    }
    if (poll.regime !== 'apex_full_ladder' || poll.platformRegion !== platform || !Array.isArray(poll.pages)) continue
    const times = poll.pages.map(p => (typeof p.receivedAt === 'string' ? Date.parse(p.receivedAt) : Number.NaN)).filter(Number.isFinite)
    if (!times.length) continue
    const puuids = new Set<string>()
    for (const page of poll.pages) {
      for (const entry of page.response?.entries ?? []) {
        if (typeof entry.puuid === 'string') puuids.add(entry.puuid)
      }
    }
    polls.push({ atMs: Math.max(...times), puuids })
  }
  return polls.sort((a, b) => a.atMs - b.atMs)
}

export async function loadSamplingFrame(archiveDir: string, platform: string): Promise<{
  frame: Omit<SamplingFrame, 'rankCheck'>
  ladder: LadderIndex | null
}> {
  const state = await readState(archiveDir)
  const schema = typeof state?.schemaVersion === 'string' ? state.schemaVersion : null
  const allocation = typeof state?.allocation === 'string' ? state.allocation : null

  if (schema?.startsWith('riot-stratified-collector') || allocation !== null) {
    return {
      frame: {
        design: 'rank-stratified',
        label: `Rank-stratified sample of ${platform} ranked players${allocation ? ` (${allocation})` : ''}`,
        description: `The collector drew seed players from each ${platform} ranked tier${allocation ? ` under the ${allocation} allocation` : ''} and archived their matches. The tier mix depends on that allocation, not on the ladder's population. Other participants can hold any rank.`,
        collectorSchema: schema,
        allocation,
      },
      ladder: null,
    }
  }

  const polls = await readApexPolls(archiveDir, platform)
  if (Array.isArray(state?.seedPuuids) || polls.length > 0) {
    const ladder: LadderIndex = {
      polls,
      onLadderAt(puuid, startMs) {
        let latest: ApexPoll | null = null
        for (const poll of polls) {
          if (poll.atMs > startMs) break
          latest = poll
        }
        return latest === null ? null : latest.puuids.has(puuid)
      },
    }
    return {
      frame: {
        design: 'apex-ladder-seeded',
        label: `Ladder-seeded from ${platform} Master+ players`,
        description: `The collector took seed players from the ${platform} Master, Grandmaster and Challenger ladders and archived their recent ranked matches. The other nine players in each match can hold any rank. Rank at game time is checked only where an archived ladder poll precedes the game.`,
        collectorSchema: schema,
        allocation: null,
      },
      ladder: polls.length > 0 ? ladder : null,
    }
  }

  return {
    frame: {
      design: 'unspecified',
      label: `${platform} archive sample (sampling frame not recorded)`,
      description: 'The archive does not record how matches were chosen. Treat the population as unknown.',
      collectorSchema: schema,
      allocation: null,
    },
    ladder: null,
  }
}

export function defaultCaveat(frame: Omit<SamplingFrame, 'rankCheck'>): string {
  if (frame.design === 'apex-ladder-seeded') {
    return 'Seed players come from the Master+ ladder; the other participants can hold any rank. Not representative of all ranks or of all Master+ players.'
  }
  if (frame.design === 'rank-stratified') {
    return 'Tier weights follow the collector allocation, not the ladder population.'
  }
  return 'Sampling frame not recorded; representativeness is unknown.'
}

/**
 * Local secret for the opaque player key. The file must sit outside public assets and stay
 * out of version control (the default lives under the gitignored data/ directory).
 */
export async function loadOrCreatePlayerKeySecret(path: string): Promise<Buffer> {
  const resolved = resolve(path)
  if (resolved.split(sep).includes('public')) throw new Error(`Player key secret must not live under public assets: ${resolved}`)
  if (!existsSync(resolved)) {
    await mkdir(dirname(resolved), { recursive: true })
    await writeFile(resolved, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  }
  const hex = (await readFile(resolved, 'utf8')).trim()
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`Player key secret ${resolved} must hold 64 hex characters`)
  return Buffer.from(hex, 'hex')
}

/** Opaque, keyed player key (HMAC-SHA256 of the provider account id, 128 bits, base64url). */
export function playerKeyHasher(secret: Buffer): (puuid: string) => string {
  return puuid => createHmac('sha256', secret).update(puuid, 'utf8').digest('base64url').slice(0, 22)
}
