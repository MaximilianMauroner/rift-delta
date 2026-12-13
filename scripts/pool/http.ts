import type { IncomingMessage, ServerResponse } from 'node:http'
import { isPlatform, parseRiotId, type PoolLookupEvent } from '../../src/domains/champions/personal.ts'
import { LookupCache, LookupError, lookupPersonalHistory, MAX_LOOKUP_GAMES, RiotClient } from './lookup.ts'

export const POOL_LOOKUP_PATH = '/api/pool/lookup'
const BODY_LIMIT = 1024

export interface PoolLookupServer {
  /** RIOT_API_KEY from the server environment; the route answers 503 without it. */
  apiKey: string | undefined
  /** Gitignored cache directory, e.g. .cache/pool. */
  cacheDir: string
  client?: RiotClient
}

/**
 * Local-only personal lookup. POST {riotId, platform?, queue?, games?} answers NDJSON: progress lines,
 * then one result or error line. Only the development server mounts this route.
 */
export function createPoolLookupHandler(server: PoolLookupServer) {
  const client = server.client ?? (server.apiKey ? new RiotClient(server.apiKey) : undefined)
  const cache = new LookupCache(server.cacheDir)
  let inFlight: Promise<unknown> = Promise.resolve()

  return async function handlePoolRequest(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    if (url.pathname !== POOL_LOOKUP_PATH) return false
    response.setHeader('cache-control', 'private, no-store')
    response.setHeader('x-content-type-options', 'nosniff')
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'Use POST.' }, { allow: 'POST' })
    if (request.headers.origin && (!URL.canParse(request.headers.origin) || new URL(request.headers.origin).host !== url.host)) {
      return sendJson(response, 403, { error: 'Same-origin request required.' })
    }
    if (!client) return sendJson(response, 503, { error: 'RIOT_API_KEY is not set. Add it to .env and restart pnpm dev.' })

    let body: unknown
    try {
      body = await readBody(request)
    } catch (error) {
      return sendJson(response, 400, { error: error instanceof Error ? error.message : 'Invalid request.' })
    }
    const fields = body as { riotId?: unknown; platform?: unknown; queue?: unknown; games?: unknown }
    const parsed = typeof fields.riotId === 'string' ? parseRiotId(fields.riotId) : { ok: false as const, error: 'Enter a Riot ID.' }
    if (!parsed.ok) return sendJson(response, 400, { error: parsed.error })
    const queue = fields.queue
    if (queue !== undefined && queue !== 'Solo' && queue !== 'Flex' && queue !== 'Both') {
      return sendJson(response, 400, { error: 'Choose Solo, Flex or Both.' })
    }
    const platform = fields.platform
    if (platform !== undefined && !isPlatform(platform)) return sendJson(response, 400, { error: 'Choose a platform.' })
    const games = fields.games === undefined ? MAX_LOOKUP_GAMES : Number(fields.games)
    if (!Number.isInteger(games) || games < 1 || games > MAX_LOOKUP_GAMES) {
      return sendJson(response, 400, { error: `Games must be 1 to ${MAX_LOOKUP_GAMES}.` })
    }

    response.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' })
    const write = (event: PoolLookupEvent) => {
      if (!response.writableEnded) response.write(`${JSON.stringify(event)}\n`)
    }
    // One lookup at a time keeps the shared key's request order predictable.
    const run = inFlight.then(() => lookupPersonalHistory(
      { riotId: parsed.riotId, platform, games, queue },
      { client, cache, onProgress: write },
    ))
    inFlight = run.catch(() => undefined)
    try {
      write({ type: 'result', history: await run })
    } catch (error) {
      write(error instanceof LookupError
        ? { type: 'error', status: error.status, message: error.message }
        : { type: 'error', status: 500, message: 'The lookup failed. See the dev server console.' })
      if (!(error instanceof LookupError)) console.error('[pool] lookup failed:', error instanceof Error ? error.name : 'unknown error')
    }
    response.end()
    return true
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += Buffer.byteLength(chunk)
    if (size > BODY_LIMIT) {
      request.resume()
      throw new Error('Request is too large.')
    }
    chunks.push(Buffer.from(chunk))
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as unknown
  } catch {
    throw new Error('Send JSON.')
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): true {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  response.end(JSON.stringify(body))
  return true
}
