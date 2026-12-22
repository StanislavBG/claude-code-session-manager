// @vitest-environment jsdom
/**
 * Cold-start matrix: every record entry point starts from modelStatus 'idle'
 * (lazy model, never loaded — bdf5a27b9). Each row asserts the press starts the
 * model load, recording begins once it resolves, and no gate logged a refusal
 * for 'idle'. Supersedes voiceIdleModelPress.test.ts (folded in here).
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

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
  // Async resolve: a real cold load takes time, so the 'loading' window is exercised.
  preloadModel: vi.fn((onStatus?: (s: string, m: string) => void) => {
    setTimeout(() => onStatus?.('ready', ''), 5)
  }),
  resetModel: vi.fn(),
}))
vi.mock('../../lib/vadDucking', () => ({ attachVadDucking: vi.fn(() => () => {}) }))
vi.mock('../../lib/speechSynthesis', () => ({
  stopSpeaking: vi.fn(),
  isSpeaking: vi.fn(() => false),
  getSpeakStartedAt: vi.fn(() => null),
}))
vi.mock('../toast', () => ({
  toast: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), success: vi.fn() },
  useToast: Object.assign(() => ({ show: vi.fn() }), { getState: () => ({ show: vi.fn() }) }),
}))
const logCalls: Array<{ level: string; scope: string; msg: string; meta?: unknown }> = []
vi.mock('../../lib/logger', () => {
  const mk = (level: string) => (scope: string, msg: string, meta?: unknown) => {
    logCalls.push({ level, scope, msg, meta })
  }
  return { log: { debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') } }
})

// Structural refusal detection: every refusal goes through recordRefusal.log
// (wrapped by logRecordRefusal), so the spy sees them regardless of log wording.
let refusalSpy: ReturnType<typeof vi.fn> | null = null

function refusals() {
  return refusalSpy ? refusalSpy.mock.calls : []
}

const runTask = vi.fn()

function installApi() {
  runTask.mockReset().mockResolvedValue({ ok: true, outcome: 'Opened gedit' })
  ;(window as any).api = {
    pty: { write: vi.fn() },
    voice: { getDevicePref: vi.fn().mockResolvedValue(null) },
    desktop: {
      getSettings: vi.fn().mockResolvedValue({
        ok: true,
        settings: { enabled: true, provider: 'x', defaultMode: 'fast', hostedConsent: false },
      }),
      runTask,
    },
    logs: { write: vi.fn() },
    files: { saveBinary: vi.fn() },
  }
}

function runningTab(id = 't1') {
  return {
    id, sessionId: 's1', label: id, cwd: '/proj', pid: null, status: 'running',
    exitCode: null, startupCommand: null, presetId: null, generation: 0,
  }
}

async function load() {
  const { useSessions } = await import('../sessions')
  const voiceMod = await import('../voice')
  const { useVoice } = voiceMod
  refusalSpy = vi.spyOn(voiceMod.recordRefusal, 'log') as any
  const sr = await import('../../lib/speechRecognition')
  useSessions.setState({ tabs: [runningTab() as any], activeTabId: 't1' } as any)
  useVoice.setState({
    autoSubmit: false,
    modelStatus: 'idle',
    permissionState: 'granted',
    isRecording: false,
    wizardArmed: false,
    hotkeyState: 'idle',
  } as any)
  expect(useVoice.getState().modelStatus).toBe('idle')
  return { useVoice, sr }
}

async function expectColdStartRecords(useVoice: any, sr: any) {
  expect(sr.preloadModel).toHaveBeenCalled()
  await vi.waitFor(() => expect(sr.createRecognition).toHaveBeenCalled())
  expect(useVoice.getState().modelStatus).toBe('ready')
  expect(useVoice.getState().isRecording).toBe(true)
  expect(refusals()).toEqual([])
}

let container: HTMLDivElement | null = null
let root: Root | null = null
function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

describe('voice cold-start matrix: every entry point records from an idle model', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    capturedOpts = null
    logCalls.length = 0
    installApi()
  })
  afterEach(() => {
    if (root) act(() => root!.unmount())
    container?.remove()
    root = null
    container = null
  })

  it('window hotkey — hold', async () => {
    const { useVoice, sr } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'hold', tabId: 't1' })
    await expectColdStartRecords(useVoice, sr)
    expect(sr.createRecognition).toHaveBeenCalledTimes(1)
  })

  it('window hotkey — toggle', async () => {
    const { useVoice, sr } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'toggle', tabId: 't1' })
    await expectColdStartRecords(useVoice, sr)
    expect(sr.createRecognition).toHaveBeenCalledTimes(1)
  })

  it('global toggle (--voice-toggle / Super+Shift+V)', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const { useVoice, sr } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'global', mode: 'toggle', tabId: 't1' })
    await expectColdStartRecords(useVoice, sr)
    expect(sr.createRecognition).toHaveBeenCalledTimes(1)
  })

  it('VoiceButton click', async () => {
    const { useVoice, sr } = await load()
    const { VoiceButton } = await import('../../components/VoiceButton')
    const el = mount(createElement(VoiceButton))
    const btn = el.querySelector('[data-testid="mic-button"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await expectColdStartRecords(useVoice, sr)
  })

  it("wake word 'computer, …' routes to the desktop after a cold start", async () => {
    const { useVoice, sr } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'toggle', tabId: 't1' })
    await expectColdStartRecords(useVoice, sr)
    capturedOpts.onFinal('computer, open gedit')
    await vi.waitFor(() => expect(runTask).toHaveBeenCalled())
    expect(refusals()).toEqual([])
  })

  it('Epic composer / Chat sink mode', async () => {
    const { useVoice, sr } = await load()
    const { EpicComposer } = await import('../../components/epics/EpicComposer')
    const epic = {
      id: 'epic-1', cwd: '/proj', goalText: 'g', claudeSessionId: 'sess-1', status: 'active',
      createdAt: new Date(0).toISOString(), completedAt: null, tag: 'feature',
    }
    const el = mount(createElement(EpicComposer as any, {
      epic, snapshots: { sessions: {}, chats: {}, jobs: [], prds: [] },
    }))
    const mic = el.querySelector('[data-testid="epic-composer-mic"]') as HTMLButtonElement
    expect(mic).not.toBeNull()
    await act(async () => {
      mic.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await expectColdStartRecords(useVoice, sr)
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    act(() => capturedOpts.onFinal('dictated text'))
    expect(textarea.value).toBe('dictated text')
    act(() => useVoice.getState().stopRecording())
  })

  it('refusal spy is live: a denied-permission press is caught structurally', async () => {
    const { useVoice } = await load()
    useVoice.setState({ permissionState: 'denied' } as any)
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'toggle', tabId: 't1' })
    expect(refusals()).toEqual([['permission-denied', 'hotkey', expect.anything()]])
  })

  it('armed-promote with no tab is refused through logRecordRefusal', async () => {
    const { useVoice } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'toggle', tabId: undefined as any })
    await vi.waitFor(() => expect(useVoice.getState().modelStatus).toBe('ready'))
    expect(useVoice.getState().isRecording).toBe(false)
    expect(refusals()).toEqual([['no-active-tab', 'hotkey', expect.anything()]])
  })

  it('startRecording while a prior handle drains is refused through logRecordRefusal', async () => {
    const { useVoice, sr } = await load()
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'toggle', tabId: 't1' })
    await expectColdStartRecords(useVoice, sr)
    act(() => useVoice.getState().stopRecording())
    useVoice.getState().startRecording('t1')
    expect(refusals()).toEqual([['draining', 'start-recording', expect.anything()]])
  })

  it('hold release while recording follows onMicStop=send: one \\r after drain', async () => {
    const { useVoice, sr } = await load()
    useVoice.setState({ autoSubmit: true, submitDelayMs: 60_000, onMicStop: 'send' } as any)
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'hold', tabId: 't1' })
    await expectColdStartRecords(useVoice, sr)
    expect(useVoice.getState().hotkeyState).toBe('recording')
    capturedOpts.onFinal('hello')
    useVoice.getState().armHotkey({ phase: 'up', source: 'window', mode: 'hold', tabId: 't1' })
    await vi.waitFor(() => expect(useVoice.getState().hotkeyState).toBe('idle'))
    const crs = (window as any).api.pty.write.mock.calls.filter((c: any) => c[0].data === '\r')
    expect(crs).toHaveLength(1)
    expect(useVoice.getState().submitCountdownStartAt).toBeNull()
  })

  it('hold release while armed (model loading) sends nothing and shows no reason', async () => {
    const { useVoice } = await load()
    const { toast } = await import('../toast')
    useVoice.setState({ autoSubmit: true, onMicStop: 'cancel' } as any)
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'hold', tabId: 't1' })
    expect(useVoice.getState().hotkeyState).toBe('armed')
    useVoice.getState().armHotkey({ phase: 'up', source: 'window', mode: 'hold', tabId: 't1' })
    await new Promise((r) => setTimeout(r, 20))
    expect(useVoice.getState().isRecording).toBe(false)
    expect((window as any).api.pty.write).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(useVoice.getState().lastSubmitCancelReason).toBeNull()
  })

  it('hold release during pendingMicStart sends nothing and shows no reason', async () => {
    let resolveMic: (v: unknown) => void = () => {}
    ;(window as any).api.voice.ensureMic = vi.fn(() => new Promise((r) => { resolveMic = r }))
    const { useVoice, sr } = await load()
    const { toast } = await import('../toast')
    useVoice.setState({ autoSubmit: true, onMicStop: 'cancel', modelStatus: 'ready' } as any)
    useVoice.getState().armHotkey({ phase: 'down', source: 'window', mode: 'hold', tabId: 't1' })
    useVoice.getState().armHotkey({ phase: 'up', source: 'window', mode: 'hold', tabId: 't1' })
    resolveMic({ status: 'granted' })
    await new Promise((r) => setTimeout(r, 20))
    expect(sr.createRecognition).not.toHaveBeenCalled()
    expect((window as any).api.pty.write).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(useVoice.getState().lastSubmitCancelReason).toBeNull()
  })
})
