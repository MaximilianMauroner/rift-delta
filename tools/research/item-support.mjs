import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const minimum = 9812

function supportedArm({ funded, supported, buyerWeight, buyerWeightSquared }, total) {
  if (!Number.isSafeInteger(funded) || !Number.isSafeInteger(supported) ||
      funded < total * 0.2 || supported < funded / 2 || supported > funded || supported < minimum) return false
  if (!Number.isFinite(buyerWeight) || !Number.isFinite(buyerWeightSquared) ||
      buyerWeight < supported || buyerWeightSquared < buyerWeight) return false
  const effectiveBuyers = buyerWeight ** 2 / buyerWeightSquared
  return effectiveBuyers >= minimum && effectiveBuyers <= supported + 1e-6
}

export function qualifies({ champion, role, items, arms, maxImbalance }) {
  if (!champion || !role || !Array.isArray(items) || items.length !== 2 || !items.every(Boolean) ||
      items[0] === items[1] || !Array.isArray(arms) || arms.length !== 2) throw new Error('Expected one champion, role and two different items')
  const total = arms.reduce((n, arm) => n + arm.funded, 0)
  return Number.isFinite(maxImbalance) && maxImbalance >= 0 && maxImbalance <= 0.1 &&
    arms.every(arm => supportedArm(arm, total))
}

export function reopen(markdown, records) {
  if (!records.some(qualifies)) return markdown
  return markdown.replace(/^(\| items \|[^\n]*?\| )blocked( \|)/m, '$1active$2')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ledger = 'docs/model-program.md'
  const before = readFileSync(ledger, 'utf8')
  const records = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const passing = records.filter(qualifies)
  console.log(`${passing.length} of ${records.length} first-item comparisons qualify for review`)
  for (const { champion, role, items } of passing) console.log(champion, role, ...items)
  const after = reopen(before, passing)
  if (before !== after) writeFileSync(ledger, after)
}
