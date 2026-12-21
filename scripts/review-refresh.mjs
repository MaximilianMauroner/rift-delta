import { watch } from 'node:fs'
import { validateCandidateRelease } from './model-artifacts.mjs'
import { recordActivation, releaseBinding, reviewCandidate, reviewReceipt, reviewTarget } from './review-store.mjs'

// A single request at a time on an inherited pipe. An unframed or late response
// must never be mistaken for an acknowledgement of the next generation.
function controlPipe(proc, onLost) {
  let pending = null
  let closed = false
  let buffer = ''
  function fail(error) {
    if (closed) return
    closed = true
    pending?.reject(error)
    pending = null
    onLost()
  }
  proc.stdin.on('error', fail)
  proc.stdout.on('error', fail)
  proc.stdout.on('end', () => fail(new Error('Review control closed')))
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', chunk => {
    if (closed) return
    buffer += chunk
    if (!pending || buffer.length > 8 * 1024 * 1024) return fail(new Error('Unexpected review control output'))
    const end = buffer.indexOf('\n')
    if (end < 0) return
    if (end !== buffer.length - 1) return fail(new Error('Extra review control output'))
    let reply
    try {
      reply = JSON.parse(buffer)
    } catch {
      return fail(new Error('Malformed review control response'))
    }
    buffer = ''
    const request = pending
    pending = null
    if (reply?.ok === false) request.reject(new RejectedCommand('Worker rejected review ' + request.op))
    else if (reply?.ok !== true) request.reject(new Error('Invalid review acknowledgement'))
    else request.resolve(reply)
  })
  return async (command, timeoutMs) => {
    if (pending || closed) throw new Error('Review control unavailable')
    let timer
    try {
      return await new Promise((resolve, reject) => {
        pending = { op: command.op, resolve, reject }
        timer = setTimeout(() => fail(new Error('Review control timed out')), timeoutMs)
        timer.unref?.()
        proc.stdin.write(JSON.stringify(command) + '\n', error => { if (error) fail(error) })
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

class RejectedCommand extends Error {}

async function validateSnapshot({ candidate, release, timeoutMs, origin, fetchImpl, send, previous, binding, readyBody }) {
  // An archive-only change may have no new or changed reviewable games.
  // Still exercise a real retained timeline, even on a restart.
  const probes = candidate.probes.length ? candidate.probes : [previous?.probe]
  const checkReview = async matchId => {
    const response = await fetchImpl(new URL('/api/coach/review/match', origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ matchId }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })
    return { status: response.status, body: await response.json() }
  }
  let result
  let replies
  if (send) {
    result = await validateCandidateRelease({
      origin,
      defaultPatch: release.defaultPatch,
      timeoutMs,
      fetchImpl,
      sequential: true,
    })
    if (!result.ok || result.readyBody?.ready !== true || result.readyBody.catalogReady !== true) {
      throw new Error(result.reason ?? 'Invalid worker readiness')
    }
    for (const matchId of probes) {
      if (typeof matchId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(matchId)) {
        throw new Error('No reviewable match to validate')
      }
    }
    replies = probes.length === 2
      ? (await send({ op: 'reviews', matches: probes }, timeoutMs)).reviews
      : [await checkReview(probes[0])]
  } else {
    const validProbes = probes.every(matchId => typeof matchId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(matchId))
    const candidatePromise = validateCandidateRelease({
      origin,
      defaultPatch: release.defaultPatch,
      timeoutMs,
      fetchImpl,
      ...(readyBody !== undefined ? { readyBody } : {}),
    })
    const reviewsPromise = validProbes ? Promise.all(probes.map(checkReview)) : null
    result = await candidatePromise
    if (!result.ok || result.readyBody?.ready !== true || result.readyBody.catalogReady !== true) {
      reviewsPromise?.catch(() => {})
      throw new Error(result.reason ?? 'Invalid worker readiness')
    }
    if (!validProbes) {
      throw new Error('No reviewable match to validate')
    }
    replies = await reviewsPromise
  }
  if (!Array.isArray(replies) || replies.length !== probes.length) throw new Error('Missing review probe')
  for (const [i, { status, body: review }] of replies.entries()) {
    if (status !== 200 || review?.matchId !== probes[i] || review.model?.checkpoint === false
      || !Array.isArray(review.players) || review.players.length !== 10
      || !Array.isArray(review.timelineCurve) || !review.timelineCurve.length
      || review.timelineCurve.some(point => !Number.isFinite(point?.blueProb))) {
      throw new Error('Review probe failed')
    }
  }
  if (binding !== await releaseBinding(release)) throw new Error('Review model or catalog changed during validation')
  return probes[0]
}

// Cold startup revalidates the requested generation before making the child
// available to the gateway. A failed transfer can fall back to a known release.
export async function launchReview({ release, launch, terminate, fetchImpl, timeoutMs, logger, cancelled }) {
  const root = release.reviewRoot
  const binding = await releaseBinding(release)
  const previous = await reviewReceipt(root)
  let target
  try {
    target = await reviewTarget(root)
  } catch (error) {
    if (previous?.binding !== binding) throw error
    logger.warn?.('Review pointer unavailable, checking last validated generation')
  }
  const fallback = previous?.binding === binding ? [previous.generation, previous.previous] : []
  let failure
  for (const generation of new Set([target, ...fallback].filter(Boolean))) {
    if (cancelled()) throw new Error('Review startup cancelled')
    const start = performance.now()
    let child
    try {
      const candidate = await reviewCandidate(root, generation)
      child = await launch({ ...release, lakeDir: candidate.lakeDir })
      const probe = await validateSnapshot({
        candidate, release, timeoutMs, previous, binding, origin: child.origin,
        ...(child.readyPayload !== undefined ? { readyBody: child.readyPayload } : {}),
        fetchImpl: async (url, init) => {
          const response = await fetchImpl(url, init)
          if (url.pathname === '/api/coach/review/match'
            && response.headers.get('x-rift-review-generation') !== generation) {
            throw new Error('Worker started with the wrong review generation')
          }
          return response
        },
      })
      if (cancelled()) throw new Error('Review startup cancelled')
      const activation = { generation, binding, probe, validationMs: Math.round(performance.now() - start) }
      if (previous?.generation !== generation || previous.binding !== binding) {
        await recordActivation(root, activation, previous)
      }
      return { ...child, activation }
    } catch (error) {
      if (child) await terminate(child.proc, 'review-startup-rejected')
      failure = error
      logger.warn?.('Review startup validation failed for ' + generation)
    }
  }
  throw failure ?? new Error('No validated review generation')
}

// Watch only while there is a warm child. Coalesce notifications, and reconcile
// periodically to cover missed renames. Reads and operator pins never wake ML.
export function followReviews({ release, launched, timeoutMs, stageTimeoutMs, logger, onLost, onActivated }) {
  const { reviewRoot: root } = release
  const { binding } = launched.activation
  let active = launched.activation
  let closed = false
  let pending = null
  let changed = false
  let watcher
  let retryAfter = 0
  let rejected = null
  const send = controlPipe(launched.proc, () => { if (!closed) onLost() })
  const fetchCandidate = async (url, init) => {
    const reply = await send({
      op: 'request', path: url.pathname, body: init.body ? JSON.parse(init.body) : null,
    }, timeoutMs)
    return { status: reply.status, json: async () => reply.body }
  }

  async function reconcile() {
    const generation = await reviewTarget(root)
    if (closed || generation === active.generation) return
    if (generation === rejected && Date.now() < retryAfter) return
    const start = performance.now()
    let staged = false
    let committing = false
    try {
      const candidate = await reviewCandidate(root, generation)
      if (closed) return
      const result = await send({ op: 'stage', generation }, stageTimeoutMs)
      staged = true
      if (result.generation !== generation) throw new Error('Wrong staged review generation')
      const probe = await validateSnapshot({
        candidate, release, binding, timeoutMs, previous: active,
        origin: 'http://127.0.0.1', fetchImpl: fetchCandidate, send,
      })
      if (closed || generation !== await reviewTarget(root)) {
        changed = !closed
        return
      }
      const previous = await reviewReceipt(root)
      if (closed) return
      committing = true
      const ack = await send({ op: 'commit', generation }, timeoutMs)
      if (ack.generation !== generation) throw new Error('Wrong active review generation')
      staged = false
      active = { generation, binding, probe, validationMs: Math.round(performance.now() - start) }
      await recordActivation(root, active, previous)
      onActivated(active)
      logger.info?.('Activated review generation ' + generation + ' in ' + active.validationMs + ' ms')
      rejected = null
    } catch (error) {
      rejected = generation
      retryAfter = Date.now() + 30_000
      // An ambiguous commit or failed receipt must be resolved by a verified
      // cold start. A rejected candidate leaves the old worker untouched.
      if (error instanceof RejectedCommand) committing = false
      if (committing && !closed) onLost()
      throw error
    } finally {
      if (staged && !committing && !closed) await send({ op: 'abort' }, timeoutMs)
    }
  }

  function refresh() {
    changed = true
    pending ??= (async () => {
      while (!closed && changed) {
        changed = false
        try {
          await reconcile()
        } catch (error) {
          if (!closed) logger.warn?.('Review refresh failed: ' + error.message)
        }
      }
    })().finally(() => { pending = null })
    return pending
  }

  try {
    watcher = watch(root, { persistent: false }, (_event, file) => {
      if (!file || file === 'head.json' || file === 'pin.json') {
        retryAfter = 0
        void refresh()
      }
    })
    watcher.on('error', () => watcher.close())
  } catch {
    logger.warn?.('Review directory notifications unavailable, using periodic reconciliation')
  }
  const timer = setInterval(refresh, 5_000)
  timer.unref()
  void refresh()
  return {
    refresh,
    stop() {
      closed = true
      watcher?.close()
      clearInterval(timer)
    },
  }
}
