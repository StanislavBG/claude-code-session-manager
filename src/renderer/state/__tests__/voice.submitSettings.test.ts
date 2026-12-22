// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useVoice } from '../voice'
import { log } from '../../lib/logger'

const reset = () => useVoice.setState({ autoSubmit: true, submitDelayMs: 8000, onMicStop: 'send' })
const setApi = (voice: unknown) => { (window as unknown as { api: unknown }).api = { voice } }

describe('voice submit settings seeding', () => {
  beforeEach(() => { reset(); vi.restoreAllMocks() })

  it('seeds from getSubmit, 30000 round-trips', async () => {
    setApi({ getSubmit: vi.fn().mockResolvedValue({ autoSubmit: false, delayMs: 30000, onMicStop: 'keep' }) })
    await useVoice.getState().loadSubmitSettings()
    const s = useVoice.getState()
    expect([s.autoSubmit, s.submitDelayMs, s.onMicStop]).toEqual([false, 30000, 'keep'])
  })

  it('setSubmitDelayMs clamps to 1000-30000; setOnMicStop sets', () => {
    useVoice.getState().setSubmitDelayMs(5)
    expect(useVoice.getState().submitDelayMs).toBe(1000)
    useVoice.getState().setSubmitDelayMs(99999)
    expect(useVoice.getState().submitDelayMs).toBe(30000)
    useVoice.getState().setOnMicStop('cancel')
    expect(useVoice.getState().onMicStop).toBe('cancel')
  })

  const failures: Array<[string, unknown]> = [
    ['absent', {}],
    ['rejects', { getSubmit: vi.fn().mockRejectedValue(new Error('x')) }],
    ['invalid shape', { getSubmit: vi.fn().mockResolvedValue({ autoSubmit: 'yes', delayMs: 5, onMicStop: 'x' }) }],
  ]
  for (const [name, api] of failures) {
    it(`keeps defaults and warns once when getSubmit ${name}`, async () => {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
      setApi(api)
      await useVoice.getState().loadSubmitSettings()
      const s = useVoice.getState()
      expect([s.autoSubmit, s.submitDelayMs, s.onMicStop]).toEqual([true, 8000, 'send'])
      expect(warn).toHaveBeenCalledTimes(1)
    })
  }
})
