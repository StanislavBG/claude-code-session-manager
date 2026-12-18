// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

/**
 * EpicDetail's Chat <-> Terminal mode toggle (PRD 831). EpicTerminalPane
 * itself owns the real xterm + pty wiring (@xterm/xterm doesn't run under
 * plain jsdom — no matchMedia/canvas — so it's stubbed here); this file
 * covers the toggle's disabled/hidden states and the marker-event handoff
 * back to Chat, which live entirely in EpicDetail + the epicTerminal store.
 */

vi.mock('../EpicTerminalPane', () => ({
  EpicTerminalPane: ({ onReturnToChat }: { onReturnToChat: () => void }) =>
    createElement(
      'div',
      { 'data-testid': 'fake-epic-terminal-pane' },
      createElement('button', { 'data-testid': 'fake-return-to-chat', onClick: onReturnToChat }, 'return'),
    ),
}))

function installWindowApiMock() {
  const api = {
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    chat: {
      run: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      onQueued: vi.fn(),
      onRunStarted: vi.fn(),
      onOutput: vi.fn(),
      onToolUse: vi.fn(),
      onComplete: vi.fn(() => () => {}),
      onNeedsInput: vi.fn(),
      onError: vi.fn(),
      onNotice: vi.fn(),
      onExternalSend: vi.fn(),
      classifyTicket: vi.fn(async () => 'inline' as const),
      createPrd: vi.fn(async () => ({ ok: true as const, nn: 1, filename: '1-fake.md' })),
    },
    pty: { kill: vi.fn() },
    transcripts: { pathFor: vi.fn().mockResolvedValue('/tmp/fake/transcript.jsonl'), exists: vi.fn().mockResolvedValue(true) },
    epicDelegationStats: { get: vi.fn().mockResolvedValue({ prdsQueued: 0, inlineEdits: 0 }) },
    config: {
      exists: vi.fn().mockResolvedValue(true),
      readText: vi.fn().mockResolvedValue({ exists: false, text: '' }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    clipboard: { writeText: vi.fn().mockResolvedValue({ ok: true }) },
    logs: { write: vi.fn() },
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
    promptSessionTranscript: {
      append: vi.fn().mockResolvedValue({ ok: true }),
      read: vi.fn().mockResolvedValue({ turns: [] }),
    },
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return { api }
}

let container: HTMLDivElement | null = null
let root: Root | null = null

// Scheduler/validator updates fold into an `N updates` line (PRD 5870);
// these card-level tests auto-open each fold and row once so the inner cards
// they assert on render. Pass { expandUpdates: false } to see the folded view.
function autoExpandUpdates(host: HTMLElement): () => void {
  const seen = new WeakSet<Element>()
  const sweep = () => {
    for (;;) {
      const t = Array.from(host.querySelectorAll('[data-testid="chat-fold-updates"], [data-testid="epic-update-row"]'))
        .find((x) => !seen.has(x))
      if (!t) return
      seen.add(t)
      if (t.getAttribute('aria-expanded') === 'false') act(() => (t as HTMLButtonElement).click())
    }
  }
  const obs = new MutationObserver(sweep)
  obs.observe(host, { childList: true, subtree: true })
  sweep()
  return () => obs.disconnect()
}

function mount(el: React.ReactElement, opts: { expandUpdates?: boolean } = {}) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  if (opts.expandUpdates !== false) autoExpandUpdates(container)
  return container
}

describe('EpicDetail Chat <-> Terminal mode toggle (PRD 831)', () => {
  beforeEach(() => {
    vi.resetModules()
    delete (window as unknown as { api?: unknown }).api
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    container = null
    root = null
  })

  it('hides the mode toggle entirely for a completed Epic', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    usePromptSessions.setState({
      sessions: {
        ...usePromptSessions.getState().sessions,
        [session.id]: { ...session, status: 'completed', completedAt: new Date().toISOString() },
      },
    })
    const completed = usePromptSessions.getState().sessions[session.id]

    const el = mount(createElement(EpicDetail, { promptSession: completed }))

    expect(el.querySelector('[data-testid="epic-mode-toggle"]')).toBeNull()
  })

  it('web build: Terminal is disabled with the desktop-only tooltip and never touches pty', async () => {
    const { api } = installWindowApiMock()
    ;(api as unknown as { __remote: boolean }).__remote = true
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useEpicTerminal } = await import('../../../state/epicTerminal')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useEpicTerminal.getState().setMode(session.id, 'terminal')
    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    expect(terminalBtn.disabled).toBe(true)
    expect(terminalBtn.title).toBe('Terminal is only available on the computer itself')
    expect(el.querySelector('[data-testid="fake-epic-terminal-pane"]')).toBeNull()
    act(() => terminalBtn.click())
    expect(useEpicTerminal.getState().modes[session.id]).not.toBe('terminal')
    expect(api.pty.kill).not.toHaveBeenCalled()
  })

  it('shows the toggle for an active Epic with Terminal enabled when chat is idle', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    expect(terminalBtn).not.toBeNull()
    expect(terminalBtn.disabled).toBe(false)
  })

  it('disables the Terminal toggle with a tooltip while a chat run is active', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useChat } = await import('../../../state/chat')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: { turns: [], running: true, stream: '', queuedPosition: 0 } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    expect(terminalBtn.disabled).toBe(true)
    expect(terminalBtn.title).toContain('running or queued')

    act(() => {
      terminalBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Still on Chat — click on a disabled control must not switch mode.
    expect(el.querySelector('[data-testid="fake-epic-terminal-pane"]')).toBeNull()
  })

  it('disables the Terminal toggle while a follow-up prompt is queued behind a running turn', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useChat } = await import('../../../state/chat')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: { turns: [], running: false, stream: '', queuedPosition: 1 } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    expect(terminalBtn.disabled).toBe(true)
  })

  it('switches to Terminal mode and mounts the terminal pane, hiding the view tabs', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    act(() => {
      terminalBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(el.querySelector('[data-testid="fake-epic-terminal-pane"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="epic-detail-body"]')).toBeNull()
  })

  it('disables "Mark completed" while Terminal mode is active, so it cannot kill the live PTY out from under the user', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    expect((el.querySelector('[data-testid="epic-mark-completed"]') as HTMLButtonElement).disabled).toBe(false)

    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    act(() => { terminalBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

    expect((el.querySelector('[data-testid="epic-mark-completed"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('appends a response-kind marker event with correct causedByEventId chaining when returning to Chat', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const firstEvent = usePromptSessions.getState().events[session.id][0]

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    const terminalBtn = el.querySelector('[data-testid="epic-mode-terminal"]') as HTMLButtonElement
    act(() => {
      terminalBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const returnBtn = el.querySelector('[data-testid="fake-return-to-chat"]') as HTMLButtonElement
    act(() => {
      returnBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    // The marker append now follows an async handoff-transcript capture
    // attempt (PRD 863) — readText's mocked `exists: false` means nothing is
    // parseable, so it resolves to the same 0-captured-turns placeholder the
    // old synchronous append used, just one microtask queue later.
    await vi.waitFor(() => expect(usePromptSessions.getState().events[session.id]).toHaveLength(2))
    const events = usePromptSessions.getState().events[session.id]
    const marker = events[1]
    expect(marker.kind).toBe('response')
    expect(marker.causedByEventId).toBe(firstEvent.id)
    expect(marker.text).toBe('Iterated in Terminal view')

    // Back on Chat: the pane is gone and the marker renders in the timeline.
    expect(el.querySelector('[data-testid="fake-epic-terminal-pane"]')).toBeNull()
    await vi.waitFor(() =>
      expect(el.querySelector('[data-testid="epic-response-event"]')?.textContent).toContain(
        'Iterated in Terminal view',
      ),
    )
  })

  it('renders a response event\'s markdown as formatted output, not literal asterisks/backticks', async () => {
    installWindowApiMock()
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const firstEvent = usePromptSessions.getState().events[session.id][0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: firstEvent.id,
      text: 'PRD 999-fake finished: **completed** with `npm test` green.',
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const textEl = el.querySelector('[data-testid="epic-response-event-text"]') as HTMLElement
    expect(textEl).not.toBeNull()
    expect(textEl.innerHTML).toContain('<strong>completed</strong>')
    expect(textEl.innerHTML).toContain('<code>npm test</code>')
    expect(textEl.textContent).not.toContain('**')
    expect(textEl.textContent).not.toContain('`npm test`')
  })
})
