import { modeForPath } from '../src/shared/routes.ts'
import { createBlindPicksService, isBlindPicksPath } from './champion-blind-picks.ts'
import { handleDpsRequest, isPrivateDataPath, PRIVATE_DATA_CACHE_CONTROL } from './dps/http.ts'
import { SESSION_COOKIE, verifySessionToken } from './dps/auth/session.ts'
import { createReadStream } from 'node:fs'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { normalize, resolve, sep } from 'node:path'
import { createPoolLookupHandler, POOL_LOOKUP_PATH } from './pool/http.ts'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip, gzip as gzipCallback } from 'node:zlib'
import { promisify } from 'node:util'
import {
  bucketConfigFromEnv,
  contentTypeForPath,
  createBucketClient,
  createServingObjectCache,
  getBucketObject,
  headBucketObject,
  preparePresignedBucketDelivery,
  readBucketJson,
  readActiveContentAddressedGeneration,
} from './railway-bucket.mjs'
const gzipAsync = promisify(gzipCallback)
import { canonicalJsonFor, canonicalPublicLogicalPath } from './public-artifact-storage.mjs'
import {
  injectHomepagePrerender,
  loadHomepagePrerenderSnapshot,
  publicPathForDataUrl,
  renderHomepagePrerenderSnapshot,
  renderSitemapFromManifest,
} from './seo-prerender.ts'
import { collectLeaguepediaTournamentFeed, createTournamentFeedService } from './leaguepedia-tournament-feed.ts'
import { proxyNativeData } from './native-data-proxy.mjs'
import { classifyInferenceRoute, createModelInferenceSupervisor } from './model-inference-supervisor.mjs'
import { requestClientIp, requiresSession, sessionTokenFromCookie, trustedProxyHops } from './railway-request-guards.mjs'

const port = Number(process.env.PORT ?? 4173)
const host = process.env.HOST ?? '0.0.0.0'
const distDir = resolve(process.env.RAILWAY_DIST_DIR ?? 'dist')
const publicDataDir = resolve(process.env.RANKING_PUBLIC_DATA_DIR ?? 'public/data')
const artifactsDir = resolve(process.env.MODEL_ARTIFACTS_DIR ?? publicDataDir)
const inferenceOrigin = process.env.MODEL_INFERENCE_ORIGIN ?? 'http://127.0.0.1:4175'
const tournamentDataDir = resolve(process.env.TOURNAMENT_PUBLIC_DATA_DIR ?? 'public/tournament-data')
const refreshMode = process.env.RANKING_REFRESH_MODE === 'shadow' ? 'shadow' : 'gated'
const dataCacheControl = process.env.RANKING_DATA_CACHE_CONTROL ?? 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800, stale-if-error=604800'
const dataManifestCacheControl = process.env.RANKING_DATA_MANIFEST_CACHE_CONTROL ?? 'public, max-age=0, s-maxage=300, stale-while-revalidate=3600, stale-if-error=86400'
const htmlCacheControl = process.env.RANKING_HTML_CACHE_CONTROL ?? 'no-store'
// Railway's edge appends one X-Forwarded-For entry. Set to 0 when the server is reached without a proxy.
const proxyHops = trustedProxyHops(process.env.TRUSTED_PROXY_HOPS, 1)
const serverDrainTimeoutMs = positiveIntegerOrDefault(process.env.SERVER_DRAIN_TIMEOUT_MS, 30_000)
const presignedDeliveryThresholdBytes = positiveIntegerOrDefault(
  process.env.RANKING_PRESIGNED_DELIVERY_THRESHOLD_BYTES,
  65_536,
)
// A local feed.json (fixture or manual rollback) replaces the live Leaguepedia feed and health.
// Without it, a leftover local health file is ignored.
const LIVE_TOURNAMENT_PATHS = new Set(['feed.json', 'feed.json.health.json'])
const tournamentFeedService = createTournamentFeedService({
  collect: () => collectLeaguepediaTournamentFeed({ baseUrl: process.env.LEAGUEPEDIA_CARGO_EXPORT_URL || undefined }),
})
const bucketConfig = bucketConfigFromEnv()
const bucketClient = createBucketClient(bucketConfig)
const bucketStorage = { config: bucketConfig, client: bucketClient, servingCache: createServingObjectCache() }
const modelSupervisor = createModelInferenceSupervisor({
  env: process.env,
  externalOrigin: inferenceOrigin,
})
const modelSyncIntervalMs = positiveIntegerOrDefault(process.env.MODEL_ARTIFACT_SYNC_INTERVAL_MS, 15 * 60 * 1000)
let modelSyncTimer
if (modelSupervisor.artifactManager.bucketEnabled) {
  void modelSupervisor.artifactManager.sync().catch((error) => {
    console.warn(`Initial model artifact sync failed: ${error instanceof Error ? error.message : String(error)}`)
  })
  modelSyncTimer = setInterval(() => {
    void modelSupervisor.artifactManager.sync().catch((error) => {
      console.warn(`Periodic model artifact sync failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }, modelSyncIntervalMs)
  modelSyncTimer.unref?.()
}
const handlePoolLookup = createPoolLookupHandler({
  apiKey: process.env.RIOT_API_KEY || undefined,
  cacheDir: process.env.POOL_CACHE_DIR ? resolve(process.env.POOL_CACHE_DIR) : resolve(tmpdir(), 'rift-delta-pool-cache'),
})
const readBlindPicks = createBlindPicksService(readChampionData)
let crawlerSnapshotCache
let localCrawlerSnapshotCache
let indexHtmlCache
let sitemapCache
const appShellCache = new Map()
const BUCKET_READINESS_CACHE_TTL_MS = 5_000
let bucketReadinessCache
const SCHEDULER_STATUS_CACHE_TTL_MS = 15_000
let schedulerStatusCache

const server = createServer(async (request, response) => {
  try {
    const rawPathname = rawRequestPathname(request.url)
    const canonicalPresignedPath = isImmutableDataObjectPath(rawPathname)
    const encodedPresignedPath = isEncodedContentAddressedRequestPath(rawPathname)
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)

    if (await handleDpsRequest(request, response)) return

    const setup = url.pathname.startsWith('/api/champion-setup/')
    // Checked before proxyInference so unauthenticated requests never wake the model child.
    if (requiresSession(url.pathname)) {
      if (!await verifySessionToken(sessionTokenFromCookie(request.headers.cookie, SESSION_COOKIE))) {
        sendJson(response, 401, { ok: false, error: { code: 'unauthorized', message: 'Coach sign-in required.' } })
        return
      }
    }
    if (url.pathname === POOL_LOOKUP_PATH) {
      await handlePoolLookup(request, response)
      return
    }
    if (/^\/api\/(models|coach|pro)\//.test(url.pathname)) {
      await proxyInference(request, response, url)
      return
    }

    if (url.pathname === '/api/live') {
      sendJson(response, 200, { ok: true, commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? null })
      return
    }

    if (url.pathname === '/api/ready') {
      const readiness = await readinessStatus()
      sendJson(response, readiness.ok ? 200 : 503, readiness)
      return
    }

    if (url.pathname === '/api/scheduler') {
      sendJson(response, 200, await schedulerStatus())
      return
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { ok: false, error: 'Method not allowed' })
      return
    }

    if (setup || isPrivateDataPath(url.pathname) || url.pathname.startsWith('/data/pro/')) {
      const relativePath = setup ? 'champions/setup/' + url.pathname.slice('/api/champion-setup/'.length) : url.pathname.slice(6)
      const cacheControl = url.pathname.startsWith('/data/pro/') ? dataManifestCacheControl : PRIVATE_DATA_CACHE_CONTROL
      if (await tryServeFile(response, artifactsDir, relativePath, {
        cacheControl, headOnly: request.method === 'HEAD', requestHeaders: request.headers,
      })) return
      if (setup) {
        sendJson(response, 404, { ok: false, error: 'Not found' })
        return
      }
      if (isBlindPicksPath(url.pathname)) {
        await serveBlindPicks(response, url.pathname, { cacheControl, headOnly: request.method === 'HEAD', requestHeaders: request.headers })
        return
      }
    }

    if (url.pathname.startsWith('/tournament-data/')) {
      const relativePath = url.pathname.slice('/tournament-data/'.length)
      const options = { cacheControl: 'no-store', headOnly: request.method === 'HEAD', requestHeaders: request.headers }
      if (LIVE_TOURNAMENT_PATHS.has(relativePath) && !await fileExists(resolve(tournamentDataDir, 'feed.json'))) {
        await serveLiveTournamentFeed(response, relativePath, options)
        return
      }
      if (await tryServeFile(response, tournamentDataDir, relativePath, options)) return
      sendJson(response, 404, { ok: false, error: 'Not found' })
      return
    }

    if (url.pathname.startsWith('/data/')) {
      // handleDpsRequest already refused private data without a session.
      const privateCacheControl = isPrivateDataPath(url.pathname) ? PRIVATE_DATA_CACHE_CONTROL : undefined
      if (process.env.RANKING_NATIVE_DATA_PORT) {
        await proxyNativeData(request, response, Number(process.env.RANKING_NATIVE_DATA_PORT), { cacheControl: privateCacheControl })
        return
      }
      if (encodedPresignedPath || (isImmutableDataObjectPath(url.pathname) && !canonicalPresignedPath)) {
        sendJson(response, 400, { ok: false, error: 'Invalid data path' })
        return
      }
      const relativeDataPath = url.pathname.slice('/data/'.length)
      await serveDataFile(response, relativeDataPath, {
        cacheControl: privateCacheControl ?? cacheControlForDataPath(relativeDataPath),
        headOnly: request.method === 'HEAD',
        requestMethod: request.method,
        requestHeaders: request.headers,
        requestedGeneration: url.searchParams.get('v') || undefined,
        forceProxy: url.searchParams.get('delivery') === 'proxy',
        canonicalPresignedPath: canonicalPresignedPath && rawPathname === url.pathname,
      })
      return
    }

    await serveAppFile(response, url.pathname, request.method === 'HEAD', request.headers)
  } catch (error) {
    if (response.headersSent || response.writableEnded) {
      console.error(error)
      response.destroy(error instanceof Error ? error : undefined)
      return
    }
    sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})

server.listen(port, host, () => {
  console.log(`Railway server listening on ${host}:${server.address().port}`)
})

let shuttingDownServer = false
async function handleShutdownSignal(signal) {
  if (shuttingDownServer) return
  shuttingDownServer = true
  if (modelSyncTimer) clearInterval(modelSyncTimer)
  console.log(`Railway server received ${signal}, shutting down`)
  // Stop accepting connections first; open responses keep running until they finish or the drain bound.
  const serverClosed = closeServer(serverDrainTimeoutMs)
  try {
    // Waits for in-flight inference before it stops the child, so those responses can still complete.
    await modelSupervisor.shutdown()
  } catch (error) {
    console.error(`Model supervisor shutdown failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  await serverClosed
  process.exit(0)
}
process.on('SIGTERM', () => { void handleShutdownSignal('SIGTERM') })
process.on('SIGINT', () => { void handleShutdownSignal('SIGINT') })

function closeServer(timeoutMs) {
  return new Promise((resolveClose) => {
    const timer = setTimeout(() => {
      console.warn(`Railway server drain exceeded ${timeoutMs}ms; closing remaining connections`)
      clearInterval(reaper)
      server.closeAllConnections()
      resolveClose()
    }, timeoutMs)
    timer.unref()
    // A keep-alive socket goes idle once its response ends. close() only drops sockets idle when it is
    // called, so keep reaping until every open response has finished.
    const reaper = setInterval(() => server.closeIdleConnections(), 100)
    reaper.unref()
    server.close((error) => {
      clearTimeout(timer)
      clearInterval(reaper)
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') console.error(`Railway server close failed: ${error.message}`)
      resolveClose()
    })
    server.closeIdleConnections()
  })
}

async function proxyInference(request, response, url) {
  const origin = request.headers.origin
  if (origin && (!URL.canParse(origin) || new URL(origin).host !== url.host)) {
    sendJson(response, 403, { ok: false, error: { code: 'forbidden', message: 'Same-origin request required.' } })
    return
  }
  const caps = modelSupervisor.artifactManager.capabilities()
  const preflight = classifyInferenceRoute(url.pathname, request.method, { reviewEnabled: caps.reviewEnabled })
  if (preflight.action === 'reject') {
    sendJson(response, preflight.status, { ok: false, error: { code: preflight.code, message: preflight.message } })
    return
  }
  const chunks = []
  let size = 0
  if (request.method === 'POST') {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > 4 * 1024 * 1024) {
        request.resume()
        sendJson(response, 413, { ok: false, error: { code: 'too_large', message: 'Request is too large.' } })
        return
      }
      chunks.push(chunk)
    }
  }
  const subscription = preflight.action === 'reviewUpdate' ? new AbortController() : null
  if (subscription) response.once('close', () => subscription.abort())
  const result = await modelSupervisor.forwardRequest({
    pathname: url.pathname,
    search: url.search,
    method: request.method ?? 'GET',
    contentType: request.headers['content-type'] ?? 'application/json',
    bodyBuffer: request.method === 'POST' ? Buffer.concat(chunks) : undefined,
    clientIp: requestClientIp(request, { trustedHops: proxyHops }),
    signal: subscription?.signal,
  })
  if (response.destroyed) return
  const headers = {
    'content-type': result.contentType ?? 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    ...(result.headers ?? {}),
  }
  response.writeHead(result.status, headers)
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  if (result.rawBody) {
    response.end(result.rawBody)
    return
  }
  response.end(`${JSON.stringify(result.body ?? { ok: false })}\n`)
}

async function readinessStatus() {
  try {
    await access(resolve(distDir, 'index.html'))
    try {
      await access(resolve(publicDataDir, 'ranking-summary.json'))
      return { ok: true, app: true, data: 'local' }
    } catch {
      const now = Date.now()
      if (bucketReadinessCache && bucketReadinessCache.expiresAt > now) {
        return bucketReadinessCache.value
      }
      const manifest = await getBucketObject('ranking-summary.json', bucketStorage)
      if (manifest.found) {
        destroyBody(manifest.body)
        const value = { ok: true, app: true, data: 'bucket' }
        bucketReadinessCache = { value, expiresAt: now + BUCKET_READINESS_CACHE_TTL_MS }
        return value
      }
      bucketReadinessCache = undefined
      return { ok: false, app: true, data: 'missing' }
    }
  } catch (error) {
    return { ok: false, app: false, data: 'unknown', error: error instanceof Error ? error.message : String(error) }
  }
}

/** Answers every request within the TTL from one read, including requests that arrive while it runs. */
function schedulerStatus() {
  const now = Date.now()
  if (schedulerStatusCache && schedulerStatusCache.expiresAt > now) return schedulerStatusCache.value
  const entry = { value: readSchedulerStatus(), expiresAt: now + SCHEDULER_STATUS_CACHE_TTL_MS }
  schedulerStatusCache = entry
  entry.value.catch(() => { if (schedulerStatusCache === entry) schedulerStatusCache = undefined })
  return entry.value
}

async function readSchedulerStatus() {
  const remote = await readBucketJson(process.env.RANKING_TRIGGER_STATE_KEY ?? 'raw/refresh-trigger-state.json', bucketStorage)
  let state = remote.found ? remote.value : null
  if (!state) {
    try {
      state = JSON.parse(await readFile(process.env.RANKING_TRIGGER_STATE ?? 'data/raw/refresh-trigger-state.json', 'utf8'))
    } catch {
      state = null
    }
  }
  const pending = Object.values(state?.pending ?? {})
  const oldestPendingAt = pending.map((entry) => entry?.detectedAt).filter(Boolean).sort()[0] ?? null
  return {
    ok: Boolean(state),
    mode: refreshMode,
    phase: state?.lastProbe?.status === 'error' ? 'degraded' : pending.length > 0 ? 'waiting-for-source' : 'waiting-for-game',
    checkedAt: state?.checkedAt ?? null,
    observationWatermark: state?.observationWatermark ?? null,
    pendingCount: pending.length,
    oldestPendingAt,
    lastProbe: state?.lastProbe ?? null,
    metrics: state?.metrics ?? null,
  }
}

async function serveAppFile(response, pathname, headOnly, requestHeaders) {
  if (pathname === '/sitemap.xml') {
    await serveLiveSitemap(response, headOnly, requestHeaders)
    return
  }
  if (isKnownAppRoute(pathname)) {
    await serveAppShell(response, pathname, headOnly, requestHeaders)
    return
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.slice(1)
  const served = await tryServeFile(response, distDir, relativePath, {
    cacheControl: cacheControlForPath(relativePath),
    headOnly,
    requestHeaders,
  })
  if (served) return

  await sendNotFound(response, { headOnly, requestHeaders })
}

async function readIndexHtmlCached(indexPath) {
  const info = await stat(indexPath)
  const key = `${info.mtimeMs}:${info.size}`
  if (indexHtmlCache?.key === key) return indexHtmlCache
  const html = await readFile(indexPath, 'utf8')
  indexHtmlCache = { key, html }
  return indexHtmlCache
}

async function sendBufferedHtml(response, entry, { headOnly, requestHeaders }) {
  const cacheControl = response.getHeader('cache-control') ?? htmlCacheControl
  const gzip = shouldGzip(requestHeaders, 'text/html; charset=utf-8', entry.body.length, headOnly)
  response.statusCode = 200
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  response.setHeader('Cache-Control', cacheControl)
  response.setHeader('Vary', 'Accept-Encoding')
  if (gzip) {
    if (!entry.gzipped) entry.gzipped = await gzipAsync(entry.body)
    response.setHeader('Content-Encoding', 'gzip')
    response.setHeader('Content-Length', String(entry.gzipped.length))
    if (headOnly) { response.end(); return }
    response.end(entry.gzipped)
    return
  }
  response.setHeader('Content-Length', String(entry.body.length))
  if (headOnly) { response.end(); return }
  response.end(entry.body)
}

async function serveAppShell(response, pathname, headOnly, requestHeaders) {
  const indexPath = resolveSafePath(distDir, 'index.html')
  if (!indexPath) {
    sendJson(response, 404, { ok: false, error: 'Not found' })
    return
  }

  let base
  try {
    base = await readIndexHtmlCached(indexPath)
  } catch {
    sendJson(response, 404, { ok: false, error: 'Not found' })
    return
  }

  const rankingRoute = pathname === '/' || ['rankings', 'regions', 'matches'].includes(modeForPath(pathname))
  let cacheKey
  let html
  if (rankingRoute) {
    try {
      const { snapshot, key: snapshotKey } = await loadCrawlerSnapshotWithKey()
      if (snapshotKey) cacheKey = `ranking:${base.key}:${snapshotKey}`
      const cached = appShellCache.get(cacheKey)
      if (cached) {
        await sendBufferedHtml(response, cached, { headOnly, requestHeaders })
        return
      }
      const prerendered = renderHomepagePrerenderSnapshot(snapshot)
      html = injectHomepagePrerender(base.html, prerendered)
    } catch (error) {
      cacheKey = undefined
      console.warn(`Live homepage prerender fallback used: ${error instanceof Error ? error.message : String(error)}`)
      html = base.html
    }
  } else {
    cacheKey = `plain:${base.key}`
    const cached = appShellCache.get(cacheKey)
    if (cached) {
      await sendBufferedHtml(response, cached, { headOnly, requestHeaders })
      return
    }
    html = injectHomepagePrerender(base.html, '')
  }

  const entry = { body: Buffer.from(html), gzipped: undefined }
  if (cacheKey) {
    if (appShellCache.size >= 8) appShellCache.clear()
    appShellCache.set(cacheKey, entry)
  }
  await sendBufferedHtml(response, entry, { headOnly, requestHeaders })
}

async function serveLiveSitemap(response, headOnly, requestHeaders) {
  const sitemapPath = resolveSafePath(distDir, 'sitemap.xml')
  if (!sitemapPath) {
    sendJson(response, 404, { ok: false, error: 'Not found' })
    return
  }
  try {
    const info = await stat(sitemapPath)
    const sitemapStatKey = `${info.mtimeMs}:${info.size}`
    const { snapshot, key: snapshotKey } = await loadCrawlerSnapshotWithKey()
    const cacheKey = snapshotKey ? `${sitemapStatKey}:${snapshotKey}` : undefined
    let entry = cacheKey && sitemapCache?.key === cacheKey ? sitemapCache : undefined
    if (!entry) {
      const sitemap = await readFile(sitemapPath, 'utf8')
      const rendered = renderSitemapFromManifest(snapshot.manifest, sitemap)
      entry = { key: cacheKey, body: Buffer.from(rendered, 'utf8'), gzipped: undefined }
      if (cacheKey) sitemapCache = entry
    }
    const contentType = 'application/xml; charset=utf-8'
    const cacheControl = cacheControlForPath('sitemap.xml')
    const gzip = shouldGzip(requestHeaders, contentType, entry.body.length, headOnly)
    response.statusCode = 200
    response.setHeader('Content-Type', contentType)
    response.setHeader('Cache-Control', cacheControl)
    response.setHeader('Vary', 'Accept-Encoding')
    if (gzip) {
      if (!entry.gzipped) entry.gzipped = await gzipAsync(entry.body)
      response.setHeader('Content-Encoding', 'gzip')
      response.setHeader('Content-Length', String(entry.gzipped.length))
      if (headOnly) { response.end(); return }
      response.end(entry.gzipped)
      return
    }
    response.setHeader('Content-Length', String(entry.body.length))
    if (headOnly) { response.end(); return }
    response.end(entry.body)
  } catch {
    const served = await tryServeFile(response, distDir, 'sitemap.xml', {
      cacheControl: cacheControlForPath('sitemap.xml'),
      headOnly,
      requestHeaders,
    })
    if (!served) sendJson(response, 404, { ok: false, error: 'Not found' })
  }
}

async function loadCrawlerSnapshotWithKey() {
  if (bucketConfig.enabled) {
    try {
      const activeAuthority = await readBucketJson('active-generation.json', bucketStorage)
      // Only receipt/digest-bound immutable generations can reuse verified data.
      // Re-read the pointer for each request so promotions and failures stay visible.
      const cacheKey = activeAuthority.found && activeAuthority.etag && typeof activeAuthority.value?.manifestDigest === 'string'
        ? canonicalJsonFor({ etag: activeAuthority.etag, authority: activeAuthority.value })
        : undefined
      if (cacheKey && crawlerSnapshotCache?.key === cacheKey) return crawlerSnapshotCache
      const authority = await readActiveContentAddressedGeneration({
        ...bucketStorage, verifyArtifacts: false, resolveDirectory: true, verifyPublicationClosure: false,
        activeAuthority,
      })
      let snapshot
      if (authority.found) {
        const root = authority.rootArtifact
        const manifest = authority.manifest
        if (root.model?.version !== manifest.model.version || root.model?.configHash !== manifest.model.configHash
          || root.source !== manifest.provenance.source || root.dataMode !== manifest.provenance.dataMode
          || canonicalJsonFor([...new Set(root.sources.map((source) => source.name))].sort())
            !== canonicalJsonFor([...new Set(manifest.provenance.sourceProviders)].sort())) {
          throw new Error('Crawler ranking root provenance mismatch')
        }
        snapshot = await loadHomepagePrerenderSnapshot(async (url) => {
          const path = canonicalPublicLogicalPath(url)
          if (path === '/data/ranking-summary.json') return { ...root, generatedAt: manifest.generatedAt }
          return (await authority.loadArtifacts([path]))[path]
        })
      } else {
        // Legacy files remain pinned to the pointer read above, even during promotion.
        const generation = authority.active?.generationId
        if (generation !== undefined && (typeof generation !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(generation))) {
          throw new Error('Crawler legacy generation is invalid')
        }
        const prefix = generation ? `generations/${generation}/data` : 'data'
        snapshot = await loadHomepagePrerenderSnapshot(async (url) => {
          const path = canonicalPublicLogicalPath(url).slice('/data/'.length)
          const artifact = await readBucketJson(`${prefix}/${path}`, bucketStorage)
          if (!artifact.found) throw new Error(`Crawler bucket artifact is missing: ${path}`)
          return artifact.value
        })
      }
      if (!snapshot.manifest || !snapshot.shard || !snapshot.snapshotKey) throw new Error('Crawler bucket snapshot is incomplete')
      const entry = { key: cacheKey, snapshot }
      if (cacheKey) crawlerSnapshotCache = entry
      return entry
    } catch (error) {
      crawlerSnapshotCache = undefined
      console.warn(`Crawler bucket fallback used: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // The local current-season shard may change independently of its manifest.
  const signature = async (path) => {
    const info = await stat(path, { bigint: true })
    return `${info.ino}:${info.mtimeNs}:${info.size}`
  }
  const cached = localCrawlerSnapshotCache
  if (cached) {
    const current = await Promise.all(cached.paths.map(signature)).catch(() => [])
    if (current.length && current.every((value, i) => value === cached.signatures[i])) return cached
  }
  const paths = []
  const signatures = []
  const snapshot = await loadHomepagePrerenderSnapshot(async (url) => {
    const path = publicPathForDataUrl(publicDataDir, url)
    paths.push(path)
    signatures.push(await signature(path))
    return JSON.parse(await readFile(path, 'utf8'))
  })
  const key = `local:${JSON.stringify([paths, signatures])}`
  localCrawlerSnapshotCache = { key, snapshot, paths, signatures }
  return localCrawlerSnapshotCache
}

async function serveLiveTournamentFeed(response, relativePath, options) {
  const { feed, health } = await tournamentFeedService.read()
  const body = relativePath === 'feed.json' ? feed : health
  if (!body) {
    sendJson(response, 503, { ok: false, error: health?.warnings.join(' ') || 'Tournament feed is unavailable' })
    return
  }
  await sendText(response, JSON.stringify(body), { ...options, contentType: 'application/json; charset=utf-8' })
}

async function serveBlindPicks(response, pathname, options) {
  let summary
  try {
    summary = await readBlindPicks(pathname)
  } catch (error) {
    console.warn(`Blind-pick summary failed for ${pathname}: ${error instanceof Error ? error.message : String(error)}`)
    sendJson(response, 503, { ok: false, error: 'Blind-pick summary unavailable' })
    return
  }
  if (!summary) {
    sendJson(response, 404, { ok: false, error: 'Not found' })
    return
  }
  const contentType = 'application/json; charset=utf-8'
  if (isFreshRequest(options.requestHeaders, summary.etag)) {
    sendNotModified(response, { cacheControl: options.cacheControl, contentType, etag: summary.etag, varyAcceptEncoding: true })
    return
  }
  response.setHeader('ETag', summary.etag)
  await sendText(response, summary.body, { ...options, contentType })
}

/** Reads champion data from where /data/ requests get it: the artifacts directory, then the native data service. */
async function readChampionData(path) {
  const local = resolveSafePath(artifactsDir, path)
  if (local && await fileExists(local)) return readFile(local, 'utf8')
  if (process.env.RANKING_NATIVE_DATA_PORT) {
    const result = await fetch(`http://127.0.0.1:${process.env.RANKING_NATIVE_DATA_PORT}/data/${path}`, { signal: AbortSignal.timeout(10_000) })
    if (result.ok) return result.text()
    await result.body?.cancel()
    if (result.status === 404) return undefined
    throw new Error(`Champion data request failed with HTTP ${result.status}`)
  }
  const bundled = resolveSafePath(publicDataDir, path)
  return bundled && await fileExists(bundled) ? readFile(bundled, 'utf8') : undefined
}

async function fileExists(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function sendText(response, text, { cacheControl, contentType, headOnly, requestHeaders }) {
  const body = Buffer.from(text)
  const gzip = shouldGzip(requestHeaders, contentType, body.length, headOnly)
  response.statusCode = 200
  response.setHeader('Content-Type', contentType)
  response.setHeader('Cache-Control', cacheControl)
  response.setHeader('Vary', 'Accept-Encoding')
  if (gzip) response.setHeader('Content-Encoding', 'gzip')
  else response.setHeader('Content-Length', String(body.length))
  if (headOnly) {
    response.end()
    return
  }
  if (gzip) {
    await pipeBody(Readable.from([body]), response, { gzip: true })
    return
  }
  response.end(body)
}

async function serveDataFile(response, relativePath, options) {
  const safePath = safeRequestPath(relativePath)
  if (!safePath) {
    sendJson(response, 400, { ok: false, error: 'Invalid data path' })
    return
  }

  if (bucketConfig.enabled) {
    const presigned = await tryRedirectToPresignedBucketObject(response, safePath, options)
    if (presigned.redirected) return
    try {
      const servedBucket = await tryServeBucketFile(response, safePath, {
        ...options,
        bucketHead: presigned.bucketHead,
        bucketHeadFailed: presigned.headFailed,
      })
      if (servedBucket) return
      if (options.requestedGeneration) {
        sendJson(response, 404, { ok: false, error: 'Versioned data artifact not found' })
        return
      }
    } catch (error) {
      if (options.requestedGeneration) {
        console.warn(`Versioned bucket data failed for ${safePath}: ${error instanceof Error ? error.message : String(error)}`)
        sendJson(response, 502, { ok: false, error: 'Versioned data artifact unavailable' })
        return
      }
      console.warn(`Bucket data fallback used for ${safePath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const servedLocal = await tryServeFile(response, publicDataDir, safePath, options)
  if (servedLocal) return

  sendJson(response, 404, { ok: false, error: 'Not found' })
}

async function tryRedirectToPresignedBucketObject(response, relativePath, options) {
  if (options.forceProxy || !options.canonicalPresignedPath
    || !isContentAddressedObjectPath(relativePath)) return { redirected: false }

  const delivery = await preparePresignedBucketDelivery(relativePath, {
    ...bucketStorage,
    method: options.requestMethod === 'HEAD' ? 'HEAD' : 'GET',
    thresholdBytes: presignedDeliveryThresholdBytes,
  })
  if (delivery.kind === 'head-failed') {
    console.warn(`Presigned bucket delivery fallback used for ${relativePath}`)
    return { redirected: false, headFailed: true }
  }
  if (delivery.kind === 'proxy') {
    return { redirected: false, bucketHead: delivery.bucketHead }
  }
  if (delivery.kind === 'sign-failed') {
    console.warn(`Presigned bucket delivery fallback used for ${relativePath}`)
    return { redirected: false, bucketHead: delivery.bucketHead }
  }
  response.statusCode = 307
  response.setHeader('Location', delivery.location)
  response.setHeader('Cache-Control', 'private, no-store')
  response.end()
  return { redirected: true }
}

async function tryServeBucketFile(response, relativePath, {
  cacheControl,
  headOnly,
  requestHeaders,
  requestedGeneration,
  bucketHead,
  bucketHeadFailed,
}) {
  if (headOnly && isContentAddressedObjectPath(relativePath)) {
    if (bucketHeadFailed) return false
    const object = bucketHead ?? await headBucketObject(relativePath, bucketStorage)
    if (!object.found) return false
    sendBucketHead(response, relativePath, object, { cacheControl, requestHeaders })
    return true
  }
  if (bucketHead?.found && isContentAddressedObjectPath(relativePath)
    && isFreshRequest(requestHeaders, bucketHead.etag, bucketHead.lastModified)) {
    const contentType = bucketHead.contentType ?? contentTypeForPath(relativePath)
    sendNotModified(response, {
      cacheControl,
      contentType,
      etag: bucketHead.etag,
      lastModified: bucketHead.lastModified,
      varyAcceptEncoding: isCompressibleContentType(contentType),
    })
    return true
  }
  const object = await getBucketObject(relativePath, { ...bucketStorage, generationId: requestedGeneration })
  if (!object.found) return false

  const contentType = object.contentType ?? contentTypeForPath(relativePath)
  const compressible = isCompressibleContentType(contentType)
  const storedGzip = object.contentEncoding === 'gzip'
  if (isFreshRequest(requestHeaders, object.etag, object.lastModified)) {
    destroyBody(object.body)
    sendNotModified(response, {
      cacheControl,
      contentType,
      etag: object.etag,
      lastModified: object.lastModified,
      varyAcceptEncoding: compressible,
    })
    return true
  }

  const gzip = storedGzip
    ? acceptsGzip(requestHeaders?.['accept-encoding'])
    : shouldGzip(requestHeaders, contentType, object.contentLength, headOnly)
  response.statusCode = 200
  response.setHeader('Content-Type', contentType)
  response.setHeader('Cache-Control', cacheControl)
  if (compressible) response.setHeader('Vary', 'Accept-Encoding')
  if (gzip) {
    response.setHeader('Content-Encoding', 'gzip')
    if (storedGzip && object.contentLength !== undefined) response.setHeader('Content-Length', String(object.contentLength))
  } else if (!storedGzip && object.contentLength !== undefined) {
    response.setHeader('Content-Length', String(object.contentLength))
  }
  if (object.etag) response.setHeader('ETag', object.etag)
  if (object.lastModified) response.setHeader('Last-Modified', object.lastModified.toUTCString())
  if (headOnly) {
    destroyBody(object.body)
    response.end()
    return true
  }

  await pipeBody(object.body, response, { gzip: gzip && !storedGzip, gunzip: storedGzip && !gzip })
  return true
}

function sendBucketHead(response, relativePath, object, { cacheControl, requestHeaders }) {
  const contentType = object.contentType ?? contentTypeForPath(relativePath)
  const compressible = isCompressibleContentType(contentType)
  if (isFreshRequest(requestHeaders, object.etag, object.lastModified)) {
    sendNotModified(response, {
      cacheControl,
      contentType,
      etag: object.etag,
      lastModified: object.lastModified,
      varyAcceptEncoding: compressible,
    })
    return
  }

  const storedGzip = object.contentEncoding === 'gzip'
  const gzip = storedGzip && acceptsGzip(requestHeaders?.['accept-encoding'])
  response.statusCode = 200
  response.setHeader('Content-Type', contentType)
  response.setHeader('Cache-Control', cacheControl)
  if (compressible) response.setHeader('Vary', 'Accept-Encoding')
  if (gzip) response.setHeader('Content-Encoding', 'gzip')
  const contentLength = gzip
    ? object.contentLength
    : storedGzip
      ? positiveIntegerOrDefault(object.metadata?.['semantic-bytes'], undefined)
      : object.contentLength
  if (contentLength !== undefined) response.setHeader('Content-Length', String(contentLength))
  if (object.etag) response.setHeader('ETag', object.etag)
  if (object.lastModified) response.setHeader('Last-Modified', object.lastModified.toUTCString())
  response.end()
}

async function tryServeFile(response, rootDir, relativePath, { cacheControl, headOnly, requestHeaders }) {
  const path = resolveSafePath(rootDir, relativePath)
  if (!path) return false

  let fileStat
  try {
    fileStat = await stat(path)
  } catch {
    return false
  }
  if (!fileStat.isFile()) return false

  const contentType = contentTypeForPath(path)
  const etag = localFileEtag(fileStat)
  const lastModified = fileStat.mtime
  const compressible = isCompressibleContentType(contentType)
  if (isFreshRequest(requestHeaders, etag, lastModified)) {
    sendNotModified(response, {
      cacheControl,
      contentType,
      etag,
      lastModified,
      varyAcceptEncoding: compressible,
    })
    return true
  }

  const gzip = shouldGzip(requestHeaders, contentType, fileStat.size, headOnly)
  response.statusCode = 200
  response.setHeader('Content-Type', contentType)
  response.setHeader('Cache-Control', cacheControl)
  response.setHeader('ETag', etag)
  response.setHeader('Last-Modified', lastModified.toUTCString())
  if (compressible) response.setHeader('Vary', 'Accept-Encoding')
  if (gzip) response.setHeader('Content-Encoding', 'gzip')
  else response.setHeader('Content-Length', String(fileStat.size))
  if (headOnly) {
    response.end()
    return true
  }

  const stream = createReadStream(path)
  await pipeBody(stream, response, { gzip })
  return true
}

function resolveSafePath(rootDir, relativePath) {
  const safePath = safeRequestPath(relativePath)
  if (!safePath) return null

  const normalized = normalize(safePath)
  const resolved = resolve(rootDir, normalized)
  const rootWithSeparator = `${resolve(rootDir)}${sep}`
  if (resolved !== resolve(rootDir) && !resolved.startsWith(rootWithSeparator)) return null
  return resolved
}

function safeRequestPath(relativePath) {
  if (!relativePath || relativePath.includes('\\')) return null
  const segments = relativePath.split('/')
  if (segments.some((segment) => segment.length === 0)) return null

  for (const segment of segments) {
    let decoded
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return null
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return null
  }

  return relativePath
}

function rawRequestPathname(requestTarget) {
  const value = String(requestTarget ?? '/')
  const queryIndex = value.indexOf('?')
  return queryIndex === -1 ? value : value.slice(0, queryIndex)
}

function isImmutableDataObjectPath(pathname) {
  return /^\/data\/objects\/sha256\/[a-f0-9]{64}$/.test(pathname)
}

function isEncodedContentAddressedRequestPath(pathname) {
  if (!pathname.includes('%')) return false
  let decoded = pathname
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      return true
    }
    if (decoded.includes('/objects/sha256/')) return true
  }
  return false
}

function isContentAddressedObjectPath(relativePath) {
  return /^objects\/sha256\/[a-f0-9]{64}$/.test(relativePath)
}

function sendJson(response, statusCode, value) {
  response.statusCode = statusCode
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.setHeader('Cache-Control', 'no-store')
  if (statusCode === 404) response.setHeader('X-Robots-Tag', 'noindex')
  response.end(`${JSON.stringify(value)}\n`)
}

// Self-contained so it renders even when the app bundle is what is missing.
// The 404 is static HTML, but it wears the app: Archivo from the built assets
// (Vite hashes its name, so it is looked up once) and the Coach palette from
// src/styles/base.css (--rail, --surface, --line, --text, --muted, --focus).
let notFoundFont
async function notFoundFontHref() {
  if (notFoundFont === undefined) {
    try {
      const file = (await readdir(resolve(distDir, 'assets'))).find((name) => /^archivo-latin-wdth-normal-[\w-]+\.woff2$/.test(name))
      notFoundFont = file ? `/assets/${file}` : null
    } catch {
      notFoundFont = null
    }
  }
  return notFoundFont
}

function notFoundHtml(fontHref) {
  const face = fontHref
    ? `@font-face{font-family:Archivo;font-style:normal;font-weight:100 900;font-stretch:62% 125%;font-display:swap;src:url("${fontHref}") format("woff2-variations")}`
    : ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Page not found · Rift Delta</title>
${fontHref ? `<link rel="preload" href="${fontHref}" as="font" type="font/woff2" crossorigin>` : ''}<style>${face}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#091325;color:#F4F7FD;font:400 1rem/1.5 Archivo,system-ui,"Segoe UI",sans-serif;font-stretch:98%}main{max-width:32rem;margin:24px;padding:32px;background:#101C35;border-radius:16px}h1{margin:0 0 8px;font-size:1.75rem;line-height:1.15;font-weight:700;letter-spacing:-.035em}p{margin:0 0 24px;color:#B3C5E1}nav{display:flex;flex-wrap:wrap;gap:8px}a{display:inline-flex;align-items:center;min-height:2.75rem;padding:0 16px;border:1px solid #B3C5E1;border-radius:8px;color:#F4F7FD;font-size:.875rem;font-weight:600;text-decoration:none}a:hover{background:#192B4D}a:first-child{background:#F4F7FD;border-color:#F4F7FD;color:#091325;font-weight:700}a:focus-visible{outline:1px solid #8DBEFF;outline-offset:2px}</style></head>
<body><main><h1>Page not found</h1><p>This address does not match a page. It may be mistyped, or the page may have moved.</p><nav aria-label="Go to"><a href="/pro/rankings">Team rankings</a><a href="/coach/champions">Champion stats</a></nav></main></body></html>
`
}

async function sendNotFound(response, { headOnly, requestHeaders }) {
  const acceptsHtml = acceptsContentType(requestHeaders?.accept, 'text/html')
  const body = acceptsHtml
    ? notFoundHtml(await notFoundFontHref())
    : '{"ok":false,"error":"Not found"}\n'
  response.statusCode = 404
  response.setHeader('Content-Type', acceptsHtml ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8')
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Robots-Tag', 'noindex')
  response.setHeader('Content-Length', String(Buffer.byteLength(body)))
  if (headOnly) {
    response.end()
    return
  }
  response.end(body)
}

async function pipeBody(body, response, { gzip = false, gunzip = false } = {}) {
  const stream = await readableBody(body)
  if (!stream) {
    response.end()
    return
  }
  if (gzip) await pipeline(stream, createGzip(), response)
  else if (gunzip) await pipeline(stream, createGunzip(), response)
  else await pipeline(stream, response)
}

async function readableBody(body) {
  if (!body) return null
  if (typeof body.pipe === 'function') return body
  if (typeof body.transformToByteArray === 'function') {
    return Readable.from([Buffer.from(await body.transformToByteArray())])
  }
  if (typeof body[Symbol.asyncIterator] === 'function') return Readable.from(body)
  return Readable.from([body])
}

function cacheControlForPath(path) {
  if (path === 'index.html') return htmlCacheControl
  if (isRevalidatingMetadataAssetPath(path)) return 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400'
  if (path.startsWith('assets/')) return 'public, max-age=31536000, immutable'
  if (isImmutableStaticAssetPath(path)) return 'public, max-age=31536000, immutable'
  return 'public, max-age=3600'
}

function isKnownAppRoute(pathname) {
  const normalizedPathname = pathname !== '/' && pathname.endsWith('/')
    ? pathname.slice(0, -1)
    : pathname
  return normalizedPathname === '/'
    || Boolean(modeForPath(pathname))
    || normalizedPathname === '/login'
    || normalizedPathname === '/legal'
    || normalizedPathname === '/privacy'
    || normalizedPathname === '/licenses'
}

function isRevalidatingMetadataAssetPath(path) {
  return path === 'site.webmanifest'
    || path === 'robots.txt'
    || path === 'sitemap.xml'
    || path === 'llms.txt'
    || /^(?:apple-touch-icon|favicon|icons|logo|og-image)\.(?:ico|jpg|jpeg|png|svg|webp)$/.test(path)
}

function isImmutableStaticAssetPath(path) {
  return path.startsWith('league-icons/')
}

function cacheControlForDataPath(path) {
  if (path === 'ranking-summary.json') return dataManifestCacheControl
  if (/^objects\/sha256\/[a-f0-9]{64}$/.test(path)) return 'public, max-age=31536000, immutable'
  return dataCacheControl
}

function shouldGzip(requestHeaders, contentType, contentLength, headOnly) {
  if (headOnly || !isCompressibleContentType(contentType)) return false
  if (contentLength !== undefined && contentLength < 1024) return false
  return acceptsGzip(requestHeaders?.['accept-encoding'])
}

function acceptsGzip(value) {
  if (!value) return false
  return /\bgzip\b/i.test(String(value)) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/i.test(String(value))
}

function acceptsContentType(value, contentType) {
  if (!value) return true
  return String(value)
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .some((entry) => entry === '*/*' || entry.startsWith(`${contentType};`) || entry === contentType)
}

function isCompressibleContentType(contentType) {
  const value = String(contentType).toLowerCase()
  return value.startsWith('application/json')
    || value.startsWith('text/')
    || value.startsWith('image/svg+xml')
    || value.startsWith('application/javascript')
    || value.startsWith('text/javascript')
}

function localFileEtag(fileStat) {
  return `W/"${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`
}

function isFreshRequest(requestHeaders, etag, lastModified) {
  const ifNoneMatch = requestHeaders?.['if-none-match']
  if (ifNoneMatch && etag) return entityTagMatches(ifNoneMatch, etag)

  const ifModifiedSince = requestHeaders?.['if-modified-since']
  if (!ifModifiedSince || !lastModified) return false

  const since = Date.parse(String(ifModifiedSince))
  if (!Number.isFinite(since)) return false
  return Math.floor(lastModified.getTime() / 1000) * 1000 <= since
}

function entityTagMatches(header, etag) {
  const expected = normalizeEntityTag(etag)
  return String(header)
    .split(',')
    .map((entry) => entry.trim())
    .some((entry) => entry === '*' || normalizeEntityTag(entry) === expected)
}

function normalizeEntityTag(value) {
  return String(value).trim().replace(/^W\//i, '')
}

function sendNotModified(response, {
  cacheControl,
  contentType,
  etag,
  lastModified,
  varyAcceptEncoding = false,
}) {
  response.statusCode = 304
  response.setHeader('Content-Type', contentType)
  response.setHeader('Cache-Control', cacheControl)
  if (varyAcceptEncoding) response.setHeader('Vary', 'Accept-Encoding')
  if (etag) response.setHeader('ETag', etag)
  if (lastModified) response.setHeader('Last-Modified', lastModified.toUTCString())
  response.end()
}

function destroyBody(body) {
  if (body && typeof body.destroy === 'function') body.destroy()
}

function positiveIntegerOrDefault(value, fallback) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}
