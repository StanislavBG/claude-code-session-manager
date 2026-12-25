import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { formatAgeShort, formatTurnTime, formatTurnTimeFull, formatHourMarker } from '../formatTime'

const prevTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'America/Los_Angeles' })
afterAll(() => { process.env.TZ = prevTz })

// 2026-12-19 22:15 PST = 2026-12-20T06:15Z
const now = Date.parse('2026-12-20T06:15:00Z')

describe('formatAgeShort', () => {
  const MIN = 60_000
  it.each([
    [0, 'now'], [59_999, 'now'], [-5 * MIN, 'now'],
    [MIN, '1m'], [35 * MIN, '35m'], [60 * MIN - 1, '59m'],
    [60 * MIN, '1h'], [11 * 60 * MIN + 5 * MIN, '11h'], [24 * 60 * MIN - 1, '23h'],
    [24 * 60 * MIN, '1d'], [4 * 24 * 60 * MIN + 3 * 60 * MIN, '4d'], [120 * 24 * 60 * MIN, '120d'],
  ])('%i ms old → %s', (age, label) => {
    expect(formatAgeShort(now - age, now)).toBe(label)
  })
  it('unreadable date → nothing', () => {
    expect(formatAgeShort(Date.parse('not a date'), now)).toBe('')
  })
})

describe('formatTurnTime', () => {
  it('same day → short clock, no seconds or zone', () => {
    expect(formatTurnTime(Date.parse('2026-12-20T06:15:42Z'), now)).toBe('10:15 PM')
  })
  it('previous day → short date prefix', () => {
    expect(formatTurnTime(Date.parse('2026-12-19T06:15:00Z'), now)).toBe('Dec 18, 10:15 PM')
  })
  it('midnight edges: 12:00 AM today vs 11:59 PM yesterday', () => {
    expect(formatTurnTime(Date.parse('2026-12-19T08:00:00Z'), now)).toBe('12:00 AM')
    expect(formatTurnTime(Date.parse('2026-12-19T07:59:00Z'), now)).toBe('Dec 18, 11:59 PM')
  })
  it('full tooltip carries the zone', () => {
    expect(formatTurnTimeFull(Date.parse('2026-12-20T06:15:00Z'))).toBe('Sat, Dec 19, 2026, 10:15 PM PST')
  })
  it('hour marker', () => {
    expect(formatHourMarker(Date.parse('2026-12-20T06:15:00Z'), now)).toBe('Today · 10 PM')
    expect(formatHourMarker(Date.parse('2026-12-19T05:30:00Z'), now)).toBe('Dec 18 · 9 PM')
  })
})
