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
const setPending = vi.fn()
vi.mock('../../lib/promptSessionDeepLink', () => ({ setPendingPromptSessionId: (id: string) => setPending(id) }))

function install(opts: { enabled?: boolean; turn?: any } = {}) {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 0))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('document', { hasFocus: () => true })
  const ptyWrite = vi.fn()
  const turn = opts.turn ?? vi.fn().mockResolvedValue({ ok: true })
  let stateCb: any = null
  let focusCb: any = null
  const ambient = {
    status: vi.fn().mockResolvedValue({ enabled: opts.enabled ?? false, state: 'off' }),
    onState: vi.fn((cb: any) => { stateCb = cb; return () => {} }),
    onFocusEpic: vi.fn((cb: any) => { focusCb = cb; return () => {} }),
    turn,
    reportFocus: vi.fn().mockResolvedValue({ ok: true }),
    setEnabled: vi.fn(),
  }
  const api = {
    pty: { write: ptyWrite },
    voice: { getDevicePref: vi.fn().mockResolvedValue(null) },
    desktop: { getSettings: vi.fn().mockResolvedValue({ ok: true, settings: { enabled: false } }), runTask: vi.fn() },
    logs: { write: vi.fn() },
    ambient,
  }
  vi.stubGlobal('window', { api, dispatchEvent: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() })
  return { ptyWrite, turn, push: (s: any) => stateCb(s), focus: (e: any) => focusCb(e) }
}

const tab = { id: 't1', sessionId: 's1', label: 't1', cwd: '/proj', pid: null, status: 'running', exitCode: null, startupCommand: null, presetId: null, generation: 0 }
const flush = () => new Promise((r) => setTimeout(r, 0))

async function start() {
  const { useSessions } = await import('../sessions')
  const { useVoice } = await import('../voice')
  const { useToast } = await import('../toast')
  useSessions.setState({ tabs: [tab as any], activeId: 't1' } as any)
  useVoice.setState({ autoSubmit: true, submitDelayMs: 10, modelStatus: 'ready' } as any)
  await flush()
  await useVoice.getState().startRecording('t1' as any)
  await vi.waitFor(() => expect(capturedOpts).not.toBeNull())
  return { useVoice, useToast, opts: capturedOpts }
}

describe('voice.ts onFinal — ambient route', () => {
  beforeEach(() => { vi.resetModules(); capturedOpts = null; setPending.mockReset() })

  it('ambient on → turn, no terminal write, no auto-send', async () => {
    const h = install({ enabled: true })
    const { useVoice, opts } = await start()
    opts.onFinal('open the plan')
    await flush()
    expect(h.turn).toHaveBeenCalledWith({ source: 'voice', text: 'open the plan' })
    expect(h.ptyWrite).not.toHaveBeenCalled()
    expect(useVoice.getState().submitCountdownStartAt ?? null).toBeNull()
  })

  it('onState push flips routing', async () => {
    const h = install({ enabled: false })
    const { opts } = await start()
    h.push({ enabled: true, state: 'listening' })
    opts.onFinal('hello there')
    await flush()
    expect(h.turn).toHaveBeenCalledTimes(1)
    h.push({ enabled: false, state: 'off' })
    opts.onFinal('back to terminal')
    await flush()
    expect(h.turn).toHaveBeenCalledTimes(1)
    expect(h.ptyWrite).toHaveBeenCalled()
  })

  it('drops a repeat within 3 s', async () => {
    const h = install({ enabled: true })
    const { opts } = await start()
    opts.onFinal('Check the queue.')
    opts.onFinal('check the queue')
    await flush()
    expect(h.turn).toHaveBeenCalledTimes(1)
  })

  it('{ok:false} → toast, no terminal write', async () => {
    const h = install({ enabled: true, turn: vi.fn().mockResolvedValue({ ok: false, error: 'busy' }) })
    const { useToast, opts } = await start()
    opts.onFinal('do a thing')
    await flush(); await flush()
    expect(JSON.stringify(useToast.getState())).toContain('busy')
    expect(h.ptyWrite).not.toHaveBeenCalled()
  })

  it('ambient off → unchanged terminal route', async () => {
    const h = install({ enabled: false })
    const { opts } = await start()
    opts.onFinal('plain words')
    await flush()
    expect(h.turn).not.toHaveBeenCalled()
    expect(h.ptyWrite).toHaveBeenCalledWith(expect.objectContaining({ tabId: 't1', data: 'plain words' }))
  })

  it('focus push selects the Epic via setPendingPromptSessionId', async () => {
    const h = install()
    await start()
    h.focus({ epicId: 'ep-42' })
    expect(setPending).toHaveBeenCalledWith('ep-42')
  })
})
