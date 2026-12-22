// @vitest-environment jsdom
/**
 * Feedback fb_mxy0hwtd: a mic stop must honor onMicStop instead of silently
 * cancelling the armed auto-send, and every unexpected cancel shows a reason.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

let capturedOpts: any = null
let stopImpl: () => Promise<void> = () => Promise.resolve()
let analyserRms = 0

vi.mock('../../lib/speechRecognition', () => ({
  createRecognition: vi.fn((opts: any) => {
    capturedOpts = opts
    return {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(() => stopImpl()),
      destroy: vi.fn(),
      setVadThresholds: vi.fn(),
      getAnalyser: vi.fn(() => (analyserRms > 0
        ? { fftSize: 4, getByteTimeDomainData: (b: Uint8Array) => b.fill(128 + Math.round(analyserRms * 128)) }
        : null)),
    }
  }),
  isRecognitionSupported: vi.fn(() => true),
  preloadModel: vi.fn(),
  resetModel: vi.fn(),
}))
vi.mock('../../lib/vadDucking', () => ({ attachVadDucking: vi.fn(() => () => {}) }))
vi.mock('../../lib/speechSynthesis', () => ({
  stopSpeaking: vi.fn(),
  isSpeaking: vi.fn(() => false),
  getSpeakStartedAt: vi.fn(() => null),
}))
const toastInfo = vi.fn()
vi.mock('../toast', () => ({
  toast: { error: vi.fn(), info: (m: string) => toastInfo(m), warn: vi.fn(), success: vi.fn() },
  useToast: Object.assign(() => ({ show: vi.fn() }), { getState: () => ({ show: vi.fn() }) }),
}))
vi.mock('../../lib/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

let write: ReturnType<typeof vi.fn>

function tab(status: string) {
  return { id: 't1', sessionId: 's1', label: 't1', cwd: '/proj', pid: null, status, exitCode: null, startupCommand: null, presetId: null, generation: 0 }
}

async function setup(onMicStop: 'send' | 'keep' | 'cancel', tabStatus = 'running') {
  const { useSessions } = await import('../sessions')
  const { useVoice } = await import('../voice')
  const sr = await import('../../lib/speechRecognition')
  useSessions.setState({ tabs: [tab(tabStatus) as any], activeTabId: 't1' } as any)
  useVoice.setState({
    autoSubmit: true, submitDelayMs: 200, onMicStop, modelStatus: 'ready', permissionState: 'granted',
    isRecording: false, wizardArmed: false, hotkeyState: 'idle',
  } as any)
  useVoice.getState().startRecording('t1')
  await vi.waitFor(() => expect(sr.createRecognition).toHaveBeenCalled())
  return { useVoice }
}

const crs = () => write.mock.calls.filter((c) => c[0].data === '\r').length
const flush = () => new Promise((r) => setTimeout(r, 0))

describe('stopRecording honors onMicStop', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    toastInfo.mockReset()
    capturedOpts = null
    stopImpl = () => Promise.resolve()
    analyserRms = 0
    write = vi.fn()
    ;(window as any).api = { pty: { write }, voice: { getDevicePref: vi.fn().mockResolvedValue(null) }, logs: { write: vi.fn() } }
  })

  it("'send': stop after speaking writes exactly one \\r after the drain", async () => {
    const { useVoice } = await setup('send')
    capturedOpts.onFinal('hello world')
    expect(useVoice.getState().submitCountdownStartAt).not.toBeNull()
    useVoice.getState().stopRecording()
    expect(crs()).toBe(0)
    await flush()
    expect(crs()).toBe(1)
    expect(useVoice.getState().submitCountdownStartAt).toBeNull()
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(1)
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it("'send': dormant tab sends pendingVoiceText through chat", async () => {
    const { useVoice } = await setup('send', 'dormant')
    const { useChat } = await import('../chat')
    const send = vi.fn()
    useChat.setState({ send } as any)
    capturedOpts.onFinal('chat words')
    useVoice.getState().stopRecording()
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].prompt).toBe('chat words')
  })

  it("'send': a final drained by stop() reaches the pty before the one \\r", async () => {
    const { useVoice } = await setup('send')
    capturedOpts.onFinal('first')
    stopImpl = () => { capturedOpts.onFinal('drained tail'); return Promise.resolve() }
    useVoice.getState().stopRecording()
    await flush()
    const data = write.mock.calls.map((c) => c[0].data)
    expect(data).toEqual(['first', 'drained tail', '\r'])
    expect(useVoice.getState().submitCountdownStartAt).toBeNull()
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(1)
  })

  it("'keep': countdown survives stop, fires once, no idle auto-stop re-arm", async () => {
    const { useVoice } = await setup('keep')
    capturedOpts.onFinal('keep me')
    useVoice.getState().stopRecording()
    await flush()
    expect(useVoice.getState().submitCountdownStartAt).not.toBeNull()
    expect(crs()).toBe(0)
    const spy = vi.spyOn(globalThis, 'setTimeout')
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(1)
    expect(spy.mock.calls.some((c) => c[1] === 40_000)).toBe(false)
    spy.mockRestore()
  })

  it("'keep': a new startRecording during the countdown cancels it with a reason", async () => {
    const { useVoice } = await setup('keep')
    capturedOpts.onFinal('keep me')
    useVoice.getState().stopRecording()
    await flush()
    useVoice.getState().startRecording('t1')
    expect(useVoice.getState().submitCountdownStartAt).toBeNull()
    expect(toastInfo).toHaveBeenCalledWith(expect.stringMatching(/mic restarted/i))
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(0)
  })

  it("'keep': a final drained by stop() with no countdown armed arms one that fires once", async () => {
    const { useVoice } = await setup('keep')
    stopImpl = () => { capturedOpts.onFinal('drained only'); return Promise.resolve() }
    useVoice.getState().stopRecording()
    await flush()
    expect(useVoice.getState().submitCountdownStartAt).not.toBeNull()
    expect(crs()).toBe(0)
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(1)
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(1)
  })

  it("'cancel': a final drained by stop() with no countdown shows the reason, sends nothing", async () => {
    const { useVoice } = await setup('cancel')
    stopImpl = () => { capturedOpts.onFinal('drained only'); return Promise.resolve() }
    useVoice.getState().stopRecording()
    await flush()
    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo).toHaveBeenCalledWith(expect.stringMatching(/mic stopped/i))
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(0)
    expect(useVoice.getState().submitCountdownStartAt).toBeNull()
  })

  it("'cancel': stop cancels the countdown with a visible reason", async () => {
    const { useVoice } = await setup('cancel')
    capturedOpts.onFinal('drop me')
    useVoice.getState().stopRecording()
    await flush()
    expect(toastInfo).toHaveBeenCalledWith(expect.stringMatching(/mic stopped/i))
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(0)
  })
})

describe('cancel reasons', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    toastInfo.mockReset()
    stopImpl = () => Promise.resolve()
    analyserRms = 0
    write = vi.fn()
    ;(window as any).api = { pty: { write }, voice: { getDevicePref: vi.fn().mockResolvedValue(null) }, logs: { write: vi.fn() } }
  })

  it('VAD preempt sets lastSubmitCancelReason', async () => {
    const { useVoice } = await setup('send')
    capturedOpts.onFinal('words')
    capturedOpts.onFrame({ isSpeech: 0.9 })
    await vi.waitFor(() => expect(useVoice.getState().submitCountdownStartAt).toBeNull())
    expect(useVoice.getState().lastSubmitCancelReason?.text).toMatch(/speaking/i)
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('RMS preempt sets lastSubmitCancelReason', async () => {
    const { useVoice } = await setup('send')
    analyserRms = 0.5
    capturedOpts.onFinal('words')
    await vi.waitFor(() => expect(useVoice.getState().submitCountdownStartAt).toBeNull())
    expect(useVoice.getState().lastSubmitCancelReason?.text).toMatch(/speaking/i)
  })

  it('onSpeechStart cancel sets lastSubmitCancelReason; voice command cancel shows none', async () => {
    const { useVoice } = await setup('send')
    capturedOpts.onFinal('words')
    capturedOpts.onSpeechStart()
    expect(useVoice.getState().lastSubmitCancelReason).not.toBeNull()
    useVoice.setState({ lastSubmitCancelReason: null } as any)
    capturedOpts.onFinal('words')
    capturedOpts.onFinal('send')
    expect(useVoice.getState().lastSubmitCancelReason).toBeNull()
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('SubmitCountdown click (cancelSubmit with reason) toasts it', async () => {
    const { useVoice } = await setup('send')
    capturedOpts.onFinal('words')
    useVoice.getState().cancelSubmit('Voice send cancelled')
    expect(toastInfo).toHaveBeenCalledWith('Voice send cancelled')
    await new Promise((r) => setTimeout(r, 300))
    expect(crs()).toBe(0)
  })

  it('onError cancel toasts a reason', async () => {
    const { useVoice } = await setup('send')
    capturedOpts.onFinal('words')
    capturedOpts.onError('boom')
    expect(useVoice.getState().submitCountdownStartAt).toBeNull()
    expect(toastInfo).toHaveBeenCalledTimes(1)
  })
})
