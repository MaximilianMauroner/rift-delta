import type { z } from 'zod'
import { previewDraft } from './draftPreview.ts'
import { previewReview } from './reviewPreview.ts'
import {
  draftBoardSchema, draftRecommendationSchema, matchRequestSchema, matchReviewSchema,
  type DraftBoardState, type MatchReviewRequest,
} from './types.ts'

export interface CoachResult<T> {
  source: 'Local preview' | 'Live model'
  data: T
}

export function coachClient(request: (url: string, init: RequestInit) => Promise<Response>) {
  async function post<T>(path: string, body: unknown, schema: z.ZodType<T>, preview: () => T,
    signal?: AbortSignal): Promise<CoachResult<T>> {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(6000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response: Response | undefined
    try {
      response = await request('/api/coach/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: combined,
      })
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof TypeError) && !timeout.aborted) throw error
    }
    signal?.throwIfAborted()
    if (!response || [404, 405, 502, 503, 504].includes(response.status)) {
      return { source: 'Local preview', data: schema.parse(preview()) }
    }
    if (!response.ok) throw new Error(`Coach request failed (HTTP ${response.status}). Please retry.`)
    const result = schema.safeParse(await response.json())
    signal?.throwIfAborted()
    if (!result.success) throw new Error('Coach returned incomplete data. Please retry.')
    return { source: 'Live model', data: result.data }
  }
  return {
    async recommend(board: DraftBoardState, signal?: AbortSignal) {
      const body = draftBoardSchema.parse(board)
      const result = await post('draft/recommend', body, draftRecommendationSchema, () => previewDraft(body), signal)
      const { bestPoolPick, postLock, ranking } = result.data
      const own = body[body.side][body.pickSlot - 1]
      const unavailable = new Set([...body.bans, ...body.Blue.concat(body.Red)
        .filter(row => row !== own || !row.hover).map(row => row.championId)])
      if (ranking.some(row => unavailable.has(row.championId))
        || (bestPoolPick !== null && !body.pool.some(p => p.championId === bestPoolPick))
        || (postLock && (own.hover || postLock.championId !== own.championId))) {
        throw new Error('Coach returned advice for a different draft. Please retry.')
      }
      return result
    },
    async review(input: MatchReviewRequest, signal?: AbortSignal) {
      const body = matchRequestSchema.parse(input)
      const result = await post('review/match', body, matchReviewSchema, () => previewReview(body), signal)
      if (JSON.stringify(result.data.simulation?.change) !== JSON.stringify(body.change)) {
        throw new Error('The simulation does not match the requested change.')
      }
      return result
    },
  }
}
