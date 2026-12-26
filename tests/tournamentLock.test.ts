import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { acquireCollectorLock } from '../scripts/tournament-feed-collector'

const deadOwner = JSON.stringify({ host: hostname(), pid: 999999999, startedAt: '2020-01-01T00:00:00Z' })
const long = new Date('2020-01-01T00:00:00Z')

// Orders that let nobody or two collectors through before claims carried their owner from the start.
const knownBadOrders = [[2, 9, 11], [2, 10, 12], [3, 10, 11], [1, 4, 15], [2, 5, 15], [2, 9, 19]]
// The unit run samples the other orders. TOURNAMENT_LOCK_ALL_ORDERS=1 tries thousands, in minutes.
const everyOrder = process.env.TOURNAMENT_LOCK_ALL_ORDERS === '1'
const stride = everyOrder ? 1 : 5

type Operation = (...args: never[]) => Promise<unknown>
const operations = ['link', 'mkdir', 'readFile', 'rename', 'rm', 'stat', 'writeFile'] as const

/**
 * Runs two collectors one file operation at a time and changes between them only after the
 * given numbers of steps, so every run of a schedule has the same order.
 */
async function race(lock: string, switches: number[], reuseInodes: boolean) {
  const contender = new AsyncLocalStorage<number>()
  const parked = new Map<number, () => Promise<void>>()
  const originals = operations.map((name) => [name, fs[name]] as const)
  for (const [name, original] of originals) {
    const replacement = (...args: never[]) => {
      const id = contender.getStore()
      if (id === undefined) return (original as Operation)(...args)
      return new Promise((settle, fail) => parked.set(id, async () => {
        await (original as Operation)(...args).then((value) => {
          if (name === 'stat' && reuseInodes) (value as { ino: number }).ino = 1
          settle(value)
        }, fail)
      }))
    }
    Object.assign(fs, { [name]: replacement })
  }
  syncBuiltinESMExports()
  try {
    const running = new Set([0, 1])
    const attempts = Promise.allSettled([0, 1].map((id) => contender.run(id, () => acquireCollectorLock(lock).finally(() => running.delete(id)))))
    let current = 0
    let steps = 0
    while (running.size) {
      // Wait until each collector still running is stopped at its next file operation.
      while (parked.size < running.size) await new Promise((next) => setImmediate(next))
      if (switches.includes(steps)) current = 1 - current
      if (!parked.has(current)) current = 1 - current
      const step = parked.get(current)
      if (!step) break
      parked.delete(current)
      steps += 1
      await step()
      await new Promise((next) => setImmediate(next))
    }
    return { winners: (await attempts).filter((attempt) => attempt.status === 'fulfilled').length, steps }
  } finally {
    Object.assign(fs, Object.fromEntries(originals))
    syncBuiltinESMExports()
  }
}

for (const leftovers of [['.recovering'], ['.recovering', '']]) {
  for (const reuseInodes of [false, true]) {
    const name = `${leftovers.length > 1 ? 'old claim and an old lock' : 'old claim'}${reuseInodes ? ' with reused inode numbers' : ''}`
    test(`exactly one of two collectors gets past an ${name}, in any order`, async () => {
      const root = await fs.mkdtemp(join(tmpdir(), 'tournament-lock-order-'))
      const failures: string[] = []
      let runs = 0
      const attempt = async (...switches: number[]) => {
        const lock = join(root, String(runs++), 'feed.lock')
        for (const suffix of leftovers) {
          await fs.mkdir(lock + suffix, { recursive: true })
          if (!suffix) await fs.writeFile(join(lock, 'owner.json'), deadOwner)
          await fs.utimes(lock + suffix, long, long)
        }
        const { winners, steps } = await race(lock, switches, reuseInodes)
        if (winners !== 1) failures.push(`${winners} owners when changing after steps ${switches.join(', ')}`)
        return steps
      }
      try {
        const steps = await attempt()
        for (const order of knownBadOrders) await attempt(...order)
        for (let a = 1; a <= (everyOrder ? 9 : 8); a += stride) {
          for (let b = a + 1; b < steps; b += stride) {
            for (let c = b + 1; c <= steps; c += stride) await attempt(a, b, c)
          }
        }
        assert.deepEqual(failures.slice(0, 5), [], `${failures.length} of ${runs} orders`)
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    })
  }
}

test('a dead collector that was reclaiming a lock does not block the next one, a live one does', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'tournament-lock-marker-'))
  const lock = join(root, 'feed.lock')
  const marker = (owner: string) => join(lock, `reclaim-${createHash('sha256').update(owner).digest('hex').slice(0, 32)}.json`)
  const alive = JSON.stringify({ host: hostname(), pid: process.pid, startedAt: new Date().toISOString() })
  const secondDead = deadOwner.replace('999999999', '999999998')
  try {
    await fs.mkdir(lock)
    await fs.writeFile(join(lock, 'owner.json'), deadOwner)
    await fs.writeFile(marker(deadOwner), secondDead)
    await fs.writeFile(marker(secondDead), alive)
    await assert.rejects(acquireCollectorLock(lock), /lock is held/)
    assert.equal(await fs.readFile(join(lock, 'owner.json'), 'utf8'), deadOwner)
    await fs.rm(marker(secondDead))
    const release = await acquireCollectorLock(lock)
    await release()
    assert.deepEqual(await fs.readdir(root), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
