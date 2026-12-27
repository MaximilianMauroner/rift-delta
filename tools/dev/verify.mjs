import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { mlPython, requirePrerequisites } from './prerequisites.mjs'

requirePrerequisites('node')

const exec = promisify(execFile)
const environment = { ...process.env }
const { stdout: gitLocalVariables } = await exec('git', ['rev-parse', '--local-env-vars'])
for (const name of gitLocalVariables.trim().split(/\s+/u)) delete environment[name]
const cacheDir = '.cache/verify'
const receiptPath = join(cacheDir, 'last-pass.json')
// Ignored paths no check reads: installs, build output, caches, local data and Python bytecode.
// Any other ignored file is hashed, since tsc and ESLint do not honour .gitignore.
const unreadIgnored = ['.agent/artifacts', '.agents/artifacts', '.cache', 'data', 'dist', 'node_modules',
  'public/data', 'public/tournament-data', 'worker/target', '**/__pycache__']
// Settings that point checks at external state disable reuse.
const externalInputs = /^(CI$|DATABASE_URL$|DPS_TEST_DATABASE_URL$|NODE_OPTIONS$|NODE_V8_COVERAGE$|RANKING_.*(?:TEST|BINARY|ENDPOINT))/
// Settings the checks read. Every other variable is left out of the key.
const keyedEnvironment = [
  'LANG', 'LC_ALL', 'MODEL_INFERENCE_ORIGIN', 'NODE_ENV', 'ORACLES_ELIXIR_CSV_URL',
  'PROTOTYPE_ACCESS_PASSWORD', 'PROTOTYPE_SESSION_SECRET', 'RIFT_ML_PYTHON', 'RIFT_MODELS', 'TSX_TSCONFIG_PATH', 'TZ',
]

async function git(...args) {
  const { stdout } = await exec('git', args, { env: environment, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

async function contentHash(path) {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return error.code
    throw error
  }
}

function canCache() {
  return !Object.keys(environment).some((name) => externalInputs.test(name) && environment[name])
}

function parsePorcelainPaths(status) {
  const paths = []
  const tokens = status.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry) continue
    const xy = entry.slice(0, 2)
    const filePath = entry.slice(3)
    if (filePath) paths.push(filePath)
    if (xy.includes('R') || xy.includes('C')) {
      const origPath = tokens[++i]
      if (origPath) paths.push(origPath)
    }
  }
  return paths
}

// The key covers what typecheck, lint, the layout and ledger checks and the unit tier read:
// HEAD (the ledger check reads history), every dirty/untracked/non-excluded-ignored file as
// it is on disk (so a dirty tree still caches), the installed packages, the Node and pnpm
// versions, and a few settings.
async function fingerprint(ml) {
  // The Gamba consumer parity test (../gamba or GAMBA_CONSUMER_ROOT) is outside the unit tier, so it is no input.
  if (!canCache()) {
    return null
  }
  try {
    const [head, status, ignored] = await Promise.all([
      git('rev-parse', 'HEAD'),
      git('status', '--porcelain', '-z', '-uall'),
      git('ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.',
        ...unreadIgnored.map((path) => `:(exclude,glob)${path}/**`)),
    ])
    const pnpmVersion = /\bpnpm\/(\S+)/u.exec(environment.npm_config_user_agent ?? '')?.[1] ?? null
    const hash = createHash('sha256').update(JSON.stringify([
      head.trim(), status, process.platform, process.arch, process.version, pnpmVersion, ml,
      keyedEnvironment.map((name) => [name, environment[name] ?? null]),
    ]))
    const paths = [...new Set([
      ...parsePorcelainPaths(status),
      ...ignored.split('\0'),
      'node_modules/.modules.yaml',
      'node_modules/.pnpm/lock.yaml',
    ])].filter(Boolean).sort()
    const digests = new Array(paths.length)
    let cursor = 0
    const workers = Array.from({ length: Math.min(32, paths.length) }, async () => {
      while (cursor < paths.length) {
        const index = cursor++
        digests[index] = await contentHash(paths[index])
      }
    })
    await Promise.all(workers)
    for (let i = 0; i < paths.length; i++) hash.update(JSON.stringify([paths[i], digests[i]]))
    return hash.digest('hex')
  } catch {
    return null
  }
}

async function readReceipt() {
  try {
    return JSON.parse(await readFile(receiptPath, 'utf8'))
  } catch {
    return null
  }
}

async function verifyFull() {
  const child = spawn('pnpm', ['run', 'verify:full'], { env: environment, stdio: 'inherit', shell: process.platform === 'win32' })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}

const fresh = process.argv.includes('--fresh')
const cacheable = canCache()
const ml = mlPython(environment)
const key = fresh || !cacheable ? null : await fingerprint(ml)
const receipt = key ? await readReceipt() : null
if (receipt?.key === key && typeof receipt.verifiedAt === 'string') {
  console.log(`Reused successful verification from ${receipt.verifiedAt}. Run pnpm verify --fresh to rerun every check.`)
  if (ml.skip) console.log(ml.skip)
} else {
  if (cacheable) await rm(receiptPath, { force: true }).catch(() => {})
  process.exitCode = await verifyFull()
  if (process.exitCode === 0 && cacheable) {
    const postKey = await fingerprint(ml)
    if (postKey && (fresh || postKey === key)) {
      const tempPath = join(cacheDir, `${randomUUID()}.json`)
      try {
        await mkdir(cacheDir, { recursive: true })
        await writeFile(tempPath, JSON.stringify({ key: postKey, verifiedAt: new Date().toISOString() }))
        await rename(tempPath, receiptPath)
      } catch {
        await rm(tempPath, { force: true }).catch(() => {})
      }
    }
  }
}
