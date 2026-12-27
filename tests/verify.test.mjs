import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('local verification reuses success for the same inputs and reruns after an input change or failure', {
  skip: process.platform === 'win32',
}, (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'rift-verify-receipt-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (path, content, mode) => {
    const target = join(cwd, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, { mode })
  }
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })

  write('.gitignore', '.cache/\nnode_modules/\n')
  write('tools/dev/verify.mjs', '')
  for (const name of ['verify.mjs', 'prerequisites.mjs']) {
    copyFileSync(fileURLToPath(new URL(`../tools/dev/${name}`, import.meta.url)), join(cwd, 'tools/dev', name))
  }
  const major = Number(process.versions.node.split('.')[0])
  write('package.json', JSON.stringify({ packageManager: 'pnpm@1.0.0', engines: { node: `>=${major} <${major + 1}` } }))
  write('pnpm-lock.yaml', 'lock\n')
  write('node_modules/.modules.yaml', 'modules\n')
  write('node_modules/.pnpm/lock.yaml', 'lock\n')
  write('bin/python3', '#!/bin/sh\nexit 1\n', 0o755)
  write('bin/pnpm', `#!/bin/sh
test "$(git -C .cache/child rev-parse --show-toplevel)" = "$PWD/.cache/child" || exit 12
printf 'Full run\\n'
exit "$(cat .cache/test-exit)"
`, 0o755)
  write('.cache/test-exit', '0\n')
  git('init', '-q', '.cache/child')
  git('init', '-q')
  write('.git/info/exclude', '.agents/artifacts/\n')
  git('add', '.')
  git('-c', 'user.name=Verify Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')

  const env = { PATH: [join(cwd, 'bin'), process.env.PATH].join(delimiter), npm_config_user_agent: 'pnpm/1.0.0' }
  const verify = (args = [], extras = {}) => spawnSync(process.execPath, ['tools/dev/verify.mjs', ...args], {
    cwd, env: { ...env, ...extras }, encoding: 'utf8',
  })
  const first = verify(['--fresh'], {
    GIT_DIR: join(cwd, '.git'),
    GIT_WORK_TREE: cwd,
    npm_lifecycle_script: 'node tools/dev/verify.mjs --fresh',
  })
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /^Full run/u)
  const repeat = verify([], { npm_lifecycle_script: 'node tools/dev/verify.mjs' })
  assert.equal(repeat.status, 0, repeat.stderr)
  assert.match(repeat.stdout, /^Reused successful verification/u)
  assert.match(verify([], { CI: 'true' }).stdout, /^Full run/u)

  // The ignored environment can appear or lose packages without any source changes.
  assert.match(repeat.stdout.trimEnd().split('\n').at(-1), /ML regressions skipped/u)
  const python = '.agents/artifacts/ml-venv/bin/python'
  write(python, `#!/bin/sh\necho '{"python":"/fixture/python"}'\n`, 0o755)
  assert.match(verify().stdout, /^Full run/u)
  const ready = verify()
  assert.match(ready.stdout, /^Reused successful verification/u)
  assert.doesNotMatch(ready.stdout, /ML regressions skipped/u)
  write(python, `#!/bin/sh\necho '{"python":"/fixture/other-python"}'\n`, 0o755)
  assert.match(verify().stdout, /^Full run/u)
  const broken = verify([], { RIFT_ML_PYTHON: join(cwd, 'missing') })
  assert.notEqual(broken.status, 0)
  assert.match(broken.stderr, /RIFT_ML_PYTHON.*missing/u)
  write(python, `#!/bin/sh\necho '{"missing":"torch"}'\n`, 0o755)
  assert.match(verify().stdout, /^Full run/u)
  assert.match(verify().stdout, /ML regressions skipped.*torch/u)
  const incomplete = verify([], { RIFT_ML_PYTHON: join(cwd, python) })
  assert.notEqual(incomplete.status, 0)
  assert.match(incomplete.stderr, /RIFT_ML_PYTHON.*missing torch/u)

  write('.cache/test-exit', '11\n')
  assert.equal(verify(['--fresh']).status, 11)
  const afterFailure = verify()
  assert.equal(afterFailure.status, 11)
  assert.match(afterFailure.stdout, /^Full run/u)

  write('.cache/test-exit', '0\n')
  assert.equal(verify().status, 0)
  assert.match(verify().stdout, /^Reused successful verification/u)
  // Machine state the checks never read leaves the key alone.
  assert.match(verify([], { UNRELATED_SETTING: 'changed' }).stdout, /^Reused successful verification/u)
  write('.gitignore', '.cache/\nnode_modules/\ndist/\n__pycache__/\n')
  assert.match(verify().stdout, /^Full run/u)
  write('dist/index.html', 'build output\n')
  write('tools/ml/__pycache__/x.pyc', 'bytecode\n')
  assert.match(verify().stdout, /^Reused successful verification/u)
  // Settings the checks read are part of the key.
  assert.match(verify([], { TZ: 'Pacific/Auckland' }).stdout, /^Full run/u)
  // A dirty tree caches on its content, so an edit reruns and the same edit then reuses.
  write('src/new.ts', 'export {}\n')
  assert.match(verify().stdout, /^Full run/u)
  assert.match(verify().stdout, /^Reused successful verification/u)
  write('src/ignored.ts', 'export {}\n')
  write('.gitignore', '.cache/\nnode_modules/\ndist/\n__pycache__/\nsrc/ignored.ts\n')
  assert.match(verify().stdout, /^Full run/u)
  write('src/ignored.ts', 'export const changed = 1\n')
  assert.match(verify().stdout, /^Full run/u)
  write('node_modules/.pnpm/lock.yaml', 'changed lock\n')
  const stale = verify()
  assert.equal(stale.status, 1)
  assert.equal(stale.stdout, '')
  assert.match(stale.stderr, /node_modules does not match pnpm-lock\.yaml\. Fix: pnpm install --frozen-lockfile/u)
  write('node_modules/.pnpm/lock.yaml', 'lock\n')
  write('.gitignore', '.cache/\nnode_modules/\n# edited checkout\n')
  assert.match(verify().stdout, /^Full run/u)
})
