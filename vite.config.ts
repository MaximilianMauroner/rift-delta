import { handleDpsRequest, isPrivateDataPath, SOLOQ_PAGE_PATHS } from './scripts/dps/http'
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
  plugins: [dpsApiPlugin(), scalingPreviewPlugin(), poolLookupPlugin(), rankingManifestPreloadPlugin(), homepagePrerenderPlugin(), liveTournamentFeedPlugin(), react(), tailwindcss()],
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
      const development = server.config.mode === 'development' && !server.config.isProduction
      server.middlewares.use((request, response, next) => {
        if (development) {
          const url = new URL(request.url ?? '/', 'http://localhost')
          const page = url.pathname.replace(/\/$/, '')
          if (page === '/login') {
            const target = url.searchParams.get('next') ?? ''
            response.writeHead(302, { location: SOLOQ_PAGE_PATHS.has(target) ? target : '/champions' })
            response.end()
            return
          }
          if (SOLOQ_PAGE_PATHS.has(page) || isPrivateDataPath(url.pathname)) {
            response.setHeader('cache-control', 'private, no-store')
            return next()
          }
        }
        void handleDpsRequest(request, response).then((handled) => { if (!handled) next() }, next)
      })
    },
  }
}
