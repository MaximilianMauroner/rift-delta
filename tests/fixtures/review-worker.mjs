// Process fixture for the supervisor. The retained replay separately exercises
// the real native worker, Parquet reader, HTTP bodies and client schemas.
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const root = process.env.RIFT_REVIEW_ROOT
if (process.env.RIOT_API_KEY || !root) process.exit(1)
let current = basename(process.env.RIFT_LAKE)
let staged
const manifest = id => JSON.parse(readFileSync(join(root, 'generations', id, 'manifest.json'), 'utf8'))
const reply = obj => console.log(JSON.stringify(obj))

function execute(id, path, body) {
  const { fail } = manifest(id)
  if (path === '/api/models/ready') return { status: 200, body: { ready: true, catalogReady: true, reviewGraphReady: true } }
  if (path === '/api/coach/review/match') {
    return {
      status: 200,
      body: {
        matchId: fail === body.matchId ? 'wrong' : body.matchId, generation: id, pid: process.pid,
        players: Array(10).fill({}), timelineCurve: [{ blueProb: 0.4 }, { blueProb: 0.7 }],
      },
    }
  }
  return { status: fail === path ? 422 : 200, body: { ok: true } }
}

const server = createServer(async (req, res) => {
  const pinned = current
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
  if (body.delay) {
    writeFileSync(join(root, 'in-flight'), '')
    for (let i = 0; i < 500 && !existsSync(join(root, 'release')); i++) await delay(10)
  }
  const answer = execute(pinned, req.url, body)
  res.writeHead(answer.status, { 'content-type': 'application/json', 'x-rift-review-generation': pinned })
  res.end(JSON.stringify(answer.body))
})
server.listen(0, '127.0.0.1', () => console.error('listening on http://127.0.0.1:' + server.address().port))
process.on('SIGTERM', () => server.close(() => process.exit(0)))
for await (const line of createInterface({ input: process.stdin })) {
  const { op, generation, path, body, matches } = JSON.parse(line)
  if (op === 'stage') {
    if (staged || manifest(generation).fail === 'stage') {
      reply({ ok: false })
      continue
    }
    staged = generation
  } else if (op === 'request' && staged) {
    reply({ ok: true, ...execute(staged, path, body) })
    continue
  } else if (op === 'reviews' && staged && matches.length === 2) {
    reply({ ok: true, reviews: matches.map(matchId => execute(staged, '/api/coach/review/match', { matchId })) })
    continue
  } else if (op === 'commit' && staged && staged === generation) {
    if (manifest(generation).fail === 'commit') {
      reply({ ok: false })
      continue
    }
    current = staged
    staged = undefined
  } else if (op === 'abort') {
    staged = undefined
  } else {
    reply({ ok: false })
    continue
  }
  reply({ ok: true, generation: staged || current })
}
