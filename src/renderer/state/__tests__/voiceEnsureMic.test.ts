import { describe, it, expect, beforeEach, vi } from 'vitest'

const createRecognition = vi.fn(() => ({
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  destroy: vi.fn(),
  setVadThresholds: vi.fn(),
  getAnalyser: vi.fn(() => null),
}))
vi.mock('../../lib/speechRecognition', () => ({
  createRecognition,
  isRecognitionSupported: vi.fn(() => true),
  preloadModel: vi.fn((onStatus?: (s: string, m: string) => void) => onStatus?.('ready', '')),
  resetModel: vi.fn(),
}))
vi.mock('../../lib/vadDucking', () => ({ attachVadDucking: vi.fn(() => () => {}) }))
vi.mock('../../lib/speechSynthesis', () => ({
  stopSpeaking: vi.fn(),
  isSpeaking: vi.fn(() => false),
  getSpeakStartedAt: vi.fn(() => null),
}))

function install(ensureMic: any) {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 0))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('window', {
    api: {
      pty: { write: vi.fn() },
      voice: { getDevicePref: vi.fn().mockResolvedValue(null), ensureMic },
      logs: { write: vi.fn() },
    },
  })
}

async function load() {
  const { useVoice, MIC_BLOCKED_MSG } = await import('../voice')
  const { useToast } = await import('../toast')
  useVoice.setState({ autoSubmit: false, modelStatus: 'ready' } as any)
  return { useVoice, useToast, MIC_BLOCKED_MSG }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('voice.ts startRecording — voice:ensure-mic gate', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    createRecognition.mockClear()
  })

  it('starts recording when main reports granted', async () => {
    const ensureMic = vi.fn().mockResolvedValue({ status: 'granted' })
    install(ensureMic)
    const { useVoice } = await load()
    useVoice.getState().startRecording('t1')
    await vi.waitFor(() => expect(createRecognition).toHaveBeenCalled())
    expect(ensureMic).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['denied', () => Promise.resolve({ status: 'denied' })],
    ['rejected', () => Promise.reject(new Error('boom'))],
  ])('%s: toasts the System Settings path and does not start', async (_n, impl) => {
    install(vi.fn(impl))
    const { useVoice, useToast, MIC_BLOCKED_MSG } = await load()
    expect(MIC_BLOCKED_MSG).toBe('Microphone blocked: System Settings > Privacy & Security > Microphone')
    useVoice.getState().startRecording('t1')
    await vi.waitFor(() => expect(JSON.stringify(useToast.getState())).toContain(MIC_BLOCKED_MSG))
    await flush()
    expect(createRecognition).not.toHaveBeenCalled()
    expect(useVoice.getState().isRecording).toBe(false)
  })
})
