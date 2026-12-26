import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))

function versionParts(version) {
  const parts = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version)
  if (!parts) throw new Error(`Unsupported version ${version}`)
  return parts.slice(1).map(part => Number(part ?? 0))
}

function satisfies(version, range) {
  const actual = versionParts(version)
  return range.trim().split(/\s+/).every(comparator => {
    const match = /^(>=|<=|>|<|=)?(\d[\d.]*)$/.exec(comparator)
    if (!match) throw new Error(`Unsupported engines range ${range}: use space-separated comparators`)
    const wanted = versionParts(match[2])
    const order = actual.map((part, index) => Math.sign(part - wanted[index])).find(Boolean) ?? 0
    return { '>=': order >= 0, '<=': order <= 0, '>': order > 0, '<': order < 0 }[match[1]] ?? order === 0
  })
}

function nodeProblems(root, { nodeVersion, env, run }) {
  const { engines, packageManager } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const problems = []
  if (!satisfies(nodeVersion, engines.node)) {
    const major = /\d+/.exec(engines.node)[0]
    problems.push(`Node ${nodeVersion} does not satisfy "${engines.node}" from package.json. Fix: prefix the command with npx -y -p node@${major} --`)
  }

  const [, wantedPnpm] = /^pnpm@([\d.]+)/.exec(packageManager)
  const agent = /^pnpm\/(\S+)/.exec(env.npm_config_user_agent ?? '')
  const pnpm = agent ? agent[1] : run('pnpm', ['--version'], { cwd: root }).stdout?.trim()
  if (pnpm !== wantedPnpm) {
    problems.push(`pnpm is ${pnpm || 'not installed'}, but package.json pins ${packageManager}. Fix: corepack enable pnpm`)
  }

  const installed = join(root, 'node_modules/.pnpm/lock.yaml')
  if (!existsSync(installed)) {
    problems.push('node_modules is missing. Fix: pnpm install --frozen-lockfile')
  } else if (!readFileSync(installed).equals(readFileSync(join(root, 'pnpm-lock.yaml')))) {
    problems.push('node_modules does not match pnpm-lock.yaml. Fix: pnpm install --frozen-lockfile')
  }
  return problems
}

function browserProblems(root) {
  const require = createRequire(join(root, 'package.json'))
  let paths
  try {
    const { registry } = require('playwright-core/lib/coreBundle').registry
    paths = [require('playwright-core').chromium.executablePath(), registry.findExecutable('chromium-headless-shell').executablePath()]
  } catch (error) {
    // nodeProblems reports a missing or stale install.
    if (error.code === 'MODULE_NOT_FOUND') return []
    throw error
  }
  return paths.every(path => existsSync(path)) ? [] : [
    'The Chromium build for the installed playwright-core is missing. Fix: pnpm exec playwright-core install chromium',
  ]
}

function rustProblems(root, { env, run }) {
  const toolchain = readFileSync(join(root, 'worker/rust-toolchain.toml'), 'utf8')
  const value = name => new RegExp(`^${name}\\s*=\\s*(.+)$`, 'm').exec(toolchain)[1]
  const channel = JSON.parse(value('channel'))
  const components = JSON.parse(value('components'))
  const install = `rustup toolchain install ${channel} --profile ${JSON.parse(value('profile'))} ${components.map(name => `--component ${name}`).join(' ')}`

  // An explicit --toolchain never falls back to another toolchain.
  const listed = run('rustup', ['component', 'list', '--toolchain', channel, '--installed'], { env: { ...env, RUSTUP_AUTO_INSTALL: '0' } })
  if (listed.error) {
    return [`rustup is not installed. Fix: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && ${install}`]
  }
  if (listed.status !== 0) {
    return [`Rust toolchain ${channel} from worker/rust-toolchain.toml is not installed. Fix: ${install}`]
  }
  const present = listed.stdout.split('\n')
  const missing = components.filter(name => !present.some(line => line === name || line.startsWith(`${name}-`)))
  return missing.length ? [`Rust toolchain ${channel} lacks ${missing.join(' and ')}. Fix: ${install}`] : []
}

/**
 * Returns one line per missing prerequisite. Each line ends with the command that fixes it.
 * `node` covers Node, pnpm and installed packages. `browser` and `rust` cover the paths that need them.
 */
export function missingPrerequisites(needs, {
  root = repositoryRoot,
  nodeVersion = process.versions.node,
  env = process.env,
  run = (command, args, options) => spawnSync(command, args, { encoding: 'utf8', shell: process.platform === 'win32', ...options }),
} = {}) {
  const unknown = needs.filter(need => !['node', 'browser', 'rust'].includes(need))
  if (unknown.length) throw new Error(`Unknown prerequisite ${unknown.join(', ')}: use node, browser or rust`)
  root = resolve(root)
  return [
    ...needs.includes('node') ? nodeProblems(root, { nodeVersion, env, run }) : [],
    ...needs.includes('browser') ? browserProblems(root) : [],
    ...needs.includes('rust') ? rustProblems(root, { env, run }) : [],
  ]
}

export function requirePrerequisites(...needs) {
  const problems = missingPrerequisites(needs)
  if (!problems.length) return
  console.error(['Missing prerequisites:', ...problems.map(problem => `- ${problem}`)].join('\n'))
  process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  requirePrerequisites(...process.argv.slice(2))
}
