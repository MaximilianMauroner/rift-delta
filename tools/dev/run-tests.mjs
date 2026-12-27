import { spawn } from 'node:child_process'
import { existsSync, globSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureReferencePublicData } from '../../scripts/reference-public-data.mjs'
import { mlPython, requirePrerequisites } from './prerequisites.mjs'

// Modes:
//   (none)          every test outside tests/dps/, browser journeys included (pnpm test:ranking)
//   --unit          the fast offline tier that verify:full runs before every push (pnpm test:unit)
//   --file <paths>  the given files with the app tsconfig paths (pnpm test:file)
const [mode, ...modeArgs] = process.argv.slice(2)
if (mode !== undefined && mode !== '--unit' && mode !== '--file') {
  throw new Error(`Unknown option ${mode}: use --unit or --file <paths...>`)
}

// The unit tier must stay offline, skip the reference data and Vite builds, and finish in
// about a minute. Browser journeys (*Browser.test.ts) are always left out. Each entry says why.
const notUnit = new Map(Object.entries({
  // Read the downloaded reference data.
  'tests/artifact.test.ts': 'reference data',
  'tests/publicArtifactIdentity.test.ts': 'reference data',
  'tests/publicArtifactLoading.test.ts': 'reference data',
  'tests/railwayBucketState.test.ts': 'reference data',
  'tests/railwayServer.test.ts': 'reference data',
  'tests/teamBranding.test.ts': 'reference data',
  // Need a Rust binary, MinIO or a sibling Gamba checkout; they skip without one.
  'tests/forecastConsumerParity.test.ts': 'Gamba checkout',
  'tests/rustProviderFetchParity.test.ts': 'Rust binary',
  'tests/rustRawSourceParity.test.ts': 'Rust binary',
  'tests/rustStorageMinio.test.ts': 'MinIO',
  'tests/seriesPassShadow.test.ts': 'Rust binary',
  // Slow: over 30 s each.
  'tests/incrementalRankingIntegration.test.ts': 'slow full ranking replay',
  'tests/liveCoachContract.test.ts': 'slow, spawns the Python model service',
  'tests/pregameForecast.test.ts': 'slow calibration search CLI',
}))

// Known heavy tests (e.g. tiny wrappers that spawn Python or run large Monte Carlo loops)
// are scheduled first across distinct shards so they never stack at the tail of one shard.
const heavyPriority = new Map([
  ['tests/mlRegressions.test.mjs', 7],
  ['tests/researchIntake.test.mjs', 6],
  ['tests/swissDraw.test.ts', 5],
  ['tests/swissStats.test.ts', 4],
  ['tests/collector.test.mjs', 3],
  ['tests/incrementalBenchmarkAssertions.test.ts', 2],
  ['tests/championWindows.test.ts', 1],
])

const largestFirst = (paths) => paths
  .map((path) => ({ path, priority: heavyPriority.get(path) ?? 0, size: statSync(path).size }))
  .sort((a, b) => (b.priority - a.priority) || (b.size - a.size))
  .map(({ path }) => path)

const env = { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.app.json' }
const loaderPath = new URL('./ts-loader.mjs', import.meta.url).href

function spawnNode(args, childEnv) {
  const child = spawn(process.execPath, args, { env: childEnv, stdio: 'inherit' })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}

async function run(files, concurrency, childEnv = env, { isolate = false } = {}) {
  if (!files.length) return 0
  if (isolate || files.length <= 2) {
    return spawnNode(['--import', loaderPath, '--test', `--test-concurrency=${Math.min(concurrency, files.length)}`, ...files], childEnv)
  }
  // File-level before/after hooks share the entire shard under isolation=none.
  // The cold-restore fixture freezes Date, invalidating other suites' sessions.
  const isolated = files.filter((file) => file.endsWith('refreshColdRestore.test.ts'))
  const shared = files.filter((file) => !isolated.includes(file))
  const shardCount = Math.max(1, Math.min(concurrency, shared.length))
  const shards = Array.from({ length: shardCount }, () => [])
  // Snake-order largestFirst files across shards for balanced wall time.
  shared.forEach((file, index) => {
    const cycle = Math.floor(index / shardCount)
    const slot = cycle % 2 === 0 ? index % shardCount : shardCount - 1 - (index % shardCount)
    shards[slot].push(file)
  })
  const tasks = shards
    .filter((shard) => shard.length > 0)
    .map((shard) => spawnNode(['--import', loaderPath, '--test', '--test-isolation=none', ...shard], childEnv))
  if (isolated.length) {
    tasks.push(run(isolated, 1, childEnv, { isolate: true }))
  }
  const codes = await Promise.all(tasks)
  return codes.find((code) => code !== 0) ?? 0
}

async function runBrowserJourneys(browserJourneys, concurrency) {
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

if (mode === '--file') {
  requirePrerequisites('node')
  if (!modeArgs.length) throw new Error('Usage: pnpm test:file <paths...>')
  process.exitCode = await run(modeArgs, availableParallelism())
} else {
  const browserJourneys = largestFirst(globSync('tests/**/*Browser.test.ts'))
  const browserSet = new Set(browserJourneys)
  const otherTests = largestFirst([...globSync('tests/**/*.test.ts'), ...globSync('tests/**/*.test.mjs')]
    .filter((path) => !path.startsWith('tests/dps/') && !browserSet.has(path)))

  // CI runs only the full suite, so check the unit tier's list there too.
  const stale = [...notUnit.keys()].filter((path) => !existsSync(path))
  if (stale.length) throw new Error(`Remove missing files from the unit exclusions: ${stale.join(', ')}`)

  if (mode === '--unit') {
    requirePrerequisites('node')
    const { skip } = mlPython()
    process.exitCode = await run(otherTests.filter((path) => !notUnit.has(path)), availableParallelism())
    if (skip) console.log(skip)
  } else {
    requirePrerequisites('node', 'browser')
    await ensureReferencePublicData()
    // Each journey drives its own Chromium. Given more than half the cores, journeys starve each other past their timeouts.
    const browserWorkers = Math.max(1, Math.floor(availableParallelism() / 2))
    const workers = Math.max(1, availableParallelism() - browserWorkers)
    const results = await Promise.allSettled([run(otherTests, workers), runBrowserJourneys(browserJourneys, browserWorkers)])
    const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Could not run ranking tests')
    process.exitCode = results.find((result) => result.value !== 0)?.value ?? 0
  }
}
