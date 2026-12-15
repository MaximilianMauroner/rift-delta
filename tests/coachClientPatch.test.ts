import assert from 'node:assert/strict'
import test from 'node:test'
import { coachClient, toServerDraftRequest } from '../src/domains/coach/client.ts'
import { emptyBoard } from '../src/domains/coach/draftPreview.ts'

type Seen = { url: string; body?: Record<string, unknown> }

function fakeServer(capabilities: () => Response | Promise<Response>) {
  const seen: Seen[] = []
  const client = coachClient(async (url, init) => {
    seen.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    if (url === '/api/models/capabilities') return capabilities()
    // Draft calls fall back to the local preview; only the wire body matters here.
    return new Response(null, { status: 503 })
  })
  return { client, seen, drafts: () => seen.filter(({ url }) => url === '/api/coach/draft/recommend') }
}

const capabilitiesFor = (defaultPatch: string) => Response.json({
  ok: true, mode: 'lazy', defaultPatch, supportedPatches: [defaultPatch], reviewEnabled: false, release: 'release-x',
})

test('the first draft request resolves the served patch instead of a hard-coded one', async () => {
  const server = fakeServer(() => capabilitiesFor('16.25'))
  await server.client.recommend(emptyBoard())
  assert.deepEqual(server.seen.map(({ url }) => url), ['/api/models/capabilities', '/api/coach/draft/recommend'])
  assert.equal(server.drafts()[0]!.body!.patch, '16.25')

  // A successful lookup is cached: later requests do not re-ask.
  await server.client.recommend(emptyBoard())
  assert.equal(server.seen.filter(({ url }) => url === '/api/models/capabilities').length, 1)
  assert.equal(server.drafts()[1]!.body!.patch, '16.25')
})

test('a patch rollover reaches a new client without code changes', async () => {
  for (const patch of ['16.24', '17.1']) {
    const server = fakeServer(() => capabilitiesFor(patch))
    await server.client.recommend(emptyBoard())
    assert.equal(server.drafts()[0]!.body!.patch, patch)
  }
})

test('unknown capabilities omit the patch so the server picks its newest catalog patch, and are retried', async () => {
  let available = false
  const server = fakeServer(() => available ? capabilitiesFor('16.25') : new Response(null, { status: 503 }))
  await server.client.recommend(emptyBoard())
  assert.equal(server.drafts()[0]!.body!.version, 1)
  assert.equal('patch' in server.drafts()[0]!.body!, false, 'No stale patch is sent when capabilities are unknown')
  const fallback = await server.client.capabilities()
  assert.equal(fallback.defaultPatch, null)

  // A failed lookup is not cached; once capabilities answer, the served patch is used.
  available = true
  await server.client.recommend(emptyBoard())
  assert.equal(server.drafts()[1]!.body!.patch, '16.25')
})

test('a network error on capabilities still sends the draft without a patch', async () => {
  const server = fakeServer(() => { throw new TypeError('fetch failed') })
  await server.client.recommend(emptyBoard())
  assert.equal('patch' in server.drafts()[0]!.body!, false)
})

test('an explicit board patch is sent as-is without a capabilities lookup', async () => {
  const server = fakeServer(() => capabilitiesFor('16.25'))
  await server.client.recommend({ ...emptyBoard(), patch: '16.23' })
  assert.deepEqual(server.seen.map(({ url }) => url), ['/api/coach/draft/recommend'])
  assert.equal(server.drafts()[0]!.body!.patch, '16.23')
})

test('concurrent first requests share one capabilities lookup', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const server = fakeServer(async () => {
    await gate
    return capabilitiesFor('16.25')
  })
  const pending = Promise.all([server.client.recommend(emptyBoard()), server.client.recommend(emptyBoard())])
  release()
  await pending
  assert.equal(server.seen.filter(({ url }) => url === '/api/models/capabilities').length, 1)
  assert.deepEqual(server.drafts().map(({ body }) => body!.patch), ['16.25', '16.25'])
})

test('aborting a draft request while capabilities load rejects with the abort reason', async () => {
  const server = fakeServer(() => new Promise<Response>(() => {}))
  const controller = new AbortController()
  const pending = server.client.recommend(emptyBoard(), controller.signal)
  controller.abort(new Error('user left the draft'))
  await assert.rejects(pending, /user left the draft/)
  assert.equal(server.drafts().length, 0)
})

test('toServerDraftRequest omits patch without a board or default patch', () => {
  assert.equal('patch' in toServerDraftRequest(emptyBoard()), false)
  assert.equal(toServerDraftRequest(emptyBoard(), '16.25').patch, '16.25')
  assert.equal(toServerDraftRequest({ ...emptyBoard(), patch: '16.23' }, '16.25').patch, '16.23')
})
