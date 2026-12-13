import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { PLATFORMS } from '../../src/domains/champions/personal.ts'
import {
  convertArchiveToChampions, extractMatchFromArchiveFile, normalizeArchiveMatch, parsePatchMajorMinor,
  type RawMatch,
} from './convert-archive.ts'
import { publishChampions } from './publish.ts'

const inputSchema = z.strictObject({
  platform: z.enum(PLATFORMS),
  archives: z.array(z.string().min(1)).min(1),
  samplesDir: z.string().optional(),
})
const configSchema = z.strictObject({
  inputs: z.array(inputSchema).min(1),
  asOf: z.iso.datetime(),
  minGames: z.int().positive(),
  playerKeySecretPath: z.string().min(1),
  outputDir: z.string().min(1),
})
type Input = z.infer<typeof inputSchema>
type BuildOptions = Omit<z.infer<typeof configSchema>, 'inputs'>

interface Game {
  file: string
  patch: string
  start: number
  held: 'euw1624' | 'afterCutoff' | 'december12' | 'invalidCreation' | 'outsideAsOf' | null
}

const day = 86_400_000
const december12 = Date.UTC(2026, 11, 12)
const createdCutoff = 1797070329045
const iso = (ms: number) => new Date(ms).toISOString()

function holdout(platform: Input['platform'], patch: string, start: number, created: unknown, asOf: number): Game['held'] {
  if (platform === 'EUW1' && patch === '16.24') return 'euw1624'
  if (typeof created !== 'number' || !Number.isSafeInteger(created) || created <= 0) return 'invalidCreation'
  if (created > createdCutoff) return 'afterCutoff'
  const onDec12 = (ms: number) => ms >= december12 && ms < december12 + day
  if (platform !== 'EUW1' && (onDec12(created) || onDec12(start))) return 'december12'
  return start >= asOf ? 'outsideAsOf' : null
}

export async function scanGames({ platform, archives }: Input, asOf: number) {
  const seenMatchIds = new Set<string>()
  const games: Game[] = []
  for (const archive of archives) {
    const dir = resolve(archive, 'matches')
    const files = (await readdir(dir)).filter(f => /\.json(\.gz)?$/.test(f)).sort()
    for (let i = 0; i < files.length; i += 4) {
      const batch = files.slice(i, i + 4).map(f => join(dir, f))
      const matches = await Promise.all(batch.map(extractMatchFromArchiveFile))
      for (const [j, raw] of matches.entries()) {
        const info = (raw as RawMatch | null)?.info
        if (info?.mapId !== 11 || typeof info.gameVersion !== 'string') continue
        const patch = parsePatchMajorMinor(info.gameVersion)
        if (!patch) continue
        const normalized = normalizeArchiveMatch(raw, {
          scope: { platform, patch, queueId: 420, population: 'solo-queue' },
          seenMatchIds, minDurationSeconds: 300,
        })
        if (normalized.status !== 'kept') continue
        const start = Date.parse(normalized.match.startedAt)
        const held = holdout(platform, patch, start, info.gameCreation, asOf)
        games.push({ file: batch[j]!, start, patch, held })
      }
    }
  }
  return games
}

export function scopes(games: Game[], asOf: number) {
  const patches = [...new Set(games.map(game => game.patch))].sort()
  return [
    ...([7, 30] as const).map(days => {
      const start = asOf - days * day
      return {
        kind: days === 7 ? '7d' : '30d', patch: null,
        window: { start: iso(start), end: iso(asOf) },
        games: games.filter(game => game.start >= start && game.start < asOf),
      }
    }),
    ...patches.map(patch => ({
      kind: 'patch', patch, window: undefined, games: games.filter(game => game.patch === patch),
    })),
  ]
}

export async function buildSet(options: BuildOptions, input: Input, scope: ReturnType<typeof scopes>[number]) {
  const { platform } = input
  const { asOf, minGames, outputDir, playerKeySecretPath } = options
  const { kind, patch, window } = scope
  const heldOutReasons = { euw1624: 0, afterCutoff: 0, december12: 0, invalidCreation: 0, outsideAsOf: 0 }
  const eligible = scope.games.filter(game => {
    if (game.held) heldOutReasons[game.held]++
    return !game.held
  })
  const patches = [...new Set(eligible.map(game => game.patch))].sort()
  let first = Infinity
  let last = -Infinity
  for (const game of eligible) {
    first = Math.min(first, game.start)
    last = Math.max(last, game.start)
  }
  const available = eligible.length >= minGames
  const path = `${platform}/${patch ?? kind}`
  const url = `/data/champions/${path}`
  const row = {
    platform, kind, patch, asOf, patches, window,
    firstStart: eligible.length ? iso(first) : null,
    lastStart: eligible.length ? iso(last) : null,
    eligibleGames: eligible.length, heldOutGames: scope.games.length - eligible.length, heldOutReasons,
    available, reason: available ? null : `Fewer than ${minGames} eligible games.`,
    indexUrl: available ? `${url}/index.json` : null,
  }
  if (!available) return row

  const scratch = join(tmpdir(), 'agent-scratch/rift-delta/champion-windows')
  await mkdir(scratch, { recursive: true })
  const temp = await mkdtemp(join(scratch, 'set-'))
  try {
    const normalizedInput = join(temp, 'games.ndjson')
    const cohort = { platform, patch: patches.join(', ') }
    const meta = await convertArchiveToChampions({
      ...cohort, archiveDir: input.archives[0]!, outputPath: normalizedInput,
      samplesDir: input.samplesDir, playerKeySecretPath, collectedAt: asOf,
      sourceId: `${platform}-${patch ?? kind}`,
      selection: { files: eligible.map(game => game.file), patches, window },
    })
    if (meta.archiveStats.matchesKept !== eligible.length) throw new Error(`Archive changed during build of ${path}`)
    await publishChampions({
      ...cohort, normalizedInput, outputDir: join(outputDir, path), detailBaseUrl: `${url}/champions`,
    })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
  return row
}

export async function writeInventory(options: BuildOptions, sets: Awaited<ReturnType<typeof buildSet>>[]) {
  const { outputDir, asOf, minGames } = options
  const inventory = { asOf, minGames, createdCutoff, sets }
  await writeFile(join(outputDir, 'inventory.json'), JSON.stringify(inventory, null, 2) + '\n')
  const files = await readdir(outputDir, { recursive: true, withFileTypes: true })
  const paths = files.filter(f => f.isFile()).map(f => join(f.parentPath, f.name)).sort()
  const hashes = []
  for (const file of paths) {
    const hash = createHash('sha256').update(await readFile(file)).digest('hex')
    hashes.push(`${hash}  ${relative(outputDir, file)}`)
  }
  await writeFile(join(outputDir, 'SHA256SUMS'), hashes.join('\n') + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const config = configSchema.parse(JSON.parse(await readFile(process.argv[2]!, 'utf8')))
  const asOf = Date.parse(config.asOf)
  if (new Set(config.inputs.map(input => input.platform)).size !== config.inputs.length) {
    throw new Error('Group all archives for the same platform in one input')
  }
  await mkdir(config.outputDir)
  const sets = []
  for (const input of config.inputs) {
    for (const scope of scopes(await scanGames(input, asOf), asOf)) {
      sets.push(await buildSet(config, input, scope))
    }
  }
  await writeInventory(config, sets)
}
