import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const ledger = 'docs/model-program.md'
const header = '| Key | Capability | Request | Asked by | Date | Status | Refutation | Author | Reviewer | Evidence | SHA-256 |'
const statuses = new Set(['open', 'active', 'verified', 'rejected', 'blocked'])

export function checkModelProgram(markdown, goals, history = '') {
  const section = goals.split(/^## What the models must do\s*$/m)[1]?.split(/^## /m)[0] ?? ''
  const capabilities = new Set(Array.from(section.matchAll(/^### (.+)$/gm), match => match[1].trim()))
  if (!capabilities.size) throw new Error('Missing capability headings in docs/soloq/model-goals.md')

  const lines = markdown.trim().split(/\r?\n/)
  const start = lines.indexOf(header)
  if (start < 0 || !/^\|(?:\s*-{3,}\s*\|){11}$/.test(lines[start + 1])) throw new Error('Invalid model ledger header')
  const keys = new Set()
  const covered = new Set()
  for (const [i, line] of lines.entries()) {
    if (i < start + 2) continue
    const cells = line.split('|').map(cell => cell.trim())
    const fail = reason => { throw new Error(`${ledger}:${i + 1} ${reason}`) }
    if (cells.length !== 13 || cells[0] || cells.at(-1)) fail('Expected eleven columns')
    const [, key, capability, request, source, date, status, refutation, author, reviewer, evidence, hash] = cells
    if (!/^[a-z][a-z0-9-]*$/.test(key) || keys.has(key)) fail('Use a unique lowercase key')
    if (!capabilities.has(capability) && capability !== 'Pro') fail('Unknown capability')
    if (!request || !source || !refutation) fail('Include a request, requester and refutation')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) fail('Use a valid YYYY-MM-DD date')
    if (!statuses.has(status)) fail('Unknown status')
    if (status === 'verified' || status === 'rejected') {
      if (!author || !reviewer || author.toLowerCase() === reviewer.toLowerCase()) fail('Name the author and an independent reviewer')
      if (!evidence || !/^[a-f0-9]{64}$/.test(hash)) fail('Include an evidence reference and SHA-256')
    }
    keys.add(key)
    covered.add(capability)
  }
  for (const name of capabilities) {
    if (!covered.has(name)) throw new Error(`Missing model capability: ${name}`)
  }
  for (const [, key] of history.matchAll(/^\+\| ([a-z][a-z0-9-]*) \|/gm)) {
    if (!keys.has(key)) throw new Error(`Restore missing model request: ${key}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const history = execFileSync('git', ['log', '--first-parent', '--format=', '-p', '--', ledger], { encoding: 'utf8' })
  checkModelProgram(readFileSync(ledger, 'utf8'), readFileSync('docs/soloq/model-goals.md', 'utf8'), history)
  console.log('Model ledger passed')
}
