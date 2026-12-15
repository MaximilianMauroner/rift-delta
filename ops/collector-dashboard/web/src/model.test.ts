import { expect, test } from 'bun:test'
import { bytes, duration, num, regionalFlow, type Rift } from './model'
import rift from '../fixtures/rift-delta.json'

test('byte and duration labels use binary units and whole time components', () => {
  expect(bytes(0)).toBe('0 B')
  expect(bytes(1024 ** 3 * 1.5)).toBe('1.5 GiB')
  expect(duration(3599)).toBe('59m')
  expect(duration(3660)).toBe('1h 1m')
  expect(duration(90000)).toBe('1d 1h')
  expect(num(144185)).toBe('144,185')
})
test('regional tiers sum to the hourly and daily totals while speeds use the same five minutes', () => {
  const data = rift as Rift
  const hour = regionalFlow(data, '1h', null)
  const day = regionalFlow(data, '24h', null)
  expect(hour.total).toBe(data.totals.lastHour)
  expect(day.total).toBe(data.totals.last24h)
  expect(hour.recent).toBe(data.totals.last5m)
  expect(day.tiers.map((t) => t.recent)).toEqual(hour.tiers.map((t) => t.recent))
  const all = regionalFlow(data, 'all', null)
  expect(all.total).toBe(data.totals.uniqueGames)
  expect(all.sources.reduce((n, source) => n + source.gamesInPeriod, 0)).toBe(all.total)
  const archive = regionalFlow(data, 'all', 'Backfill')
  expect(archive.total).toBe(data.totals.backfillGames - data.totals.duplicates)
  expect(archive.tiers.find((t) => t.name === 'UNKNOWN')?.count).toBe(archive.total)
  expect(archive.recent).toBe(0)
  expect(regionalFlow(data, 'all', 'KR').tiers.some((t) => t.name === 'UNKNOWN')).toBe(false)
  expect(day.sources.some((s) => s.platform === 'Backfill')).toBe(false)
})
test('isolation excludes other regions from tier counts and motion, with absent tiers at zero', () => {
  const data = rift as Rift
  const flow = regionalFlow(data, '1h', 'EUW1')
  expect(flow.total).toBe(255)
  expect(flow.recent).toBe(8)
  expect(flow.tiers.find((t) => t.name === 'CHALLENGER')).toEqual({ name: 'CHALLENGER', count: 0, recent: 0 })
  expect(regionalFlow(data, '1h', 'removed').total).toBe(data.totals.lastHour)
})
