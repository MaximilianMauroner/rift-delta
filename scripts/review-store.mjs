// Local, private review generations. Only the builder writes head.json. Only the
// supervisor writes active.json. An operator can pin a generation without racing
// either writer, including while the inference child is stopped.
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = value => sha256(JSON.stringify(value))

export function isGeneration(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

async function document(path, { optional = false, maxBytes = 16_384, expected } = {}) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid review metadata file')
    const bytes = await file.readFile()
    if (expected && sha256(bytes) !== expected) throw new Error('Invalid review manifest digest')
    const data = JSON.parse(bytes.toString('utf8'))
    if (data?.version !== 1) throw new Error('Unknown review store format')
    return data
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null
    throw error
  } finally {
    await file?.close()
  }
}

async function writePointer(root, name, data) {
  const temp = join(root, '.' + name + '.' + randomBytes(12).toString('hex'))
  const file = await open(temp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify({ version: 1, ...data }) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temp, join(root, name))
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  const directory = await open(root, 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

export async function reviewTarget(root) {
  const pin = await document(join(root, 'pin.json'), { optional: true })
  const selected = pin && pin.generation !== null ? pin : await document(join(root, 'head.json'))
  if (!isGeneration(selected.generation)) throw new Error('Invalid review generation pointer')
  return selected.generation
}

export async function reviewReceipt(root) {
  const receipt = await document(join(root, 'active.json'), { optional: true })
  if (receipt && (!isGeneration(receipt.generation) || !isGeneration(receipt.binding)
    || (receipt.previous !== null && !isGeneration(receipt.previous)))) {
    throw new Error('Invalid active review receipt')
  }
  return receipt
}

export async function reviewCandidate(root, generation) {
  if (!isGeneration(generation)) throw new Error('Invalid review generation')
  const base = join(root, 'generations')
  const lakeDir = join(base, generation)
  for (const dir of [base, lakeDir]) {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe review directory')
  }
  // The native reader separately checks the actual data files and every
  // referenced partition. We verify the same manifest before trusting its probes.
  const manifest = await document(join(lakeDir, 'manifest.json'), { expected: generation, maxBytes: 16 * 1024 * 1024 })
  const ids = [manifest.probes?.new, manifest.probes?.changed]
  if (ids.some(id => id !== null && (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)))) {
    throw new Error('Invalid review probe')
  }
  return { generation, lakeDir, probes: [...new Set(ids.filter(Boolean))] }
}

export async function pinReview(root, generation) {
  if (generation !== null) await reviewCandidate(root, generation)
  await writePointer(root, 'pin.json', { generation })
}

export async function recordActivation(root, { generation, binding, validationMs, probe }, previous) {
  return writePointer(root, 'active.json', {
    generation, binding, probe, validationMs, activatedAt: new Date().toISOString(),
    previous: previous?.binding !== binding ? null
      : previous.generation === generation ? previous.previous : previous.generation,
  })
}

// The native readiness gate verifies every file against these manifests. Bind
// that verified set and the exact catalog bytes to the validated data snapshot.
export async function releaseBinding(release) {
  const { modelsDir, kitCatalogDir, defaultPatch, supportedPatches, runtimeVersion } = release
  const slots = ['c1_entities', 'c2_world', 'c3_choices', 'c4_draft', 'c5_ratings',
    'p1_state_space', 'p2_rapm', 'p3_pro_draft', 'p4_style']
  const checkpoints = await Promise.all(slots.map(async slot => {
    const raw = await readFile(join(modelsDir, slot, 'manifest.json'))
    const manifest = JSON.parse(raw.toString('utf8'))
    if (manifest.slot !== slot || (slot === 'c5_ratings' && manifest.sha256?.['replays.json'])) {
      throw new Error('Incremental review requires verified slots without precomputed replays')
    }
    return [slot, sha256(raw)]
  }))
  const index = await readFile(join(kitCatalogDir, 'index.json'))
  const { patches } = JSON.parse(index.toString('utf8'))
  if (!Array.isArray(patches) || patches.some(p => typeof p !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(p))
    || !supportedPatches.every(p => patches.some(v => v === p || v.startsWith(p + '.')))) {
    throw new Error('Review release does not cover the configured patches')
  }
  const catalog = [sha256(index)]
  for (const patch of patches) catalog.push(sha256(await readFile(join(kitCatalogDir, patch + '.json'))))
  return digest({ release: release.release, runtimeVersion, defaultPatch, supportedPatches, checkpoints, catalog })
}
