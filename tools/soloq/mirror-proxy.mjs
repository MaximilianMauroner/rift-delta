/**
 * Read-only HTTP view of the SoloQ match mirror for another machine of the same owner.
 *
 * It listens on 127.0.0.1 only. A client reaches it through an SSH tunnel:
 *   ssh -N -L 8791:127.0.0.1:8791 coding
 * It serves files below MIRROR_ROOT and nothing else, and it never writes.
 *
 *   GET  /health                      {"ok":true,"platforms":[...]}
 *   GET  /v1/list/<platform>          match IDs, one per line
 *   GET  /v1/file/<path below root>   one regular file
 *   POST /v1/tar/<platform>           body: match IDs, one per line (at most MAX_TAR_IDS);
 *                                     answer: a tar stream of <matchId>.json.gz in that order
 *
 * The tar route exists so that a client reads tens of thousands of small archives in a few
 * sequential streams. The archives are already gzip files, so this host does no compression.
 *
 * node tools/soloq/mirror-proxy.mjs   (MIRROR_ROOT, MIRROR_PROXY_PORT)
 */
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { access, readdir, realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const HOST = '127.0.0.1'
const DEFAULT_PORT = 8791
const MAX_TAR_IDS = 5000
const MAX_BODY_BYTES = 256 * 1024
const MAX_TAR_STREAMS = 2
const PLATFORM = /^[A-Z]{2,4}[0-9]?$/
const MATCH_ID = /^[A-Z]{2,4}[0-9]?_[0-9]{6,12}$/
const ARCHIVE_SUFFIX = '.json.gz'

export function parseMatchIds(body, platform) {
  const ids = body.split('\n').map((line) => line.trim()).filter(Boolean)
  if (ids.length === 0) return { error: 'The body must list match IDs, one per line' }
  if (ids.length > MAX_TAR_IDS) return { error: `At most ${MAX_TAR_IDS} match IDs per request` }
  const bad = ids.find((id) => !MATCH_ID.test(id) || !id.startsWith(`${platform}_`))
  if (bad !== undefined) return { error: `Not a ${platform} match ID: ${bad.slice(0, 40)}` }
  if (new Set(ids).size !== ids.length) return { error: 'The body lists a match ID twice' }
  return { ids }
}

/** The real path of `relative` when it is a regular file below `root`; otherwise null. */
export async function resolveBelowRoot(root, relative) {
  if (relative.includes('\0')) return null
  const candidate = resolve(root, relative)
  if (candidate !== root && !candidate.startsWith(root + sep)) return null
  try {
    const real = await realpath(candidate)
    if (!real.startsWith(root + sep)) return null
    return (await stat(real)).isFile() ? real : null
  } catch {
    return null
  }
}

export async function createMirrorProxy({ root, log = () => {} }) {
  const mirrorRoot = await realpath(root)
  let tarStreams = 0

  const send = (response, status, body, type = 'text/plain; charset=utf-8') => {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
    response.end(body)
  }

  async function platformDir(platform) {
    if (!PLATFORM.test(platform)) return null
    const dir = join(mirrorRoot, platform, 'matches')
    try {
      return (await stat(dir)).isDirectory() ? dir : null
    } catch {
      return null
    }
  }

  async function readBody(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) return null
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? '/', `http://${HOST}`)
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)

    if (request.method === 'GET' && url.pathname === '/health') {
      const entries = await readdir(mirrorRoot, { withFileTypes: true })
      const platforms = entries.filter((entry) => entry.isDirectory() && PLATFORM.test(entry.name)).map((entry) => entry.name).sort()
      return send(response, 200, JSON.stringify({ ok: true, platforms }), 'application/json')
    }

    if (request.method === 'GET' && parts[0] === 'v1' && parts[1] === 'list' && parts.length === 3) {
      const dir = await platformDir(parts[2])
      if (!dir) return send(response, 404, 'Unknown platform\n')
      const names = (await readdir(dir)).filter((name) => name.endsWith(ARCHIVE_SUFFIX)).sort()
      return send(response, 200, names.map((name) => name.slice(0, -ARCHIVE_SUFFIX.length)).join('\n') + '\n')
    }

    if (request.method === 'GET' && parts[0] === 'v1' && parts[1] === 'file' && parts.length > 2) {
      const file = await resolveBelowRoot(mirrorRoot, parts.slice(2).join('/'))
      if (!file) return send(response, 404, 'No such file\n')
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': (await stat(file)).size, 'cache-control': 'no-store' })
      createReadStream(file).on('error', () => response.destroy()).pipe(response)
      return undefined
    }

    if (request.method === 'POST' && parts[0] === 'v1' && parts[1] === 'tar' && parts.length === 3) {
      const dir = await platformDir(parts[2])
      if (!dir) return send(response, 404, 'Unknown platform\n')
      const body = await readBody(request)
      if (body === null) return send(response, 413, 'The body is too large\n')
      const parsed = parseMatchIds(body, parts[2])
      if (parsed.error) return send(response, 400, `${parsed.error}\n`)
      const names = parsed.ids.map((id) => id + ARCHIVE_SUFFIX)
      const missing = []
      for (const name of names) {
        try {
          await access(join(dir, name))
        } catch {
          missing.push(name)
        }
      }
      if (missing.length > 0) return send(response, 404, `Not in the mirror: ${missing.slice(0, 20).join(' ')}${missing.length > 20 ? ` and ${missing.length - 20} more` : ''}\n`)
      if (tarStreams >= MAX_TAR_STREAMS) return send(response, 429, `At most ${MAX_TAR_STREAMS} tar streams at a time\n`)
      tarStreams += 1
      const ioPriority = process.platform === 'linux' ? ['ionice', '-c', '2', '-n', '7'] : []
      const tar = spawn('nice', ['-n', '15', ...ioPriority, 'tar', '-cf', '-', '-C', dir, '--no-recursion', '-T', '-'])
      let released = false
      const release = () => {
        if (!released) {
          released = true
          tarStreams -= 1
        }
      }
      let stderr = ''
      tar.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000) })
      tar.on('error', (error) => { release(); log(`tar failed to start: ${error.message}`); response.destroy() })
      tar.on('close', (code) => {
        release()
        if (code === 0) {
          response.end()
        } else {
          log(`tar exited ${code}: ${stderr.trim()}`)
          response.destroy()
        }
      })
      response.on('close', () => { if (tar.exitCode === null) tar.kill('SIGTERM') })
      response.writeHead(200, { 'content-type': 'application/x-tar', 'x-archive-count': String(names.length), 'cache-control': 'no-store' })
      tar.stdout.pipe(response, { end: false })
      tar.stdin.end(names.join('\n') + '\n')
      return undefined
    }

    return send(response, request.method === 'GET' || request.method === 'POST' ? 404 : 405, 'Not found\n')
  }

  return createServer((request, response) => {
    const started = Date.now()
    response.on('close', () => log(`${request.method} ${request.url} ${response.statusCode} ${Date.now() - started}ms`))
    handle(request, response).catch((error) => {
      log(`error ${request.url}: ${error instanceof Error ? error.message : String(error)}`)
      if (response.headersSent) response.destroy()
      else send(response, 500, 'Internal error\n')
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.env.MIRROR_ROOT
  if (!root) {
    console.error('Set MIRROR_ROOT to the mirror directory')
    process.exit(2)
  }
  const port = Number(process.env.MIRROR_PROXY_PORT ?? DEFAULT_PORT)
  const server = await createMirrorProxy({ root, log: (line) => console.log(line) })
  server.listen(port, HOST, () => console.log(`mirror proxy: http://${HOST}:${port} serves ${root} read-only`))
}
