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

  describe('release during the check cancels the pending start', () => {
    function deferred() {
      let resolve!: (v: { status: string }) => void
      const promise = new Promise<{ status: string }>((r) => { resolve = r })
      return { promise, resolve }
    }

    it('press, release, then resolve granted -> no recording', async () => {
      const d = deferred()
      install(vi.fn(() => d.promise))
      const { useVoice } = await load()
      useVoice.getState().startRecording('t1')
      await flush()
      useVoice.getState().stopRecording()
      d.resolve({ status: 'granted' })
      await flush(); await flush()
      expect(createRecognition).not.toHaveBeenCalled()
      expect(useVoice.getState().isRecording).toBe(false)
    })

    it('press, resolve while still held -> recording starts', async () => {
      const d = deferred()
      install(vi.fn(() => d.promise))
      const { useVoice } = await load()
      useVoice.getState().startRecording('t1')
      await flush()
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
    })

    it('press, release, press again, then resolve -> exactly one recording', async () => {
      const d = deferred()
      const ensureMic = vi.fn(() => d.promise)
      install(ensureMic)
      const { useVoice } = await load()
      useVoice.getState().startRecording('t1')
      await flush()
      useVoice.getState().stopRecording()
      useVoice.getState().startRecording('t1')
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
      await flush(); await flush()
      expect(createRecognition).toHaveBeenCalledTimes(1)
      expect(ensureMic).toHaveBeenCalledTimes(1)
    })
  })

  describe('a second start during the check', () => {
    function deferred() {
      let resolve!: (v: { status: string }) => void
      const promise = new Promise<{ status: string }>((r) => { resolve = r })
      return { promise, resolve }
    }

    it('button A (sink) then hotkey B then resolve -> only B records, A pill idle, A sink unused', async () => {
      const d = deferred()
      const ensureMic = vi.fn(() => d.promise)
      install(ensureMic)
      const { useVoice } = await load()
      const { log } = await import('../../lib/logger')
      const infoSpy = vi.spyOn(log, 'info')
      const sinkA = vi.fn()
      useVoice.getState().startRecording('tA', { sink: sinkA })
      useVoice.setState({ statusPill: 'listening' } as any)
      await flush()
      useVoice.getState().startRecording('tB')
      expect(useVoice.getState().statusPill).toBe('idle')
      expect(infoSpy).toHaveBeenCalledWith('voice', 'mic.check.pending-replaced', { fromTabId: 'tA', toTabId: 'tB' })
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
      await flush(); await flush()
      expect(createRecognition).toHaveBeenCalledTimes(1)
      expect(ensureMic).toHaveBeenCalledTimes(1)
      expect(sinkA).not.toHaveBeenCalled()
    })

    it('start A then start A -> one recording', async () => {
      const d = deferred()
      const ensureMic = vi.fn(() => d.promise)
      install(ensureMic)
      const { useVoice } = await load()
      useVoice.getState().startRecording('tA')
      await flush()
      useVoice.getState().startRecording('tA')
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
      await flush(); await flush()
      expect(createRecognition).toHaveBeenCalledTimes(1)
      expect(ensureMic).toHaveBeenCalledTimes(1)
    })
  })

  describe('hotkey down/up handlers during the check', () => {
    function deferred() {
      let resolve!: (v: { status: string }) => void
      const promise = new Promise<{ status: string }>((r) => { resolve = r })
      return { promise, resolve }
    }
    const press = (u: any, phase: 'down' | 'up', mode: 'hold' | 'toggle' = 'hold', tabId = 't1') =>
      u.getState().armHotkey({ phase, source: 'app', mode, tabId })

    it('hold: down, up, resolve granted -> no recording, pill idle', async () => {
      const d = deferred()
      install(vi.fn(() => d.promise))
      const { useVoice } = await load()
      press(useVoice, 'down')
      await flush()
      press(useVoice, 'up')
      d.resolve({ status: 'granted' })
      await flush(); await flush()
      expect(createRecognition).not.toHaveBeenCalled()
      expect(useVoice.getState().isRecording).toBe(false)
      expect(useVoice.getState().statusPill).toBe('idle')
    })

    it('hold: down, resolve while held -> recording starts', async () => {
      const d = deferred()
      install(vi.fn(() => d.promise))
      const { useVoice } = await load()
      press(useVoice, 'down')
      await flush()
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
    })

    it('hold: down, up, down, resolve -> exactly one recording', async () => {
      const d = deferred()
      const ensureMic = vi.fn(() => d.promise)
      install(ensureMic)
      const { useVoice } = await load()
      press(useVoice, 'down')
      await flush()
      press(useVoice, 'up')
      press(useVoice, 'down')
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
      await flush(); await flush()
      expect(createRecognition).toHaveBeenCalledTimes(1)
      expect(ensureMic).toHaveBeenCalledTimes(1)
    })

    it('hold: key-up for another tab does not cancel the pending start', async () => {
      const d = deferred()
      install(vi.fn(() => d.promise))
      const { useVoice } = await load()
      press(useVoice, 'down', 'hold', 't1')
      await flush()
      press(useVoice, 'up', 'hold', 't2')
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
    })

    it('toggle: down then resolve -> recording starts (unchanged)', async () => {
      const d = deferred()
      install(vi.fn(() => d.promise))
      const { useVoice } = await load()
      press(useVoice, 'down', 'toggle')
      await flush()
      press(useVoice, 'up', 'toggle')
      d.resolve({ status: 'granted' })
      await vi.waitFor(() => expect(createRecognition).toHaveBeenCalledTimes(1))
    })
  })
})
