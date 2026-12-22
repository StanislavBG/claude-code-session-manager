import { describe, it, expect, beforeEach, vi } from 'vitest'
import { applyTurnDetectorStatus } from '../turnDetectorHost'
import { useVoice } from '../../state/voice'
import { log } from '../logger'

beforeEach(() => {
  vi.restoreAllMocks()
  useVoice.setState({ turnDetectorState: 'disabled' })
})

describe('applyTurnDetectorStatus', () => {
  it('passes the worker reason into the log', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(log, 'info').mockImplementation(() => {})
    applyTurnDetectorStatus({ type: 'status', status: 'load_failed', error: 'X' })
    const all = [...warn.mock.calls, ...info.mock.calls]
    expect(JSON.stringify(all)).toContain('X')
    expect(useVoice.getState().turnDetectorState).toBe('load_failed')
  })
  it('ready maps to ok', () => {
    vi.spyOn(log, 'info').mockImplementation(() => {})
    applyTurnDetectorStatus({ type: 'status', status: 'ready' })
    expect(useVoice.getState().turnDetectorState).toBe('ok')
  })
  it('ignores non-status messages', () => {
    applyTurnDetectorStatus({ type: 'result' })
    applyTurnDetectorStatus(null)
    expect(useVoice.getState().turnDetectorState).toBe('disabled')
  })
})
