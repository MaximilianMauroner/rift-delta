/**
 * Publishes a finished windows.ts build to the production bucket.
 *
 * The bucket holds two copies, a/ and b/. Each run fills the copy that is not live, checks every
 * stored file and only then points inventory.json at it. The other copy stays as it was, so putting
 * the previous inventory.json back undoes a publication. Nothing is deleted.
 *
 * Usage, from a directory linked to the Railway project:
 *   railway run -s web -- tsx tools/champions/upload.ts <buildDir> [--dry-run] [--force]
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { mapBucketObjects } from '../../scripts/bucket-object-concurrency.mjs'
import { bucketConfigFromEnv, createBucketClient } from '../../scripts/railway-bucket.mjs'
import { sendPutWithRetry } from '../../scripts/s3-put-retry.mjs'
import { parseInventory } from '../../src/domains/champions/inventory.ts'
import { parsePublishedChampionsIndex } from '../../src/domains/champions/published.ts'

type Inventory = { asOf: string; minGames: number; sets: ReturnType<typeof parseInventory> }
type Slot = 'a' | 'b'
export interface Bucket { client: S3Client; name: string; prefix: string }

/** A region may lose this share of its 30-day games between runs before the upload stops for a look. */
const MAX_SHRINK = 0.25
const hash = (algorithm: string, body: Buffer) => createHash(algorithm).update(body).digest('hex')

function readInventory(text: string): Inventory {
  const inventory = JSON.parse(text) as Inventory
  parseInventory(inventory)
  return inventory
}

export const liveSlot = (inventory: Inventory | null): Slot | null => {
  const url = inventory?.sets.find(set => set.indexUrl)?.indexUrl
  return (/^\/data\/champions\/([ab])\//.exec(url ?? '')?.[1] ?? null) as Slot | null
}

/** Reasons not to replace the live statistics with this build. */
export function uploadProblems(next: Inventory, live: Inventory | null): string[] {
  const problems: string[] = []
  if (!next.sets.some(set => set.available)) problems.push('The build has no period with enough games.')
  if (!live) return problems
  if (Date.parse(next.asOf) <= Date.parse(live.asOf)) problems.push(`The build (${next.asOf}) is not newer than the live one (${live.asOf}).`)
  for (const old of live.sets.filter(set => set.weighted)) {
    const set = next.sets.find(set => set.platform === old.platform && set.kind === old.kind && set.patch === old.patch)
    if (set?.available && !set.weighted) problems.push(`${old.platform} ${old.patch ?? old.kind} would lose its rank weights.`)
  }
  for (const old of live.sets.filter(set => set.kind === '30d' && set.available)) {
    const games = next.sets.find(set => set.platform === old.platform && set.kind === '30d' && set.available)?.eligibleGames ?? 0
    if (games < old.eligibleGames * (1 - MAX_SHRINK)) {
      problems.push(`${old.platform} would drop from ${old.eligibleGames} to ${games} games over 30 days.`)
    }
  }
  return problems
}

/** Rewrites the build's addresses to one copy and checks it with the code that the page runs. */
export async function prepareUpload(buildDir: string, slot: Slot) {
  const source = readInventory(await readFile(join(buildDir, 'inventory.json'), 'utf8'))
  const move = (url: string) => url.replace('/data/champions/', `/data/champions/${slot}/`)
  const inventory: Inventory = {
    ...source,
    sets: source.sets.map(set => ({ ...set, indexUrl: set.indexUrl && move(set.indexUrl) })),
  }
  parseInventory(inventory)
  const files: Array<{ key: string; read: () => Promise<Buffer> }> = []
  for (const set of source.sets) {
    if (!set.available) continue
    const directory = `${set.platform}/${set.patch ?? set.kind}`
    const index = JSON.parse(await readFile(join(buildDir, directory, 'index.json'), 'utf8'))
    index.detailBaseUrl = move(index.detailBaseUrl)
    const parsed = parsePublishedChampionsIndex(index)
    if (parsed.meta.coverage.distinctGames !== set.eligibleGames) throw new Error(`${directory}: the index and the inventory disagree on the game count.`)
    files.push({ key: `${slot}/${directory}/index.json`, read: async () => Buffer.from(JSON.stringify(index)) })
    const details = (await readdir(join(buildDir, directory, 'champions'))).filter(name => name.endsWith('.json'))
    if (!details.length) throw new Error(`${directory}: no champion files.`)
    for (const name of details) {
      files.push({ key: `${slot}/${directory}/champions/${name}`, read: () => readFile(join(buildDir, directory, 'champions', name)) })
    }
  }
  return { inventory, files }
}

async function listEtags({ client, name, prefix }: Bucket, directory: string) {
  const etags = new Map<string, string>()
  let token: string | undefined
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: name, Prefix: prefix + directory, ContinuationToken: token }))
    for (const object of page.Contents ?? []) etags.set(object.Key!.slice(prefix.length), object.ETag!.replaceAll('"', ''))
    token = page.NextContinuationToken
  } while (token)
  return etags
}

export async function readLive({ client, name, prefix }: Bucket, key = 'inventory.json') {
  try {
    const object = await client.send(new GetObjectCommand({ Bucket: name, Key: prefix + key }))
    return { text: await object.Body!.transformToString(), etag: object.ETag }
  } catch (error) {
    if ((error as Error).name === 'NoSuchKey') return null
    throw error
  }
}

export const put = ({ client, name, prefix }: Bucket, key: string, body: Buffer, options: object) => sendPutWithRetry({
  client,
  body: () => body,
  command: (content: Buffer) => new PutObjectCommand({
    Bucket: name, Key: prefix + key, Body: content, ContentType: 'application/json; charset=utf-8', ...options,
  }),
})

export async function upload(bucket: Bucket, buildDir: string, { dryRun = false, force = false } = {}) {
  const live = await readLive(bucket)
  const liveInventory = live && readInventory(live.text)
  const slot: Slot = liveSlot(liveInventory) === 'a' ? 'b' : 'a'
  const { inventory, files } = await prepareUpload(buildDir, slot)
  const problems = uploadProblems(inventory, liveInventory)
  if (problems.length && !force) throw new Error(`Not published. ${problems.join(' ')}`)

  const stored = await listEtags(bucket, `${slot}/`)
  let sent = 0
  let bytes = 0
  const expected = await mapBucketObjects(files, async ({ key, read }: (typeof files)[number]) => {
    const plain = await read()
    const body = gzipSync(plain)
    const md5 = hash('md5', body)
    if (stored.get(key) !== md5) {
      sent++
      bytes += body.length
      if (!dryRun) {
        await put(bucket, key, body, {
          ContentEncoding: 'gzip', Metadata: { 'semantic-bytes': String(plain.length), sha256: hash('sha256', plain) },
        })
      }
    }
    return [key, md5] as const
  })
  const result = { slot, files: files.length, sent, bytes, asOf: inventory.asOf, published: !dryRun }
  if (dryRun) return result

  const after = await listEtags(bucket, `${slot}/`)
  const wrong = expected.filter(([key, md5]: readonly [string, string]) => after.get(key) !== md5)
  if (wrong.length) throw new Error(`Not published. ${wrong.length} stored files differ from the build, e.g. ${wrong[0]![0]}.`)
  if (live) await writeFile(join(buildDir, '..', 'previous-inventory.json'), live.text)
  const body = Buffer.from(JSON.stringify(inventory))
  // Fails instead of overwriting when another run published in the meantime.
  const failure = await put(bucket, 'inventory.json', body, live ? { IfMatch: live.etag } : { IfNoneMatch: '*' })
    .then(() => null, (error: unknown) => error)
  // A lost response makes the retry fail although the first write went through, so the stored file decides.
  if ((await readLive(bucket))?.text !== body.toString()) {
    throw new Error('Not published. inventory.json could not be replaced.', { cause: failure })
  }
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const flags = new Set(args.filter(arg => arg.startsWith('--')))
  const [buildDir, ...rest] = args.filter(arg => !arg.startsWith('--'))
  if (!buildDir || rest.length || [...flags].some(flag => flag !== '--dry-run' && flag !== '--force')) {
    throw new Error('Usage: tsx tools/champions/upload.ts <buildDir> [--dry-run] [--force]')
  }
  const config = bucketConfigFromEnv()
  const client = createBucketClient(config) as S3Client | null
  if (!config.enabled || !client) throw new Error('Bucket credentials are missing. Run this through railway run -s web.')
  const result = await upload(
    { client, name: config.bucket!, prefix: `${config.prefix}/data/champions/` },
    resolve(buildDir),
    { dryRun: flags.has('--dry-run'), force: flags.has('--force') },
  )
  console.log(JSON.stringify(result))
}
