import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const NAME = '2026_LoL_esports_match_data_from_OraclesElixir.csv'
const NAME_2027 = '2027_LoL_esports_match_data_from_OraclesElixir.csv'
const HEADER_ONLY_CSV = 'gameid,date,league,side\n'
const CSV = 'gameid,date,league,side\nG1,2026-12-10,LCK,Blue\n'
const CSV_2027 = 'gameid,date,league,side\nG2,2027-01-05,LCK,Blue\n'
const QUOTA_PAGE = '<!DOCTYPE html><html><head><title>Google Drive - Quota exceeded</title></head><body></body></html>'

function folderListing(files: Array<[id: string, name: string]>) {
  return files.map(([id, name]) =>
    `<a href="https://drive.google.com/file/d/${id}/view?usp=drive_web"><div class="flip-entry-title">${name}</div></a>`).join('')
}

async function fakeDrive(options: {
  officialQuota: boolean
  mirrorHasFile: boolean
  mirrorQuota?: boolean
  officialListingFails?: boolean
  mirrorBody?: string
  officialBody?: string
  include2027?: 'both-empty' | 'mirror-empty-official-quota' | 'mirror-empty-official-populated'
}) {
  const requests: string[] = []
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture')
    requests.push(url.pathname + url.search)
    const id = url.searchParams.get('id')
    if (url.pathname === '/embeddedfolderview' && id === 'official-folder' && options.officialListingFails) {
      response.statusCode = 404
      return response.end('missing')
    }
    if (url.pathname === '/embeddedfolderview') {
      response.setHeader('content-type', 'text/html')
      const officialFiles: Array<[string, string]> = [['official-file', NAME]]
      const mirrorFiles: Array<[string, string]> = options.mirrorHasFile ? [['mirror-file', NAME]] : [['mirror-other', '2025_other.csv']]
      if (options.include2027) {
        officialFiles.push(['official-2027', NAME_2027])
        mirrorFiles.push(['mirror-2027', NAME_2027])
      }
      return response.end(id === 'official-folder' ? folderListing(officialFiles) : folderListing(mirrorFiles))
    }
    if (url.pathname === '/uc' && ((id === 'official-file' && options.officialQuota)
      || (id === 'mirror-file' && options.mirrorQuota)
      || (id === 'official-2027' && options.include2027 === 'mirror-empty-official-quota'))) {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      return response.end(QUOTA_PAGE)
    }
    if (url.pathname === '/uc' && (id === 'official-file' || id === 'mirror-file')) {
      response.setHeader('content-type', 'text/csv')
      return response.end(id === 'mirror-file' ? (options.mirrorBody ?? CSV) : (options.officialBody ?? CSV))
    }
    if (url.pathname === '/uc' && (id === 'official-2027' || id === 'mirror-2027')) {
      response.setHeader('content-type', 'text/csv')
      return response.end(
        id === 'official-2027' && options.include2027 === 'mirror-empty-official-populated'
          ? CSV_2027
          : HEADER_ONLY_CSV,
      )
    }
    response.statusCode = 404
    response.end('missing')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { base: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) }
}

async function download(base: string, mirror: string | undefined, { start = '2026-12-08', end = '2026-12-15' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'oracle-mirror-'))
  const env = { ...process.env, ORACLES_ELIXIR_CSV_URL: '', ORACLES_ELIXIR_MIRROR_FOLDER_ID: mirror ?? '' }
  await run(process.execPath, [
    'scripts/download-local-data.mjs', '--start', start, '--end', end, '--out-dir', dir,
    '--oracle-drive-base-url', base, '--oracle-drive-folder-id', 'official-folder',
    '--skip-leaguepedia', '--skip-lolesports',
  ], { env })
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  return { dir, manifest }
}

test('the mirror copy is used first and the official file is not downloaded', async () => {
  for (const officialListingFails of [false, true]) {
    const drive = await fakeDrive({ officialQuota: false, mirrorHasFile: true, officialListingFails })
    const { dir, manifest } = await download(drive.base, 'mirror-folder')
    try {
      assert.equal(manifest.sources.oracle.status, 'downloaded')
      assert.equal(manifest.sources.oracle.failedCount, 0)
      assert.equal(manifest.sources.oracle.mirroredCount, 1)
      assert.equal(manifest.files.oracleCsv.length, 1)
      assert.ok(manifest.files.oracleCsv[0].endsWith(`oracles-elixir/${NAME}`))
      assert.equal(await readFile(manifest.files.oracleCsv[0], 'utf8'), CSV)
      assert.ok(!drive.requests.some((request) => request.includes('official-file')))
    } finally {
      await drive.close()
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('the official file covers a missing or failing mirror copy', async () => {
  for (const options of [{ mirrorHasFile: false }, { mirrorHasFile: true, mirrorQuota: true }]) {
    const drive = await fakeDrive({ officialQuota: false, ...options })
    const { dir, manifest } = await download(drive.base, 'mirror-folder')
    try {
      assert.equal(manifest.sources.oracle.status, 'downloaded')
      assert.equal(manifest.sources.oracle.mirroredCount, 0)
      assert.equal(manifest.files.oracleCsv.length, 1)
      assert.equal(manifest.warnings.some((warning: string) => warning.includes('mirror download failed')), options.mirrorHasFile)
    } finally {
      await drive.close()
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('a missing mirror copy or no mirror folder keeps the original failure', async () => {
  for (const mirror of ['mirror-folder', undefined]) {
    const drive = await fakeDrive({ officialQuota: true, mirrorHasFile: false })
    const { dir, manifest } = await download(drive.base, mirror)
    try {
      assert.equal(manifest.sources.oracle.status, 'failed')
      assert.equal(manifest.files.oracleCsv.length, 0)
      assert.match(manifest.sources.oracle.failures[0].error, /Quota exceeded/)
      assert.equal(manifest.sources.oracle.mirrorFolderUrl === undefined, mirror === undefined)
    } finally {
      await drive.close()
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('header-only Oracle CSVs with no data rows yet are skipped without failing', async () => {
  for (const include2027 of ['both-empty', 'mirror-empty-official-quota'] as const) {
    const drive = await fakeDrive({ officialQuota: false, mirrorHasFile: true, include2027 })
    const { dir, manifest } = await download(drive.base, 'mirror-folder', { start: '2026-12-26', end: '2027-01-02' })
    try {
      assert.equal(manifest.sources.oracle.status, 'downloaded')
      assert.equal(manifest.sources.oracle.failedCount, 0)
      assert.equal(manifest.files.oracleCsv.length, 1)
      assert.ok(manifest.files.oracleCsv[0].endsWith(`oracles-elixir/${NAME}`))
      assert.ok(manifest.warnings.some((warning: string) => warning.includes(NAME_2027) && warning.includes('no data rows yet')))
    } finally {
      await drive.close()
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('a populated official file replaces a header-only mirror copy', async () => {
  const drive = await fakeDrive({ officialQuota: false, mirrorHasFile: true, include2027: 'mirror-empty-official-populated' })
  const { dir, manifest } = await download(drive.base, 'mirror-folder', { start: '2026-12-26', end: '2027-01-02' })
  try {
    assert.equal(manifest.sources.oracle.status, 'downloaded')
    assert.equal(manifest.sources.oracle.failedCount, 0)
    assert.equal(manifest.files.oracleCsv.length, 2)
    assert.equal(await readFile(manifest.files.oracleCsv[1], 'utf8'), CSV_2027)
    assert.ok(manifest.warnings.some((warning: string) => warning.includes(NAME_2027) && warning.includes('mirror copy had no data rows yet')))
  } finally {
    await drive.close()
    await rm(dir, { recursive: true, force: true })
  }
})
