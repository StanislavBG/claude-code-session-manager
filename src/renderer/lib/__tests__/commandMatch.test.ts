import { describe, expect, it } from 'vitest'
import { fuzzyScore } from '../commandMatch'

describe('fuzzyScore', () => {
  it('scores a case-insensitive subsequence match as non-null', () => {
    expect(fuzzyScore('Go to Scheduler', 'gtsch')).toBe(9)
  })
  it('returns null when the query is not a subsequence', () => {
    expect(fuzzyScore('Go to Scheduler', 'xyz')).toBeNull()
  })
  it('returns 0 for an empty query', () => {
    expect(fuzzyScore('anything', '')).toBe(0)
  })
})
