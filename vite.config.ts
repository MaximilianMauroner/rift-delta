import { loginDestination } from './src/shared/routes'
import { handleDpsRequest, isPrivateDataPath, isPrivatePagePath, requestHasSession } from './scripts/dps/http'
import { createPoolLookupHandler } from './scripts/pool/http'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import {
  HOMEPAGE_PRERENDER_MARKER,
  injectHomepagePrerender,
  renderFallbackHomepagePrerender,
  renderHomepagePrerenderFromPublicData,
} from './scripts/seo-prerender'
import { createTournamentFeedService } from './scripts/leaguepedia-tournament-feed'

// https://vite.dev/config/
export default defineConfig({
  plugins: [dpsApiPlugin(), modelApiPlugin(), setupPreviewPlugin(), championWindowsPlugin(), scalingPreviewPlugin(), poolLookupPlugin(), rankingManifestPreloadPlugin(), homepagePrerenderPlugin(), liveTournamentFeedPlugin(), react(), tailwindcss()],
  // Each browser journey adds its own fixture plugin, and plugin names change the dependency
  // optimizer hash. Journeys run in parallel, so each test process needs its own optimizer cache.
  cacheDir: process.env.RIFT_TEST_VITE_CACHE_ROOT ? join(process.env.RIFT_TEST_VITE_CACHE_ROOT, String(process.pid)) : undefined,
  build: { manifest: true },
  server: {
    allowedHosts: ['coding.tailbc92d.ts.net'],
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
})

function isPrivateAuthRequired(mode: string, isProduction: boolean): boolean {
  return isProduction || mode !== 'development' || Boolean(process.env.PROTOTYPE_SESSION_SECRET && process.env.PROTOTYPE_ACCESS_PASSWORD)
}

function modelApiPlugin(): Plugin {
  return {
    name: 'model-api',
    apply: 'serve',
    config(config, { mode }) {
      const env = loadEnv(mode, config.root ?? process.cwd(), 'MODEL_')
      return {
        server: {
          proxy: {
            '^/api/(models|coach|pro)/': {
              target: env.MODEL_INFERENCE_ORIGIN || 'http://127.0.0.1:4175',
              changeOrigin: true,
              proxyTimeout: 15_000,
              configure(proxy) {
                proxy.on('proxyReq', outgoing => {
                  outgoing.removeHeader('cookie')
                  outgoing.removeHeader('authorization')
                  outgoing.removeHeader('origin')
                })
                proxy.on('error', (_, __, response) => {
                  if ('writeHead' in response && !response.headersSent) {
                    response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
                    response.end(JSON.stringify({ ok: false, error: { code: 'unavailable', message: 'Model inference unavailable.' } }))
                  }
                })
              },
            },
          },
        },
      }
    },
    configureServer(server) {
      const root = loadEnv(server.config.mode, server.config.root, 'MODEL_').MODEL_ARTIFACTS_DIR
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url ?? '/', 'http://localhost')
        const origin = request.headers.origin
        if (/^\/api\/(models|coach|pro)\//.test(url.pathname)
          && origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.host)) {
          response.writeHead(403).end()
          return
        }
        const privateAuth = isPrivateAuthRequired(server.config.mode, server.config.isProduction)
        if (privateAuth && (url.pathname.startsWith('/api/coach/')
          || url.pathname === '/api/pro/draft/grade'
          || url.pathname.startsWith('/api/champion-setup/'))) {
          if (!await requestHasSession(request)) {
            response.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
            response.end(JSON.stringify({ ok: false, error: { code: 'unauthorized', message: 'Coach sign-in required.' } }))
            return
          }
        }
        if (!root || !/^(?:\/data\/(?:champions|game-state|pro)|\/api\/champion-setup)\/[a-zA-Z0-9._/-]+\.(?:json|png)$/.test(url.pathname)) return next()
        const path = url.pathname.replace('/api/champion-setup/', '/data/champions/setup/').slice(6)
        try {
          const content = await readFile(join(root, path))
          response.setHeader('content-type', path.endsWith('.png') ? 'image/png' : 'application/json')
          response.setHeader('cache-control', 'private, no-store')
          response.end(content)
        } catch {
          next()
        }
      })
    },
  }
}

function championWindowsPlugin(): Plugin {
  return {
    name: 'champion-windows-preview',
    apply: (config, env) => env.command === 'serve' && env.mode === 'development' && config.publicDir !== false,
    configureServer(server) {
      const root = join(server.config.root, '.agents/artifacts/models/champion-windows')
      server.middlewares.use('/data/champions', async (request, response, next) => {
        const path = request.url?.slice(1) ?? ''
        if (existsSync(join(server.config.publicDir, 'data/champions', path)) && !existsSync(join(root, path))) return next()
        if (path !== 'inventory.json' && path !== 'early-or-late.json' && !/^[A-Z0-9]+\/(?:7d|14d|30d|\d+\.\d+)\/(?:index|champions\/(?:\d+|blind-picks))\.json$/.test(path)) return next()
        response.setHeader('cache-control', 'private, no-store')
        try {
          const content = await readFile(join(root, path), 'utf8')
          const data = JSON.parse(content)
          if (data.synthetic || data.meta?.source?.kind === 'synthetic') throw new Error('Unpublished set')
          response.setHeader('content-type', 'application/json')
          response.end(content)
        } catch {
          response.statusCode = path === 'inventory.json' && !existsSync(join(root, path)) ? 204 : 404
          response.end()
        }
      })
    },
  }
}

function setupPreviewPlugin(): Plugin {
  return {
    name: 'champion-setup-preview',
    apply: (config, env) => env.command === 'serve' && env.mode === 'development'
      && existsSync(join(config.root ?? process.cwd(), '.agents/artifacts/models/champion-detail/manifest.json')),
    config: () => ({ define: { 'import.meta.env.VITE_SETUP_PREVIEW': 'true' } }),
    configureServer(server) {
      const root = server.config.root
      const source = join(root, '.agents/artifacts/models/champion-detail')
      server.middlewares.use('/api/champion-setup', async (request, response) => {
        response.setHeader('cache-control', 'private, no-store')
        const path = request.url?.slice(1) ?? ''
        const asset = /^(\d+\.\d+\.1)\/(setup\.json|img\/(?:item|spell|champion|perk-images)\/[a-zA-Z0-9_/-]+\.png)$/.exec(path)
        try {
          if (path === 'regions.json') {
            const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'))
            if (manifest.version === 1 && manifest.synthetic === false) {
              response.setHeader('content-type', 'application/json')
              response.end(JSON.stringify(manifest.coverage.filter((c: { eligibleGames: number; patch: string }) =>
                c.eligibleGames >= 1000 && existsSync(join(root, 'data/raw/ddragon', c.patch + '.1', 'setup.json')))))
              return
            }
          }
          if (asset) {
            const body = await readFile(join(root, 'data/raw/ddragon', asset[1], asset[2]))
            response.setHeader('content-type', path.endsWith('.png') ? 'image/png' : 'application/json')
            response.end(body)
            return
          }
          if (/^[A-Z0-9]+\/\d+\.\d+\/\d+\/[A-Z]+\.json$/.test(path)) {
            const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'))
            if (manifest.version === 1 && manifest.synthetic === false && manifest.files.includes(path)) {
              const body = await readFile(join(source, path), 'utf8')
              if (!JSON.parse(body).synthetic) {
                response.setHeader('content-type', 'application/json')
                response.end(body)
                return
              }
            }
          }
        } catch {
          // A new local export can replace the catalog and role files independently.
        }
        response.statusCode = 404
        response.end()
      })
    },
  }
}

// Keep aggregate previews outside the public directory and production build.
function scalingPreviewPlugin(): Plugin {
  const strengthPath = (root: string) => join(root, '.agents/artifacts/models/coach-strength/current.json')
  return {
    name: 'scaling-preview',
    apply: (config, env) => env.command === 'serve' && env.mode === 'development' && existsSync(strengthPath(config.root ?? process.cwd())),
    config: () => ({ define: { 'import.meta.env.VITE_STRENGTH_PREVIEW': 'true' } }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== '/data/game-state/euw1-16.23/preview-strength.json') return next()
        void readFile(strengthPath(server.config.root)).then(body => {
          response.setHeader('content-type', 'application/json')
          response.setHeader('cache-control', 'private, no-store')
          response.end(body)
        }, next)
      })
    },
  }
}

function rankingManifestPreloadPlugin(): Plugin {
  let dataUrl = '/data/ranking-summary.json'
  return {
    name: 'ranking-manifest-preload',
    configResolved(config) {
      dataUrl = config.env.VITE_RANKING_DATA_URL || dataUrl
    },
    transformIndexHtml() {
      return [{
        tag: 'script',
        injectTo: 'head-prepend',
        children: `if (location.pathname === '/' && !/^#tournaments(?:\\?|$)/.test(location.hash)) {
          const preload = document.createElement('link');
          preload.rel = 'preload';
          preload.as = 'fetch';
          preload.href = ${JSON.stringify(dataUrl).replaceAll('<', '\\u003c')};
          preload.crossOrigin = 'anonymous';
          document.head.append(preload);
        }`,
      }]
    },
  }
}

function homepagePrerenderPlugin(): Plugin {
  return {
    name: 'homepage-prerender',
    async transformIndexHtml(html) {
      if (!html.includes(HOMEPAGE_PRERENDER_MARKER)) return html
      let prerendered = renderFallbackHomepagePrerender()
      try {
        prerendered = await renderHomepagePrerenderFromPublicData()
      } catch (error) {
        console.warn(`Homepage prerender fallback used: ${error instanceof Error ? error.message : String(error)}`)
      }
      return injectHomepagePrerender(html.replace(HOMEPAGE_PRERENDER_MARKER, ''), prerendered)
    },
  }
}

/** Serves the live Leaguepedia feed in development, as the Railway server does. */
function liveTournamentFeedPlugin(): Plugin {
  return {
    name: 'live-tournament-feed',
    // Ordered after other plugins, so test fixture middleware answers first.
    enforce: 'post',
    configureServer(server) {
      const service = createTournamentFeedService()
      const { publicDir } = server.config
      server.middlewares.use((request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://localhost').pathname
        if (path !== '/tournament-data/feed.json' && path !== '/tournament-data/feed.json.health.json') return next()
        // A local feed.json replaces the live feed and health; Vite serves public files after this middleware.
        if (publicDir && existsSync(join(publicDir, 'tournament-data', 'feed.json'))) return next()
        void service.read().then(({ feed, health }) => {
          const body = path === '/tournament-data/feed.json' ? feed : health
          response.statusCode = body ? 200 : 503
          response.setHeader('content-type', 'application/json; charset=utf-8')
          response.setHeader('cache-control', 'no-store')
          response.end(JSON.stringify(body ?? { ok: false, error: health?.warnings.join(' ') || 'Tournament feed is unavailable' }))
        }, next)
      })
    },
  }
}

/** Development-only personal lookup. The key stays in this process; production does not mount the route. */
function poolLookupPlugin(): Plugin {
  return {
    name: 'pool-lookup',
    apply: 'serve',
    configureServer(server) {
      const env = loadEnv(server.config.mode, server.config.root, '')
      const handle = createPoolLookupHandler({
        apiKey: env.RIOT_API_KEY || undefined,
        cacheDir: join(server.config.root, '.cache', 'pool'),
      })
      server.middlewares.use((request, response, next) => {
        void handle(request, response).then((handled) => { if (!handled) next() }, next)
      })
    },
  }
}

function dpsApiPlugin(): Plugin {
  return {
    name: 'dps-api',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (!isPrivateAuthRequired(server.config.mode, server.config.isProduction)) {
          const url = new URL(request.url ?? '/', 'http://localhost')
          const page = url.pathname.replace(/\/$/, '')
          if (page === '/login') {
            response.writeHead(302, { location: loginDestination(url.search) })
            response.end()
            return
          }
          if (isPrivatePagePath(page) || isPrivateDataPath(url.pathname)) {
            response.setHeader('cache-control', 'private, no-store')
            return next()
          }
        }
        void handleDpsRequest(request, response).then((handled) => { if (!handled) next() }, next)
      })
    },
  }
}
