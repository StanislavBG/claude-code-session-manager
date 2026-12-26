// @vitest-environment jsdom
import { refusalText } from '../../../lib/desktopRefusals'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { EpicComposer, canCompose } from '../EpicComposer'
import { useChat } from '../../../state/chat'
import { useVoice } from '../../../state/voice'
import { setPendingEpicDraft } from '../../../lib/epicDraftText'
import type { PromptSession } from '../../../state/promptSessions'
import type { EpicSnapshots } from '../../../lib/epicDerive'
import { flushAsync } from '../../../testUtils/domFlush'
import { SESSION_COLUMN_CLASS, SESSION_GUTTER_CLASS } from '../feedColumn'

const cancelSpy = vi.fn()
const saveBinarySpy = vi.fn(async () => ({ ok: true }))

;(globalThis as any).window.api = {
  chat: { cancel: cancelSpy },
  files: { saveBinary: saveBinarySpy },
}

vi.mock('../../../state/toast', () => ({
  toast: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

let capturedVoiceOpts: any = null
vi.mock('../../../lib/speechRecognition', () => ({
  createRecognition: vi.fn((opts: any) => {
    capturedVoiceOpts = opts
    return {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      setVadThresholds: vi.fn(),
      getAnalyser: vi.fn(() => null),
    }
  }),
  isRecognitionSupported: vi.fn(() => true),
  preloadModel: vi.fn(),
  resetModel: vi.fn(),
}))
vi.mock('../../../lib/vadDucking', () => ({ attachVadDucking: vi.fn(() => () => {}) }))
vi.mock('../../../lib/speechSynthesis', () => ({
  stopSpeaking: vi.fn(),
  isSpeaking: vi.fn(() => false),
  getSpeakStartedAt: vi.fn(() => null),
}))

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

function rerender(el: React.ReactElement) {
  act(() => root!.render(el))
}

function setNativeValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function epic(overrides: Partial<PromptSession> = {}): PromptSession {
  return {
    id: 'epic-1',
    cwd: '/home/bilko/Projects/alpha',
    goalText: 'Ship the thing',
    claudeSessionId: 'sess-1',
    status: 'active',
    createdAt: new Date(0).toISOString(),
    completedAt: null,
    tag: 'feature',
    ...overrides,
  }
}

function snapshots(overrides: Partial<EpicSnapshots> = {}): EpicSnapshots {
  return { sessions: {}, chats: {}, jobs: [], prds: [], ...overrides }
}

beforeEach(() => {
  useChat.setState({ chats: {} })
  cancelSpy.mockClear()
  saveBinarySpy.mockClear()
  capturedVoiceOpts = null
  useVoice.setState({
    isRecording: false,
    modelStatus: 'ready',
    permissionState: 'granted',
    error: null,
    errorKind: null,
  } as any)
})

afterEach(() => {
  if (useVoice.getState().isRecording) useVoice.getState().stopRecording()
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  vi.restoreAllMocks()
})

describe('EpicComposer', () => {
  it('canCompose is false only for a completed Epic', () => {
    expect(canCompose(epic())).toBe(true)
    expect(canCompose(epic({ status: 'completed' }))).toBe(false)
  })

  it('routes every send to useChat.send with tabId=epicId, sessionId=claudeSessionId, cwd, prompt — no separate dispatch action', async () => {
    const send = vi.fn()
    useChat.setState({ send } as any)
    const e = epic({ tag: 'discussion' })
    const el = mount(createElement(EpicComposer, { epic: e, snapshots: snapshots() }))
    expect(el.querySelector('[data-testid="epic-composer-action-toggle"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-composer-context"]')).toBeNull()
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    act(() => setNativeValue(textarea, 'hello there'))
    const sendBtn = el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement
    sendBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushAsync(2)
    expect(send).toHaveBeenCalledWith({ tabId: 'epic-1', sessionId: 'sess-1', cwd: e.cwd, prompt: 'hello there' })
  })

  it('shows Queue + Cancel when the Epic is running, and Cancel calls window.api.chat.cancel(epicId)', () => {
    const e = epic()
    const snaps = snapshots({ chats: { [e.id]: { ...useChat.getState().chats[e.id], running: true, queuedPosition: 0 } as any } })
    const el = mount(createElement(EpicComposer, { epic: e, snapshots: snaps }))
    expect((el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement).textContent).toBe('Queue')
    const cancelBtn = el.querySelector('[data-testid="epic-composer-cancel"]') as HTMLButtonElement
    expect(cancelBtn).toBeTruthy()
    act(() => cancelBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(cancelSpy).toHaveBeenCalledWith('epic-1')
  })

  it('shows the working hint when the Epic status is running', () => {
    const e = epic()
    const snaps = snapshots({ chats: { [e.id]: { running: true, queuedPosition: 0 } as any } })
    const el = mount(createElement(EpicComposer, { epic: e, snapshots: snaps }))
    expect(el.querySelector('[data-testid="epic-composer-hint"]')?.textContent).toBe(
      'Claude is working. Queued messages are read when this step ends.',
    )
  })

  it('shows the working hint and Queue when only the chat store says running', () => {
    useChat.setState({ chats: { 'epic-1': { running: true } as any } })
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    expect(el.querySelector('[data-testid="epic-composer-hint"]')).not.toBeNull()
    expect((el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement).textContent).toBe('Queue')
  })

  it('shows no hint when idle', () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    expect(el.querySelector('[data-testid="epic-composer-hint"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-composer-hints"]')).toBeNull()
  })

  it('running only: one hints line with just the working span, no separator', () => {
    useChat.setState({ chats: { 'epic-1': { running: true } as any } })
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const line = el.querySelector('[data-testid="epic-composer-hints"]') as HTMLElement
    expect(line.className).toContain('mt-1 ')
    expect(line.querySelector('[data-testid="epic-composer-hint"]')?.tagName).toBe('SPAN')
    expect(line.querySelector('[data-testid="epic-composer-desktop-hint"]')).toBeNull()
    expect(line.textContent).not.toContain(' · ')
  })

  it('slims the input row to 40px', () => {
    useChat.setState({ chats: { 'epic-1': { running: true } as any } })
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    expect(el.querySelector('[data-testid="epic-composer-textarea"]')!.className).toContain('min-h-[40px]')
    expect(el.querySelector('[data-testid="epic-composer-send"]')!.className).toContain('h-[40px]')
    expect(el.querySelector('[data-testid="epic-composer-cancel"]')!.className).toContain('h-[40px]')
    expect(el.innerHTML).not.toContain('44px')
  })

  it('shows Send (no Cancel) when the Epic is not running', () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    expect((el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement).textContent).toBe('Send')
    expect(el.querySelector('[data-testid="epic-composer-cancel"]')).toBeNull()
  })

  // The composer is deliberately ONE row: attach lives in the small icon
  // button beside the mic, and the ⌘V/drop hint lives inside the prompt's own
  // placeholder. The old full-width dashed "Paste a screenshot (⌘V) or drop
  // files here · Attach" row is gone — it duplicated both affordances and cost
  // a permanent slab of vertical space.
  it('renders no dashed attach row and no second "Attach" button', () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    expect(el.textContent).not.toContain('Paste a screenshot (⌘V) or drop files here')
    expect(el.querySelector('[data-testid="epic-composer-attach-tray"]')).toBeNull()
    const attachButtons = Array.from(el.querySelectorAll('button')).filter((b) => b.textContent?.trim() === 'Attach')
    expect(attachButtons).toHaveLength(0)
    // The one attach control is the icon button in the tools strip.
    expect(el.querySelector('[data-testid="epic-composer-attach"]')).not.toBeNull()
  })

  it('keeps the paste hint inside the prompt itself', () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    expect(textarea.placeholder).toBe('Message Claude…')
    expect(textarea.title).toBe('⌘V to attach a screenshot')
    expect(textarea.rows).toBe(1)
  })

  it('mounts the mic and attach buttons as descendants of the single input wrapper', () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const wrapper = el.querySelector('[data-testid="epic-composer-input"]') as HTMLElement
    expect(wrapper).not.toBeNull()
    expect(wrapper.querySelector('[data-testid="epic-composer-mic"]')).not.toBeNull()
    expect(wrapper.querySelector('[data-testid="epic-composer-attach"]')).not.toBeNull()
    expect(wrapper.querySelector('[data-testid="epic-composer-textarea"]')).not.toBeNull()
  })

  it('clicking mic still calls useVoice startRecording', async () => {
    const startRecordingSpy = vi.spyOn(useVoice.getState(), 'startRecording')
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const micBtn = el.querySelector('[data-testid="epic-composer-mic"]') as HTMLButtonElement
    await act(async () => {
      micBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(capturedVoiceOpts).not.toBeNull())
    })
    expect(startRecordingSpy).toHaveBeenCalledWith('epic-1', expect.any(Object))
  })

  it('renders the attachments tray and quote strip above the input wrapper', () => {
    const el = mount(
      createElement(EpicComposer, { epic: epic(), snapshots: snapshots(), quote: 'earlier claude reply' }),
    )
    const fileInput = el.querySelector('[data-testid="epic-composer-attach-input"]') as HTMLInputElement
    const file = new File(['x'], 'shot.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { value: [file] })
    act(() => fileInput.dispatchEvent(new Event('change', { bubbles: true })))

    const html = el.innerHTML
    const trayIdx = html.indexOf('shot.png')
    const quoteIdx = html.indexOf('epic-composer-quote-strip')
    const inputIdx = html.indexOf('epic-composer-input"')
    expect(trayIdx).toBeGreaterThan(-1)
    expect(quoteIdx).toBeGreaterThan(-1)
    expect(inputIdx).toBeGreaterThan(-1)
    expect(trayIdx).toBeLessThan(inputIdx)
    expect(quoteIdx).toBeLessThan(inputIdx)
  })

  it('adds and removes an attachment chip', () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const fileInput = el.querySelector('[data-testid="epic-composer-attach-input"]') as HTMLInputElement
    const file = new File(['x'], 'shot.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { value: [file] })
    act(() => fileInput.dispatchEvent(new Event('change', { bubbles: true })))
    expect(el.textContent).toContain('shot.png')

    const removeBtn = Array.from(el.querySelectorAll('button')).find((b) => b.title === 'Remove') as HTMLButtonElement
    act(() => removeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(el.textContent).not.toContain('shot.png')
  })

  it('clears text and attachments when the selected Epic switches', () => {
    const send = vi.fn()
    useChat.setState({ send } as any)
    const e1 = epic({ id: 'epic-1' })
    const e2 = epic({ id: 'epic-2', goalText: 'Different goal' })
    const el = mount(createElement(EpicComposer, { epic: e1, snapshots: snapshots() }))
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    act(() => setNativeValue(textarea, 'draft for epic 1'))
    expect(textarea.value).toBe('draft for epic 1')

    rerender(createElement(EpicComposer, { epic: e2, snapshots: snapshots() }))
    const textareaAfter = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    expect(textareaAfter.value).toBe('')
  })

  it('pre-fills the composer with a pending draft (BuildButton advanced path) as editable, unsent text', () => {
    const send = vi.fn()
    useChat.setState({ send } as any)
    setPendingEpicDraft('epic-1', '/builder\n\nCheck git vs the published package…')
    const e = epic({ id: 'epic-1' })
    const el = mount(createElement(EpicComposer, { epic: e, snapshots: snapshots() }))
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    expect(textarea.value).toContain('/builder')
    expect(send).not.toHaveBeenCalled()
  })

  it('mic button dictates into the composer text, flips the store isRecording flag (RecordingStatus path), and never auto-submits', async () => {
    const send = vi.fn()
    useChat.setState({ send } as any)
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const micBtn = el.querySelector('[data-testid="epic-composer-mic"]') as HTMLButtonElement

    await act(async () => {
      micBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(capturedVoiceOpts).not.toBeNull())
    })

    // RecordingStatus (App-level privacy banner) is keyed off this exact
    // store flag — asserting it here covers the mount invariant without
    // needing to render RecordingStatus itself.
    expect(useVoice.getState().isRecording).toBe(true)
    expect(micBtn.getAttribute('aria-pressed')).toBe('true')

    act(() => capturedVoiceOpts.onFinal('add a mic button'))
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    expect(textarea.value).toBe('add a mic button')

    // No auto-submit: dictating never sends on its own.
    expect(send).not.toHaveBeenCalled()

    act(() => capturedVoiceOpts.onFinal('for the epic composer'))
    expect(textarea.value).toBe('add a mic button for the epic composer')

    act(() => micBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await vi.waitFor(() => expect(useVoice.getState().isRecording).toBe(false))
    expect(micBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('shows the quote strip when quote is set, clears it via the X button, and never prepends it into the sent prompt', async () => {
    const send = vi.fn()
    useChat.setState({ send } as any)
    const onClearQuote = vi.fn()
    const e = epic()
    const el = mount(createElement(EpicComposer, { epic: e, snapshots: snapshots(), quote: 'earlier claude reply', onClearQuote }))
    expect(el.querySelector('[data-testid="epic-composer-quote-strip"]')?.textContent).toContain('earlier claude reply')

    const clearBtn = el.querySelector('[data-testid="epic-composer-quote-clear"]') as HTMLButtonElement
    act(() => clearBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(onClearQuote).toHaveBeenCalledTimes(1)

    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    act(() => setNativeValue(textarea, 'my follow-up'))
    const sendBtn = el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement
    sendBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushAsync(2)
    expect(send).toHaveBeenCalledWith({ tabId: 'epic-1', sessionId: 'sess-1', cwd: e.cwd, prompt: 'my follow-up' })
  })

  it('clears the quote after a successful send', async () => {
    const send = vi.fn()
    useChat.setState({ send } as any)
    const onClearQuote = vi.fn()
    const e = epic()
    const el = mount(createElement(EpicComposer, { epic: e, snapshots: snapshots(), quote: 'earlier claude reply', onClearQuote }))
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    act(() => setNativeValue(textarea, 'my follow-up'))
    const sendBtn = el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement
    sendBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushAsync(2)
    expect(onClearQuote).toHaveBeenCalledTimes(1)
  })

  it('does not treat a dictated voice command specially — delivered as literal appended text', async () => {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    const micBtn = el.querySelector('[data-testid="epic-composer-mic"]') as HTMLButtonElement

    await act(async () => {
      micBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(capturedVoiceOpts).not.toBeNull())
    })

    act(() => capturedVoiceOpts.onFinal('submit'))
    const textarea = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    expect(textarea.value).toBe('submit')
    expect(cancelSpy).not.toHaveBeenCalled()
  })
})

describe('EpicComposer typed "computer, …"', () => {
  const api = (globalThis as any).window.api
  let runTask: ReturnType<typeof vi.fn>
  let getSettings: ReturnType<typeof vi.fn>
  let send: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    runTask = vi.fn(async () => ({ ok: true, outcome: 'done' }))
    getSettings = vi.fn(async () => ({ ok: true, settings: { enabled: true, defaultMode: 'local' } }))
    api.desktop = { getSettings, runTask }
    send = vi.fn()
    useChat.setState({ send } as any)
    const { toast } = await import('../../../state/toast')
    ;(toast.error as any).mockClear()
  })
  afterEach(() => { delete api.desktop })

  async function type(value: string) {
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    await act(async () => { await flushAsync(2) })
    const ta = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
    act(() => setNativeValue(ta, value))
    ;(el.querySelector('[data-testid="epic-composer-send"]') as HTMLButtonElement)
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await act(async () => { await flushAsync(4) })
    return { el, ta }
  }
  const toastError = async () => (await import('../../../state/toast')).toast.error as any

  it('match + desktop on: runs the task, never sends, clears the draft, shows the hint', async () => {
    const { el, ta } = await type('computer, open gedit')
    expect(runTask).toHaveBeenCalledWith({ text: 'open gedit', mode: 'local' })
    expect(send).not.toHaveBeenCalled()
    expect(ta.value).toBe('')
    expect(el.querySelector('[data-testid="epic-composer-desktop-hint"]')?.textContent).toBe('Start with "computer," to drive this computer')
    const line = el.querySelector('[data-testid="epic-composer-hints"]') as HTMLElement
    expect(line.querySelector('[data-testid="epic-composer-desktop-hint"]')?.tagName).toBe('SPAN')
    expect(line.querySelector('[data-testid="epic-composer-hint"]')).toBeNull()
    expect(line.textContent).not.toContain(' · ')
  })

  it('desktop on + running: both hints share one line joined by " · "', async () => {
    useChat.setState({ chats: { 'epic-1': { running: true } as any } })
    const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
    await act(async () => { await flushAsync(2) })
    const lines = el.querySelectorAll('[data-testid="epic-composer-hints"]')
    expect(lines.length).toBe(1)
    const d = lines[0].querySelector('[data-testid="epic-composer-desktop-hint"]')!
    const w = lines[0].querySelector('[data-testid="epic-composer-hint"]')!
    expect(d.textContent).toBe('Start with "computer," to drive this computer')
    expect(w.textContent).toBe('Claude is working. Queued messages are read when this step ends.')
    expect(lines[0].textContent).toBe(`${d.textContent} · ${w.textContent}`)
  })

  describe('hint refresh', () => {
    const off = { ok: true, settings: { enabled: false, defaultMode: 'local' } }
    const on = { ok: true, settings: { enabled: true, defaultMode: 'local' } }
    const hint = (el: HTMLElement) => el.querySelector('[data-testid="epic-composer-desktop-hint"]')
    async function mountFlushed() {
      const el = mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots() }))
      await act(async () => { await flushAsync(2) })
      return el
    }

    it('textarea focus re-reads the setting and shows the hint', async () => {
      getSettings.mockResolvedValueOnce(off).mockResolvedValue(on)
      const el = await mountFlushed()
      expect(hint(el)).toBeNull()
      const ta = el.querySelector('[data-testid="epic-composer-textarea"]') as HTMLTextAreaElement
      await act(async () => { ta.focus(); ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); await flushAsync(2) })
      expect(hint(el)).not.toBeNull()
    })

    it('window focus re-reads the setting and shows the hint', async () => {
      getSettings.mockResolvedValueOnce(off).mockResolvedValue(on)
      const el = await mountFlushed()
      expect(hint(el)).toBeNull()
      await act(async () => { window.dispatchEvent(new Event('focus')); await flushAsync(2) })
      expect(hint(el)).not.toBeNull()
    })

    it('a rejected refresh leaves the visible hint as it was', async () => {
      const el = await mountFlushed()
      expect(hint(el)).not.toBeNull()
      getSettings.mockRejectedValue(new Error('ipc down'))
      await act(async () => { window.dispatchEvent(new Event('focus')); await flushAsync(2) })
      expect(getSettings).toHaveBeenCalledTimes(2)
      expect(hint(el)).not.toBeNull()
    })

    it('after unmount a window focus does not re-read', async () => {
      await mountFlushed()
      const n = getSettings.mock.calls.length
      act(() => root?.unmount()); container?.remove()
      window.dispatchEvent(new Event('focus'))
      expect(getSettings.mock.calls.length).toBe(n)
    })
  })

  it('"Computer: open gedit" matches', async () => {
    await type('Computer: open gedit')
    expect(runTask).toHaveBeenCalledWith({ text: 'open gedit', mode: 'local' })
    expect(send).not.toHaveBeenCalled()
  })

  it('match + desktop off: toast, not sent, draft kept, no hint', async () => {
    getSettings.mockResolvedValue({ ok: true, settings: { enabled: false, defaultMode: 'local' } })
    const { el, ta } = await type('computer, open gedit')
    expect(runTask).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(ta.value).toBe('computer, open gedit')
    expect(await toastError()).toHaveBeenCalledWith('Desktop control is off. Turn it on in Settings to use "computer, ...".')
    expect(el.querySelector('[data-testid="epic-composer-desktop-hint"]')).toBeNull()
  })

  it('runTask refusal shows res.message (else refusalText(reason)), keeps the draft', async () => {
    runTask.mockResolvedValue({ ok: false, reason: 'busy', message: 'A task is already running.' })
    const { ta } = await type('computer, open gedit')
    expect(await toastError()).toHaveBeenCalledWith('A task is already running.')
    expect(send).not.toHaveBeenCalled()
    expect(ta.value).toBe('computer, open gedit')
    runTask.mockResolvedValue({ ok: false, reason: 'no-brain' })
    act(() => root?.unmount()); container?.remove()
    await type('computer, open gedit')
    expect(await toastError()).toHaveBeenCalledWith(refusalText('no-brain'))
  })

  it('getSettings rejects: toast.error, not sent, draft kept', async () => {
    getSettings.mockRejectedValue(new Error('ipc down'))
    const { ta } = await type('computer, open gedit')
    expect(await toastError()).toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(ta.value).toBe('computer, open gedit')
  })

  it('desktop API missing: toast.error, not sent, no hint', async () => {
    delete api.desktop
    const { el } = await type('computer, open gedit')
    expect(await toastError()).toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(el.querySelector('[data-testid="epic-composer-desktop-hint"]')).toBeNull()
  })

  it('non-match and bare "computer," go to the agent', async () => {
    await type('hello computer, open gedit')
    expect(send).toHaveBeenCalledTimes(1)
    act(() => root?.unmount()); container?.remove()
    await type('computer,')
    expect(send).toHaveBeenCalledTimes(2)
    expect(runTask).not.toHaveBeenCalled()
  })
})

describe('EpicComposer layout', () => {
  const render = () => mount(createElement(EpicComposer, { epic: epic(), snapshots: snapshots(), quote: 'quoted' }))
  const byId = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`)!

  it('puts all content in the shared session column under a full-width bar', () => {
    const el = render()
    const outer = byId(el, 'epic-composer')
    const column = byId(el, 'epic-composer-column')
    expect([...outer.children]).toEqual([column])
    for (const c of SESSION_COLUMN_CLASS.split(' ')) expect(column.classList.contains(c), c).toBe(true)
    for (const c of [SESSION_GUTTER_CLASS, 'border-t']) expect(outer.classList.contains(c), c).toBe(true)
    expect(outer.className).not.toContain('max-w-')
    expect(column.contains(byId(el, 'epic-composer-quote-strip'))).toBe(true)
    expect(column.contains(byId(el, 'epic-composer-input'))).toBe(true)
    expect(el.innerHTML).not.toContain('px-[22px]')
  })

  it('caps the textarea growth in CSS only', () => {
    vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockReturnValue(600)
    const ta = byId(render(), 'epic-composer-textarea')
    expect(ta.classList.contains('max-h-[max(10rem,30vh)]')).toBe(true)
    expect(ta.classList.contains('max-h-[160px]')).toBe(false)
    expect(ta.classList.contains('overflow-y-auto')).toBe(true)
    expect(ta.style.height).toBe('600px')
  })

  it('keeps an empty draft at the control height', () => {
    expect(byId(render(), 'epic-composer-textarea').style.height).toBe('40px')
  })
})
