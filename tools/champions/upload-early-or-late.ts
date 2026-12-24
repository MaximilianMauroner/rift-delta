/**
 * Publishes the "Early or late?" curves to the production bucket, once per patch after a new fit.
 * Checks the file with the code that the page runs and saves the live copy next to it first.
 *
 * Usage, from a directory linked to the Railway project:
 *   railway run -s web -- tsx tools/champions/upload-early-or-late.ts <early-or-late.json> [--dry-run]
 */
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { S3Client } from '@aws-sdk/client-s3'
import { bucketConfigFromEnv, createBucketClient } from '../../scripts/railway-bucket.mjs'
import { parseEarlyOrLate } from '../../src/domains/champions/earlyOrLate.ts'
import { put, readLive, type Bucket } from './upload.ts'

const KEY = 'early-or-late.json'

export async function uploadEarlyOrLate(bucket: Bucket, file: string, { dryRun = false } = {}) {
  const data = parseEarlyOrLate(JSON.parse(await readFile(file, 'utf8')))
  const live = await readLive(bucket, KEY)
  const previous = live && parseEarlyOrLate(JSON.parse(live.text))
  if (previous && Date.parse(data.createdAt) <= Date.parse(previous.createdAt)) {
    throw new Error(`Not published. These curves (${data.createdAt}) are not newer than the live ones (${previous.createdAt}).`)
  }
  const body = Buffer.from(JSON.stringify(data))
  const result = { games: data.games, bytes: body.length, replaces: previous?.createdAt ?? null, published: !dryRun }
  if (dryRun) return result
  if (live) await writeFile(file + '.previous', live.text)
  // Fails instead of overwriting when another run published in the meantime.
  const failure = await put(bucket, KEY, body, live ? { IfMatch: live.etag } : { IfNoneMatch: '*' })
    .then(() => null, (error: unknown) => error)
  // A lost response makes the retry fail although the first write went through, so the stored file decides.
  if ((await readLive(bucket, KEY))?.text !== body.toString()) {
    throw new Error(`Not published. ${KEY} could not be written.`, { cause: failure })
  }
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const flags = args.filter(arg => arg.startsWith('--'))
  const [file, ...rest] = args.filter(arg => !arg.startsWith('--'))
  if (!file || rest.length || flags.some(flag => flag !== '--dry-run')) {
    throw new Error('Usage: tsx tools/champions/upload-early-or-late.ts <early-or-late.json> [--dry-run]')
  }
  const config = bucketConfigFromEnv()
  const client = createBucketClient(config) as S3Client | null
  if (!config.enabled || !client) throw new Error('Bucket credentials are missing. Run this through railway run -s web.')
  console.log(JSON.stringify(await uploadEarlyOrLate(
    { client, name: config.bucket, prefix: `${config.prefix}/data/champions/` }, resolve(file), { dryRun: flags.length > 0 },
  )))
}
