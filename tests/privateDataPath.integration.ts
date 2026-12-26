import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { after, before } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createSessionToken, SESSION_COOKIE } from '../scripts/dps/auth/session.ts'

// The real web server in front of the real data service. All data is made up.
const binary = process.env.RANKING_NATIVE_HTTP_BINARY
assert.ok(binary, 'Build platform-api and set RANKING_NATIVE_HTTP_BINARY')

process.env.PROTOTYPE_ACCESS_PASSWORD = 'made-up-password'
process.env.PROTOTYPE_SESSION_SECRET = 'made-up-session-secret-0123456789'

const SECRET = 'made-up private value'
const PUBLIC = 'made-up public value'
const DIGEST = 'a'.repeat(64)
const FILES = {
  'ranking-summary.json': PUBLIC,
  'scopes/index.json': PUBLIC,
  'scopes/a b.json': PUBLIC,
  'scopes/100% Team.json': PUBLIC,
  'championship/x.json': PUBLIC,
  'champions/index.json': SECRET,
  'champions/EUW1/7d/index.json': SECRET,
  'game-state/scaling.json': SECRET,
}
const encodeAll = (text: string) => [...text].map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')

/** Other spellings of private paths. None may ever return the file without a session. */
const ALIASES = [
  '/data/%63hampions/index.json',
  '/data/champion%73/index.json',
  '/data/%67ame-state/scaling.json',
  '/data/game%2dstate/scaling.json',
  '/data/game%2Dstate/scaling.json',
  `/data/${encodeAll('champions')}/index.json`,
  `/data/${encodeAll('game-state')}/scaling.json`,
  `/data/${encodeAll('game-state').toUpperCase()}/scaling.json`,
  '/%64ata/champions/index.json',
  '/data/%2563hampions/index.json',
  '/data/%252563hampions/index.json',
  '/data/champions%2findex.json',
  '/data/champions%2Findex.json',
  '/data/champions%252findex.json',
  '/data%2fchampions%2findex.json',
  '/data/champions%5cindex.json',
  '/data/scopes/../%63hampions/index.json',
  '/data/scopes/%2e%2e/%63hampions/index.json',
  '/data/scopes%2f..%2fchampions/index.json',
  '/data/./%63hampions/index.json',
  '/data//%63hampions/index.json',
  '//host/data/%63hampions/index.json',
  'http://host/data/%63hampions/index.json',
  '/data/%63hampions/EUW1/7d/index.json',
  '/data/%63hampions/index.json?v=g1',
  '/data/%63hampions/index.json?delivery=proxy',
]

let root = ''
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'private-path-'))
  await mkdir(join(root, 'dist'))
  await writeFile(join(root, 'dist/index.html'), '<!doctype html><p>app</p>')
  for (const [path, text] of Object.entries(FILES)) {
    const file = join(root, 'data', path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ value: text }))
  }
  await mkdir(join(root, 'summary-only'))
  await writeFile(join(root, 'summary-only/ranking-summary.json'), JSON.stringify({ value: PUBLIC }))
})
after(() => rm(root, { recursive: true, force: true }))

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

async function serve(dataDir: string, env: Record<string, string> = {}) {
  const reservation = createServer()
  const port = await listen(reservation)
  await new Promise((done) => reservation.close(done))
  const child = spawn(process.execPath, ['scripts/start-serving.mjs'], {
    env: {
      ...process.env, RANKING_NATIVE_HTTP_BINARY: binary, HOST: '127.0.0.1', PORT: String(port),
      RAILWAY_DIST_DIR: join(root, 'dist'), RANKING_PUBLIC_DATA_DIR: dataDir,
      RANKING_BUCKET_NAME: '', RANKING_BUCKET_ENDPOINT: '', RANKING_BUCKET_ACCESS_KEY_ID: '', RANKING_BUCKET_SECRET_ACCESS_KEY: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += String(chunk) })
  child.stderr.on('data', (chunk) => { output += String(chunk) })
  for (let attempt = 0; ; attempt++) {
    assert.equal(child.exitCode, null, output)
    assert.ok(attempt < 600, output)
    if (await read(port, '/api/live').then((live) => live.status === 200, () => false)) break
    await delay(50)
  }
  return {
    port,
    async close() {
      child.kill('SIGTERM')
      if (child.exitCode === null) await once(child, 'exit')
    },
  }
}

/** Sends the target exactly as written. fetch would normalize it. */
function read(port: number, path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; cache: string; body: string }>((done, fail) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (incoming) => {
      let body = ''
      incoming.on('data', (chunk) => { body += String(chunk) })
      incoming.once('error', fail)
      incoming.once('end', () => done({ status: incoming.statusCode!, cache: incoming.headers['cache-control'] ?? '', body }))
    })
    outgoing.once('error', fail)
    outgoing.end()
  })
}

async function leaks(port: number) {
  const found: string[] = []
  for (const path of ALIASES) for (const method of ['GET', 'HEAD']) {
    const result = await read(port, path, {}, method)
    if (result.body.includes(SECRET) || (result.status < 400 && !result.body.includes('<p>app</p>'))) found.push(`${method} ${path} -> ${result.status}`)
  }
  return found
}

test('no spelling of a private path on disk is served without a session', async () => {
  const server = await serve(join(root, 'data'))
  try {
    assert.equal((await read(server.port, '/data/champions/index.json')).status, 401)
    assert.deepEqual(await leaks(server.port), [])

    const cookie = `${SESSION_COOKIE}=${await createSessionToken()}`
    for (const path of ['/data/champions/index.json', '/data/%63hampions/index.json']) {
      const signedIn = await read(server.port, path, { cookie })
      assert.equal(signedIn.status, 200)
      assert.ok(signedIn.body.includes(SECRET))
      assert.equal(signedIn.cache, 'private, no-cache', 'shared caches never keep private data, however it is spelled')
    }
    for (const path of ['/data/scopes/index.json', '/data/%73copes/index.json', '/data/scopes/a%20b.json', '/data/scopes/100%25%20Team.json', '/data/championship/x.json']) {
      const open = await read(server.port, path)
      assert.equal(open.status, 200, path)
      assert.ok(open.body.includes(PUBLIC), path)
    }
    for (const path of [`/data/%6fbjects/sha256/${DIGEST}`, `/data/objects%2fsha256%2f${DIGEST}`, `/data/objects/%73ha256/${DIGEST}`, `/data/%256fbjects/sha256/${DIGEST}`]) {
      assert.equal((await read(server.port, path)).status, 400, path)
    }
  } finally { await server.close() }
})

test('no spelling of a private path in the bucket is served without a session', async () => {
  const keys: string[] = []
  const bucket = createServer((incoming, response) => {
    // One decode, as S3 does.
    const key = decodeURIComponent(new URL(incoming.url!, 'http://bucket').pathname).replace('/fixture/rankings/data/', '')
    keys.push(key)
    const text = FILES[key as keyof typeof FILES]
    if (!text) { response.statusCode = 404; response.end(); return }
    const body = JSON.stringify({ value: text })
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), etag: '"fixture"' })
    response.end(incoming.method === 'HEAD' ? undefined : body)
  })
  const bucketPort = await listen(bucket)
  const server = await serve(join(root, 'summary-only'), {
    RANKING_BUCKET_NAME: 'fixture', RANKING_BUCKET_ENDPOINT: `http://127.0.0.1:${bucketPort}`, RANKING_BUCKET_PREFIX: 'rankings',
    RANKING_BUCKET_ACCESS_KEY_ID: 'made-up', RANKING_BUCKET_SECRET_ACCESS_KEY: 'made-up', RANKING_BUCKET_FORCE_PATH_STYLE: 'true',
  })
  try {
    const open = await read(server.port, '/data/scopes/index.json')
    assert.ok(open.body.includes(PUBLIC), `the fixture bucket is really used: ${open.status} ${open.body}`)
    assert.ok(keys.includes('scopes/index.json'))
    assert.deepEqual(await leaks(server.port), [])
  } finally {
    await server.close()
    bucket.closeAllConnections()
    await new Promise((done) => bucket.close(done))
  }
})
