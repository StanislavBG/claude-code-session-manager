import { describe, it, expect } from 'vitest'
import { formatResetIn, formatRelative } from '../formatTime'

const MIN = 60_000, H = 3_600_000, D = 86_400_000

describe('formatResetIn', () => {
  it('says less than a minute under 1 minute (and for zero/negative)', () => {
    expect(formatResetIn(59_999)).toBe('less than a minute')
    expect(formatResetIn(0)).toBe('less than a minute')
    expect(formatResetIn(-5)).toBe('less than a minute')
  })
  it('minutes: singular, plural, boundary', () => {
    expect(formatResetIn(MIN)).toBe('1 minute')
    expect(formatResetIn(2 * MIN)).toBe('2 minutes')
    expect(formatResetIn(H - 1)).toBe('59 minutes')
  })
  it('hours: singular, plural, boundary', () => {
    expect(formatResetIn(H)).toBe('1 hour')
    expect(formatResetIn(3 * H + 59 * MIN)).toBe('3 hours')
    expect(formatResetIn(D - 1)).toBe('23 hours')
  })
  it('days: singular, plural', () => {
    expect(formatResetIn(D)).toBe('1 day')
    expect(formatResetIn(5 * D + 23 * H)).toBe('5 days')
  })
  it('leaves formatRelative unchanged', () => {
    expect(formatRelative(2 * D)).toBe('2d')
  })
})
