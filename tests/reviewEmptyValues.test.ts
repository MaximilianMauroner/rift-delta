import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { coachClient } from '../src/domains/coach/client'
import { previewReview, samples } from '../src/domains/coach/reviewPreview'
import { Ratings } from '../src/views/review/Ratings'
import { Moments } from '../src/views/review/Timeline'

const lookup = samples[0]!.id

/** The review page parts for a served review with these duo and death values. */
async function page(duoKills: number, followUpGold: number | null, deathCostPp: number) {
  const base = previewReview({ lookup })
  const served = {
    ...base, scope: 'C5 · C2 replay', ledger: { individual: 0, shared: 0, unexplained: 0 },
    conversion: { ...base.conversion, duoKills, followUpGold },
    decisiveMoments: base.decisiveMoments.map(moment => ({ ...moment, deathCostPp })),
  }
  const client = coachClient(async () => Response.json(served))
  const { data } = await client.review({ lookup })
  return renderToStaticMarkup(createElement('div', null, createElement(Ratings, { review: data }), createElement(Moments, { review: data })))
}

// The service sends 0 for both when no duo was chosen and nobody died.
test('a review without a duo or a champion death shows no numbers for them', async () => {
  const html = await page(0, null, 0)
  assert.match(html, /gold leads converted into objectives/)
  assert.match(html, /Three decisive moments/)
  assert.doesNotMatch(html, /duo kill/)
  assert.doesNotMatch(html, /Death cost/)
})

test('duo kills and a champion death keep their numbers', async () => {
  const html = await page(2, 640, 6)
  assert.match(html, /640 gold<\/strong> · 2 duo kills/)
  assert.match(html, /Death cost · 6 pp/)
})
