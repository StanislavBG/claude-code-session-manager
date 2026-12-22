import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useVoice } from '../voice'
import { log } from '../../lib/logger'
import { MVP_LOAD_FAILED_REASON } from '../../lib/turnDetectorReason'

let warn: ReturnType<typeof vi.spyOn>
let info: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.restoreAllMocks()
  warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
  info = vi.spyOn(log, 'info').mockImplementation(() => {})
  useVoice.setState({ turnDetectorState: 'disabled' })
})
const set = (s: 'load_failed', r?: string) => useVoice.getState().setTurnDetectorRuntimeState(s, r)

describe('setTurnDetectorRuntimeState logging', () => {
  it('stub reason → one info fallback_to_vad, no WARN', () => {
    set('load_failed', MVP_LOAD_FAILED_REASON)
    expect(warn).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0][1]).toBe('voice-turn.fallback_to_vad')
    expect(JSON.stringify(info.mock.calls[0])).toContain(MVP_LOAD_FAILED_REASON)
  })
  it('other reason → WARN load_failed with reason', () => {
    set('load_failed', 'boom')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toBe('voice-turn.load_failed')
    expect(JSON.stringify(warn.mock.calls[0])).toContain('boom')
  })
  it('no reason → WARN with unknown', () => {
    set('load_failed')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][2]).toEqual({ reason: 'unknown' })
  })
  it('repeated identical load_failed logs nothing further', () => {
    set('load_failed', 'boom')
    set('load_failed', 'boom')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info).not.toHaveBeenCalled()
  })
})
