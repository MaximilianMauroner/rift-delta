import { resolve } from 'node:path'
import { pinReview, reviewReceipt, reviewTarget } from './review-store.mjs'

const [command, rootArg, generation, ...extra] = process.argv.slice(2)
if (!rootArg || extra.length || (command === 'pin') !== Boolean(generation)
  || !['status', 'pin', 'rollback', 'follow'].includes(command)) {
  throw new Error('Usage: node scripts/review-control.mjs status|rollback|follow|pin ROOT [GENERATION]')
}
const root = resolve(rootArg)
const active = await reviewReceipt(root)
if (command === 'rollback') {
  if (!active?.previous) throw new Error('No previous validated generation for this release')
  await pinReview(root, active.previous)
}
if (command === 'pin') await pinReview(root, generation)
if (command === 'follow') await pinReview(root, null)
console.log(JSON.stringify({
  requested: await reviewTarget(root),
  lastValidated: active?.generation ?? null,
  previous: active?.previous ?? null,
  activatedAt: active?.activatedAt ?? null,
}, null, 2))
