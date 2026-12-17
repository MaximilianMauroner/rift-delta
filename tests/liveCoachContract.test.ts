import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { championById, flexFor } from '../src/domains/coach/catalog.ts'
import { coachClient } from '../src/domains/coach/client.ts'
import { emptyBoard } from '../src/domains/coach/draftPreview.ts'
import { draftRecommendationSchema, type DraftPick } from '../src/domains/coach/types.ts'
import { buildRequest, emptyContext, readRecommendations } from '../src/views/champions/builds.ts'
import { draftRequest, readDraftGrade, type DraftGame } from '../src/views/matches/draft.ts'

const MODEL_SLOTS = [
  'c1_entities', 'c2_world', 'c3_choices', 'c4_draft', 'c5_ratings',
  'p1_state_space', 'p2_rapm', 'p3_pro_draft', 'p4_style',
]

function commonRepoRoot(): string {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()
    return resolve(common, '..')
  } catch {
    return process.cwd()
  }
}

function findMlPython(root: string): string | null {
  const candidates = [
    process.env.RIFT_ML_PYTHON,
    join(root, '.agents/artifacts/ml-venv/bin/python'),
    'python3',
  ].filter((value): value is string => Boolean(value))
  for (const bin of candidates) {
    if (bin !== 'python3' && !existsSync(bin)) continue
    const probe = spawnSync(bin, ['-c', 'import fastapi, uvicorn, onnxruntime, pyarrow'], { stdio: 'ignore' })
    if (probe.status === 0) return bin
  }
  return null
}

async function startRiftMlServer(
  python: string,
  env: Record<string, string>,
): Promise<{ base: string; stop: () => Promise<void> }> {
  const script = [
    'import socket, uvicorn',
    'from rift_ml.serve.app import create_app',
    'app = create_app()',
    'sock = socket.socket()',
    'sock.bind(("127.0.0.1", 0))',
    'port = sock.getsockname()[1]',
    'print(f"READY {port}", flush=True)',
    'server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", timeout_graceful_shutdown=1))',
    'server.run(sockets=[sock])',
  ].join('\n')
  const child = spawn(python, ['-c', script], {
    env: { ...process.env, PYTHONPATH: 'tools/ml', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const lines = createInterface({ input: child.stdout })
  const stop = async () => {
    lines.close()
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
      }, 1500)
      timer.unref()
      await once(child, 'exit')
      clearTimeout(timer)
    }
  }
  const [readyLine] = await once(lines, 'line')
  lines.close()
  const match = /^READY (\d+)$/.exec(String(readyLine).trim())
  if (!match) {
    await stop()
    throw new Error(`Unexpected rift_ml server output: ${readyLine}\n${stderr}`)
  }
  const base = `http://127.0.0.1:${match[1]}`
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${base}/api/models/health`)
      if (res.ok) return { base, stop }
    } catch {
      // Server still binding listener
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await stop()
  throw new Error(`rift_ml server did not become healthy\n${stderr}`)
}

const pick = (championId: number, hover = false): DraftPick => ({
  championId, hover, flex: flexFor(championById.get(championId)!),
})

test('rift_ml FastAPI server fails closed with 503 when checkpoints are absent', { timeout: 30_000 }, async t => {
  const root = commonRepoRoot()
  const python = findMlPython(root)
  if (!python) {
    t.skip('rift_ml Python dependencies are not installed in this environment')
    return
  }
  const emptyModels = await mkdtemp(join(tmpdir(), 'rift-ml-empty-models-'))
  t.after(() => rm(emptyModels, { recursive: true, force: true }))
  const server = await startRiftMlServer(python, {
    RIFT_MODELS: emptyModels,
    RIFT_LAKE: join(emptyModels, 'lake'),
    RIFT_DDRAGON: join(root, 'data/raw/ddragon'),
  })
  t.after(server.stop)

  const healthRes = await fetch(`${server.base}/api/models/health`)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json() as { slots: Record<string, { checkpoint: boolean }> }
  for (const slot of MODEL_SLOTS) {
    assert.equal(health.slots[slot]?.checkpoint, false, `Expected ${slot} unmounted`)
  }

  for (const route of [
    '/api/coach/draft/recommend',
    '/api/coach/builds/evaluate',
    '/api/coach/review/match',
    '/api/coach/profile/analyze',
    '/api/pro/draft/grade',
  ]) {
    const response = await fetch(`${server.base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 503, `Expected fail-closed 503 on ${route}`)
  }
})

// Several model calls on one CPU-bound server; a busy machine (a full parallel run) needs more than 45 s.
test('rift_ml FastAPI server satisfies strict Zod contracts when verified checkpoints are mounted', { timeout: 120_000 }, async t => {
  const root = commonRepoRoot()
  const python = findMlPython(root)
  const modelsDir = process.env.RIFT_MODELS ?? join(root, '.agents/artifacts/models-v2')
  const lakeDir = process.env.RIFT_LAKE ?? join(modelsDir, 'work/soloq')
  const ddragonDir = join(root, 'data/raw/ddragon')
  if (!python || !existsSync(join(modelsDir, 'c4_draft/manifest.json')) || !existsSync(ddragonDir)) {
    t.skip('Verified local rift_ml checkpoints or Data Dragon fixtures are not present')
    return
  }

  const server = await startRiftMlServer(python, {
    RIFT_MODELS: modelsDir,
    RIFT_LAKE: lakeDir,
    RIFT_DDRAGON: ddragonDir,
  })
  t.after(server.stop)

  // In production the Node web tier answers capabilities from the staged release; the model server never does.
  // The first draft call loads the kit catalog and runs the model cold. In a full parallel test run that
  // outlasts the client's 6 s budget and the client falls back to the local preview by design, so this
  // test gives the live server a longer budget; the source must still be the live model.
  const client = coachClient((path, init) => path === '/api/models/capabilities'
    ? Promise.resolve(Response.json({ ok: true, mode: 'external', defaultPatch: '16.24', supportedPatches: ['16.24'], reviewEnabled: true, release: 'fixture' }))
    : fetch(server.base + path, init), { requestTimeoutMs: 60_000 })
  const board = emptyBoard([{ championId: 98, games: 18, wins: 11 }])
  board.side = 'Red'
  board.role = 'TOP'
  board.pickSlot = 3
  board.bans[0] = 86
  board.Blue[0] = { ...pick(24), roleOverride: 'TOP' }
  const draftRes = await client.recommend(board)
  assert.equal(draftRes.source, 'Live model')
  const parsedDraft = draftRecommendationSchema.parse(draftRes.data)
  assert.ok(parsedDraft.ranking.length > 0)

  const buildBody = buildRequest(
    { championId: 98, role: 'TOP', platform: 'KR', patch: '16.23' },
    { ...emptyContext, laneOpponent: 103, enemyTeam: [103], allyTeam: [254], aheadEnemy: 99 },
    { spells: 'Flash + Ignite' },
  )
  const buildResp = await fetch(`${server.base}/api/coach/builds/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildBody),
  })
  assert.equal(buildResp.status, 200)
  const buildPicks = readRecommendations(await buildResp.json())
  assert.ok(buildPicks.length >= 1)

  const unsupportedResp = await fetch(`${server.base}/api/coach/builds/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildRequest(
      { championId: 98, role: 'TOP', platform: 'KR', patch: '99.99' },
      emptyContext,
      { spells: 'Flash + Ignite' },
    )),
  })
  assert.equal(unsupportedResp.status, 422)

  const proBoard = {
    blueTeamId: 't1',
    blueRating: 1620,
    redRating: 1500,
    fearlessRestricted: ['Ashe'],
    turns: [
      { side: 'blue' as const, action: 'ban' as const, champion: 'Jax' },
      { side: 'blue' as const, action: 'pick' as const, champion: 'Shen', role: 'Top' },
      { side: 'red' as const, action: 'pick' as const, champion: 'Lux', role: 'Mid' },
    ],
  }
  const proGame = {
    id: 'g-live-1',
    seriesId: 's-live-1',
    patch: '16.24',
    gameNumber: 1,
    teamA: { id: 't1', name: 'T1', slug: 't1' },
    teamB: { id: 'gen', name: 'GEN', slug: 'gen' },
  } as unknown as DraftGame
  const proResp = await fetch(`${server.base}/api/pro/draft/grade`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(draftRequest(proGame, proBoard)),
  })
  assert.equal(proResp.status, 200)
  const parsedPro = readDraftGrade(proBoard, await proResp.json())
  assert.ok(parsedPro, 'Expected valid parsed pro draft grade')
  assert.equal(parsedPro.draftGrades.length, 3)
})
