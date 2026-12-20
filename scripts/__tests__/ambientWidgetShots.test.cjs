'use strict'

const os = require('node:os')
const path = require('node:path')
const { STATE_FIXTURES, validateStatus, initScript, parseArgs, DESK, deskCss, strictPageCheck, needsLabelLinesCheck, LONG_NEEDS_TITLE } = require('../ambient-widget-shots.cjs')

const fx = (state) => STATE_FIXTURES.find((f) => f.state === state)

const STATES = ['listening', 'thinking', 'acting', 'speaking', 'confirm', 'needs', 'error']

describe('ambient-widget-shots fixtures', () => {
  it('cover every state × theme × mode', () => {
    const names = new Set(STATE_FIXTURES.map((f) => f.name))
    for (const s of STATES) for (const t of ['light', 'dark']) for (const m of ['mini', 'panel']) {
      expect(names.has(`${s}-${t}-${m}`)).toBe(true)
      expect(names.has(`mic-blocked-${t}-${m}`)).toBe(true)
    }
    expect(STATE_FIXTURES).toHaveLength(33)
    expect(STATE_FIXTURES.find((f) => f.state === 'confirm').status.pending.countdownS).toBe(24)
  })

  it('every fixture passes validateStatus', () => {
    for (const f of STATE_FIXTURES) expect(validateStatus(f.status)).toEqual({ ok: true, errors: [] })
  })

  it('uses the service real values and an expectedPhase on all 33', () => {
    for (const f of STATE_FIXTURES) {
      expect(f.expectedPhase).toBe(f.state === 'mic-blocked' ? 'error' : f.state)
      expect(f.status.drivers.map((d) => d.id)).toEqual(['sm', 'session', 'desktop'])
    }
    expect(STATE_FIXTURES.filter((f) => f.expectedPhase).length).toBe(33)
    expect(STATE_FIXTURES.find((f) => f.state === 'acting').status.activity.driver).toBe('Session Manager')
  })

  it('init script sets window.__AMBIENT_SHOTS__', () => {
    const f = STATE_FIXTURES.find((x) => x.state === 'listening')
    expect(initScript(f.status, f.voice)).toContain(`window.__AMBIENT_SHOTS__ = ${JSON.stringify(f.voice)}`)
  })

  it('parseArgs reads --strict', () => {
    expect(parseArgs(['--strict']).strict).toBe(true)
    expect(parseArgs([]).strict).toBe(false)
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

  // Copy cited from session-manager-operations/design-mocks/ambient-agent/boards/.
  it('copies board text (20, 03, 05, 07, 23, 10)', () => {
    // 20-Flow-7-A-session-needs-you: 'burrow needs you' + question
    expect(fx('needs').status.needs[0]).toMatchObject({ title: 'burrow', question: 'Should the parser tests cover the legacy format too?' })
    // 03-Listening-light: heard 'open the bur', last agent line 'Ambient is on.'
    expect(fx('listening').voice.heard).toBe('open the bur')
    expect(fx('listening').status.entry).toMatchObject({ who: 'agent', text: 'Ambient is on.' })
    // 05-Acting-light: 'Opening burrow', you 'open the burrow session', step 2 of 3
    expect(fx('acting').status.activity).toMatchObject({ summary: 'Opening burrow', step: 2, steps: 3 })
    expect(fx('acting').status.entry).toBeUndefined()
    expect(fx('acting').status.lastTurns).toEqual([
      { at: 1_766_000_000_000 - 2000, source: 'agent', text: 'Ambient is on.', say: '' },
      { at: 1_766_000_000_000 - 1000, source: 'voice', text: 'open the burrow session', say: '' },
    ])
    // 07-Waiting-for-confirm-light: 'Set theme to dark', you 'turn dark mode on', 24 s
    expect(fx('confirm').status.pending).toMatchObject({ summary: 'Set theme to dark', countdownS: 24 })
    expect(fx('confirm').status.entry).toMatchObject({ kind: 'you', text: 'turn dark mode on' })
    // 23-Errors-and-edge-cases: you 'open the burow sesion' + error 'I didn’t catch that.'
    expect(fx('error').status.lastTurns[0]).toMatchObject({ source: 'voice', text: 'open the burow sesion' })
    expect(fx('error').status.entry).toMatchObject({ kind: 'error', text: 'I didn\u2019t catch that.' })
    // 10-Thinking-dark: a you entry
    expect(fx('thinking').status.entry).toMatchObject({ kind: 'you', text: 'open the burrow session' })
  })

  it('seeds no shared turns; each fixture carries only its board turns', () => {
    for (const f of STATE_FIXTURES) {
      const j = JSON.stringify(f.status)
      expect(j).not.toContain('What is running?')
      expect(j).not.toContain('Two sessions are running.')
    }
    expect(fx('listening').status.lastTurns).toEqual([])
  })

  it('speaking = board 06, needs = board 20 agent line', () => {
    const say = 'Two sessions are running in burrow. One of them needs you.'
    expect(fx('speaking').status.lastTurns).toEqual([expect.objectContaining({ source: 'voice', text: 'what\u2019s running in burrow?', say })])
    expect(fx('speaking').status.speaking.text).toBe(say)
    expect(fx('needs').status.entry).toMatchObject({ who: 'agent', kind: 'agent', text: 'burrow needs you.' })
  })

  it('mic-blocked fixtures (board 23)', () => {
    const mb = STATE_FIXTURES.filter((f) => f.state === 'mic-blocked')
    expect(mb.map((f) => f.name).sort()).toEqual(['mic-blocked-dark-mini', 'mic-blocked-dark-panel', 'mic-blocked-light-mini', 'mic-blocked-light-panel'])
    for (const f of mb) {
      expect(f.expectedPhase).toBe('error')
      expect(f.status.entry).toBeUndefined()
      expect(!!f.collapseAfterError).toBe(f.mode === 'mini')
      expect(f.voice.error).toBe('Voice: mic denied')
      expect(initScript(f.status, f.voice)).toContain('"error":"Voice: mic denied"')
    }
    expect(STATE_FIXTURES.filter((f) => f.collapseAfterError).map((f) => f.name).sort()).toEqual(['mic-blocked-dark-mini', 'mic-blocked-light-mini'])
    expect(fx('error').status.entry.code).toBe('not-understood')
  })

  it('needsLabelLinesCheck: at most two lines of the computed line-height', () => {
    expect(needsLabelLinesCheck({ name: 'n', height: 34, lineHeight: 17 })).toEqual([])
    expect(needsLabelLinesCheck({ name: 'n', height: 17, lineHeight: 17 })).toEqual([])
    expect(needsLabelLinesCheck({ name: 'n', height: 51, lineHeight: 17 })).toHaveLength(1)
    expect(needsLabelLinesCheck({ name: 'n', height: 30, lineHeight: NaN })).toHaveLength(1)
  })

  it('strictPageCheck: panel needs exactly one mic card, mini needs no panel', () => {
    const panel = STATE_FIXTURES.find((f) => f.name === 'mic-blocked-light-panel')
    const mini = STATE_FIXTURES.find((f) => f.name === 'mic-blocked-light-mini')
    expect(strictPageCheck({ fixture: panel, panelMicBlocked: 1, panelPresent: true })).toEqual([])
    expect(strictPageCheck({ fixture: panel, panelMicBlocked: 2, panelPresent: true })).toHaveLength(1)
    expect(strictPageCheck({ fixture: panel, panelMicBlocked: 0, panelPresent: true })).toHaveLength(1)
    expect(strictPageCheck({ fixture: mini, panelMicBlocked: 0, panelPresent: false })).toEqual([])
    expect(strictPageCheck({ fixture: mini, panelMicBlocked: 1, panelPresent: true })).toHaveLength(1)
    expect(strictPageCheck({ fixture: fx('listening'), panelMicBlocked: 0, panelPresent: true })).toEqual([])
  })

  it('long-title needs mini fixture (40 chars)', () => {
    const f = STATE_FIXTURES.find((x) => x.name === 'needs-long-title-light-mini')
    expect(LONG_NEEDS_TITLE).toHaveLength(40)
    expect(f).toMatchObject({ state: 'needs', mode: 'mini', expectedPhase: 'needs' })
    expect(f.status.needs[0].title).toBe(LONG_NEEDS_TITLE)
  })

  it('paints the page with the board --desk colour (proto.tokens.css)', () => {
    expect(DESK).toEqual({ light: '#E3DDD3', dark: '#141210' })
    expect(deskCss('light')).toBe('html,body{background:#E3DDD3 !important}')
    expect(deskCss('dark')).toContain('#141210')
  })

  it('parseArgs defaults --out to os.tmpdir()/ambient-shots-gate; explicit --out wins', () => {
    expect(parseArgs([]).out).toBe(path.join(os.tmpdir(), 'ambient-shots-gate'))
    expect(parseArgs(['--out', '/x/y']).out).toBe(path.resolve('/x/y'))
  })
})
