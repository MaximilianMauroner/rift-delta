import { spawn } from 'node:child_process'
import { globSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureReferencePublicData } from '../../scripts/reference-public-data.mjs'
import { requirePrerequisites } from './prerequisites.mjs'

requirePrerequisites('node', 'browser')
await ensureReferencePublicData()

const largestFirst = (paths) => paths
  .map((path) => ({ path, size: statSync(path).size }))
  .sort((a, b) => b.size - a.size)
  .map(({ path }) => path)

const browserJourneys = largestFirst(globSync('tests/**/*Browser.test.ts'))
const browserSet = new Set(browserJourneys)
const otherTests = largestFirst([...globSync('tests/**/*.test.ts'), ...globSync('tests/**/*.test.mjs')]
  .filter((path) => !path.startsWith('tests/dps/') && !browserSet.has(path)))

const env = { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.app.json' }

async function run(files, concurrency, childEnv = env) {
  if (!files.length) return 0
  const child = spawn(process.execPath, ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, ...files], {
    env: childEnv,
    stdio: 'inherit',
  })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}

async function runBrowserJourneys(concurrency) {
  if (!browserJourneys.length) return 0
  const tempDir = await mkdtemp(join(tmpdir(), 'rift-browser-test-'))
  try {
    const outDir = join(tempDir, 'build')
    const { build } = await import('vite')
    await build({ logLevel: 'warn', build: { outDir, copyPublicDir: false, emptyOutDir: true } })
    return await run(browserJourneys, concurrency, {
      ...env,
      RIFT_BROWSER_TEST_BUILD_DIR: outDir,
      RIFT_TEST_VITE_CACHE_ROOT: join(tempDir, 'vite-cache'),
    })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

// Each journey drives its own Chromium. Given more than half the cores, journeys starve each other past their timeouts.
const browserWorkers = Math.max(1, Math.floor(availableParallelism() / 2))
const workers = Math.max(1, availableParallelism() - browserWorkers)
const results = await Promise.allSettled([run(otherTests, workers), runBrowserJourneys(browserWorkers)])
const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
if (errors.length) throw new AggregateError(errors, 'Could not run ranking tests')
process.exitCode = results.find((result) => result.value !== 0)?.value ?? 0
