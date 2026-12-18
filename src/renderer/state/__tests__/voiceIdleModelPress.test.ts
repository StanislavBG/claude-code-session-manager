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
  useVoice.setState({ autoSubmit: false, modelStatus: 'idle' } as any)
  return { useVoice, useToast }
}


describe('lazy model: a press with an idle model loads it and records', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    capturedOpts = null
  })

  it('hotkey down with modelStatus idle starts the load and then recording (no miss-model-loading)', async () => {
    install()
    const { useVoice } = await load()
    const sr = await import('../../lib/speechRecognition')
    expect(useVoice.getState().modelStatus).toBe('idle')
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'hold', tabId: 't1' } as any)
    expect(sr.preloadModel).toHaveBeenCalled()
    await vi.waitFor(() => expect(sr.createRecognition).toHaveBeenCalled())
    expect(useVoice.getState().modelStatus).toBe('ready')
  })

  it('a global toggle press with an idle model also loads and records', async () => {
    install({ focused: false })
    const { useVoice } = await load()
    const sr = await import('../../lib/speechRecognition')
    useVoice.getState().armHotkey({ phase: 'down', source: 'global', mode: 'toggle', tabId: 't1' } as any)
    expect(sr.preloadModel).toHaveBeenCalled()
    await vi.waitFor(() => expect(sr.createRecognition).toHaveBeenCalled())
  })
})
