import assert from 'node:assert/strict'
import test from 'node:test'
import { loginDestination } from '../src/views/dps/loginDestination.ts'
import { soloqPathRedirect } from '../src/views/shellConfig.ts'

const at = (pathname: string, hash = '', search = '') => ({ pathname, hash, search })

test('a SoloQ view off its own path moves to the guarded path, keeping search and hash', () => {
  assert.equal(soloqPathRedirect('champions', at('/', '#champions')), '/champions#champions')
  assert.equal(soloqPathRedirect('scaling', at('/rankings', '#scaling', '?x=1')), '/champions?x=1#scaling')
  assert.equal(soloqPathRedirect('champions', at('/champions', '#champions/Ahri')), null)
  assert.equal(soloqPathRedirect('scaling', at('/champions/', '#scaling')), null)
  assert.equal(soloqPathRedirect('rankings', at('/', '#rankings')), null)
})

test('login returns only to a path on this site', () => {
  assert.equal(loginDestination('?next=/champions'), '/champions')
  assert.equal(loginDestination(''), '/champions')
  for (const next of ['//evil.example', 'https://evil.example', '/\\evil.example']) {
    assert.equal(loginDestination(`?next=${encodeURIComponent(next)}`), '/champions')
  }
  assert.equal(loginDestination('?next=/%2Fevil.example'), '/champions')
})
