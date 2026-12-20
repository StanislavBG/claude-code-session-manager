'use strict'

const { STATE_FIXTURES, validateStatus, initScript } = require('../ambient-widget-shots.cjs')

const STATES = ['listening', 'thinking', 'acting', 'speaking', 'confirm', 'needs', 'error']

describe('ambient-widget-shots fixtures', () => {
  it('cover every state × theme × mode', () => {
    const names = new Set(STATE_FIXTURES.map((f) => f.name))
    for (const s of STATES) for (const t of ['light', 'dark']) for (const m of ['mini', 'panel']) {
      expect(names.has(`${s}-${t}-${m}`)).toBe(true)
    }
    expect(STATE_FIXTURES).toHaveLength(28)
    expect(STATE_FIXTURES.find((f) => f.state === 'confirm').status.pending.countdownS).toBe(24)
  })

  it('every fixture passes validateStatus', () => {
    for (const f of STATE_FIXTURES) expect(validateStatus(f.status)).toEqual({ ok: true, errors: [] })
  })

  it('validateStatus rejects wrong types', () => {
    const base = STATE_FIXTURES[0].status
    expect(validateStatus({ ...base, enabled: 'yes' }).ok).toBe(false)
    expect(validateStatus({ ...base, state: 'confirm' }).ok).toBe(false)
    expect(validateStatus({ ...base, needs: {} }).ok).toBe(false)
    expect(validateStatus({ ...base, pending: { confirmId: 'c', summary: 's', countdownS: '24' } }).ok).toBe(false)
    expect(validateStatus({ ...base, activity: { summary: 1, driver: 'x' } }).ok).toBe(false)
  })

  it('init script stubs getUserMedia and AudioContext', () => {
    const text = initScript(STATE_FIXTURES[0].status)
    expect(text).toContain('navigator.mediaDevices.getUserMedia')
    expect(text).toContain('window.AudioContext')
  })
})
