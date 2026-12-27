import { GetObjectCommand } from '@aws-sdk/client-s3'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertProPublication, parseProPublication } from '../src/domains/rankings/build.ts'
import { bucketConfigFromEnv, bucketKey, createBucketClient, uploadFile, type BucketClient, type BucketStorageConfig } from './railway-bucket.mjs'

/** Digest of the Pro file that sets Power. Unset it to publish the built-in ratings again. */
export const PRO_MODEL_ENV = 'RANKING_PRO_MODEL_SHA256'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const releaseKey = (digest: string) => `pro-models/${digest}.json`

function parseUsable(bytes: Buffer) {
  const pro = parseProPublication(bytes.toString('utf8'))
  assertProPublication(pro, Date.now())
  return pro
}

/** Fails instead of falling back, so a missing or damaged file never swaps the published ratings. */
export async function loadProModel({ env = process.env, config, client }: {
  env?: NodeJS.ProcessEnv
  config: BucketStorageConfig
  client: BucketClient | undefined
}) {
  const digest = env[PRO_MODEL_ENV]?.trim()
  if (!digest) return undefined
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`${PRO_MODEL_ENV} must be a lowercase SHA-256 digest`)
  if (!client) throw new Error(`${PRO_MODEL_ENV} needs the ranking bucket`)
  const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: bucketKey(config, releaseKey(digest)) })) as { Body: { transformToByteArray(): Promise<Uint8Array> } }
  const bytes = Buffer.from(await object.Body.transformToByteArray())
  if (sha256(bytes) !== digest) throw new Error(`The stored Pro file does not match ${PRO_MODEL_ENV}`)
  // The file's own hash covers only the trained weights. Its digest makes every new file a new model.
  return { ...parseUsable(bytes), modelConfigHash: digest }
}

/** Stores the file under its digest. Nothing uses it until PRO_MODEL_ENV names that digest. */
export async function uploadProModel(path: string, { config, client }: { config: BucketStorageConfig; client: BucketClient }) {
  const bytes = await readFile(path)
  parseUsable(bytes)
  const digest = sha256(bytes)
  await uploadFile(client, config, path, releaseKey(digest), { digest })
  return digest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, path] = process.argv.slice(2)
  if (command !== 'upload' || !path) throw new Error('Usage: pro-model-release.ts upload <pro.json>')
  const config = bucketConfigFromEnv()
  const client = createBucketClient(config)
  if (!config.enabled || !client) throw new Error('The ranking bucket is not configured')
  console.log(`${PRO_MODEL_ENV}=${await uploadProModel(resolve(path), { config, client })}`)
}
