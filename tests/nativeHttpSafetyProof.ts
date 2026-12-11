import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, open, readlink, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { httpRead, nativeServer } from './nativeHttpHelpers.ts'

async function socketTo(port: number) {
  const socket = connect(port, '127.0.0.1')
  socket.on('error', () => {})
  await once(socket, 'connect')
  return socket
}

function firstBytes(socket: Socket, timeoutMs = 5_000) {
  return new Promise<Buffer>((accept, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onData = (bytes: Buffer) => { cleanup(); accept(bytes) }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('Socket closed before response')) }
    const timer = setTimeout(() => {
      cleanup()
      socket.destroy()
      reject(new Error('Socket response timed out'))
    }, timeoutMs)
    socket.once('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

function dechunk(wire: Buffer) {
  const parts: Buffer[] = []
  for (let offset = 0; ;) {
    const lineEnd = wire.indexOf('\r\n', offset)
    assert.ok(lineEnd >= 0, 'chunked content must end with a zero-size chunk')
    const size = Number.parseInt(wire.subarray(offset, lineEnd).toString('latin1'), 16)
    assert.ok(Number.isInteger(size), 'chunk size must be hexadecimal')
    if (size === 0) return Buffer.concat(parts)
    parts.push(wire.subarray(lineEnd + 2, lineEnd + 2 + size))
    offset = lineEnd + 2 + size + 2
  }
}

// A raw socket sends the target unchanged and shows every byte that follows the header block.
async function wireRead(port: number, method: 'GET' | 'HEAD', target: string, headers: Record<string, string> = {}) {
  const socket = await socketTo(port)
  const chunks: Buffer[] = []
  socket.on('data', (bytes: Buffer) => chunks.push(bytes))
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5_000) })
  try {
    const fields = Object.entries({ Host: 'local', Connection: 'close', ...headers })
    socket.write(`${method} ${target} HTTP/1.1\r\n${fields.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`)
    await closed
  } finally { socket.destroy() }
  const wire = Buffer.concat(chunks)
  const boundary = wire.indexOf('\r\n\r\n')
  assert.ok(boundary > 0, `${method} ${target} must return a header block`)
  const [statusLine, ...lines] = wire.subarray(0, boundary).toString('latin1').split('\r\n')
  const received = new Map(lines.map((line) => {
    const colon = line.indexOf(':')
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()] as const
  }))
  const content = wire.subarray(boundary + 4)
  return {
    status: Number(statusLine.split(' ')[1]),
    headers: received,
    body: method === 'GET' && received.get('transfer-encoding') === 'chunked' ? dechunk(content) : content,
  }
}

const immutableCache = 'public, max-age=31536000, immutable'
const methods = ['GET', 'HEAD'] as const

for (const outcome of ['data', 'error', 'close', 'timeout'] as const) {
  test(`first-byte observation cleans up after ${outcome}`, async () => {
    const listener = createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const accepted = once(listener, 'connection')
    const socket = await socketTo((listener.address() as AddressInfo).port)
    const [peer] = await accepted as [Socket]
    const events = ['data', 'error', 'close', 'timeout'] as const
    const before = events.map((event) => socket.listenerCount(event))
    try {
      const reading = firstBytes(socket, 200)
      if (outcome === 'data') {
        peer.write('response')
        assert.equal((await reading).toString(), 'response')
        await new Promise((accept) => setTimeout(accept, 300))
        assert.equal(socket.destroyed, false, 'a completed observation must not close an idle socket')
      } else {
        if (outcome === 'error') socket.destroy(new Error('response failed'))
        if (outcome === 'close') socket.destroy()
        await assert.rejects(reading, outcome === 'error' ? /response failed/ : outcome === 'close' ? /closed/ : /timed out/)
      }
      assert.deepEqual(events.map((event) => socket.listenerCount(event)), before)
      assert.equal(socket.timeout ?? 0, 0, 'the operation must not leave a socket inactivity timer')
    } finally {
      socket.destroy()
      peer.destroy()
      await new Promise<void>((accept, reject) => listener.close((error) => error ? reject(error) : accept()))
    }
  })
}

test('native refuses symlinks, directories and FIFOs and pins the root across replacement', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'native-safety-'))
  const root = join(fixture, 'root')
  const moved = join(fixture, 'moved')
  const external = join(fixture, 'external')
  await mkdir(root)
  await mkdir(external)
  await writeFile(join(root, 'ranking-summary.json'), 'original')
  await writeFile(join(external, 'secret.json'), 'external secret')
  await mkdir(join(root, 'directory'))
  await symlink(join(external, 'secret.json'), join(root, 'leaf.json'))
  await symlink(external, join(root, 'ancestor'))
  await symlink(join(root, 'ranking-summary.json'), join(root, 'internal.json'))
  await promisify(execFile)('mkfifo', [join(root, 'fifo.json')])
  const server = await nativeServer(root)
  try {
    for (const path of ['leaf.json', 'ancestor/secret.json', 'internal.json', 'directory', 'fifo.json']) {
      const response = await httpRead(server.port, `/data/${path}`)
      assert.equal(response.status, 404, path)
      assert.equal(response.headers['x-robots-tag'], 'noindex')
      assert.doesNotMatch(response.body.toString(), /external secret|native-safety/)
    }
    await rename(root, moved)
    await mkdir(root)
    await writeFile(join(root, 'ranking-summary.json'), 'replacement pathname')
    assert.equal((await httpRead(server.port, '/data/ranking-summary.json')).body.toString(), 'original')
    assert.equal((await httpRead(server.port, '/api/ready')).status, 200)
    await writeFile(join(moved, 'next.json'), 'new atomic bytes')
    await rename(join(moved, 'next.json'), join(moved, 'ranking-summary.json'))
    assert.equal((await httpRead(server.port, '/data/ranking-summary.json')).body.toString(), 'new atomic bytes')
    await rm(join(moved, 'ranking-summary.json'))
    await symlink(join(external, 'secret.json'), join(moved, 'ranking-summary.json'))
    assert.equal((await httpRead(server.port, '/api/ready')).status, 503)
    assert.equal((await httpRead(server.port, '/data/ranking-summary.json')).status, 404)
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const directory = join(moved, 'swap')
      await mkdir(directory)
      await writeFile(join(directory, 'file.json'), 'inside')
      const reading = httpRead(server.port, '/data/swap/file.json')
      await rename(directory, join(moved, 'held'))
      await symlink(external, directory)
      const response = await reading
      assert.ok(response.status === 404 || response.status === 200)
      if (response.status === 200) assert.equal(response.body.toString(), 'inside')
      await rm(directory)
      await rm(join(moved, 'held'), { recursive: true })
    }
  } finally {
    await server.close()
    await rm(fixture, { recursive: true, force: true })
  }
})

test('native sockets reject invalid framing and close unread request bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-framing-'))
  const server = await nativeServer(root)
  try {
    for (const wire of [
      'POST /data/file HTTP/1.1\r\nHost: local\r\nContent-Length: 1000000\r\n\r\n',
      'POST /data/file HTTP/1.1\r\nHost: local\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n',
      `GET /data/file HTTP/1.1\r\nHost: local\r\nX-Large: ${'x'.repeat(40_000)}\r\n\r\n`,
    ]) {
      const socket = await socketTo(server.port)
      try {
        const reading = firstBytes(socket)
        socket.write(wire)
        const response = (await reading).toString()
        assert.match(response, /HTTP\/1\.1 (400|405|431)/)
        assert.match(response.toLowerCase(), /connection: close/)
        if (!socket.destroyed) await once(socket, 'close')
      } finally { socket.destroy() }
    }
    assert.equal((await httpRead(server.port, '/api/live')).status, 200)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native closes body-bearing requests without treating body text as another request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-body-framing-'))
  const server = await nativeServer(root)
  const body = 'GET /api/live HTTP/1.1\r\nHost: local\r\n\r\n'
  try {
    for (const framing of ['fixed', 'chunked']) {
      const socket = await socketTo(server.port)
      const chunks: Buffer[] = []
      socket.on('data', (bytes: Buffer) => chunks.push(bytes))
      const ended = once(socket, 'close', { signal: AbortSignal.timeout(5_000) })
      void ended.catch(() => {})
      try {
        const reading = firstBytes(socket)
        const headers = framing === 'fixed' ? `Content-Length: ${Buffer.byteLength(body)}` : 'Transfer-Encoding: chunked'
        const payload = framing === 'fixed' ? body : `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`
        socket.write(`POST /data/file HTTP/1.1\r\nHost: local\r\n${headers}\r\n\r\n${payload}${body}`)
        assert.match((await reading).toString(), /HTTP\/1\.1 405/)
        await ended
        const wire = Buffer.concat(chunks).toString()
        assert.equal(wire.match(/HTTP\/1\.1 /g)?.length, 1, framing)
        assert.match(wire.toLowerCase(), /connection: close/)
      } finally { socket.destroy() }
    }
    assert.equal((await httpRead(server.port, '/api/live')).status, 200)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native active connection admission stays bounded and shutdown drains idle sockets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-admission-'))
  const server = await nativeServer(root)
  const sockets: Socket[] = []
  let closed = false
  try {
    for (let index = 0; index < 64; index += 1) sockets.push(await socketTo(server.port))
    let completed = false
    const pending = httpRead(server.port, '/api/live').then((value) => { completed = true; return value })
    await new Promise((accept) => setTimeout(accept, 100))
    assert.equal(completed, false)
    sockets.pop()!.destroy()
    assert.equal((await pending).status, 200)
    for (const socket of sockets) socket.destroy()
    await server.close()
    closed = true
  } finally {
    for (const socket of sockets) socket.destroy()
    if (!closed) await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native cancelled identity and gzip streams release their file and listener', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-cancel-'))
  const file = join(root, 'large.json')
  const handle = await open(file, 'w')
  await handle.truncate(128 * 1024 * 1024)
  await handle.close()
  const server = await nativeServer(root)
  try {
    for (const encoding of ['identity', 'gzip']) {
      const socket = await socketTo(server.port)
      const reading = firstBytes(socket)
      socket.write(`GET /data/large.json HTTP/1.1\r\nHost: local\r\nAccept-Encoding: ${encoding}\r\n\r\n`)
      assert.match((await reading).toString(), /HTTP\/1\.1 200/)
      socket.destroy()
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const descriptors = await readdir(`/proc/${server.child.pid}/fd`)
        const paths = await Promise.all(descriptors.map((fd) => readlink(`/proc/${server.child.pid}/fd/${fd}`).catch(() => '')))
        if (!paths.includes(file)) break
        assert.ok(attempt < 49, `${encoding} cancellation retained the file`)
        await new Promise((accept) => setTimeout(accept, 20))
      }
      assert.equal((await httpRead(server.port, '/api/live')).status, 200)
    }
    await new Promise<void>((accept, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: '/data/large.json', headers: { 'accept-encoding': 'identity' } }, (response) => {
        response.once('data', () => { void truncate(file, 0).catch(reject) })
        response.on('end', () => reject(new Error('Truncated file was reported as a complete response')))
        response.on('error', () => accept())
        response.resume()
      })
      req.on('error', reject)
      req.setTimeout(5_000, () => req.destroy(new Error('Truncated response timed out')))
      req.end()
    })
    assert.equal((await httpRead(server.port, '/api/live')).status, 200)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native forced drain of a slow body exits with failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-drain-'))
  const file = await open(join(root, 'large.json'), 'w')
  await file.truncate(128 * 1024 * 1024)
  await file.close()
  const server = await nativeServer(root)
  const socket = await socketTo(server.port)
  let closed = false
  try {
    const reading = firstBytes(socket)
    socket.write('GET /data/large.json HTTP/1.1\r\nHost: local\r\n\r\n')
    assert.match((await reading).toString(), /HTTP\/1\.1 200/)
    socket.pause()
    assert.equal(socket.timeout ?? 0, 0)
    assert.equal(socket.listenerCount('timeout'), 0)
    const started = performance.now()
    await server.close('SIGTERM', 1)
    assert.ok(performance.now() - started >= 4_500, 'the server must reach its drain deadline')
    assert.equal(socket.destroyed, false, 'the paused client must not end the server drain')
    closed = true
    await assert.rejects(httpRead(server.port, '/api/live'))
  } finally {
    socket.destroy()
    if (!closed) await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native decodes each logical path segment once before it opens a file', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'native-decode-'))
  const root = join(fixture, 'root')
  await mkdir(join(root, 'dir one'), { recursive: true })
  await writeFile(join(fixture, 'outside.json'), 'outside secret')
  await writeFile(join(root, 'a b.json'), 'space name')
  await writeFile(join(root, 'a%20b.json'), 'percent name')
  await writeFile(join(root, '100%.json'), 'literal percent name')
  await writeFile(join(root, 'dir one', 'ü.json'), 'nested name')
  const server = await nativeServer(root)
  try {
    for (const [target, body] of [
      ['/data/a%20b.json', 'space name'],
      ['/data/%61%20%62%2Ejson', 'space name'],
      ['/data/a%2520b.json', 'percent name'],
      ['/data/100%25.json', 'literal percent name'],
      ['/data/dir%20one/%C3%BC.json', 'nested name'],
    ]) {
      for (const method of methods) {
        const response = await wireRead(server.port, method, target)
        assert.equal(response.status, 200, `${method} ${target}`)
        assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8', target)
        assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(body)), target)
        assert.equal(response.body.toString(), method === 'GET' ? body : '', `${method} ${target}`)
      }
    }
    for (const [target, status] of [
      ['/data/a%252520b.json', 404], ['/data/%252e%252e/outside.json', 404],
      ['/data/a%2fb.json', 400], ['/data/a%5cb.json', 400], ['/data/a%00b.json', 400],
      ['/data/..%2foutside.json', 400], ['/data/%', 400], ['/data/%C0%AF', 400],
    ] as const) {
      const response = await wireRead(server.port, 'GET', target)
      assert.equal(response.status, status, target)
      assert.equal(response.headers.get('cache-control'), 'no-store', target)
      assert.doesNotMatch(response.body.toString(), /secret| name/, target)
    }
  } finally {
    await server.close()
    await rm(fixture, { recursive: true, force: true })
  }
})

test('native rejects immutable object paths that are not canonical', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-canonical-'))
  const digest = '0123456789abcdef'.repeat(4)
  const canonical = `/data/objects/sha256/${digest}`
  await mkdir(join(root, 'objects/sha256'), { recursive: true })
  await writeFile(join(root, 'objects/sha256', digest), 'immutable object')
  await writeFile(join(root, 'objects/sha256/invalid'), 'logical file')
  const server = await nativeServer(root)
  try {
    for (const target of [canonical, `${canonical}?v=generation`]) {
      const response = await wireRead(server.port, 'GET', target)
      assert.equal(response.status, 200, target)
      assert.equal(response.headers.get('cache-control'), immutableCache, target)
      assert.equal(response.body.toString(), 'immutable object', target)
    }
    for (const target of [
      `/data/objects/sha256/%30${digest.slice(1)}`, `/data/%6fbjects/sha256/${digest}`, `/data/%256fbjects/sha256/${digest}`,
      `/data/objects%2fsha256/${digest}`, `/data/objects/./sha256/${digest}`, `/data/x/../objects/sha256/${digest}`,
      `${canonical}/`, `${canonical}#fragment`, `http://local${canonical}`,
    ]) {
      const response = await wireRead(server.port, 'GET', target)
      assert.equal(response.status, 400, target)
      assert.equal(response.headers.get('cache-control'), 'no-store', target)
      assert.deepEqual(JSON.parse(response.body.toString()), { ok: false, error: 'Invalid data path' }, target)
    }
    // A name that is not a lowercase digest is a logical file, not an object.
    const logical = await wireRead(server.port, 'GET', '/data/objects/sha256/invalid')
    assert.equal(logical.status, 200)
    assert.equal(logical.headers.get('cache-control'), 'no-cache')
    assert.equal(logical.body.toString(), 'logical file')
    const uppercase = await wireRead(server.port, 'GET', `/data/objects/sha256/${digest.toUpperCase()}`)
    assert.equal(uppercase.status, 404)
    assert.equal(uppercase.headers.get('cache-control'), 'no-store')
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native negotiates the content coding before conditional and HEAD responses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-negotiation-'))
  const files: Record<string, Buffer> = {
    'large.json': Buffer.from(JSON.stringify({ synthetic: 'x'.repeat(4096) })),
    'small.json': Buffer.from('{"synthetic":true}'),
    'image.png': Buffer.alloc(2048, 7),
  }
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(root, name), bytes)
  const selections: [string, string | undefined, 'identity' | 'gzip' | 'refused'][] = [
    ['large.json', undefined, 'identity'], ['large.json', '', 'identity'], ['large.json', 'gzip;q=0', 'identity'],
    ['large.json', 'gzip;q=0.5, identity', 'identity'], ['large.json', '*;q=0, identity', 'identity'],
    ['large.json', 'gzip', 'gzip'], ['large.json', 'gzip;q=0.5', 'gzip'], ['large.json', 'x-gzip', 'gzip'], ['large.json', '*', 'gzip'], ['large.json', 'br, GZIP;q=0.5', 'gzip'],
    ['large.json', 'identity;q=0', 'refused'], ['large.json', '*;q=0', 'refused'],
    ['large.json', 'gzip;q=0, identity;q=0', 'refused'], ['large.json', 'br, identity;q=0', 'refused'],
    ['small.json', 'gzip', 'identity'], ['small.json', 'gzip, identity;q=0', 'gzip'], ['small.json', 'gzip, *;q=0', 'gzip'],
    ['image.png', 'gzip', 'identity'], ['image.png', 'gzip, identity;q=0', 'gzip'], ['image.png', 'identity;q=0', 'refused'],
  ]
  const server = await nativeServer(root)
  const assertRefused = (response: Awaited<ReturnType<typeof wireRead>>, method: string, label: string) => {
    assert.equal(response.status, 406, label)
    assert.equal(response.headers.get('cache-control'), 'no-store', label)
    assert.equal(response.headers.get('content-encoding'), undefined, label)
    if (method === 'HEAD') assert.equal(response.body.length, 0, label)
    else assert.deepEqual(JSON.parse(response.body.toString()), { ok: false, error: 'No acceptable content encoding', available: ['gzip', 'identity'] }, label)
  }
  try {
    for (const [name, accept, expected] of selections) {
      for (const method of methods) {
        const label = `${method} ${name} Accept-Encoding: ${accept}`
        const response = await wireRead(server.port, method, `/data/${name}`, accept === undefined ? {} : { 'Accept-Encoding': accept })
        if (expected === 'refused') {
          assertRefused(response, method, label)
          continue
        }
        const gzip = expected === 'gzip'
        assert.equal(response.status, 200, label)
        assert.equal(response.headers.get('vary'), 'Accept-Encoding', label)
        assert.equal(response.headers.get('content-encoding'), gzip ? 'gzip' : undefined, label)
        assert.equal(response.headers.get('content-length'), gzip ? undefined : String(files[name].length), label)
        if (method === 'HEAD') assert.equal(response.body.length, 0, label)
        else assert.deepEqual(gzip ? gunzipSync(response.body) : response.body, files[name], label)
      }
    }
    const current = await wireRead(server.port, 'GET', '/data/large.json')
    const validators: Record<string, string>[] = [{ 'If-None-Match': current.headers.get('etag')! }, { 'If-Modified-Since': current.headers.get('last-modified')! }]
    for (const validator of validators) {
      for (const method of methods) {
        for (const accept of ['gzip', 'identity']) {
          const label = `${method} ${JSON.stringify(validator)} Accept-Encoding: ${accept}`
          const fresh = await wireRead(server.port, method, '/data/large.json', { ...validator, 'Accept-Encoding': accept })
          assert.equal(fresh.status, 304, label)
          assert.equal(fresh.headers.get('etag'), current.headers.get('etag'), label)
          assert.equal(fresh.headers.get('vary'), 'Accept-Encoding', label)
          assert.equal(fresh.headers.get('content-encoding'), undefined, label)
          assert.equal(fresh.headers.get('content-length'), undefined, label)
          assert.equal(fresh.body.length, 0, label)
        }
        const refused = await wireRead(server.port, method, '/data/large.json', { ...validator, 'Accept-Encoding': 'gzip;q=0, identity;q=0' })
        assertRefused(refused, method, `${method} ${JSON.stringify(validator)} without an acceptable coding`)
      }
    }
    const changed = await wireRead(server.port, 'HEAD', '/data/large.json', { 'If-None-Match': '"mismatch"', 'Accept-Encoding': 'gzip' })
    assert.equal(changed.status, 200)
    assert.equal(changed.headers.get('content-encoding'), 'gzip')
    assert.equal(changed.body.length, 0)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('native revalidates logical local files and keeps canonical objects immutable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-cache-'))
  const digest = '0123456789abcdef'.repeat(4)
  await mkdir(join(root, 'objects/sha256'), { recursive: true })
  await mkdir(join(root, 'scopes'))
  await writeFile(join(root, 'ranking-summary.json'), '{"source":"synthetic-test"}')
  await writeFile(join(root, 'scopes/all.json'), '{"source":"synthetic-test"}')
  await writeFile(join(root, 'objects/sha256', digest), 'immutable object')
  // The configured policies belong to published bucket objects, not to local files.
  const server = await nativeServer(root, { RANKING_DATA_CACHE_CONTROL: 'public, max-age=86400', RANKING_DATA_MANIFEST_CACHE_CONTROL: 'public, max-age=300' })
  try {
    for (const [target, cache] of [
      ['/data/ranking-summary.json', 'no-cache'], ['/data/scopes/all.json', 'no-cache'], [`/data/objects/sha256/${digest}`, immutableCache],
    ]) {
      const current = await wireRead(server.port, 'GET', target)
      assert.equal(current.status, 200, target)
      assert.equal(current.headers.get('cache-control'), cache, target)
      assert.equal((await wireRead(server.port, 'HEAD', target)).headers.get('cache-control'), cache, `HEAD ${target}`)
      const fresh = await wireRead(server.port, 'GET', target, { 'If-None-Match': current.headers.get('etag')! })
      assert.equal(fresh.status, 304, target)
      assert.equal(fresh.headers.get('cache-control'), cache, `fresh ${target}`)
    }
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})
