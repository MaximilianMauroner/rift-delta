import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { missingPrerequisites } from '../tools/dev/prerequisites.mjs'

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'rift-prerequisites-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  write('package.json', JSON.stringify({ packageManager: 'pnpm@7.8.9+sha512.abc', engines: { node: '>=30 <31' } }))
  write('pnpm-lock.yaml', 'lock\n')
  write('node_modules/.pnpm/lock.yaml', 'lock\n')
  write('worker/rust-toolchain.toml', '[toolchain]\nchannel = "1.2.3"\ncomponents = ["rustfmt", "clippy"]\nprofile = "minimal"\n')
  write('node_modules/playwright-core/package.json', JSON.stringify({ exports: { '.': './index.cjs', './lib/coreBundle': './coreBundle.cjs' } }))
  write('node_modules/playwright-core/index.cjs', `exports.chromium = { executablePath: () => ${JSON.stringify(join(root, 'browsers/chromium'))} }\n`)
  write('node_modules/playwright-core/coreBundle.cjs', `exports.registry = { registry: { findExecutable: name => ({ executablePath: () => ${JSON.stringify(join(root, 'browsers'))} + '/' + name }) } }\n`)
  write('browsers/chromium', '')
  write('browsers/chromium-headless-shell', '')
  return { root, write }
}

const ready = { nodeVersion: '30.4.0', env: { npm_config_user_agent: 'pnpm/7.8.9 npm/? node/v30.4.0 linux x64' } }
const rustup = (status, stdout = '') => () => ({ status, stdout })

test('a prepared checkout has no missing prerequisite', (t) => {
  const { root } = checkout(t)
  const run = rustup(0, 'cargo-x86_64-unknown-linux-gnu\nclippy-x86_64-unknown-linux-gnu\nrustfmt-x86_64-unknown-linux-gnu\n')
  assert.deepEqual(missingPrerequisites(['node', 'browser', 'rust'], { root, ...ready, run }), [])
})

test('Node outside the package.json engines range names the major to install', (t) => {
  const { root } = checkout(t)
  for (const nodeVersion of ['29.9.9', '31.0.0']) {
    const problems = missingPrerequisites(['node'], { root, ...ready, nodeVersion })
    assert.equal(problems.length, 1)
    assert.match(problems[0], new RegExp(`^Node ${nodeVersion.replaceAll('.', '\\.')} does not satisfy ">=30 <31".* Fix: prefix the command with npx -y -p node@30 --$`))
  }
  assert.deepEqual(missingPrerequisites(['node'], { root, ...ready, nodeVersion: '30.0.0' }), [])
})

test('pnpm that differs from packageManager, or is absent, names the pinned version', (t) => {
  const { root } = checkout(t)
  const mismatch = missingPrerequisites(['node'], { root, ...ready, env: { npm_config_user_agent: 'pnpm/7.8.8 npm/? node/v30.4.0' } })
  assert.deepEqual(mismatch, ['pnpm is 7.8.8, but package.json pins pnpm@7.8.9+sha512.abc. Fix: corepack enable pnpm'])

  const calls = []
  const run = (command, args) => { calls.push([command, ...args]); return { error: Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' }) } }
  const absent = missingPrerequisites(['node'], { root, ...ready, env: {}, run })
  assert.deepEqual(calls, [['pnpm', '--version']])
  assert.deepEqual(absent, ['pnpm is not installed, but package.json pins pnpm@7.8.9+sha512.abc. Fix: corepack enable pnpm'])
  assert.deepEqual(missingPrerequisites(['node'], { root, ...ready, env: {}, run: () => ({ stdout: '7.8.9\n' }) }), [])
})

test('missing or stale node_modules names the install command', (t) => {
  const { root, write } = checkout(t)
  write('pnpm-lock.yaml', 'lock after a pull\n')
  assert.deepEqual(missingPrerequisites(['node', 'browser'], { root, ...ready }), [
    'node_modules does not match pnpm-lock.yaml. Fix: pnpm install --frozen-lockfile',
  ])
  rmSync(join(root, 'node_modules'), { recursive: true })
  assert.deepEqual(missingPrerequisites(['node', 'browser'], { root, ...ready }), [
    'node_modules is missing. Fix: pnpm install --frozen-lockfile',
  ])
})

test('a missing Chromium build is reported only on paths that need a browser', (t) => {
  const { root } = checkout(t)
  rmSync(join(root, 'browsers/chromium-headless-shell'))
  assert.deepEqual(missingPrerequisites(['node'], { root, ...ready }), [])
  assert.deepEqual(missingPrerequisites(['node', 'browser'], { root, ...ready }), [
    'The Chromium build for the installed playwright-core is missing. Fix: pnpm exec playwright-core install chromium',
  ])
})

test('Rust problems name the install command from worker/rust-toolchain.toml', (t) => {
  const { root } = checkout(t)
  const install = 'rustup toolchain install 1.2.3 --profile minimal --component rustfmt --component clippy'
  const calls = []
  const notInstalled = missingPrerequisites(['rust'], { root, ...ready, run: (command, args, options) => {
    calls.push([command, ...args, options.env.RUSTUP_AUTO_INSTALL])
    return { status: 1, stdout: '' }
  } })
  assert.deepEqual(calls, [['rustup', 'component', 'list', '--toolchain', '1.2.3', '--installed', '0']])
  assert.deepEqual(notInstalled, [`Rust toolchain 1.2.3 from worker/rust-toolchain.toml is not installed. Fix: ${install}`])

  assert.deepEqual(missingPrerequisites(['rust'], { root, ...ready, run: rustup(0, 'rustc-x86_64-unknown-linux-gnu\nrustfmt-x86_64-unknown-linux-gnu\n') }), [
    `Rust toolchain 1.2.3 lacks clippy. Fix: ${install}`,
  ])
  const [noRustup] = missingPrerequisites(['rust'], { root, ...ready, run: () => ({ error: new Error('spawn rustup ENOENT') }) })
  assert.match(noRustup, /^rustup is not installed\. Fix: curl .*sh\.rustup\.rs/)
  assert.ok(noRustup.endsWith(install))

  // A checkout without node_modules can still run the worker suite.
  rmSync(join(root, 'node_modules'), { recursive: true })
  assert.deepEqual(missingPrerequisites(['rust'], { root, ...ready, run: rustup(0, 'clippy\nrustfmt\n') }), [])
})

test('the command fails before setup with one line for each missing prerequisite', (t) => {
  const { root } = checkout(t)
  rmSync(join(root, 'node_modules'), { recursive: true })
  mkdirSync(join(root, 'tools/dev'), { recursive: true })
  copyFileSync(fileURLToPath(new URL('../tools/dev/prerequisites.mjs', import.meta.url)), join(root, 'tools/dev/prerequisites.mjs'))
  const result = spawnSync(process.execPath, ['tools/dev/prerequisites.mjs', 'node', 'browser'], {
    cwd: root, env: { PATH: process.env.PATH, npm_config_user_agent: 'pnpm/7.8.9' }, encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.deepEqual(result.stderr.trimEnd().split('\n'), [
    'Missing prerequisites:',
    `- Node ${process.versions.node} does not satisfy ">=30 <31" from package.json. Fix: prefix the command with npx -y -p node@30 --`,
    '- node_modules is missing. Fix: pnpm install --frozen-lockfile',
  ])
})
