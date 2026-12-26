import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { isCoachPath, routes } from '../src/shared/routes.ts'

for (const mode of ['development', 'production']) {
  test(`Coach pages and data use the correct access policy in Vite ${mode} mode`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'rift-coach-access-'))
    await writeFile(join(root, 'index.html'), '<html><body>Coach fixture</body></html>')
    const files = ['/data/champions/index.json', '/data/game-state/example.json']
    for (const path of files) {
      const file = join(root, 'public', path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '{"fixture":true}')
    }
    const windows = join(root, '.agents/artifacts/models/champion-windows')
    const windowFiles = ['inventory.json', 'EUW1/7d/index.json', 'EUW1/7d/champions/799.json', 'EUW1/14d/index.json', 'NA1/16.24/index.json']
    for (const path of windowFiles) {
      await mkdir(dirname(join(windows, path)), { recursive: true })
      await writeFile(join(windows, path), JSON.stringify({ path }))
    }
    await writeFile(join(windows, 'EUW1/7d/champions/5.json'), '{"synthetic":true}')
    const strength = join(root, '.agents/artifacts/models/coach-strength/current.json')
    await mkdir(dirname(strength), { recursive: true })
    await writeFile(strength, '{"version":"strength-2","status":"exploratory"}')
    const upstream = createHttpServer((request, response) => {
      response.end(JSON.stringify({ path: request.url }))
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    t.after(() => { upstream.close() })
    const api = upstream.address()
    assert.ok(api && typeof api !== 'string')
    await writeFile(join(root, '.env'), `MODEL_INFERENCE_ORIGIN=http://127.0.0.1:${api.port}`)
    const server = await createServer({
      mode, root, configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
      logLevel: 'silent', server: { host: '127.0.0.1', port: 0 },
    })
    t.after(async () => {
      await server.close()
      await rm(root, { recursive: true, force: true })
    })
    await server.listen()
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const get = (path: string) => fetch(`http://127.0.0.1:${address.port}${path}`, { redirect: 'manual' })

    for (const path of [...Object.values(routes).filter(isCoachPath), '/coach/pool/', '/%63oach/champions', '/coach/champions?role=TOP&champion=799']) {
      const response = await get(path)
      if (mode === 'development') {
        assert.equal(response.status, 200)
        assert.match(await response.text(), /Coach fixture/)
      } else {
        assert.equal(response.status, 302)
        assert.equal(response.headers.get('location'), '/login?' + new URLSearchParams({ next: path.replace(/\/$/, '') }))
      }
    }
    for (const path of files) {
      const response = await get(path)
      assert.equal(response.status, mode === 'development' ? 200 : 401)
      if (mode === 'development') assert.deepEqual(await response.json(), { fixture: true })
    }
    for (const path of windowFiles) {
      const response = await get('/data/champions/' + path)
      assert.equal(response.status, mode === 'development' ? 200 : 401)
      if (mode === 'development') {
        assert.match(response.headers.get('cache-control') ?? '', /no-store/)
        assert.deepEqual(await response.json(), { path })
      }
    }
    const synthetic = await get('/data/champions/EUW1/7d/champions/5.json')
    assert.equal(synthetic.status, mode === 'development' ? 404 : 401)
    const previewPath = '/data/game-state/euw1-16.23/preview-strength.json'
    const preview = await get(previewPath)
    assert.equal(preview.status, mode === 'development' ? 200 : 401)
    if (mode === 'development') {
      assert.match(preview.headers.get('cache-control') ?? '', /no-store/)
      assert.deepEqual(await preview.json(), { version: 'strength-2', status: 'exploratory' })
      await writeFile(strength, '{"revision":2}')
      assert.deepEqual(await (await get(previewPath)).json(), { revision: 2 })
      for (const target of [routes.profile, routes.scaling + '?view=Gold&minute=29']) {
        assert.equal((await get('/login?' + new URLSearchParams({ next: target }))).headers.get('location'), target)
      }
      for (const next of ['//example.org', '/profile', '/coach/unknown']) {
        assert.equal((await get('/login?' + new URLSearchParams({ next }))).headers.get('location'), routes.champions)
      }
    }
    assert.equal((await get('/api/dps/auth/login')).status, 405)
    const unauthCoachApi = await fetch(`http://127.0.0.1:${address.port}/api/coach/profile/analyze`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"matches":[]}',
    })
    if (mode === 'development') {
      assert.equal(unauthCoachApi.status, 200)
      assert.deepEqual(await unauthCoachApi.json(), { path: '/api/coach/profile/analyze' })
    } else {
      assert.equal(unauthCoachApi.status, 401)
      assert.equal((await unauthCoachApi.json()).error.code, 'unauthorized')
    }
  })
}
