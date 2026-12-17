import { describe, it, expect } from 'vitest'
import { createPauseTracker, earlyDecision, isResumedSpeech, RESUME_MARGIN } from '../earlyTranscription'

const mk = () => createPauseTracker({ negativeThreshold: 0.35 })

describe('createPauseTracker', () => {
  it('10 quiet frames do not fire, 11 do', () => {
    const t = mk()
    const fires: boolean[] = []
    for (let i = 0; i < 11; i++) fires.push(t.push(0.1).fire)
    expect(fires.slice(0, 10).every((f) => !f)).toBe(true)
    expect(fires[10]).toBe(true)
  })

  it('reports where the pause started', () => {
    const t = mk()
    t.push(0.9)
    expect(t.push(0.1).pauseStartedAtSample).toBe(512)
  })

  it('a speech frame resets the quiet run', () => {
    const t = mk()
    for (let i = 0; i < 10; i++) t.push(0.1)
    expect(t.push(0.9)).toEqual({ pauseStartedAtSample: null, fire: false })
    for (let i = 0; i < 10; i++) expect(t.push(0.1).fire).toBe(false)
    expect(t.push(0.1).fire).toBe(true)
  })

  it('fires at most once per segment until reset', () => {
    const t = mk()
    for (let i = 0; i < 11; i++) t.push(0.1)
    t.push(0.9)
    for (let i = 0; i < 20; i++) expect(t.push(0.1).fire).toBe(false)
    t.reset()
    let fired = false
    for (let i = 0; i < 11; i++) fired = t.push(0.1).fire || fired
    expect(fired).toBe(true)
  })
})

describe('earlyDecision', () => {
  const base = { pauseStartedAtSample: 1024, segmentEndSample: 9000 }
  it('no early result → transcribe-full', () => {
    expect(earlyDecision({ ...base, earlyResult: null, resumedSpeech: false })).toBe('transcribe-full')
  })
  it('resumed speech → transcribe-full', () => {
    expect(earlyDecision({ ...base, earlyResult: 'hi', resumedSpeech: true })).toBe('transcribe-full')
  })
  it('early result and only quiet → use-early', () => {
    expect(earlyDecision({ ...base, earlyResult: 'hi', resumedSpeech: false })).toBe('use-early')
  })
  it('resume needs threshold + margin', () => {
    expect(RESUME_MARGIN).toBe(0.1)
    expect(isResumedSpeech(0.55, 0.5)).toBe(false)
    expect(isResumedSpeech(0.6, 0.5)).toBe(true)
  })
})
