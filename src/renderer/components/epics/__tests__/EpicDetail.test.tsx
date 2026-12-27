// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { flushAsync } from '../../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'
import { SESSION_COLUMN_CLASS, SESSION_GUTTER_CLASS } from '../feedColumn'

/**
 * EpicDetail (PRD 827-epic-detail-view) — the right-pane Epic detail shell +
 * Discussion view, superseding PromptSessionConversation.tsx as the Epic
 * conversation surface (retirement itself is PRD 829, not here).
 *
 * window.api is stubbed once in beforeAll, before EpicDetail/promptSessions
 * (whose module-load IPC wiring only fires if window.api exists at import
 * time) are themselves imported exactly once — chat.ts/promptSessions.ts's
 * module-load IPC wiring only fires if window.api exists at import time.
 * Each test re-stubs window.api when it needs different mock responses
 * (installWindowApiMock reassigns window.api; functions read it at call
 * time, not at import time). Store state is reset between tests instead of
 * re-importing the modules (PRD 1510).
 */

let usePromptSessions: typeof import('../../../state/promptSessions').usePromptSessions
let _resetForTests: typeof import('../../../state/promptSessions')._resetForTests
let useChat: typeof import('../../../state/chat').useChat
let useScheduleState: typeof import('../../../state/scheduleState').useScheduleState
let EpicDetail: typeof import('../EpicDetail').EpicDetail
let headerStatePhrase: typeof import('../EpicDetail').headerStatePhrase
let epicKindLabel: typeof import('../epic-primitives').epicKindLabel
let chatPanel: typeof import('../../chat/ChatPanel')
let useChatPanelStore: typeof import('../../../state/chatPanel').useChatPanelStore
let useEpicUsage: typeof import('../../../state/epicUsage').useEpicUsage

function installWindowApiMock(opts: {
  branch?: string | null
  personas?: Array<{ name: string; model: string | null }>
  /** Mocked `agents:resolve-model-info` main-half result. `null` rejects the
   *  call (IPC-failure edge case); omit for the harmless default fallback. */
  runtimeInfo?: Record<string, unknown> | null
} = {}) {
  const listPrds = vi.fn().mockResolvedValue([])
  const resolveModelInfo = vi.fn().mockImplementation(({ agentType }: { cwd: string; agentType: string }) => {
    if (opts.runtimeInfo === null) return Promise.reject(new Error('IPC unavailable'))
    return Promise.resolve({
      agentType,
      modelAlias: null,
      modelSource: 'fallback',
      resolvedModelId: null,
      resolvedFrom: null,
      effortEnvReachable: false,
      personaEffort: null,
      personaEffortSource: null,
      ...opts.runtimeInfo,
    })
  })
  const api = {
    app: {
      gitBranch: vi.fn().mockResolvedValue(opts.branch ?? null),
      homeDir: vi.fn().mockResolvedValue('/home/bilko'),
    },
    agents: {
      listPersonas: vi.fn().mockResolvedValue(opts.personas ?? []),
      resolveModelInfo,
    },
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
    schedule: { listPrds },
    promptSessions: {
      create: fakePromptSessionsCreate(),
      onEventAppended: vi.fn(),
      reopen: vi.fn(async ({ epicId }: { epicId: string }) => ({
        ok: true,
        session: { ...usePromptSessions.getState().sessions[epicId], status: 'active', completedAt: null },
        events: [],
        alreadyOpen: false,
      })),
    },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return { api, listPrds }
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

/** EpicDetail beside its panel, the way EpicsWorkspace mounts them. */
function withPanel(session: import('../../../state/promptSessions').PromptSession) {
  const { ChatPanelProvider, ChatPanelFrame, ChatPanelHost } = chatPanel
  return createElement(
    ChatPanelProvider,
    { scopeId: session.id, sessionId: session.id, cwd: session.cwd },
    createElement(ChatPanelFrame, {
      panel: createElement(ChatPanelHost, { linkRoot: session.cwd }),
      children: createElement(EpicDetail, { promptSession: session }),
    }),
  )
}

describe('EpicDetail (PRD 827)', () => {
  beforeAll(async () => {
    installWindowApiMock()
    ;({ usePromptSessions, _resetForTests } = await import('../../../state/promptSessions'))
    ;({ useChat } = await import('../../../state/chat'))
    ;({ useScheduleState } = await import('../../../state/scheduleState'))
    ;({ EpicDetail, headerStatePhrase } = await import('../EpicDetail'))
    ;({ epicKindLabel } = await import('../epic-primitives'))
    chatPanel = await import('../../chat/ChatPanel')
    ;({ useChatPanelStore } = await import('../../../state/chatPanel'))
    ;({ useEpicUsage } = await import('../../../state/epicUsage'))
    // The dynamic imports of large state modules can exceed vitest's 10 s
    // default hook timeout under full-suite load.
  }, 60000)

  beforeEach(() => {
    _resetForTests()
    useChat.setState({ chats: {} })
    useScheduleState.setState({ snapshot: null, loaded: false })
    useEpicUsage.setState({ usage: {} })
    useChatPanelStore.setState(useChatPanelStore.getInitialState(), true)
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    container = null
    root = null
    vi.restoreAllMocks()
  })

  it('renders status/kind chips and "Mark completed" for an active Epic', async () => {
    installWindowApiMock()

    const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it\n\nGet it out the door.', 'feature')
    const session = usePromptSessions.getState().approveProposed(proposed.id)!

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    expect(el.querySelector('[data-testid="epic-detail"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="chat-status-pill-waiting"]')).not.toBeNull()
    expect(el.textContent).toContain('Feature')
    expect(el.querySelector('h1')?.textContent).toBe('Ship it')
    expect(el.textContent).toContain('Get it out the door.')
    expect(el.querySelector('[data-testid="epic-mark-completed"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="epic-resume"]')).toBeNull()
    // First test in the file pays the cold transform of EpicDetail's whole import graph.
    // Measured (12 isolated runs, 28 busy-loop procs on 14 cores): p50 5.7s, p95 9.5s vs
    // 1.4-1.8s idle; it exceeded the 15s global default under full-suite contention.
  }, 60_000)

  it('mounts Run preview before Mark completed for an active Epic only', async () => {
    installWindowApiMock()
    const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Preview\n\nRun it.', 'feature')
    const active = usePromptSessions.getState().approveProposed(proposed.id)!
    const el = mount(createElement(EpicDetail, { promptSession: active }))
    const run = el.querySelector('[data-testid="epic-preview-run"]')
    const mark = el.querySelector('[data-testid="epic-mark-completed"]')
    expect(run).not.toBeNull()
    expect(run!.compareDocumentPosition(mark!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    act(() => root?.unmount())
    container?.remove()
    const done = mount(createElement(EpicDetail, { promptSession: { ...active, status: 'completed', completedAt: new Date().toISOString() } }))
    expect(done.querySelector('[data-testid="epic-preview-run"]')).toBeNull()
  })

  describe('Mark completed checks for a waiting video script', () => {
    async function openWith(rows: (epicId: string) => unknown[]) {
      const { useEpicTerminal } = await import('../../../state/epicTerminal')
      const { api } = installWindowApiMock()
      const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Video\n\nMake it.', 'feature')
      const session = usePromptSessions.getState().approveProposed(proposed.id)!
      const reviewList = vi.fn().mockResolvedValue(rows(session.id))
      Object.assign(api, { projectPages: { reviewList } })
      const markCompleted = vi.fn().mockResolvedValue(undefined)
      const original = usePromptSessions.getState().markCompleted
      usePromptSessions.setState({ markCompleted })
      restore = () => usePromptSessions.setState({ markCompleted: original })
      useEpicTerminal.getState().setAttached(session.id, true)
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(reviewList).not.toHaveBeenCalled()
      const button = el.querySelector('[data-testid="epic-mark-completed"]') as HTMLButtonElement
      act(() => button.click())
      expect(button.disabled).toBe(true)
      await flushAsync()
      expect(reviewList).toHaveBeenCalledWith({ cwd: '/tmp/proj' })
      return { session, markCompleted, button, attached: () => useEpicTerminal.getState().attached[session.id] }
    }
    let restore = () => {}
    afterEach(() => restore())
    const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
    const waiting = (epicId: string) => [{ entryId: 'v1', status: 'waiting', dispatch: { epicId } }]

    it('warns first; "Keep session open" changes nothing, "Complete anyway" completes', async () => {
      const { session, markCompleted, button, attached } = await openWith(waiting)
      expect(byId('complete-session-draft-warning')).not.toBeNull()
      expect(markCompleted).not.toHaveBeenCalled()

      act(() => byId('complete-session-keep')!.click())
      expect(byId('complete-session-draft-warning')).toBeNull()
      expect(markCompleted).not.toHaveBeenCalled()
      expect(attached()).toBe(true)
      expect(usePromptSessions.getState().sessions[session.id].status).toBe('active')

      act(() => button.click())
      await flushAsync()
      act(() => byId('complete-session-anyway')!.click())
      await flushAsync()
      expect(markCompleted).toHaveBeenCalledTimes(1)
      expect(markCompleted).toHaveBeenCalledWith(session.id, 'EpicDetail')
      expect(attached()).toBeFalsy()
    })

    it('completes with no extra click when only another session has a waiting script', async () => {
      const { session, markCompleted, attached } = await openWith(() => waiting('another-session'))
      expect(byId('complete-session-draft-warning')).toBeNull()
      expect(markCompleted).toHaveBeenCalledTimes(1)
      expect(markCompleted).toHaveBeenCalledWith(session.id, 'EpicDetail')
      expect(attached()).toBeFalsy()
    })
  })

  it('shows Update agent in the header actions, and Purge only once completed, with its confirm on a separate header row', async () => {
    const { api } = installWindowApiMock()
    const purge = vi.fn().mockResolvedValue({ ok: true, dryRun: true, removed: [], artifacts: [], counts: {}, total: 0 })
    Object.assign(api.promptSessions, { purge })
    const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Purge me\n\nPlease.', 'feature')
    const active = usePromptSessions.getState().approveProposed(proposed.id)!
    const q = (host: Element, id: string) => host.querySelector(`[data-testid="${id}"]`)

    const el = mount(createElement(EpicDetail, { promptSession: active }))
    expect(q(q(el, 'epic-detail-actions')!, 'epic-refresh-agent')).not.toBeNull()
    expect(q(el, 'epic-purge')).toBeNull()
    act(() => root?.unmount())
    container?.remove()

    const completed = { ...active, status: 'completed' as const, completedAt: new Date().toISOString() }
    usePromptSessions.setState({ sessions: { [active.id]: completed } })
    const done = mount(createElement(EpicDetail, { promptSession: completed }))
    const actions = q(done, 'epic-detail-actions')!
    await act(async () => (q(actions, 'epic-purge') as HTMLButtonElement).click())
    expect(purge).toHaveBeenCalledWith({ cwd: '/tmp/proj', epicId: active.id, dryRun: true })
    const panel = q(done, 'epic-purge-confirm-panel')!
    expect(actions.contains(panel)).toBe(false)
    const headerRow = q(done, 'epic-detail-header-row')!
    expect(headerRow.contains(panel)).toBe(false)
    expect(headerRow.nextElementSibling!.contains(panel)).toBe(true)
    expect(headerRow.parentElement!.tagName).toBe('HEADER')
  })

  describe('editable title (full view)', () => {
    async function mountEpic() {
      installWindowApiMock()
      const proposed = await usePromptSessions
        .getState()
        .createPromptSession('/tmp/proj', 'Ship it\n\nGet it out the door.', 'feature')
      const session = usePromptSessions.getState().approveProposed(proposed.id)!
      return { el: mount(createElement(EpicDetail, { promptSession: session })), session, usePromptSessions }
    }

    function typeTitle(input: HTMLInputElement, value: string) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      act(() => {
        setter.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }

    it('Save calls renameEpic with the new title and the UNCHANGED goal', async () => {
      const { el, session, usePromptSessions } = await mountEpic()
      const renameEpic = vi.spyOn(usePromptSessions.getState(), 'renameEpic').mockResolvedValue(undefined)

      act(() => (el.querySelector('[data-testid="epic-detail-title-edit"]') as HTMLButtonElement).click())
      const input = el.querySelector('[data-testid="epic-detail-title-input"]') as HTMLInputElement
      expect(input.value).toBe('Ship it')
      const save = el.querySelector('[data-testid="epic-detail-title-save"]') as HTMLButtonElement
      expect(save.disabled).toBe(true)

      typeTitle(input, 'Renamed')
      expect(save.disabled).toBe(false)
      act(() => save.click())
      await flushAsync(2)

      expect(renameEpic).toHaveBeenCalledWith(session.id, 'Renamed', 'Get it out the door.')
    })

    it('Cancel discards the edit and restores the heading', async () => {
      const { el, usePromptSessions } = await mountEpic()
      const renameEpic = vi.spyOn(usePromptSessions.getState(), 'renameEpic').mockResolvedValue(undefined)

      act(() => (el.querySelector('[data-testid="epic-detail-title-edit"]') as HTMLButtonElement).click())
      typeTitle(el.querySelector('[data-testid="epic-detail-title-input"]') as HTMLInputElement, 'Renamed')
      act(() => (el.querySelector('[data-testid="epic-detail-title-cancel"]') as HTMLButtonElement).click())

      expect(renameEpic).not.toHaveBeenCalled()
      expect(el.querySelector('[data-testid="epic-detail-title-input"]')).toBeNull()
      expect(el.querySelector('h1')?.textContent).toBe('Ship it')
    })

    it('offers no editor for the goal paragraph — it is the already-sent first prompt', async () => {
      const { el } = await mountEpic()
      expect(el.textContent).toContain('Get it out the door.')
      expect(el.querySelector('textarea[data-testid*="goal"]')).toBeNull()
    })
  })

  it('caps the header title with an inner scroll so a huge title cannot crowd out the transcript', async () => {
    installWindowApiMock()
    const title = 'A short title'
    const session = await usePromptSessions
      .getState()
      .createPromptSession('/tmp/proj', `${title}\n\n${'A very long goal sentence. '.repeat(200)}`, 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const h1 = el.querySelector('[data-testid="epic-detail-title"]') as HTMLElement
    expect(h1.className.split(' ')).toContain('max-h-[max(2.6em,15vh)]')
    expect(h1.className).toContain('overflow-y-auto')
    expect(h1.className).toContain('font-serif')
    expect(h1.getAttribute('title')).toBe(title)
  })

  it('clamps the goal to one line by default and offers a "more" toggle for a long goal', async () => {
    installWindowApiMock()
    const longGoal = 'A very long goal sentence. '.repeat(10) // > 120 chars
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', `Ship it\n\n${longGoal}`, 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const goal = el.querySelector('[data-testid="epic-detail-goal"]') as HTMLElement
    expect(goal.className).toContain('line-clamp-1')
    const more = el.querySelector('[data-testid="epic-detail-goal-more"]') as HTMLButtonElement
    expect(more).not.toBeNull()
    expect(more.textContent).toBe('more')
    const row = el.querySelector('[data-testid="epic-detail-goal-row"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(goal.parentElement).toBe(row)
    expect(more.parentElement).toBe(row)
    expect(row.className).not.toContain('max-w-[700px]')

    act(() => more.click())
    expect((el.querySelector('[data-testid="epic-detail-goal"]') as HTMLElement).className).not.toContain('line-clamp-1')
    const less = el.querySelector('[data-testid="epic-detail-goal-more"]') as HTMLButtonElement
    expect(less.textContent).toBe('less')

    act(() => less.click())
    expect((el.querySelector('[data-testid="epic-detail-goal"]') as HTMLElement).className).toContain('line-clamp-1')
  })

  it('omits the "more" toggle when the goal is short enough to fit on one line', async () => {
    installWindowApiMock()
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it\n\nGet it out the door.', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    expect(el.querySelector('[data-testid="epic-detail-goal-more"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-detail-goal-row"]')).not.toBeNull()
  })

  it('renders no goal row when the Epic has no goal', async () => {
    installWindowApiMock()
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    expect(el.querySelector('[data-testid="epic-detail-goal-row"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-detail-goal"]')).toBeNull()
  })

  it('renders the Agent chip', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv1', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-agent-tag']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('renders no inherited Agent chip in the header', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv2', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-agent-tag']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('renders no Agent chip at all when the Epic has no agentType', async () => {
    installWindowApiMock()

    const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const session = usePromptSessions.getState().approveProposed(proposed.id)!

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flushAsync(2)

    expect(el.querySelector('[data-testid="epic-agent-tag"]')).toBeNull()
  })

  it('renders no branch in the header meta line', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv3', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-agent-tag']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('renders no No-agent chip or runtime line in the header', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv4', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-no-agent-chip', 'epic-runtime-line']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('PRD 3017: a codex Epic shows the agent-CLI chip (with its model) and hides the Claude runtime line and persona model/effort', async () => {
    installWindowApiMock({ branch: null, runtimeInfo: { modelAlias: 'claude-sonnet-4-5', modelSource: 'persona', resolvedModelId: 'claude-sonnet-4-5', resolvedFrom: 'transcript' } })

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-cli-codex', 'Ship it', 'feature')
    const codexNoAgent = { ...session, agentType: undefined, agentCli: 'codex', agentCliModel: 'gpt-5-codex' } as typeof session
    const el = mount(createElement(EpicDetail, { promptSession: codexNoAgent }))
    await flushAsync(2)

    const tags = el.querySelector('[data-testid="epic-detail-tags"]')!
    const chip = tags.querySelector('[data-testid="epic-agent-cli-chip"]')
    expect(chip).not.toBeNull()
    expect(chip?.textContent).toBe('Codex · gpt-5-codex')
    expect(el.querySelector('[data-testid="epic-runtime-line"]')).toBeNull()
    act(() => root?.unmount())
    container?.remove()

    const codexAgent = { ...session, agentType: 'architect', agentCli: 'codex' } as typeof session
    const el2 = mount(createElement(EpicDetail, { promptSession: codexAgent }))
    await flushAsync(2)
    expect(el2.querySelector('[data-testid="epic-agent-cli-chip"]')?.textContent).toBe('Codex')
    // moved to chat-side-panel-activity
    expect(el2.querySelector('[data-testid="epic-agent-tag"]')).toBeNull()
    expect(el2.querySelector('[data-testid="epic-runtime-line"]')).toBeNull()
  })

  it('PRD 3017: a Claude Epic shows no agent-CLI chip and no runtime line in the header', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv5', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-agent-cli-chip', 'epic-runtime-line']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('renders no Develop loop off chip in the header', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv6', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-develop-loop-off-chip']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('CORE: the meta line no longer carries agent/model/effort/branch', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv7', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-agent-tag', 'epic-runtime-line']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('renders no worktree branch suffix in the header', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv8', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-agent-tag']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('CORE: one header meta line — plain kind · phrase · user+assistant turn count, with the session tooltip', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const now = Date.now()
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            { id: 't-user', role: 'user', text: 'do the thing', at: now - 20_000 },
            { id: 't-assistant', role: 'assistant', text: 'done', at: now - 10_000 },
            { id: 't-event', role: 'event', text: 'tool_use', at: now - 5_000, kind: 'tool_use' },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    expect(el.querySelector('[data-testid="epic-detail-turns-ago"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-verbosity-reveal"]')).toBeNull()
    expect(el.textContent).not.toContain('events hidden')
    const metas = el.querySelectorAll('[data-testid="epic-detail-meta-line"]')
    expect(metas).toHaveLength(1)
    const meta = metas[0] as HTMLElement
    const kind = el.querySelector('[data-testid="epic-detail-kind"]')!
    expect(kind.textContent).toBe(epicKindLabel('feature'))
    expect(kind.className).not.toContain('font-mono')
    expect(meta.textContent).toMatch(/ · 2 turns$/)
    expect(meta.textContent).not.toMatch(/3 turns/)
    expect(meta.getAttribute('title')).toContain('opened')
    expect(meta.getAttribute('title')).toContain('tool calls')
    expect(meta.getAttribute('title')).toContain(`session ${session.claudeSessionId}`)
  })

  it('headerStatePhrase gives the design phrase per tone', () => {
    expect(headerStatePhrase('needs', 0, null)).toBe('1 question waiting')
    expect(headerStatePhrase('needs', 1, null)).toBe('1 question waiting')
    expect(headerStatePhrase('needs', 3, null)).toBe('3 questions waiting')
    expect(headerStatePhrase('working', 0, 'now')).toBe('running')
    expect(headerStatePhrase('working', 0, null, 1_000, 1_000 + 180_000)).toBe('started 3m ago')
    expect(headerStatePhrase('waiting', 0, 'now')).toBe('waiting')
    expect(headerStatePhrase('done', 0, '2m ago')).toBe('finished 2m ago')
    expect(headerStatePhrase('done', 0, null)).toBe('finished')
    expect(headerStatePhrase('problem', 0, null)).toBe('a check failed')
  })

  it('renders no context readout in the header', async () => {
    // moved to chat-side-panel-activity
    installWindowApiMock({ branch: 'sm-epic/x', runtimeInfo: { modelAlias: 'opus', modelSource: 'persona', resolvedModelId: 'claude-opus-5', resolvedFrom: 'transcript' } })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj-mv9', 'Ship it', 'feature', undefined, 'architect')
    const el = mount(createElement(EpicDetail, { promptSession: { ...session, developLoop: false, worktree: { dir: '/tmp/wt', branch: 'sm-epic/foo', baseCwd: '/tmp/proj', status: 'active' } } as typeof session }))
    await flushAsync(2)
    const header = el.querySelector('header')!
    for (const id of ['epic-detail-context']) expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
    expect(header.textContent).not.toContain('sm-epic/')
  })

  it('renders "Resume" instead of "Mark completed" for a completed Epic', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Fix the bug', 'bug')
    usePromptSessions.setState({
      sessions: {
        ...usePromptSessions.getState().sessions,
        [session.id]: { ...session, status: 'completed', completedAt: new Date().toISOString() },
      },
    })
    const completed = usePromptSessions.getState().sessions[session.id]

    const el = mount(createElement(EpicDetail, { promptSession: completed }))

    expect(el.querySelector('[data-testid="epic-resume"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="epic-mark-completed"]')).toBeNull()
  })

  it('Resume calls reopenEpic and is disabled + "Resuming…" while pending', async () => {
    installWindowApiMock()
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Fix the bug', 'bug')
    usePromptSessions.setState({
      sessions: {
        ...usePromptSessions.getState().sessions,
        [session.id]: { ...session, status: 'completed', completedAt: new Date().toISOString() },
      },
    })
    const completed = usePromptSessions.getState().sessions[session.id]
    let resolve!: (s: typeof completed) => void
    const reopenEpic = vi
      .spyOn(usePromptSessions.getState(), 'reopenEpic')
      .mockImplementation(() => new Promise((r) => { resolve = r }))

    const el = mount(createElement(EpicDetail, { promptSession: completed }))
    const btn = el.querySelector('[data-testid="epic-resume"]') as HTMLButtonElement
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(reopenEpic).toHaveBeenCalledWith(session.id, 'EpicDetail')
    const pending = el.querySelector('[data-testid="epic-resume"]') as HTMLButtonElement
    expect(pending.disabled).toBe(true)
    expect(pending.textContent).toBe('Resuming…')
    await act(async () => {
      resolve(completed)
    })
    expect((el.querySelector('[data-testid="epic-resume"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('renders no Continue-in-a-fresh-session button for an active or a completed Epic', async () => {
    // Pins the removal of the 'Continue in a fresh session' header button.
    const removedTestId = 'epic-continue-fresh'
    installWindowApiMock()
    const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const active = usePromptSessions.getState().approveProposed(proposed.id)!
    let el = mount(createElement(EpicDetail, { promptSession: active }))
    expect(el.querySelector(`[data-testid="${removedTestId}"]`)).toBeNull()
    expect(el.textContent).not.toContain('Continue in a fresh session')
    act(() => root?.unmount())
    container?.remove()

    el = mount(createElement(EpicDetail, { promptSession: { ...active, status: 'completed', completedAt: new Date().toISOString() } }))
    expect(el.querySelector(`[data-testid="${removedTestId}"]`)).toBeNull()
    expect(el.textContent).not.toContain('Continue in a fresh session')
  })

  it('interleaves chat turns and prd_created events by timestamp in the Discussion view', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            { id: 't-early', role: 'user', text: 'earliest turn', at: 1000 },
            { id: 't-late', role: 'assistant', text: 'latest turn', at: 3000 },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'prd_created',
      causedByEventId: initialEvent.id,
      prdSlug: '5-widget',
    })
    // Force the event's timestamp to sit between the two turns for a
    // deterministic ordering assertion.
    const events = usePromptSessions.getState().events[session.id]
    usePromptSessions.setState({
      events: {
        ...usePromptSessions.getState().events,
        [session.id]: events.map((e) => (e.kind === 'prd_created' ? { ...e, at: new Date(2000).toISOString() } : e)),
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const body = el.querySelector('[data-testid="epic-detail-body"]')!
    expect(body.classList.contains(SESSION_GUTTER_CLASS)).toBe(true)
    expect(body.className).toContain('py-3')
    const wrap = el.querySelector('[data-testid="epic-feed-wrap"]')!
    for (const c of SESSION_COLUMN_CLASS.split(' ')) expect(wrap.classList.contains(c), c).toBe(true)
    // The header is the page's toolbar: same gutter, full pane width, and the size container for DetailMenu.
    const header = el.querySelector('[data-testid="epic-detail"] > header')!
    for (const c of [SESSION_GUTTER_CLASS, '[container-type:inline-size]', 'relative', 'z-10']) expect(header.classList.contains(c), c).toBe(true)
    expect(header.className).not.toContain('max-w-')
    const rendered = Array.from(body.querySelectorAll('[id^="epic-detail-turn-"], [data-testid="epic-prd-event"]'))
    expect(rendered).toHaveLength(3)
    expect(rendered[0].textContent).toContain('earliest turn')
    expect(rendered[1].textContent).toContain('5-widget')
    expect(rendered[2].textContent).toContain('latest turn')
  })

  it('does not double-render an assistant reply as both a chat Turn and a duplicate ResponseEvent', async () => {
    // chat.ts's onComplete handler appends a 'response' PromptSessionEvent
    // (for the cross-Epic "toast if unfocused" signal, promptSessions.ts's
    // mergeAppendedEvent) alongside pushing the real assistant Turn — both
    // land in this Epic's own store. When viewing THIS Epic, the ResponseEvent
    // must be suppressed since the Turn already shows the same text in full;
    // a genuinely out-of-band 'response' (no matching turn) must still render.
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            { id: 't-user', role: 'user', text: 'do the thing', at: 1000 },
            { id: 't-assistant', role: 'assistant', text: 'done — here is the result', at: 2000 },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: 'done — here is the result',
    })
    const tailAfterFirst = usePromptSessions.getState().events[session.id].slice(-1)[0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: tailAfterFirst.id,
      text: 'PRD 9-widget finished: completed. Check Scheduler for details.',
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const turnBubbles = el.querySelectorAll('[id^="epic-detail-turn-"]')
    expect(turnBubbles).toHaveLength(2)
    const responseEvents = el.querySelectorAll('[data-testid="epic-response-event"]')
    expect(responseEvents).toHaveLength(1)
    expect(responseEvents[0].textContent).toContain('PRD 9-widget finished')
    expect(el.textContent).not.toMatch(/done — here is the result.*done — here is the result/s)
  })

  it('does not double-render a long stop-signal assistant reply as both a Turn and a duplicate ResponseEvent', async () => {
    // The surviving assistant Turn may hold the JSONL feed's FULL text
    // (sentinel + questions-JSON tail included, per state/chat.ts's
    // reconciliation rule), while appendResponseEvent persists the
    // stop-signal-stripped `answerBody`, truncated to RESPONSE_EVENT_PREVIEW_MAX
    // (2000) chars with a trailing '…' for a long reply. isDuplicateResponseEvent
    // must match the truncated, stripped ResponseEvent text against the
    // stop-signal-stripped form of the Turn's text, not the raw Turn text.
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    const longBody = 'Here is a very long answer. '.repeat(100) // > 2000 chars
    const fullText = `${longBody}\n\n<<<SM_NEEDS_INPUT>>>\n${JSON.stringify({ questions: ['Deploy to prod now?'] })}`
    const truncatedPreview = `${longBody.slice(0, 2000)}…`

    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            { id: 't-user', role: 'user', text: 'do the thing', at: 1000 },
            { id: 't-assistant', role: 'assistant', text: fullText, at: 2000 },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: truncatedPreview,
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const turnBubbles = el.querySelectorAll('[id^="epic-detail-turn-"]')
    expect(turnBubbles).toHaveLength(2)
    const responseEvents = el.querySelectorAll('[data-testid="epic-response-event"]')
    expect(responseEvents).toHaveLength(0)
  })

  it('tones a response event\'s accessible text by outcome, and falls back to neutral when outcome is absent', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: 'PRD 976-foo finished: failed. Check Scheduler for details.',
      prdSlug: '976-foo',
      outcome: 'failed',
    })
    const tailAfterFirst = usePromptSessions.getState().events[session.id].slice(-1)[0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: tailAfterFirst.id,
      text: 'no outcome on this one',
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const responseEvents = el.querySelectorAll('[data-testid="epic-response-event"]')
    expect(responseEvents).toHaveLength(2)
    expect(responseEvents[0].getAttribute('aria-label')).toBe('PRD 976-foo — failed')
    expect(responseEvents[1].getAttribute('aria-label')).toBeNull()
  })

  it('CORE: a response event with outcome "needs_review" (a grouped scheduler notice) renders amber-tinted and marked as a scheduler notice, distinct from an ordinary completed/failed outcome', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: 'Root-cause report: runs/123/root-cause-980-fix.md',
      prdSlug: '980-fix',
      outcome: 'needs_review',
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const responseEvent = el.querySelector('[data-testid="epic-response-event"]')!
    expect(responseEvent).toBeTruthy()
    expect(responseEvent.querySelector('[data-testid="epic-response-question-marker"]')?.textContent).toContain(
      'Scheduler notice — PRD stopped',
    )
    // AMBER_TEXT/AMBER_TINT (not STATUS_TONE.needs_review's neutral butter pill).
    expect(responseEvent.className).toMatch(/#8e641a/)
    expect(responseEvent.getAttribute('aria-label')).toContain('Scheduler notice from a stopped PRD')
  })

  it('PRD 2950: a response event marked notice "job-not-queued" renders as a distinct amber "build not queued" notice, not prose or the scheduler-notice card', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: 'Competitor matrix background build was not queued: disk full — press it again in Project Home ▸ Tools to retry.',
      notice: 'job-not-queued',
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    expect(el.querySelector('[data-testid="epic-response-event"]')).toBeNull()
    const notice = el.querySelector('[data-testid="epic-job-not-queued-notice"]')!
    expect(notice).toBeTruthy()
    expect(notice.getAttribute('aria-label')).toMatch(/build not queued/i)
    expect(notice.getAttribute('aria-label')).toContain('disk full')
    expect(notice.className).toMatch(/#8e641a/)
    expect(notice.querySelector('[data-testid="epic-job-not-queued-marker"]')?.textContent).toContain('Build not queued')
    expect(notice.querySelector('[data-testid="epic-response-question-marker"]')).toBeNull()
    expect(notice.querySelector('[data-testid="epic-response-event-text"]')?.textContent).toContain('Project Home ▸ Tools')
     expect(el.querySelector('[data-testid="epic-build-result-card"]')).toBeNull()
  })

  it('an owner-comment notice renders as the owner-comment card, not agent prose', async () => {
    installWindowApiMock()
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: 'Please narrow scope',
      notice: 'owner-comment',
      ownerComment: { mode: 'send-back' },
    })
    const el = mount(createElement(EpicDetail, { promptSession: session }))
    const card = el.querySelector('[data-testid="owner-comment-card"]')!
    expect(card).toBeTruthy()
    expect(card.textContent).toContain('Please narrow scope')
    expect(card.textContent).toContain('Your comment — sent back to the sender')
    expect(el.querySelector('[data-testid="epic-response-event"]')).toBeNull()
  })

  it('PRD 3119: build-done / build-failed notices merged from main render as BuildResultCard, keeping notice + buildOutput in the store', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Make a demo video', 'feature')
    usePromptSessions.getState().mergeAppendedEvent('/tmp/proj', session.id, {
      id: 'pevt-done',
      promptSessionId: session.id,
      kind: 'response',
      causedByEventId: null,
      at: new Date(Date.now() + 1000).toISOString(),
      text: 'DONE — Demo Video: “Tour” is saved (30 s · warm). Watch it in Project Home ▸ Videos.',
      prdSlug: '3200-demo-video',
      outcome: 'completed',
      notice: 'build-done',
      buildOutput: { kind: 'video', id: 'tour', title: 'Tour' },
    })
    const stored = usePromptSessions.getState().events[session.id].find((e) => e.id === 'pevt-done')!
    expect(stored.notice).toBe('build-done')
    expect(stored.buildOutput).toEqual({ kind: 'video', id: 'tour', title: 'Tour' })

    const navigated: unknown[] = []
    const onNav = (e: Event) => navigated.push((e as CustomEvent).detail)
    window.addEventListener('sm:navigate', onNav)
    try {
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      const card = el.querySelector('[data-testid="epic-build-result-card"]')!
      expect(card).toBeTruthy()
      expect(card.getAttribute('data-notice')).toBe('build-done')
      expect(el.querySelector('[data-testid="epic-response-event"]')).toBeNull()
      act(() => (el.querySelector('[data-testid="epic-build-result-open"]') as HTMLButtonElement).click())
      expect(navigated).toEqual(['project-home'])
    } finally {
      window.removeEventListener('sm:navigate', onNav)
    }
  })

  it('renders the "closed" event as a terminator rule (EventDivider), not plain centered text', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'closed',
      causedByEventId: initialEvent.id,
      text: 'done',
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const closedEvent = el.querySelector('[data-testid="epic-closed-event"]')!
    expect(closedEvent).toBeTruthy()
    expect(closedEvent.querySelector('[data-testid="event-divider"]')).toBeTruthy()
  })

  it('wires onQuote into the Discussion timeline\'s Turn so its hover Quote button reports the turn text', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [{ id: 't-1', role: 'user', text: 'quote me please', at: 1000 }],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })

    const onQuote = vi.fn()
    const el = mount(createElement(EpicDetail, { promptSession: session, onQuote }))

    const quoteBtn = el.querySelector('[data-testid="chat-turn-quote"]') as HTMLButtonElement
    expect(quoteBtn).not.toBeNull()
    act(() => quoteBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(onQuote).toHaveBeenCalledWith('quote me please')
  })

  it('omits the Quote button entirely when onQuote is not passed', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [{ id: 't-1', role: 'user', text: 'no quote here', at: 1000 }],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    expect(el.querySelector('[data-testid="chat-turn-quote"]')).toBeNull()
  })

  it('renders a needs-input turn as one NeedsYouCard under the shared Claude header', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            {
              id: 't-question',
              role: 'question',
              text: 'Cap at archive depth or extrapolate?',
              questions: ['Cap at archive depth or extrapolate?'],
              at: Date.now(),
            },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const questionCard = el.querySelector('[data-testid="chat-turn-question"]')
    expect(questionCard).not.toBeNull()
    expect(questionCard!.querySelectorAll('[data-testid="chat-needs-you-card"]').length).toBe(1)
    expect(questionCard!.textContent).not.toContain('NEEDS YOUR DECISION')
  })

  it('answering a one-question card by typing and pressing Enter submits the reply through chat.send', async () => {
    const { api } = installWindowApiMock()
    const { useQuestionDrafts } = await import('../../../state/questionDrafts')
    useQuestionDrafts.setState({ drafts: {} })

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            {
              id: 't-question',
              role: 'question',
              text: 'Cap at archive depth or extrapolate?',
              questions: ['Cap at archive depth or extrapolate?'],
              at: Date.now(),
            },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const questionCard = el.querySelector('[data-testid="chat-turn-question"]')!
    const input = questionCard.querySelector<HTMLTextAreaElement>('[data-testid="question-answer-input"]')!
    expect(input).not.toBeNull()

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'Extrapolate')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    expect(api.chat.run).toHaveBeenCalledTimes(1)
    expect(api.chat.run).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: session.id,
        sessionId: session.claudeSessionId,
        prompt: expect.stringContaining('1. Cap at archive depth or extrapolate?\nAnswer: Extrapolate'),
      }),
    )
  })

  it('renders the shared "Claude <age>" header and "you · <age>" caption', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [
            { id: 't-user', role: 'user', text: 'Hello', at: Date.now() },
            { id: 't-assistant', role: 'assistant', text: 'Hi there', at: Date.now() },
          ],
          running: false,
          stream: '',
          queuedPosition: 0,
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    // The user bubble's "you · <age>" caption moved to its title attribute
    // (chat-turn-visuals restyle) — it's no longer in the visible text.
    const userBubble = el.querySelector('[data-testid="chat-turn-user-card"]')!
    expect(userBubble.getAttribute('title')).toContain('you · just now')
    expect(el.querySelector('[data-testid="chat-turn-avatar"]')).not.toBeNull()
    expect(el.textContent).toContain('Claudejust now')
  })

  it('resets the view tab back to Discussion when the Epic changes', async () => {
    installWindowApiMock()

    const sessionA = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Epic A', 'feature')
    const sessionB = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Epic B', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: sessionA }))
    const prdsTab = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.startsWith('PRDs')) as HTMLButtonElement
    act(() => {
      prdsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(el.querySelector('[data-testid="epic-prds-placeholder"]')).not.toBeNull()

    act(() => {
      root!.render(createElement(EpicDetail, { promptSession: sessionB }))
    })
    expect(el.querySelector('[data-testid="epic-prds-placeholder"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-seed-goal"]')).not.toBeNull()
  })

  it('renders the accumulating chat.stream as a live assistant bubble while a turn is in flight', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [{ id: 't-user', role: 'user', text: 'go', at: Date.now() }],
          running: true,
          queuedPosition: 0,
          started: true,
          stream: 'Working on it',
          liveToolUses: [{ id: 'tu-1', kind: 'tool', label: 'Bash' }],
          queue: [],
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const live = el.querySelector('[data-testid="epic-live-turn"]')
    expect(live).not.toBeNull()
    expect(live!.textContent).toContain('Working on it')
    expect(live!.querySelector('[data-testid="chat-fold-tools"]')?.textContent).toContain('Used 1 tool· Bash')
  })

  it('replaces the live bubble with the finished turn on chat:run:complete, with no duplicated text', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [{ id: 't-user', role: 'user', text: 'go', at: Date.now() }],
          running: true,
          queuedPosition: 0,
          started: true,
          stream: 'partial reply',
          liveToolUses: [],
          queue: [],
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    expect(el.querySelector('[data-testid="epic-live-turn"]')).not.toBeNull()

    // Mirrors pushTurn's single atomic transition (chat.ts:350) — the real
    // turn appears and running/stream flip in one set() call.
    act(() => {
      useChat.setState((s) => ({
        chats: {
          ...s.chats,
          [session.id]: {
            ...s.chats[session.id],
            turns: [...s.chats[session.id].turns, { id: 't-final', role: 'assistant', text: 'partial reply done', at: Date.now() }],
            running: false,
            queuedPosition: 0,
            stream: '',
            liveToolUses: [],
          },
        },
      }))
    })

    expect(el.querySelector('[data-testid="epic-live-turn"]')).toBeNull()
    const occurrences = (el.textContent?.match(/partial reply done/g) ?? []).length
    expect(occurrences).toBe(1)
  })

  it('suppresses the empty live bubble while chat:run:queued (queued-position indicator was superseded by EpicQueuePanel)', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [],
          running: true,
          queuedPosition: 2,
          started: true,
          stream: '',
          liveToolUses: [],
          queue: [],
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    expect(el.querySelector('[data-testid="epic-live-turn"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-queued-position"]')).toBeNull()
  })

  it('resets to no live bubble on chat:run:error (stream cleared, running false)', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    useChat.setState({
      chats: {
        [session.id]: {
          turns: [],
          running: true,
          queuedPosition: 0,
          started: true,
          stream: 'streaming when it broke',
          liveToolUses: [{ id: 'tu-1', kind: 'tool', label: 'Bash' }],
          queue: [],
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    expect(el.querySelector('[data-testid="epic-live-turn"]')).not.toBeNull()

    // Mirrors applyError -> pushTurn (chat.ts:713/350): error turn appended,
    // running/stream/liveToolUses reset in the same atomic transition.
    act(() => {
      useChat.setState((s) => ({
        chats: {
          ...s.chats,
          [session.id]: {
            ...s.chats[session.id],
            turns: [...s.chats[session.id].turns, { id: 't-err', role: 'error', text: 'boom', at: Date.now() }],
            running: false,
            queuedPosition: 0,
            stream: '',
            liveToolUses: [],
          },
        },
      }))
    })

    expect(el.querySelector('[data-testid="epic-live-turn"]')).toBeNull()
    expect(el.textContent).not.toContain('streaming when it broke')
  })

  it('keys the live bubble by epic id — switching Epics does not leak the previous partial stream', async () => {
    installWindowApiMock()

    const sessionA = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Epic A', 'feature')
    const sessionB = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Epic B', 'feature')
    useChat.setState({
      chats: {
        [sessionA.id]: {
          turns: [],
          running: true,
          queuedPosition: 0,
          started: true,
          stream: "Epic A's in-flight stream",
          liveToolUses: [],
          queue: [],
        } as any,
      },
    })

    const el = mount(createElement(EpicDetail, { promptSession: sessionA }))
    expect(el.textContent).toContain("Epic A's in-flight stream")

    act(() => {
      root!.render(createElement(EpicDetail, { promptSession: sessionB }))
    })

    expect(el.textContent).not.toContain("Epic A's in-flight stream")
    expect(el.querySelector('[data-testid="epic-live-turn"]')).toBeNull()
  })

  it.each([
    { name: 'green "completed"', slug: '5-widget', status: 'completed', validation: undefined, words: ['completed'], tone: 'bg-sage' },
    { name: 'yellow "needs review"', slug: '6-widget', status: 'needs_review', validation: undefined, words: ['needs review'], tone: 'bg-butter' },
    { name: 'red "failed"', slug: '7-widget', status: 'failed', validation: undefined, words: ['failed'], tone: 'bg-accent' },
    { name: 'verified green', slug: '974-verified-widget', status: 'completed', validation: 'verified', words: ['verified'], tone: 'bg-sage' },
    { name: 'refuted red', slug: '976-refuted-widget', status: 'completed', validation: 'refuted', words: ['refuted'], tone: 'bg-accent' },
  ])('dispatched-PRD chip tone: $name for job status $status / validation $validation', async ({ slug, status, validation, words, tone }) => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'prd_created',
      causedByEventId: initialEvent.id,
      prdSlug: slug,
    })
    if (validation) {
      const afterCreate = usePromptSessions.getState().events[session.id].slice(-1)[0]
      usePromptSessions.getState().appendPromptSessionEvent(session.id, {
        kind: 'response',
        causedByEventId: afterCreate.id,
        text: `PRD ${slug} finished: completed. Check Scheduler for details.`,
        prdSlug: slug,
        outcome: 'completed',
        validation,
      } as any)
    }
    useScheduleState.setState({ snapshot: { jobs: [{ slug, status } as any] } as any, loaded: true })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const chip = el.querySelector('[data-testid="epic-prd-event"] button')!
    for (const w of words) {
      expect(chip.getAttribute('title')).toContain(w)
      expect(chip.getAttribute('aria-label')).toContain(w)
    }
    expect(chip.className).toContain(tone)
  })

  it('falls back to the neutral "ready to run" tone with no crash when the PRD has no matching queue job', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'prd_created',
      causedByEventId: initialEvent.id,
      prdSlug: '8-archived-widget',
    })
    useScheduleState.setState({ snapshot: { jobs: [] } as any, loaded: true })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const chip = el.querySelector('[data-testid="epic-prd-event"] button')!
    expect(chip.getAttribute('title')).toContain('ready to run')
    expect(chip.getAttribute('aria-label')).toContain('ready to run')
    expect(chip.className).toContain('bg-bg')
  })

  it.each([
    { name: 'completed validate PRD', slug: '3441-validate-continue-in-fresh-session', outcome: 'completed', verdict: undefined, withJob: false, word: 'completed', tone: 'bg-sage' },
    { name: 'completed PRD, verified verdict', slug: '3309-external-ref-schema', outcome: 'completed', verdict: 'verified' as const, withJob: false, word: 'verified', tone: 'bg-sage' },
    { name: 'completed PRD, refuted verdict', slug: '3309-external-ref-schema', outcome: 'completed', verdict: 'refuted' as const, withJob: false, word: 'refuted', tone: 'bg-accent' },
    { name: 'completed PRD, no verdict yet', slug: '3309-external-ref-schema', outcome: 'completed', verdict: undefined, withJob: false, word: 'claimed', tone: undefined },
    { name: 'failed PRD', slug: '3309-external-ref-schema', outcome: 'failed', verdict: undefined, withJob: false, word: 'failed', tone: 'bg-accent' },
    { name: 'needs_review PRD', slug: '3309-external-ref-schema', outcome: 'needs_review', verdict: undefined, withJob: false, word: 'needs review', tone: 'bg-butter' },
    { name: 'failed validate PRD', slug: '3441-validate-continue-in-fresh-session', outcome: 'failed', verdict: undefined, withJob: false, word: 'failed', tone: 'bg-accent' },
    { name: 'queue row present wins over a different outcome', slug: '3309-external-ref-schema', outcome: 'failed', verdict: undefined, withJob: true, word: 'running', tone: undefined },
    { name: 'validate PRD with queue row present is unchanged', slug: '3441-validate-continue-in-fresh-session', outcome: 'completed', verdict: undefined, withJob: true, word: 'running', tone: undefined },
  ])('PRD 3466: a dispatched-PRD row falls back to its finish outcome when the queue row is gone — $name', async ({ slug, outcome, verdict, withJob, word, tone }) => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const append = (e: any) => {
      const prev = usePromptSessions.getState().events[session.id].slice(-1)[0]
      usePromptSessions.getState().appendPromptSessionEvent(session.id, { causedByEventId: prev.id, ...e })
    }
    const bare = slug.replace(/^\d+-/, '')
    append({ kind: 'prd_created', prdSlug: slug })
    append({ kind: 'response', text: `PRD ${slug} finished: ${outcome}. Check Scheduler for details.`, prdSlug: slug, outcome, validation: 'unvalidated', agentType: bare.startsWith('validate-') ? 'validator' : 'dev-lead' })
    if (verdict) append({ kind: 'response', text: `Validation ${verdict.toUpperCase()}: ${bare}`, prdSlug: bare, outcome: 'completed', validation: verdict })
    useScheduleState.setState({ snapshot: { jobs: withJob ? [{ slug, status: 'running' } as any] : [] } as any, loaded: true })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const chip = el.querySelector('[data-testid="epic-prd-event"] button')!
    expect(chip.getAttribute('title')).toContain(word)
    expect(chip.getAttribute('aria-label')).toContain(word)
    expect(chip.getAttribute('title')).not.toContain('ready to run')
    if (tone) expect(chip.className).toContain(tone)
    if (word === 'claimed') expect(chip.className).not.toContain('bg-sage')
  })

  it('CORE (PRD 987): the dispatched-PRD chip renders the CLAIMED tone — never green — when the job self-reports completed but the Epic has not yet verified it', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'prd_created',
      causedByEventId: initialEvent.id,
      prdSlug: '972-claimed-widget',
    })
    const afterCreate = usePromptSessions.getState().events[session.id].slice(-1)[0]
    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: afterCreate.id,
      text: 'PRD 972-claimed-widget finished: completed. Check Scheduler for details.',
      prdSlug: '972-claimed-widget',
      outcome: 'completed',
      validation: 'unvalidated',
    })
    useScheduleState.setState({
      snapshot: { jobs: [{ slug: '972-claimed-widget', status: 'completed' } as any] } as any,
      loaded: true,
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const chip = el.querySelector('[data-testid="epic-prd-event"] button')!
    expect(chip.getAttribute('title')).toContain('claimed')
    expect(chip.getAttribute('title')).toContain('not yet verified')
    expect(chip.getAttribute('aria-label')).toContain('claimed')
    expect(chip.className).not.toContain('bg-sage')
  })

  it.each([
    { name: 'verified', verdict: 'verified' as const, withJob: true, word: 'verified', tone: 'bg-sage' },
    { name: 'refuted', verdict: 'refuted' as const, withJob: true, word: 'refuted', tone: 'bg-accent' },
    { name: 'no verdict (unvalidated)', verdict: undefined, withJob: true, word: 'claimed', tone: undefined },
    { name: 'verified, queue row gone', verdict: 'verified' as const, withJob: false, word: 'verified', tone: 'bg-sage' },
    { name: 'refuted, queue row gone', verdict: 'refuted' as const, withJob: false, word: 'refuted', tone: 'bg-accent' },
    { name: 'no verdict, queue row gone', verdict: undefined, withJob: false, word: 'claimed', tone: undefined },
  ])('PRD 3457: a dispatched-PRD row takes its status from a bare-slug verdict event — $name', async ({ verdict, withJob, word, tone }) => {
    installWindowApiMock()

    const slug = '3309-external-ref-schema'
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const append = (e: any) => {
      const prev = usePromptSessions.getState().events[session.id].slice(-1)[0]
      usePromptSessions.getState().appendPromptSessionEvent(session.id, { causedByEventId: prev.id, ...e })
    }
    append({ kind: 'prd_created', prdSlug: slug })
    append({ kind: 'response', text: `PRD ${slug} finished: completed. Check Scheduler for details.`, prdSlug: slug, outcome: 'completed', validation: 'unvalidated', agentType: 'dev-lead' })
    if (verdict) append({ kind: 'response', text: `Validation ${verdict.toUpperCase()}: external-ref-schema`, prdSlug: 'external-ref-schema', outcome: 'completed', validation: verdict })
    useScheduleState.setState({ snapshot: { jobs: withJob ? [{ slug, status: 'completed' } as any] : [] } as any, loaded: true })

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const chip = el.querySelector('[data-testid="epic-prd-event"] button')!
    expect(chip.getAttribute('title')).toContain(word)
    expect(chip.getAttribute('aria-label')).toContain(word)
    if (tone) expect(chip.className).toContain(tone)
    if (!verdict && withJob) expect(chip.className).not.toContain('bg-sage')
  })

  it.each([
    { validation: 'unvalidated', slug: '972-claimed' },
    { validation: 'verified', slug: '974-verified' },
    { validation: 'refuted', slug: '976-refuted' },
  ])('response event with outcome completed / validation $validation renders the right accessible label and tone', async ({ validation, slug }) => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const initialEvent = usePromptSessions.getState().events[session.id][0]

    usePromptSessions.getState().appendPromptSessionEvent(session.id, {
      kind: 'response',
      causedByEventId: initialEvent.id,
      text: `PRD ${slug} finished: completed. Check Scheduler for details.`,
      prdSlug: slug,
      outcome: 'completed',
      validation,
    } as any)

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const label = el.querySelector('[data-testid="epic-response-event"]')!.getAttribute('aria-label')
    const cls = el.querySelector('[data-testid="epic-response-event"]')!.className
    if (validation === 'unvalidated') {
      // CORE (PRD 987): CLAIMED tone, never plain "completed"
      expect(label).toContain('claimed')
      expect(label).toContain('not yet verified')
      expect(label).not.toBe('PRD 972-claimed — completed')
    } else {
      expect(label).toBe(`PRD ${slug} — ${validation}`)
      expect(cls).toContain(validation === 'verified' ? 'bg-sage' : 'bg-accent')
    }
  })

  it('shows the goal as seed context with no crash when there are no chat turns yet', async () => {
    installWindowApiMock()

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'A brand new Epic with no turns', 'discussion')

    const el = mount(createElement(EpicDetail, { promptSession: session }))

    const seed = el.querySelector('[data-testid="epic-seed-goal"]')
    expect(seed).not.toBeNull()
    expect(seed!.textContent).toContain('A brand new Epic with no turns')
  })

  describe('inbound proposal card in the empty proposed Epic', () => {
    const PROPOSAL = {
      motivation: 'Contract drift.',
      originAsk: null,
      plan: ['Step one'],
      acceptanceCriteria: ['AC one'],
      outOfScope: [],
      series: null,
    }
    const proposed = async (source?: unknown) => {
      installWindowApiMock()
      const base = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Inbound title', 'discussion')
      return { ...base, status: 'proposed', source } as typeof base
    }
    const inboundSource = (proposal?: unknown) => ({
      producer: 'cross-project-feedback',
      fromCwd: '/home/u/Projects/sender',
      ...(proposal ? { proposal } : {}),
    })

    it('renders the proposal card instead of epic-seed-goal for a proposed inbound Epic', async () => {
      const session = await proposed(inboundSource(PROPOSAL))
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="inbound-proposal-card"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-seed-goal"]')).toBeNull()
    })

    it('still renders epic-seed-goal for a proposed local Epic', async () => {
      const session = await proposed(undefined)
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="epic-seed-goal"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="inbound-proposal-card"]')).toBeNull()
    })

    it('renders the legacy report for an inbound Epic without a structured proposal', async () => {
      const session = await proposed(inboundSource())
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="inbound-proposal-report"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-seed-goal"]')).toBeNull()
    })
  })

  describe('started-by-script tag', () => {
    const withSource = async (source?: unknown) => {
      installWindowApiMock()
      const base = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Started title', 'discussion')
      return { ...base, source } as typeof base
    }
    it('shows the pipeline, the bare label, and nothing for a human Epic', async () => {
      const a = await withSource({ startedBy: { kind: 'script', route: 'macro_press', caller: { pipeline: 'blog_publish', runId: 'r1' } } })
      let el = mount(createElement(EpicDetail, { promptSession: a }))
      expect(el.querySelector('[data-testid="epic-started-by"]')?.textContent).toBe('Started by script: blog_publish')
      act(() => root!.unmount())
      el.remove()
      const b = await withSource({ startedBy: { kind: 'script', route: 'macro_press' } })
      el = mount(createElement(EpicDetail, { promptSession: b }))
      expect(el.querySelector('[data-testid="epic-started-by"]')?.textContent).toBe('Started by script')
      act(() => root!.unmount())
      el.remove()
      const c = await withSource(undefined)
      el = mount(createElement(EpicDetail, { promptSession: c }))
      expect(el.querySelector('[data-testid="epic-started-by"]')).toBeNull()
    })
  })

  describe('chat header (chat-header-rework)', () => {
    it('StatusPill reads needs for an open question and done for a completed Epic', async () => {
      installWindowApiMock()
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      useChat.setState({
        chats: { [session.id]: { turns: [], running: false, stream: '', queuedPosition: 0, ticketHistory: [{ id: 'q1', status: 'needs-input', text: 'which one?', prompt: 'which one?', at: 1 }] } as any },
      })
      let el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="chat-status-pill-needs"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-detail-meta-line"]')!.textContent).toMatch(/· 1 question waiting · 0 turns$/)
      act(() => root?.unmount())
      container?.remove()

      useChat.setState({ chats: {} })
      const done = { ...session, status: 'completed' } as typeof session
      usePromptSessions.setState({ sessions: { ...usePromptSessions.getState().sessions, [session.id]: done } })
      el = mount(createElement(EpicDetail, { promptSession: done }))
      expect(el.querySelector('[data-testid="chat-status-pill-done"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-resume"]')).not.toBeNull()
    })

    it('reads needs from an open feed question with empty ticketHistory', async () => {
      installWindowApiMock()
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      useChat.setState({
        chats: { [session.id]: { turns: [{ id: 'q1', role: 'question', text: 'which one?', at: 1 }], running: false, stream: '', queuedPosition: 0, liveToolUses: [], ticketHistory: [] } as any },
      })
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="chat-status-pill-needs"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-detail-state-phrase"]')!.textContent).toContain('1 question waiting')
    })

    describe('working phrase', () => {
      const NOW = Date.parse('2026-12-18T12:00:00Z')
      beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
      afterEach(() => { vi.useRealTimers() })
      const runWith = async (extra: Record<string, unknown>) => {
        installWindowApiMock()
        const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
        const session = usePromptSessions.getState().approveProposed(proposed.id)!
        useChat.setState({
          chats: { [session.id]: { turns: [], running: true, stream: '', queuedPosition: 0, liveToolUses: [], ticketHistory: [], ...extra } as any },
        })
        const el = mount(createElement(EpicDetail, { promptSession: session }))
        return el.querySelector('[data-testid="epic-detail-state-phrase"]')!.textContent
      }
      it('uses the active ticket start', async () => {
        expect(await runWith({ activeTicket: { id: 't', status: 'running', text: 'x', prompt: 'x', at: NOW - 600_000, startedAt: NOW - 180_000 } })).toContain('started 3m ago')
      })
      it('falls back to the earliest tool start', async () => {
        expect(await runWith({ liveToolUses: [
          { id: 'a', kind: 'bash', label: 'a', startedAt: NOW - 300_000 },
          { id: 'b', kind: 'bash', label: 'b', startedAt: NOW - 60_000 },
        ] })).toContain('started 5m ago')
      })
      it('reads running with no start time', async () => {
        const text = await runWith({})
        expect(text).toContain('running')
        expect(text).not.toContain('started')
      })
    })

    it('renders DetailMenu, no verbosity dial, no hidden-events divider', async () => {
      installWindowApiMock()
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('header [data-testid="chat-detail-menu"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-verbosity-dial"]')).toBeNull()
      expect(el.querySelector('[data-testid="epic-hidden-events-divider"]')).toBeNull()
    })

    it('Activity button sits before Mark completed and opens the side panel Activity tab', async () => {
      installWindowApiMock()
      const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const session = usePromptSessions.getState().approveProposed(proposed.id)!
      const el = mount(withPanel(session))
      expect(el.querySelector('[data-testid="side-panel"]')).toBeNull()
      const btn = el.querySelector('[data-testid="epic-activity-open"]') as HTMLButtonElement
      expect(btn).not.toBeNull()
      const mark = el.querySelector('[data-testid="epic-mark-completed"]')!
      expect(btn.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      act(() => btn.click())
      expect(el.querySelector('[data-testid="side-panel"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="chat-activity"]')).not.toBeNull()
      act(() => (el.querySelector('[data-testid="side-panel-close"]') as HTMLButtonElement).click())
      expect(el.querySelector('[data-testid="side-panel"]')).toBeNull()
    })

    it('each session keeps its own panel tabs when another one is opened and back', async () => {
      installWindowApiMock()
      const make = async (goal: string) => {
        const p = await usePromptSessions.getState().createPromptSession('/tmp/proj', goal, 'feature')
        return usePromptSessions.getState().approveProposed(p.id)!
      }
      const a = await make('First one')
      const b = { ...(await make('Second one')), id: 'other-session' }
      const el = mount(withPanel(a))
      act(() => useChatPanelStore.getState().openItem(a.id, { id: '/x.png', label: 'x.png', kind: 'image', path: '/x.png' }))
      expect(el.querySelector('[data-testid="chat-panel-image"]')).not.toBeNull()
      act(() => root!.render(withPanel(b)))
      expect(el.querySelector('[data-testid="side-panel-tab-/x.png"]')).toBeNull()
      expect(el.querySelector('[data-testid="side-panel-tab-artifacts"]')!.getAttribute('aria-selected')).toBe('true')
      act(() => root!.render(withPanel(a)))
      expect(el.querySelector('[data-testid="chat-panel-image"]')).not.toBeNull()
    })

    it('on its own it renders no panel, and a new session id remounts the detail', async () => {
      installWindowApiMock()
      const p = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const a = usePromptSessions.getState().approveProposed(p.id)!
      const el = mount(createElement(EpicDetail, { promptSession: a }))
      act(() => useChatPanelStore.getState().openTab(a.id, 'activity'))
      for (const id of ['side-panel', 'chat-activity', 'epic-activity-open']) {
        expect(el.querySelector(`[data-testid="${id}"]`)).toBeNull()
      }
      const node = el.querySelector('[data-testid="epic-detail"]')
      act(() => root!.render(createElement(EpicDetail, { promptSession: { ...a } })))
      expect(el.querySelector('[data-testid="epic-detail"]')).toBe(node)
      act(() => root!.render(createElement(EpicDetail, { promptSession: { ...a, id: 'other-session' } })))
      expect(el.querySelector('[data-testid="epic-detail"]')).not.toBe(node)
    })

    it('About this session holds the agent, develop-loop, branch, worktree and context chips (not the header)', async () => {
      installWindowApiMock({ branch: 'main' })
      const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const approved = usePromptSessions.getState().approveProposed(proposed.id)!
      const session = { ...approved, agentType: 'dev-lead', developLoop: false } as typeof approved
      const el = mount(withPanel(session))
      await act(async () => { await flushAsync() })
      const header = el.querySelector('header')!
      for (const id of ['epic-agent-tag', 'epic-develop-loop-off-chip', 'epic-worktree-chip']) {
        expect(header.querySelector(`[data-testid="${id}"]`)).toBeNull()
      }
      act(() => (el.querySelector('[data-testid="epic-activity-open"]') as HTMLButtonElement).click())
      await act(async () => { await flushAsync() })
      const about = el.querySelector('[data-testid="chat-activity-about"]')!
      expect(about.textContent).toContain('About this session')
      expect(about.querySelector('[data-testid="epic-agent-tag"]')).not.toBeNull()
      expect(about.querySelector('[data-testid="epic-develop-loop-off-chip"]')).not.toBeNull()
      expect(about.querySelector('[data-testid="epic-worktree-chip"]')).not.toBeNull()
    })

    async function contextChip(usage?: { lastContext: number | null; contextWindow?: number | null }) {
      installWindowApiMock()
      const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const session = usePromptSessions.getState().approveProposed(proposed.id)!
      useChat.setState({
        chats: {
          [session.id]: { turns: [], running: false, queuedPosition: 0, started: false, stream: '', liveToolUses: [], queue: [], activeTicket: null, ticketHistory: [] },
        },
      })
      if (usage) useEpicUsage.setState({ usage: { [session.id]: { inputTokens: 1, outputTokens: 1, ...usage } } })
      const el = mount(withPanel(session))
      await act(async () => { await flushAsync() })
      act(() => (el.querySelector('[data-testid="epic-activity-open"]') as HTMLButtonElement).click())
      await act(async () => { await flushAsync() })
      expect(el.querySelector('[data-testid="chat-activity-about"]')).not.toBeNull()
      return el.querySelector('[data-testid="epic-detail-context"]')
    }

    it('context chip shows the percentage with a tone, and points to a New Session only at level high', async () => {
      const high = (await contextChip({ lastContext: 300_000, contextWindow: 400_000 }))!
      expect(high.textContent).toBe('context 75%')
      expect(high.className).toBe('text-delta-bad')
      expect(high.getAttribute('title')).toContain('300K of 400K')
      expect(high.getAttribute('title')).toContain('new work is better in a New Session')
      act(() => root?.unmount())
      container?.remove()

      const caution = (await contextChip({ lastContext: 168_000, contextWindow: 400_000 }))!
      expect(caution.textContent).toBe('context 42%')
      expect(caution.className).toBe('text-honey-dark')
      expect(caution.getAttribute('title')).toContain('168K of 400K')
      expect(caution.getAttribute('title')).not.toContain('New Session')
    })

    it('context chip falls back to the token count with no tone when the window is unknown', async () => {
      const chip = (await contextChip({ lastContext: 168_000 }))!
      expect(chip.textContent).toBe('context 168K')
      expect(chip.className).toBe('')
    })

    it('renders no context chip without a token count', async () => {
      expect(await contextChip({ lastContext: null, contextWindow: 400_000 })).toBeNull()
    })
  })

  describe('Epic-intake AIM card (PRD session-chat-conversion-into-simplified-chat)', () => {
    it('CORE: renders the first turn as the AIM briefing card when the Epic carries composeEpicIntake sections', async () => {
      installWindowApiMock()

      const openingPrompt = 'You are acting as the "debugger" agent: desc.\n\nGoal: Fix it\n\nDetails.'
      const session = await usePromptSessions.getState().createPromptSession(
        '/tmp/proj',
        'Fix it',
        'bug',
        undefined,
        undefined,
        openingPrompt,
        [
          { kind: 'actor', label: 'Actor', text: 'You are acting as the "debugger" agent: desc.', source: 'debugger' },
          { kind: 'goal', label: 'Goal', text: 'Goal: Fix it\n\nDetails.' },
        ],
      )
      useChat.setState({
        chats: {
          [session.id]: {
            turns: [{ id: 't-first', role: 'user', text: openingPrompt, at: 1000 }],
            running: false,
            stream: '',
            queuedPosition: 0,
          } as any,
        },
      })

      const el = mount(createElement(EpicDetail, { promptSession: session }))

      expect(el.querySelector('[data-testid="epic-intake-card"]')).not.toBeNull()
      // The flat fallback bubble's own footer marker must NOT also render —
      // this turn is replaced by the card, not wrapped by both.
      expect(el.querySelector('[data-testid="chat-turn-user-footer"]')).toBeNull()
    })

    it('EDGE: falls back to the flat-text Turn bubble when the Epic has no `sections` field (a pre-existing Epic)', async () => {
      installWindowApiMock()

      // createPromptSession with no openingPrompt/sections args mirrors every
      // Epic minted before this PRD — the field is simply absent on the
      // record, not present-but-empty.
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Fix it', 'bug')
      expect(session.sections).toBeUndefined()

      useChat.setState({
        chats: {
          [session.id]: {
            turns: [{ id: 't-first', role: 'user', text: 'Fix it', at: 1000 }],
            running: false,
            stream: '',
            queuedPosition: 0,
          } as any,
        },
      })

      const el = mount(createElement(EpicDetail, { promptSession: session }))

      expect(el.querySelector('[data-testid="epic-intake-card"]')).toBeNull()
      expect(el.querySelector('[data-testid="chat-turn-user-footer"]')).not.toBeNull()
      expect(el.textContent).toContain('Fix it')
    })

    it('EDGE: a non-first user turn never renders as the AIM card even when the Epic carries sections', async () => {
      installWindowApiMock()

      const session = await usePromptSessions.getState().createPromptSession(
        '/tmp/proj',
        'Fix it',
        'bug',
        undefined,
        undefined,
        'Goal: Fix it',
        [{ kind: 'goal', label: 'Goal', text: 'Goal: Fix it' }],
      )
      useChat.setState({
        chats: {
          [session.id]: {
            turns: [
              { id: 't-first', role: 'user', text: 'Goal: Fix it', at: 1000 },
              { id: 't-second', role: 'user', text: 'A follow-up message', at: 2000 },
            ],
            running: false,
            stream: '',
            queuedPosition: 0,
          } as any,
        },
      })

      const el = mount(createElement(EpicDetail, { promptSession: session }))

      const cards = el.querySelectorAll('[data-testid="epic-intake-card"]')
      expect(cards).toHaveLength(1)
      expect(el.textContent).toContain('A follow-up message')
    })
  })

  describe('background-build status (job-macro Epic)', () => {
    async function mountWithMacros(macros: Array<{ id: string; job?: unknown }>) {
      installWindowApiMock()
      const { __resetMacrosCacheForTests } = await import('../../../lib/useMacros')
      __resetMacrosCacheForTests()
      ;(window as any).api.macros = { list: vi.fn().mockResolvedValue(macros), onChanged: vi.fn(() => () => {}) }
      const openingPrompt = 'Goal: Demo video'
      const proposed = await usePromptSessions.getState().createPromptSession(
        '/tmp/proj', 'Demo Video', 'feature', undefined, undefined, openingPrompt,
        [{ kind: 'goal', label: 'Goal', text: openingPrompt }],
      )
      const active = usePromptSessions.getState().approveProposed(proposed.id)!
      const session = { ...active, source: { producer: 'new-epic-ui' as const, macroId: 'builtin-demo-video' } }
      useChat.setState({
        chats: { [session.id]: { turns: [{ id: 't-first', role: 'user', text: openingPrompt, at: 1000 }], running: false, stream: '', queuedPosition: 0 } as any },
      })
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      return el
    }

    it('shows the queuing status and the background-build caption for a job-macro Epic', async () => {
      const el = await mountWithMacros([{ id: 'builtin-demo-video', job: { estimateMinutes: 30, artifactPaths: [] } }])
      expect(el.querySelector('[data-testid="epic-background-build-status"]')?.textContent).toContain('Queuing the background build…')
      expect(el.textContent).toContain('Sent to the background build — not part of the conversation')
    })

    it('keeps the Discussion unchanged when the source macro has no job', async () => {
      const el = await mountWithMacros([{ id: 'builtin-demo-video' }])
      expect(el.querySelector('[data-testid="epic-background-build-status"]')).toBeNull()
      expect(el.textContent).toContain('Sent to the agent at start — not part of the conversation')
    })
  })

  describe('question card state (PRD 3087)', () => {
    const chatWith = (id: string, turns: unknown[]) =>
      useChat.setState({ chats: { [id]: { turns, running: false, stream: '', queuedPosition: 0 } as any } })

    it('an answered question renders the Answered chip and no answer input', async () => {
      installWindowApiMock()
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const now = Date.now()
      chatWith(session.id, [
        { id: 'q1', role: 'question', text: 'Which option?', at: now - 20_000 },
        { id: 'u1', role: 'user', text: 'option B', at: now - 10_000 },
      ])
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="question-card-answered"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="question-answer-input"]')).toBeNull()
    })

    it('a trailing question renders the answer input', async () => {
      installWindowApiMock()
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const now = Date.now()
      chatWith(session.id, [
        { id: 'u0', role: 'user', text: 'do it', at: now - 20_000 },
        { id: 'q2', role: 'question', text: 'Which option?', at: now - 10_000 },
      ])
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(el.querySelector('[data-testid="question-answer-input"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="question-card-answered"]')).toBeNull()
    })
  })

  describe('updates fold (PRD 5870)', () => {
    async function mountThree(level: 'standard' | 'detail') {
      installWindowApiMock()
      const { useChatPrefs } = await import('../../../state/chatPrefs')
      useChatPrefs.setState({ verbosity: level, perProject: {} })
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      let prev = usePromptSessions.getState().events[session.id][0].id
      for (const [kind, extra] of [
        ['prd_created', { prdSlug: '7-a' }],
        ['response', { text: 'PRD 7-a finished', outcome: 'completed' }],
        ['response', { text: 'Validator verified 7-a', validation: 'verified' }],
      ] as const) {
        usePromptSessions.getState().appendPromptSessionEvent(session.id, { kind, causedByEventId: prev, ...extra } as never)
        const evs = usePromptSessions.getState().events[session.id]
        prev = evs[evs.length - 1].id
      }
      return mount(createElement(EpicDetail, { promptSession: session }), { expandUpdates: false })
    }

    it('3 events fold into one closed "3 updates" line at standard; a row click reveals its card', async () => {
      const el = await mountThree('standard')
      const folds = el.querySelectorAll('[data-testid="chat-fold-updates"]')
      expect(folds).toHaveLength(1)
      expect(folds[0].textContent).toContain('3 updates')
      expect(folds[0].textContent).toContain('Validator verified 7-a')
      expect(folds[0].getAttribute('aria-expanded')).toBe('false')
      expect(el.querySelector('[data-testid="epic-prd-event"]')).toBeNull()
      act(() => (folds[0] as HTMLButtonElement).click())
      const rows = el.querySelectorAll('[data-testid="epic-update-row"]')
      expect(rows).toHaveLength(3)
      expect(el.querySelector('[data-testid="epic-prd-event"]')).toBeNull()
      act(() => (rows[0] as HTMLButtonElement).click())
      expect(el.querySelector('[data-testid="epic-prd-event"]')).not.toBeNull()
    })

    it('the fold starts open at detail', async () => {
      const el = await mountThree('detail')
      const fold = el.querySelector('[data-testid="chat-fold-updates"]')!
      expect(fold.getAttribute('aria-expanded')).toBe('true')
      expect(el.querySelectorAll('[data-testid="chat-fold-timeline-row"]')).toHaveLength(3)
    })
  })

  describe('raw level (PRD 5871)', () => {
    async function setup(level: 'standard' | 'raw', turns: unknown[]) {
      installWindowApiMock()
      const { useChatPrefs } = await import('../../../state/chatPrefs')
      useChatPrefs.setState({ verbosity: level, perProject: {} })
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      let prev = usePromptSessions.getState().events[session.id][0].id
      for (const [kind, extra] of [
        ['prd_created', { prdSlug: '7-a' }],
        ['response', { text: 'PRD 7-a finished', outcome: 'completed' }],
        ['response', { text: 'refuted 7-a', validation: 'refuted' }],
      ] as const) {
        usePromptSessions.getState().appendPromptSessionEvent(session.id, { kind, causedByEventId: prev, ...extra } as never)
        const evs = usePromptSessions.getState().events[session.id]
        prev = evs[evs.length - 1].id
      }
      useChat.setState({ chats: { [session.id]: { turns, running: false, stream: '', queuedPosition: 0 } as any } })
      return { el: mount(createElement(EpicDetail, { promptSession: session })), useChatPrefs }
    }
    const now = Date.now()
    const turns = [
      { id: 'u0', role: 'user', text: 'do it', at: now - 30_000 },
      { id: 'e0', role: 'event', kind: 'mode', text: 'mode', at: now - 25_000 },
      { id: 'a0', role: 'assistant', text: 'done', at: now - 20_000 },
      { id: 'q1', role: 'question', text: 'Which option?', at: now - 10_000 },
    ]

    it('at raw renders one RawLog row per turn + event, plus the open question card', async () => {
      const { el } = await setup('raw', turns)
      expect(el.querySelector('[data-testid="chat-raw-log"]')).not.toBeNull()
      expect(el.querySelectorAll('[data-testid="chat-raw-row"]')).toHaveLength(turns.length + 3)
      expect(el.querySelector('[data-testid="question-answer-input"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-composer"], textarea')).not.toBeNull()
    })

    it('at raw the open question wrapper is the next sibling of its raw row', async () => {
      const later = [
        { id: 'u0', role: 'user', text: 'do it', at: now - 30_000 },
        { id: 'q1', role: 'question', text: 'Which option?', at: now - 20_000 },
        { id: 'e9', role: 'event', kind: 'mode', text: 'later', at: now - 10_000 },
      ]
      const { el } = await setup('raw', later)
      const wrap = el.querySelector('#epic-detail-turn-q1') as HTMLElement
      expect(wrap).not.toBeNull()
      expect(wrap.className).toContain('min-w-0')
      const prev = wrap.previousElementSibling as HTMLElement
      expect(prev.getAttribute('data-testid')).toBe('chat-raw-row')
      expect(prev.textContent).toContain('Which option?')
      expect(wrap.nextElementSibling?.getAttribute('data-testid')).toBe('chat-raw-row')
    })

    it('at raw an answered question renders the raw row only', async () => {
      const { el } = await setup('raw', [...turns, { id: 'u2', role: 'user', text: 'B', at: now - 5_000 }])
      expect(el.querySelector('[data-testid="question-answer-input"]')).toBeNull()
      expect(el.querySelector('[data-testid="question-card-answered"]')).toBeNull()
    })

    it('at raw a running chat renders no live card; live stream + tool are raw rows', async () => {
      const { el } = await setup('raw', turns)
      const id = Object.keys(useChat.getState().chats)[0]
      act(() => {
        useChat.setState({ chats: { [id]: { turns, running: true, stream: 'thinking out loud', queuedPosition: 0, liveToolUses: [{ id: 'tu-live', kind: 'tool', label: 'Read', detail: 'src/a.ts' }], ticketHistory: [] } as any } })
      })
      expect(el.querySelector('[data-testid="epic-live-turn"]')).toBeNull()
      const rows = Array.from(el.querySelectorAll('[data-testid="chat-raw-row"]')) as HTMLElement[]
      expect(rows).toHaveLength(turns.length + 3 + 2)
      expect(rows[rows.length - 2].textContent).toContain('thinking out loud')
      expect(rows[rows.length - 1].textContent).toContain('Read(src/a.ts)')
    })

    it('at standard RawLog is absent', async () => {
      const { el } = await setup('standard', turns)
      expect(el.querySelector('[data-testid="chat-raw-log"]')).toBeNull()
    })

    it('Show raw switches the level to raw', async () => {
      const { el, useChatPrefs } = await setup('standard', turns.slice(0, 3))
      const menu = el.querySelector('[data-testid="chat-message-menu"]') as HTMLButtonElement
      expect(menu).not.toBeNull()
      act(() => menu.click())
      act(() => (el.querySelector('[data-testid="chat-message-menu-raw"]') as HTMLButtonElement).click())
      expect(useChatPrefs.getState().perProject['/tmp/proj']).toBe('raw')
      expect(el.querySelector('[data-testid="chat-raw-log"]')).not.toBeNull()
    })
  })

  describe('brief + summary levels (PRD 5872)', () => {
    async function setup(level: 'brief' | 'summary', turns: unknown[], exchanges: unknown[] = [], prds: string[] = []) {
      const { listPrds } = installWindowApiMock()
      // hydrate() also lists exchanges (turning them into turns); only the summary hook asks for 500.
      ;(window as any).api.exchanges = { list: vi.fn(async (p: { limit?: number }) => (p.limit === 500 ? exchanges : [])) }
      const { useChatPrefs } = await import('../../../state/chatPrefs')
      useChatPrefs.setState({ verbosity: level, perProject: {} })
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      ;(await import('../../../lib/useScheduledPrds')).__resetScheduledPrdsForTests()
      listPrds.mockResolvedValue(prds.map((slug) => ({ slug, title: slug, sourcePromptId: session.id, cwd: '/tmp/proj', mtimeMs: 0 })))
      useChat.setState({ chats: { [session.id]: { turns, running: false, stream: '', queuedPosition: 0 } as any } })
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      await act(async () => { await new Promise((r) => setTimeout(r, 300)) })
      return { el, useChatPrefs }
    }
    const T0 = Date.parse('2026-12-01T10:00:00Z')
    const base = [
      { id: 'u1', role: 'user', text: 'fix it', at: T0 },
      { id: 'a1', role: 'assistant', text: 'Fixed src/a.ts and src/b.ts. Also README. More text here.', at: T0 + 60_000, toolUses: [{ id: 'x', label: 'Read', input: {} }, { id: 'y', label: 'Edit', input: {} }] },
      { id: 'u2', role: 'user', text: 'and docs', at: T0 + 30 * 60_000 },
      { id: 'a2', role: 'assistant', text: 'Updated docs/guide.md and Makefile. Done.', at: T0 + 130 * 60_000, toolUses: [{ id: 'z', label: 'Write', input: {} }] },
    ]

    it('summary: meta, headline from latest summary, file + PRD chips, tools line', async () => {
      const { el } = await setup('summary', base, [
        { ts: '2026-12-01T10:01:00Z', result: 'x', summary: 'Older one.' },
        { ts: '2026-12-01T12:10:00Z', result: 'y', summary: 'Docs updated. Everything is green.' },
      ], ['7-a', '8-b'])
      expect(el.querySelector('[data-testid="chat-session-summary"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="chat-summary-meta"]')!.textContent).toBe('Session summary · 4 turns · 2h 10m')
      expect(el.querySelector('[data-testid="chat-summary-headline"]')!.textContent).toBe('Docs updated.')
      expect(el.querySelector('[data-testid="chat-summary-body"]')!.textContent).toBe('Everything is green.')
      const chips = Array.from(el.querySelectorAll('[data-testid="chat-summary-chip"]')).map((c) => c.textContent)
      expect(chips).toEqual(['a.ts', 'b.ts', 'guide.md', '7-a', '8-b'])
      const tools = el.querySelector('[data-testid="epic-summary-tools"]')!
      expect(tools.textContent).toContain('Used 3 tools')
      expect(tools.textContent).toContain('across 2 turns')
      expect(tools.querySelector('[aria-expanded="false"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="chat-turn-assistant"]')).toBeNull()
    })

    it('summary: markdown reply gives a clean headline; tools counted only on tool turns', async () => {
      const turns = [
        ...base,
        { id: 'u3', role: 'user', text: 'thanks', at: T0 + 131 * 60_000 },
        { id: 'a3', role: 'assistant', text: '## **Shipped** the `fix`. See [docs](http://x).', at: T0 + 132 * 60_000 },
      ]
      const { el } = await setup('summary', turns)
      expect(el.querySelector('[data-testid="chat-summary-headline"]')!.textContent).toBe('Shipped the fix.')
      expect(el.querySelector('[data-testid="chat-summary-body"]')!.textContent).toBe('See docs.')
      const tools = el.querySelector('[data-testid="epic-summary-tools"]')!
      expect(tools.textContent).toContain('Used 3 tools')
      expect(tools.textContent).toContain('across 2 turns')
    })

    it('summary: falls back to the last assistant reply and formats minutes', async () => {
      const { el } = await setup('summary', base.slice(0, 2))
      expect(el.querySelector('[data-testid="chat-summary-meta"]')!.textContent).toBe('Session summary · 2 turns · 1m')
      expect(el.querySelector('[data-testid="chat-summary-headline"]')!.textContent).toBe('Fixed src/a.ts and src/b.ts.')
    })

    it('summary: Read the conversation switches to standard when nothing needs you', async () => {
      const { el, useChatPrefs } = await setup('summary', base)
      act(() => (el.querySelector('[data-testid="chat-summary-read"]') as HTMLButtonElement).click())
      expect(useChatPrefs.getState().perProject['/tmp/proj']).toBe('standard')
    })

    it('summary with an open question: card stays visible and Show me scrolls within the feed', async () => {
      const { el, useChatPrefs } = await setup('summary', [...base, { id: 'q1', role: 'question', text: 'Which option?', at: T0 + 131 * 60_000 }])
      expect(el.querySelector('[data-testid="chat-summary-needs-you"]')!.textContent).toBe('Which option?')
      expect(el.querySelector('[data-testid="question-answer-input"]')).not.toBeNull()
      const body = el.querySelector('[data-testid="epic-detail-body"]') as HTMLElement
      const scrollBy = vi.fn()
      ;(body as any).scrollBy = scrollBy
      const target = el.querySelector('[id="epic-detail-turn-q1"]') as HTMLElement
      target.getBoundingClientRect = () => ({ top: 500, bottom: 560, left: 0, right: 0, width: 0, height: 60, x: 0, y: 500, toJSON() {} }) as DOMRect
      ;(Element.prototype as any).scrollIntoView = vi.fn()
      act(() => (el.querySelector('[data-testid="chat-summary-show-me"]') as HTMLButtonElement).click())
      expect(scrollBy).toHaveBeenCalled()
      expect((Element.prototype as any).scrollIntoView).not.toHaveBeenCalled()
      expect(useChatPrefs.getState().perProject['/tmp/proj']).toBeUndefined()
    })

    it('summary: no live turn or queue panel; one working row while running (PRD 5902)', async () => {
      const { el, useChatPrefs } = await setup('summary', base)
      const id = Object.keys(useChat.getState().chats)[0]
      const ticket = { id: 'tk1', text: 'queued follow-up', status: 'queued', createdAt: Date.now() }
      act(() => {
        useChat.setState({ chats: { [id]: { turns: base, running: true, stream: 'partial', liveToolUses: [{ id: 't', kind: 'tool', label: 'Bash' }], queuedPosition: 0, queue: [ticket] } as any } })
      })
      expect(el.querySelector('[data-testid="epic-queue-panel"]')).toBeNull()
      expect(el.querySelector('[data-testid="epic-live-turn"]')).toBeNull()
      const working = el.querySelector('[data-testid="epic-summary-working"]')!
      expect(working).not.toBeNull()
      expect(working.querySelector('[data-testid="chat-live-step-label"]')!.textContent).toBe('Running Bash')
      expect(working.querySelector('[data-testid="chat-live-step-stop"]')).not.toBeNull()
      act(() => { useChatPrefs.setState({ verbosity: 'standard', perProject: {} }) })
      expect(el.querySelector('[data-testid="epic-queue-panel"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-summary-working"]')).toBeNull()
    })

    it('brief: assistant shows its recorded summary, user turn one line', async () => {
      const { el } = await setup('brief', base, [
        { ts: '2026-12-01T10:05:00Z', result: 'Fixed src/a.ts and src/b.ts. Also README. More text here.', summary: 'Fixed two files.' },
      ])
      const briefs = Array.from(el.querySelectorAll('[data-testid="chat-turn-brief"]')).map((b) => b.textContent)
      expect(briefs).toEqual(['Fixed two files.', 'Updated docs/guide.md and Makefile. Done.'])
      expect(el.querySelectorAll('[data-testid="chat-turn-user-brief"]').length).toBeGreaterThan(0)
    })
  })

  describe('live header + raw orphans (PRD 5911)', () => {
    async function setup(level: 'standard' | 'raw' | 'summary', chat: Record<string, unknown>) {
      installWindowApiMock()
      const { useChatPrefs } = await import('../../../state/chatPrefs')
      useChatPrefs.setState({ verbosity: level, perProject: {} })
      const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      useChat.setState({ chats: { [session.id]: { turns: [{ id: 'u', role: 'user', text: 'go', at: Date.now() }], running: true, stream: '', queuedPosition: 0, started: true, liveToolUses: [], queue: [], ...chat } as any } })
      return mount(createElement(EpicDetail, { promptSession: session }))
    }
    const header = (el: HTMLElement) => el.querySelector('[data-testid="epic-live-turn"] [data-testid="chat-turn-header"]')!.textContent!
    const tool = (startedAt?: number) => ({ id: 'tu-1', kind: 'tool', label: 'Bash', ...(startedAt ? { startedAt } : {}) })

    it('reads • working · 3m with a known start, and folds the live tools under the LiveStep', async () => {
      const el = await setup('standard', { liveToolUses: [tool(Date.now() - 3 * 60_000 - 5_000)] })
      expect(header(el)).toContain('working · 3m')
      expect(header(el)).not.toContain('ago')
      const live = el.querySelector('[data-testid="epic-live-turn"]')!
      const step = live.querySelector('[data-testid="chat-live-step"]')!
      const fold = live.querySelector('[data-testid="chat-fold-tools"]')!
      expect(fold.textContent).toContain('Used 1 tool')
      expect(step.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('reads <1m under a minute and Nh past an hour', async () => {
      expect(header(await setup('standard', { liveToolUses: [tool(Date.now() - 20_000)] }))).toContain('working · <1m')
      act(() => root?.unmount()); container?.remove()
      expect(header(await setup('standard', { liveToolUses: [tool(Date.now() - 125 * 60_000)] }))).toContain('working · 2h')
    })

    it('reads bare • working when the start is unknown', async () => {
      const el = await setup('standard', { liveToolUses: [tool()] })
      expect(header(el)).toContain('working')
      expect(header(el)).not.toContain('·')
    })

    it('summary working row shows no elapsed timer without a start', async () => {
      const el = await setup('summary', { liveToolUses: [tool()] })
      expect(el.querySelector('[data-testid="epic-summary-working"] [data-testid="chat-live-step"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="epic-summary-working"] [data-testid="chat-live-step-elapsed"]')).toBeNull()
    })

    it('at raw shows a not-running chat\'s orphan liveToolUses as a raw tool row', async () => {
      const el = await setup('raw', { running: false, liveToolUses: [tool(Date.now() - 1000)] })
      const rows = [...el.querySelectorAll('[data-testid="chat-raw-row"]')].map((r) => r.textContent)
      expect(rows.some((t) => t!.includes('Bash'))).toBe(true)
    })
  })
  describe('the "a check failed" label and repaired refutations', () => {
    const append = (id: string, e: any) => {
      const prev = usePromptSessions.getState().events[id].slice(-1)[0]
      usePromptSessions.getState().appendPromptSessionEvent(id, { causedByEventId: prev.id, kind: 'response', text: 'verdict', ...e })
    }
    const refuted = (el: HTMLElement) => el.querySelector('[data-testid="chat-status-pill-problem"]') !== null

    async function setup(answer: ReturnType<typeof vi.fn>, slugs = ['7-a']) {
      const { api } = installWindowApiMock()
      Object.assign(api.promptSessions, { repairedRefutations: answer })
      const proposed = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
      const session = usePromptSessions.getState().approveProposed(proposed.id)!
      for (const prdSlug of slugs) append(session.id, { prdSlug, validation: 'refuted' })
      return session
    }

    it('clears after a repaired answer', async () => {
      const answer = vi.fn().mockResolvedValue({ repaired: ['a'] })
      const session = await setup(answer)
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      expect(refuted(el)).toBe(true)
      await flushAsync()
      expect(answer).toHaveBeenCalledTimes(1)
      expect(answer).toHaveBeenCalledWith({ cwd: '/tmp/proj', epicId: session.id })
      expect(refuted(el)).toBe(false)
    })

    it('stays after a failed call, also when an earlier answer had cleared it', async () => {
      const answer = vi.fn().mockRejectedValueOnce(new Error('IPC down')).mockResolvedValueOnce({ repaired: ['a'] }).mockRejectedValue(new Error('IPC down'))
      const session = await setup(answer)
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      await flushAsync()
      expect(answer).toHaveBeenCalledTimes(1)
      expect(refuted(el)).toBe(true)
      const setJob = async (status: string) => {
        act(() => useScheduleState.setState({ snapshot: { jobs: [{ slug: '8-b', status, sourcePromptId: session.id } as any] } as any, loaded: true }))
        await flushAsync()
      }
      await setJob('running')
      expect(answer).toHaveBeenCalledTimes(2)
      expect(refuted(el)).toBe(false)
      await setJob('completed')
      expect(answer).toHaveBeenCalledTimes(3)
      expect(refuted(el)).toBe(true)
    })

    it('a new verdict for another slug asks again, and that answer clears the label', async () => {
      const answer = vi.fn().mockResolvedValueOnce({ repaired: [] }).mockResolvedValue({ repaired: ['a'] })
      const session = await setup(answer)
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      await flushAsync()
      expect(refuted(el)).toBe(true)
      act(() => append(session.id, { prdSlug: '8-fix-a', validation: 'verified' }))
      await flushAsync()
      expect(answer).toHaveBeenCalledTimes(2)
      expect(refuted(el)).toBe(false)
    })

    it('never asks without an open refutation', async () => {
      const answer = vi.fn().mockResolvedValue({ repaired: [] })
      const session = await setup(answer)
      append(session.id, { prdSlug: 'a', validation: 'verified' })
      const el = mount(createElement(EpicDetail, { promptSession: session }))
      await flushAsync()
      expect(answer).not.toHaveBeenCalled()
      expect(refuted(el)).toBe(false)
    })

    it('ignores a stale answer after switching Epics', async () => {
      let resolveFirst!: (v: { repaired: string[] }) => void
      const answer = vi.fn()
        .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r }))
        .mockResolvedValue({ repaired: [] })
      const first = await setup(answer)
      const second = await setup(answer)
      const el = mount(createElement(EpicDetail, { promptSession: first }))
      act(() => root!.render(createElement(EpicDetail, { promptSession: second })))
      resolveFirst({ repaired: ['a'] })
      await flushAsync()
      expect(answer).toHaveBeenCalledTimes(2)
      expect(refuted(el)).toBe(true)
    })
  })
})
