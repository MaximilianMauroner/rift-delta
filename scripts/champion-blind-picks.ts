import { createHash } from 'node:crypto'
import {
  buildBlindPicks,
  parsePublishedChampionDetail,
  parsePublishedChampionsIndex,
  type PublishedChampionDetail,
  type PublishedChampionsIndex,
} from '../src/domains/champions/published.ts'

/** Reads one file below /data/. Resolves to undefined when it does not exist and throws when it cannot be read. */
type ReadData = (path: string) => Promise<string | undefined>
type Summary = { body: string; etag: string }

const SUMMARY_PATH = /^\/data\/(champions\/(?:[A-Z0-9]+\/(?:\d+d|\d+\.\d+)\/)?)(champions|details)\/blind-picks\.json$/
const DETAIL_READS = 12
const RECHECK_MS = 60_000
const MAX_SETS = 32

export const isBlindPicksPath = (pathname: string) => SUMMARY_PATH.test(pathname)

/**
 * Builds the blind-pick summary for sets published without one. The page would otherwise download
 * every champion's detail file. A summary is reused until its index changes.
 */
export function createBlindPicksService(read: ReadData, now = Date.now) {
  const summaries = new Map<string, { indexHash: string; checkedAt: number; summary: Summary }>()
  const pending = new Map<string, Promise<Summary | undefined>>()

  async function build(pathname: string): Promise<Summary | undefined> {
    const [, set, details] = SUMMARY_PATH.exec(pathname)!
    const text = await read(set + 'index.json')
    if (text === undefined) return
    const indexHash = createHash('sha256').update(text).digest('hex')
    const known = summaries.get(pathname)
    if (known?.indexHash === indexHash) {
      known.checkedAt = now()
      return known.summary
    }
    const index = parsePublishedChampionsIndex(JSON.parse(text))
    if (index.detailBaseUrl.replace(/\/$/, '') !== `/data/${set}${details}`) return
    const { found, complete } = await readDetails(index, `${set}${details}/`)
    const body = JSON.stringify(buildBlindPicks(index, found))
    const summary = { body, etag: `"${createHash('sha256').update(body).digest('hex')}"` }
    // A failed read must not hide a champion until the next publication.
    if (complete) {
      summaries.delete(pathname)
      summaries.set(pathname, { indexHash, checkedAt: now(), summary })
      if (summaries.size > MAX_SETS) summaries.delete(summaries.keys().next().value!)
    }
    return summary
  }

  async function readDetails(index: PublishedChampionsIndex, directory: string) {
    const ids = [...new Set(index.tierRows.filter(row => row.supported && row.blindPick.status === 'estimated').map(row => row.championId))]
    const found: PublishedChampionDetail[] = []
    let next = 0
    let complete = true
    await Promise.all(Array.from({ length: Math.min(DETAIL_READS, ids.length) }, async () => {
      while (next < ids.length) {
        const id = ids[next++]
        try {
          const text = await read(`${directory}${id}.json`)
          if (text === undefined) complete = false
          else found.push(parsePublishedChampionDetail(JSON.parse(text), id))
        } catch {
          complete = false
        }
      }
    }))
    return { found, complete }
  }

  return async (pathname: string): Promise<Summary | undefined> => {
    if (!isBlindPicksPath(pathname)) return
    const known = summaries.get(pathname)
    if (known && now() - known.checkedAt < RECHECK_MS) return known.summary
    let running = pending.get(pathname)
    if (!running) {
      running = build(pathname).finally(() => pending.delete(pathname))
      pending.set(pathname, running)
    }
    return running
  }
}
