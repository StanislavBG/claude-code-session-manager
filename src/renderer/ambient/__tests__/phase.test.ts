import { describe, it, expect } from 'vitest'
import { derivePhase, ERROR_SHOW_MS } from '../phase'

const on = { enabled: true, state: 'thinking' as const }
const idle = { enabled: true, state: 'listening' as const }
const err = (at: number) => ({ kind: 'error', at })
const pending = { confirmId: 'c1', summary: 'Close the window?', countdownS: 10 }

describe('derivePhase', () => {
  it('off beats everything', () => {
    expect(derivePhase({ ...on, enabled: false, pending, needs: true }, [err(0)], 1)).toBe('off')
    expect(derivePhase(null, [], 0)).toBe('off')
  })
  it('confirm beats needs and error', () => {
    expect(derivePhase({ ...on, pending, needs: true }, [err(0)], 1)).toBe('confirm')
  })
  it('an active turn beats needs and error', () => {
    for (const state of ['thinking', 'acting', 'speaking'] as const) expect(derivePhase({ enabled: true, state, needs: true }, [err(0)], 1)).toBe(state)
  })
  it('needs beats error and listening', () => {
    expect(derivePhase({ ...idle, needs: true }, [err(0)], 1)).toBe('needs')
    expect(derivePhase({ ...idle, needs: true }, [], 1)).toBe('needs')
  })
  it('error beats listening', () => {
    expect(derivePhase(idle, [err(0)], 1)).toBe('error')
  })
  it('falls through to status.state', () => {
    expect(derivePhase({ enabled: true, state: 'speaking' }, [], 0)).toBe('speaking')
  })
  it('error expires after 8 s', () => {
    expect(ERROR_SHOW_MS).toBe(6000)
    expect(derivePhase(idle, [err(1000)], 1000 + ERROR_SHOW_MS - 1)).toBe('error')
    expect(derivePhase(idle, [err(1000)], 1000 + ERROR_SHOW_MS)).toBe('listening')
  })
  it('a newer turn clears the error', () => {
    expect(derivePhase(idle, [err(0), { kind: 'you', at: 1 }], 2)).toBe('listening')
  })
})
