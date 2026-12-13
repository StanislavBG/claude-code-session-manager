import { describe, it, expect } from 'vitest'
import { formatResetInFromIso } from '../formatTime'

const NOW = Date.parse('2026-12-13T12:00:00.000Z')

describe('formatResetInFromIso', () => {
  it('returns null for a missing value', () => {
    expect(formatResetInFromIso(null, NOW)).toBeNull()
    expect(formatResetInFromIso(undefined, NOW)).toBeNull()
    expect(formatResetInFromIso('', NOW)).toBeNull()
  })
  it('returns null for an unparsable value', () => {
    expect(formatResetInFromIso('not a date', NOW)).toBeNull()
  })
  it('returns null for a past or present value', () => {
    expect(formatResetInFromIso(new Date(NOW - 1000).toISOString(), NOW)).toBeNull()
    expect(formatResetInFromIso(new Date(NOW).toISOString(), NOW)).toBeNull()
  })
  it('formats a future value with the long wording', () => {
    expect(formatResetInFromIso(new Date(NOW + 2.5 * 3600_000).toISOString(), NOW)).toBe('2 hours')
  })
})
