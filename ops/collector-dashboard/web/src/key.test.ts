import { expect, setSystemTime, test } from 'bun:test'
import { saveWhenActive } from './key'

const inactive = 'Riot does not accept this key yet (HTTP 401: Unknown apikey). Key unchanged. Copy the newest key from developer.riotgames.com, or wait a minute and save it again.'
const outage = 'Riot returned HTTP 503. Key unchanged. Try again later.'
function riot(...answers: (string | Error)[]) {
  let calls = 0
  return { send: async () => {
    const answer = answers[Math.min(calls++, answers.length - 1)]!
    if (answer instanceof Error) throw answer
    return answer
  }, calls: () => calls }
}
const fast = { limit: 1000, delay: 1 }

test('a new key is checked again until Riot accepts it', async () => {
  const { send, calls } = riot(new Error(inactive), new Error(inactive), 'Saved')
  let waits = 0
  expect(await saveWhenActive(send, () => waits++, new AbortController().signal, fast)).toBe('Saved')
  expect([calls(), waits]).toEqual([3, 2])
})
test('a Riot outage does not end a wait that has started', async () => {
  const { send } = riot(new Error(inactive), new Error(outage), new Error(inactive), 'Saved')
  expect(await saveWhenActive(send, () => {}, new AbortController().signal, fast)).toBe('Saved')
})
test('a rate limit ends the wait', async () => {
  const limited = 'Riot returned HTTP 429. Key unchanged. Wait a few minutes and save it again.'
  const { send, calls } = riot(new Error(inactive), new Error(limited), 'Saved')
  await expect(saveWhenActive(send, () => {}, new AbortController().signal, fast)).rejects.toThrow(limited)
  expect(calls()).toBe(2)
})
test('no check starts after the computer slept through the limit', async () => {
  const { send, calls } = riot(new Error(inactive), 'Saved')
  const wait = saveWhenActive(
    send,
    () => setSystemTime(new Date(Date.now() + 600_000)),
    new AbortController().signal,
    { limit: 300_000, delay: 1 },
  )
  try {
    await expect(wait).rejects.toThrow(inactive)
  } finally {
    setSystemTime()
  }
  expect(calls()).toBe(1)
})
test('an error before any wait is not repeated', async () => {
  const { send, calls } = riot(new Error('Could not reach Riot. Key unchanged. Try again later.'))
  await expect(saveWhenActive(send, () => {}, new AbortController().signal, fast)).rejects.toThrow('Could not reach')
  expect(calls()).toBe(1)
})
test('waiting ends at the limit with the reason', async () => {
  const { send } = riot(new Error(inactive))
  await expect(
    saveWhenActive(send, () => {}, new AbortController().signal, { limit: 20, delay: 5 }),
  ).rejects.toThrow(inactive)
})
test('stop ends the wait without another check', async () => {
  const { send, calls } = riot(new Error(inactive))
  const stop = new AbortController()
  await expect(
    saveWhenActive(send, () => setTimeout(() => stop.abort(), 1), stop.signal, { limit: 60_000, delay: 30_000 }),
  ).rejects.toThrow('Stopped. ' + inactive)
  expect(calls()).toBe(1)
})
