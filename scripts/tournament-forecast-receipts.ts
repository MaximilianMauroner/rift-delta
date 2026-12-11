import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  appendForecastReceipt, createPreMatchReceipt, emptyForecastLedger, isForecastLedger, pinPreMatchReceipt,
  type ForecastBasis, type ForecastOptions, type ForecastLedger, type ForecastReceipt, type ForecastUnavailable,
} from '../src/domains/tournaments/forecast.ts'
import type { TournamentSeries, TournamentFeed } from '../src/domains/tournaments/read.ts'
import { observeForecastDelivery } from './tournament-forecast-delivery.ts'

/** Offline-only receipt store. Nothing calls this from the collector or production worker. */
export async function publishPreMatchReceiptOffline(root: string, input: {
  series: TournamentSeries; basis: ForecastBasis; options: ForecastOptions; forecastRevision: string; generatedAt: string; observedAt: string
}, now = new Date()): Promise<ForecastReceipt | ForecastUnavailable> {
  const result = createPreMatchReceipt({ ...input, publishedAt: now.toISOString() })
  if (result.status === 'unavailable') return result
  if (!isForecastLedger({ version: 1, receipts: { [result.receiptKey]: result }, pinned: {} })) {
    throw new Error('Invalid offline pre-match forecast receipt')
  }
  const directory = join(root, 'receipts')
  await mkdir(directory, { recursive: true })
  await writeOnce(join(directory, `${digest(result.receiptKey)}.json`), result)
  return result
}

export async function pinPreMatchReceiptOffline(root: string, series: TournamentSeries, seriesSource: TournamentFeed['source'], firstStartedObservedAt: string): Promise<ForecastLedger> {
  const prior = await readForecastLedgerOffline(root)
  const next = pinPreMatchReceipt(prior, series, seriesSource, firstStartedObservedAt)
  const key = next.pinned[series.id]
  if (key && key !== prior.pinned[series.id]) {
    const directory = join(root, 'pins')
    await mkdir(directory, { recursive: true })
    await writeOnce(join(directory, `${digest(series.id)}.json`), { matchId: series.id, receiptKey: key })
  }
  return readForecastLedgerOffline(root)
}

export async function readForecastLedgerOffline(root: string): Promise<ForecastLedger> {
  let ledger = emptyForecastLedger
  for (const file of await files(join(root, 'receipts'))) {
    const receipt = JSON.parse(await readFile(join(root, 'receipts', file), 'utf8')) as ForecastReceipt
    if (file !== `${digest(receipt.receiptKey)}.json` || !isForecastLedger({ version: 1, receipts: { [receipt.receiptKey]: receipt }, pinned: {} })) {
      throw new Error(`Invalid offline forecast receipt: ${file}`)
    }
    ledger = appendForecastReceipt(ledger, receipt)
  }
  const pinned: Record<string, string> = {}
  for (const file of await files(join(root, 'pins'))) {
    const pin = JSON.parse(await readFile(join(root, 'pins', file), 'utf8')) as { matchId: string; receiptKey: string }
    if (file !== `${digest(pin.matchId)}.json` || !ledger.receipts[pin.receiptKey] || ledger.receipts[pin.receiptKey].matchId !== pin.matchId) {
      throw new Error(`Invalid offline forecast pin: ${file}`)
    }
    pinned[pin.matchId] = pin.receiptKey
  }
  ledger = { ...ledger, pinned }
  return ledger
}

async function writeOnce(path: string, value: unknown) {
  const body = `${JSON.stringify(value)}\n`
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try { await handle.writeFile(body); await handle.sync() }
    finally { await handle.close() }
    try {
      // Same-directory hard-link install is atomic and cannot overwrite an earlier revision.
      await link(temporary, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (await readFile(path, 'utf8') !== body) throw new Error(`Immutable forecast artifact already exists with different content: ${path}`, { cause: error })
    }
    const directory = await open(dirname(path), 'r')
    try { await directory.sync() }
    finally { await directory.close() }
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
  }
}
async function files(path: string) {
  try { return (await readdir(path)).filter((file) => file.endsWith('.json')).sort() }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
function digest(value: string) { return createHash('sha256').update(value).digest('hex') }

/** Keep independently observed delivery hashes and times as immutable local evidence. */
export async function recordForecastDeliveryOffline(root: string, input: Parameters<typeof observeForecastDelivery>[0]) {
  const observation = await observeForecastDelivery(input)
  const directory = join(root, 'deliveries')
  await mkdir(directory, { recursive: true })
  const key = JSON.stringify([observation.receiptKey, observation.bodySha256, observation.observedAt])
  await writeOnce(join(directory, `${digest(key)}.json`), observation)
  return observation
}
