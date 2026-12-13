import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'vite'

process.env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'test',
  PROTOTYPE_ACCESS_PASSWORD: randomUUID(),
  PROTOTYPE_SESSION_SECRET: randomUUID(),
}
const server = await createServer({ mode: 'test', server: { host: '127.0.0.1', port: 0, preTransformRequests: false }, logLevel: 'silent' })
try {
  await server.listen()
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  assert.equal((await fetch(`${base}/api/dps/cohort`, { method: 'POST' })).status, 404)
  assert.equal((await fetch(`${base}/coach/champions`, { redirect: 'manual' })).status, 302)
  assert.equal((await fetch(`${base}/login`)).status, 200)
  const login = await fetch(`${base}/api/dps/auth/login`, { method: 'POST', body: JSON.stringify({ password: process.env.PROTOTYPE_ACCESS_PASSWORD }) })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  const champions = await fetch(`${base}/coach/champions`, { headers: { cookie }, redirect: 'manual' })
  assert.equal(champions.status, 200)
  assert.match(await champions.text(), /\/src\/main\.tsx/)
  console.log('Vite authentication and private Champions route passed')
} finally {
  await server.close()
}
