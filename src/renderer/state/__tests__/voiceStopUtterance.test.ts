import { describe, it, expect, beforeEach, vi } from 'vitest'

let capturedOpts: any = null

vi.mock('../../lib/speechRecognition', () => ({
  createRecognition: vi.fn((opts: any) => {
    capturedOpts = opts
    return {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      setVadThresholds: vi.fn(),
      getAnalyser: vi.fn(() => null),
    }
  }),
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

function install(opts: { enabled?: boolean; runTask?: any; getSettings?: any; focused?: boolean } = {}) {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 0))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const doc = { hasFocus: () => true }
  vi.stubGlobal('document', doc)
  vi.spyOn(doc, 'hasFocus').mockReturnValue(opts.focused ?? true)
  const ptyWrite = vi.fn()
  const runTask = opts.runTask ?? vi.fn().mockResolvedValue({ ok: true, outcome: 'Opened gedit' })
  const getSettings =
    opts.getSettings ??
    vi.fn().mockResolvedValue({
      ok: true,
      settings: { enabled: opts.enabled ?? true, provider: 'x', defaultMode: 'fast', hostedConsent: false },
    })
  const api = {
    pty: { write: ptyWrite },
    voice: { getDevicePref: vi.fn().mockResolvedValue(null) },
    desktop: { getSettings, runTask },
    logs: { write: vi.fn() },
  }
  vi.stubGlobal('window', { api })
  return { ptyWrite, runTask, getSettings }
}

function runningTab(id = 't1') {
  return {
    id, sessionId: 's1', label: id, cwd: '/proj', pid: null, status: 'running',
    exitCode: null, startupCommand: null, presetId: null, generation: 0,
  }
}

async function load() {
  const { useSessions } = await import('../sessions')
  const { useVoice } = await import('../voice')
  const { useToast } = await import('../toast')
  useSessions.setState({ tabs: [runningTab() as any] })
  useVoice.setState({ autoSubmit: false, modelStatus: 'ready' } as any)
  return { useVoice, useToast }
}

async function capture() {
  await vi.waitFor(() => expect(capturedOpts).not.toBeNull())
  const o = capturedOpts
  capturedOpts = null
  return o
}

const flush = () => new Promise((r) => setTimeout(r, 0))
const toastMessages = (useToast: any) =>
  JSON.stringify(useToast.getState())

describe('voice.ts onFinal — stop utterance', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    capturedOpts = null
  })

  it('sink mode drops a stop utterance', async () => {
    const { ptyWrite } = install()
    const { useVoice } = await load()
    const sink = vi.fn()
    useVoice.getState().startRecording('t1', { sink })
    const o = await capture()
    o.onFinal('Never mind.')
    expect(sink).not.toHaveBeenCalled()
    expect(ptyWrite).not.toHaveBeenCalled()
    expect(useVoice.getState().statusPill).toBe('idle')
    o.onFinal('stop the timer')
    expect(sink).toHaveBeenCalledWith('stop the timer')
  })

  it('a dormant tab drops a stop utterance', async () => {
    const { ptyWrite } = install()
    const { useVoice } = await load()
    const { useSessions } = await import('../sessions')
    const { useChat } = await import('../chat')
    useSessions.setState({ tabs: [{ ...runningTab(), status: 'dormant' } as any] })
    const setPending = vi.spyOn(useChat.getState(), 'setPendingVoiceText')
    useVoice.getState().startRecording('t1')
    const o = await capture()
    o.onFinal('stop')
    expect(setPending).not.toHaveBeenCalled()
    expect(ptyWrite).not.toHaveBeenCalled()
    expect(useVoice.getState().statusPill).toBe('idle')
  })
})
