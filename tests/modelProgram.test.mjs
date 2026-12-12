import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { checkModelProgram } from '../tools/dev/check-model-program.mjs'

const goals = '## What the models must do\n### Runes\n## Other goals\n### Builds'
const header = readFileSync('docs/model-program.md', 'utf8').split('\n').filter(line => line.startsWith('|')).slice(0, 2).join('\n')
const open = '| rune | Runes | Compare pages | Owner | 2026-12-11 | open | Lower accuracy | | | | |'
const closed = open.replace('open', 'verified').replace('| | | | |', `| team | reviewer | study | ${'a'.repeat(64)} |`)
const check = (row, history) => checkModelProgram(`${header}\n${row}`, goals, history)

test('the tracked ledger covers the ranked capabilities without private inputs', () => {
  checkModelProgram(readFileSync('docs/model-program.md', 'utf8'), readFileSync('docs/soloq/model-goals.md', 'utf8'))
  check(open)
  check(closed)
  check(closed.replace('verified', 'rejected'))
})

test('the ledger follows the capability headings and retains historical keys', () => {
  assert.throws(() => check(open.replace('Runes', 'Pro')), /Missing model capability: Runes/)
  assert.throws(() => check(open.replace('Runes', 'Builds')), /Unknown capability/)
  assert.throws(() => checkModelProgram(header, ''), /Missing capability headings/)
  assert.throws(() => check(open, '+' + open.replace('rune', 'earlier')), /Restore missing model request: earlier/)
  check(closed, '+' + open)
})

test('each request needs a unique key, a requester, a date, a status and a refutation', () => {
  assert.throws(() => check(open + '\n' + open), /unique lowercase key/)
  assert.throws(() => check(open.slice(0, -1)), /eleven columns/)
  assert.throws(() => check(open.replace('Owner', '')), /requester/)
  assert.throws(() => check(open.replace('12-11', '02-30')), /valid YYYY-MM-DD/)
  assert.throws(() => check(open.replace('open', 'pending')), /Unknown status/)
  assert.throws(() => check(open.replace('Lower accuracy', '')), /refutation/)
})

test('closed claims require independent review and a report digest', () => {
  for (const status of ['rejected', 'verified']) {
    const row = closed.replace('verified', status)
    assert.throws(() => check(row.replace('team', '')), /independent reviewer/)
    assert.throws(() => check(row.replace('reviewer', 'TEAM')), /independent reviewer/)
    assert.throws(() => check(row.replace('reviewer', '')), /independent reviewer/)
    assert.throws(() => check(row.replace('study', '')), /evidence/)
    assert.throws(() => check(row.replace('a'.repeat(64), 'abcd')), /SHA-256/)
  }
})
