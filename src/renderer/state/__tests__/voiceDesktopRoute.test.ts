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

describe('voice.ts onFinal — desktop route', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    capturedOpts = null
  })

  it('a wake-word match runs the desktop task and leaves the PTY unwritten', async () => {
    const { ptyWrite, runTask, getSettings } = install()
    const { useVoice, useToast } = await load()
    useVoice.getState().startRecording('t1')
    const o = await capture()
    o.onFinal('Computer, open gedit')
    await vi.waitFor(() => expect(runTask).toHaveBeenCalledWith({ text: 'open gedit', mode: 'fast' }))
    await flush()
    expect(getSettings).toHaveBeenCalledTimes(1)
    expect(ptyWrite).not.toHaveBeenCalled()
    expect(toastMessages(useToast)).toContain('Opened gedit')
  })

  it('disabled desktop control falls through to the PTY unchanged', async () => {
    const { ptyWrite, runTask } = install({ enabled: false })
    const { useVoice } = await load()
    useVoice.getState().startRecording('t1')
    const o = await capture()
    o.onFinal('computer, open gedit')
    await vi.waitFor(() => expect(ptyWrite).toHaveBeenCalledWith({ tabId: 't1', data: 'computer, open gedit' }))
    expect(runTask).not.toHaveBeenCalled()
  })

  it('a plain final from a focused press never asks for settings', async () => {
    const { ptyWrite, getSettings } = install()
    const { useVoice } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'global', mode: 'toggle', tabId: 't1' })
    const o = await capture()
    o.onFinal('hello there')
    expect(ptyWrite).toHaveBeenCalledWith({ tabId: 't1', data: 'hello there' })
    expect(getSettings).not.toHaveBeenCalled()
  })

  it('an unfocused global press routes the whole sentence to the desktop', async () => {
    const { ptyWrite, runTask } = install({ focused: false })
    const { useVoice } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'global', mode: 'toggle', tabId: 't1' })
    const o = await capture()
    o.onFinal('open the text editor and write hello')
    await vi.waitFor(() =>
      expect(runTask).toHaveBeenCalledWith({ text: 'open the text editor and write hello', mode: 'fast' }),
    )
    expect(ptyWrite).not.toHaveBeenCalled()
  })

  it('a global press with no tab records sink-less and routes to the desktop', async () => {
    const { runTask } = install({ focused: false })
    const { useVoice } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'global', mode: 'toggle', tabId: null })
    const o = await capture()
    o.onFinal('open gedit')
    await vi.waitFor(() => expect(runTask).toHaveBeenCalledWith({ text: 'open gedit', mode: 'fast' }))
  })

  it('a global press with no tab and desktop disabled toasts Open a session first', async () => {
    const { ptyWrite } = install({ focused: false, enabled: false })
    const { useVoice, useToast } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'global', mode: 'toggle', tabId: null })
    const o = await capture()
    o.onFinal('open gedit')
    await vi.waitFor(() => expect(toastMessages(useToast)).toContain('Open a session first'))
    expect(ptyWrite).not.toHaveBeenCalled()
  })

  it('busy shows the already-running toast', async () => {
    const runTask = vi.fn().mockResolvedValue({ ok: false, reason: 'busy' })
    const { ptyWrite } = install({ runTask })
    const { useVoice, useToast } = await load()
    useVoice.getState().startRecording('t1')
    const o = await capture()
    o.onFinal('computer, open gedit')
    await vi.waitFor(() => expect(toastMessages(useToast)).toContain('A desktop task is already running'))
    expect(ptyWrite).not.toHaveBeenCalled()
  })

  it('a getSettings rejection toasts the error and writes nothing', async () => {
    const getSettings = vi.fn().mockRejectedValue(new Error('ipc down'))
    const { ptyWrite } = install({ getSettings })
    const { useVoice, useToast } = await load()
    useVoice.getState().startRecording('t1')
    const o = await capture()
    o.onFinal('computer, open gedit')
    await vi.waitFor(() => expect(toastMessages(useToast)).toContain('ipc down'))
    expect(ptyWrite).not.toHaveBeenCalled()
  })

  it('a runTask rejection toasts the error and writes nothing', async () => {
    const runTask = vi.fn().mockRejectedValue(new Error('boom'))
    const { ptyWrite } = install({ runTask })
    const { useVoice, useToast } = await load()
    useVoice.getState().startRecording('t1')
    const o = await capture()
    o.onFinal('computer, open gedit')
    await vi.waitFor(() => expect(toastMessages(useToast)).toContain('boom'))
    expect(ptyWrite).not.toHaveBeenCalled()
  })
})
