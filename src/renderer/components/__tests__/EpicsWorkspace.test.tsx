// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicsWorkspace } from '../epics/EpicsWorkspace'
import { usePromptSessions } from '../../state/promptSessions'
import { useEpicsPrefs } from '../../state/epicsPrefs'
import { useChat } from '../../state/chat'
import { useScheduleState } from '../../state/scheduleState'
import { useEpicUsage } from '../../state/epicUsage'
import { useSessionSelection } from '../../state/sessionSelection'
import { usePendingRestore } from '../../state/pendingRestore'
import { useSessions, type SessionTab } from '../../state/sessions'
import { flushAsync } from '../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../testUtils/fakePromptSessionsCreate'

/**
 * EpicsWorkspace (PRD 829) — the two-pane Epics workspace that replaced
 * ProjectsLanding + PromptSessionConversation. Covers the same behaviors
 * those retired components' tests covered: queue row rendering, mark
 * completed, resume, cwd selection on the New Epic card, and deep-link
 * selection — now exercised through the composed workspace rather than the
 * standalone screens.
 */

const createPromptSessionSpy = vi.fn(usePromptSessions.getState().createPromptSession)

const ALPHA_TAB: SessionTab = {
  id: 'tab-alpha',
  sessionId: 'tab-alpha',
  label: 'alpha',
  cwd: '/home/bilko/Projects/alpha',
  pid: null,
  status: 'dormant',
  exitCode: null,
  startupCommand: null,
  presetId: null,
  generation: 0,
}

vi.mock('../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({
    projects: [
      { cwd: '/home/bilko/Projects/alpha', name: 'alpha', encoded: '-home-bilko-Projects-alpha', encodedIds: ['-home-bilko-Projects-alpha'], sessionCount: 0, sizeBytes: 0, lastSession: 0, details: {} },
      { cwd: '/home/bilko/Projects/beta', name: 'beta', encoded: '-home-bilko-Projects-beta', encodedIds: ['-home-bilko-Projects-beta'], sessionCount: 0, sizeBytes: 0, lastSession: 0, details: {} },
    ],
    rows: [],
    enriched: {},
    loading: false,
    resolving: false,
  }),
}))

function installWindowApiMock() {
  const api = {
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    pty: { kill: vi.fn() },
    chat: {
      cancel: vi.fn().mockResolvedValue(undefined),
      run: vi.fn().mockResolvedValue(undefined),
      onQueued: vi.fn(() => () => {}),
      onRunStarted: vi.fn(() => () => {}),
      onOutput: vi.fn(() => () => {}),
      onToolUse: vi.fn(() => () => {}),
      onComplete: vi.fn(() => () => {}),
      onNeedsInput: vi.fn(() => () => {}),
      onError: vi.fn(() => () => {}),
      onNotice: vi.fn(() => () => {}),
      onExternalSend: vi.fn(() => () => {}),
    },
    transcripts: {
      pathFor: vi.fn().mockResolvedValue('/tmp/fake/transcript.jsonl'),
      usageFor: vi.fn().mockResolvedValue({}),
    },
    epicDelegationStats: { get: vi.fn().mockResolvedValue({ prdsQueued: 0, inlineEdits: 0 }) },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: true, text: 'transcript content', mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true, mtimeMs: 0 }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: 'not found' }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
    promptSessions: {
      create: fakePromptSessionsCreate(),
      onEventAppended: vi.fn(),
      writeArchive: vi.fn().mockResolvedValue({ ok: true }),
      reopen: vi.fn(async ({ epicId }: { epicId: string }) => ({
        ok: true,
        session: { ...usePromptSessions.getState().sessions[epicId], status: 'active', completedAt: null },
        events: [],
        alreadyOpen: false,
      })),
    },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return api
}

/**
 * Proposed, never-started Epics are drafts and open NewEpicCard edit mode
 * (PRD 2774). Fixtures that need the detail pane use a started (active) Epic.
 */
async function createStartedEpic(cwd: string, goal: string) {
  const proposed = await usePromptSessions.getState().createPromptSession(cwd, goal)
  return usePromptSessions.getState().approveProposed(proposed.id) ?? proposed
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

beforeEach(() => {
  usePromptSessions.setState({ sessions: {}, events: {} })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  usePromptSessions.setState({ createPromptSession: createPromptSessionSpy })
  createPromptSessionSpy.mockClear()
  useEpicsPrefs.setState({ pins: {}, group: 'status', sort: 'recent', hydrated: true, pinsCwd: null })
  useChat.setState({ chats: {}, hydratedTabs: {} })
  useScheduleState.setState({ snapshot: null })
  useEpicUsage.setState({ usage: {} })
  // The no-`cwd` mount (TerminalStage's singleton) is only ever reached via
  // the Epics nav, which requires a project tab to already be active — mirror
  // that here so the no-cwd tests below exercise the real reachable state.
  useSessions.setState({ tabs: [ALPHA_TAB], activeTabId: ALPHA_TAB.id })
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  delete (window as unknown as { api?: unknown }).api
})

describe('EpicsWorkspace', () => {
  it('has no session list or hot keys: the page is only the detail, the card or the empty state', async () => {
    installWindowApiMock()
    const e = await createStartedEpic('/home/bilko/Projects/alpha', 'ship the widget')
    const el = mount(<EpicsWorkspace />)
    await act(async () => {})
    const root = el.querySelector('[data-testid="epics-workspace"]')!
    const expectNoList = () => {
      expect(root.children).toHaveLength(1)
      for (const id of ['epic-queue-widget', 'session-actions-bar', 'epic-queue-row', 'sidebar-sessions']) {
        expect(el.querySelector(`[data-testid="${id}"]`)).toBeNull()
      }
    }
    expectNoList()
    expect(el.textContent).toContain('No session selected')

    act(() => useSessionSelection.getState().select(e.cwd, e.id))
    expect(el.querySelector('[data-testid="epic-detail"]')).not.toBeNull()
    expectNoList()

    act(() => useSessionSelection.getState().openNew(e.cwd))
    expect(el.querySelector('[data-testid="new-epic-card"]')).not.toBeNull()
    expectNoList()
  })

  it('showList (Simple mode) keeps the list in a scaling column, and a row opens its session', async () => {
    installWindowApiMock()
    await createStartedEpic('/home/bilko/Projects/alpha', 'ship the widget')
    await createStartedEpic('/home/bilko/Projects/alpha', 'fix the flaky test')
    const el = mount(<EpicsWorkspace showList />)
    await act(async () => {})
    const col = el.querySelector('[data-testid="epics-session-column"]') as HTMLElement
    expect(col.className.split(' ')).toEqual(expect.arrayContaining(['w-[clamp(240px,22vw,360px)]', 'shrink-0']))
    expect(col.querySelectorAll('[data-testid="session-actions-bar"]')).toHaveLength(1)
    const rows = col.querySelectorAll<HTMLButtonElement>('[data-testid="epic-queue-row"]')
    expect(rows).toHaveLength(2)
    expect(el.querySelector('[data-testid="epic-detail"]')).toBeNull()
    act(() => rows[0].click())
    expect(el.querySelector('[data-testid="epic-detail"]')).not.toBeNull()
  })

  it('"New Session" swaps in the creation card and creates the Epic in the ACTIVE TAB\'s project, even a brand-new one', async () => {
    installWindowApiMock()
    // Active tab's cwd is deliberately NOT a known project — i.e. a project
    // opened for the first time, with no ~/.claude/projects/ transcript
    // folder yet. There is no project selector to pick from: the tab IS the
    // project (lib/epicProjectScope.ts). This used to fall through to
    // knownCwds[0] and open the first session against a different project.
    useSessions.setState({
      tabs: [{ ...ALPHA_TAB, id: 'tab-gamma', sessionId: 'tab-gamma', cwd: '/home/bilko/Projects/gamma' }],
      activeTabId: 'tab-gamma',
    })
    const el = mount(<EpicsWorkspace />)

    const newEpicBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('New Session')) as HTMLButtonElement
    act(() => {
      newEpicBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(el.querySelector('[data-testid="new-epic-card"]')).not.toBeNull()

    expect(el.querySelector('[data-testid="new-prompt-cwd"]')).toBeNull()
    expect(el.querySelector('[data-testid="new-prompt-cwd-static"]')?.textContent).toContain('gamma')
    const setNativeValue = (elm: HTMLSelectElement | HTMLTextAreaElement, value: string) => {
      const proto = elm instanceof HTMLSelectElement ? window.HTMLSelectElement.prototype : window.HTMLTextAreaElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
      setter.call(elm, value)
    }
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => {
      setNativeValue(goal, 'a brand new goal')
      goal.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => {
      create.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})

    // Sliced to the first 4 args — openingPrompt/sections (trailing args,
    // PRD session-chat-conversion-into-simplified-chat) are covered by
    // NewEpicCard.test.tsx's own dedicated tests.
    expect(createPromptSessionSpy.mock.calls[0].slice(0, 4)).toEqual(['/home/bilko/Projects/gamma', 'a brand new goal', 'feature', 'NewEpicCard'])
    expect(el.querySelector('[data-testid="new-epic-card"]')).toBeNull()
    expect(el.querySelector('[data-testid="epic-detail"]')).not.toBeNull()
  })

  it('"Mark completed" kills the underlying process and flips the Epic to completed', async () => {
    const api = installWindowApiMock()
    let session: ReturnType<typeof usePromptSessions.getState>['sessions'][string]
    await act(async () => {
      session = await createStartedEpic('/home/bilko/Projects/alpha', 'ship the widget')
    })

    const el = mount(<EpicsWorkspace />)
    act(() => useSessionSelection.getState().select(session!.cwd, session!.id))

    const markBtn = el.querySelector('[data-testid="epic-mark-completed"]') as HTMLButtonElement
    await act(async () => {
      markBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await vi.waitFor(() => expect(api.promptSessions.writeArchive).toHaveBeenCalled())

    expect(api.chat.cancel).toHaveBeenCalledWith(session!.id)
    expect(api.pty.kill).toHaveBeenCalledWith(session!.claudeSessionId)
    expect(usePromptSessions.getState().sessions[session!.id].status).toBe('completed')
  })

  it('a completed Epic opens its detail read-only, with no composer, and "Resume" reopens that same Epic', async () => {
    const api = installWindowApiMock()
    let session: ReturnType<typeof usePromptSessions.getState>['sessions'][string]
    await act(async () => {
      session = await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/alpha', 'ship the widget')
    })
    await act(async () => {
      await usePromptSessions.getState().markCompleted(session!.id)
    })
    void api

    // Select it the way a deep link (Scheduler job row, dispatched-ticket chip) would.
    const el = mount(<EpicsWorkspace />)
    act(() => {
      window.dispatchEvent(new CustomEvent('sm:select-prompt-session', { detail: session!.id }))
    })

    expect(el.querySelector('[data-testid="epic-detail"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="epic-composer"]')).toBeNull()

    const resumeBtn = el.querySelector('[data-testid="epic-resume"]') as HTMLButtonElement
    await act(async () => {
      resumeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const allSessions = Object.values(usePromptSessions.getState().sessions)
    expect(allSessions).toHaveLength(1)
    expect(allSessions[0].id).toBe(session!.id)
    expect(allSessions[0].status).toBe('active')
    expect(el.querySelector('[data-testid="epic-composer"]')).not.toBeNull()
  })

  it('selecting via the sm:select-prompt-session deep link opens that Epic\'s detail, including a completed one', async () => {
    installWindowApiMock()
    let session: ReturnType<typeof usePromptSessions.getState>['sessions'][string]
    await act(async () => {
      session = await createStartedEpic('/home/bilko/Projects/alpha', 'ship the widget')
    })

    const el = mount(<EpicsWorkspace />)
    act(() => {
      window.dispatchEvent(new CustomEvent('sm:select-prompt-session', { detail: session!.id }))
    })

    const detail = el.querySelector('[data-testid="epic-detail"]')
    expect(detail).not.toBeNull()
    expect(detail!.textContent).toContain('ship the widget')
  })

  it('PRD 833 I4: a deep link to a not-yet-hydrated Epic is held and selected once hydration delivers it', async () => {
    installWindowApiMock()
    const el = mount(<EpicsWorkspace />)

    // Deep link fires BEFORE the target exists in the store (boot race).
    act(() => {
      window.dispatchEvent(new CustomEvent('sm:select-prompt-session', { detail: 'late-epic' }))
    })
    expect(el.querySelector('[data-testid="epic-detail"]')).toBeNull()

    // Hydration lands the Epic afterwards — the held deep link resolves.
    const session = await createStartedEpic('/home/bilko/Projects/alpha', 'late arriving epic')
    act(() => {
      usePromptSessions.setState((s) => {
        const { [session.id]: created, ...rest } = s.sessions
        return { sessions: { ...rest, 'late-epic': { ...created, id: 'late-epic' } } }
      })
    })

    const detail = el.querySelector('[data-testid="epic-detail"]')
    expect(detail).not.toBeNull()
    expect(detail!.textContent).toContain('late arriving epic')
  })

  it('PRD 833 C1: a surviving pty for an active Epic is re-adopted into Terminal mode with attachment re-recorded', async () => {
    const api = installWindowApiMock()
    let session: ReturnType<typeof usePromptSessions.getState>['sessions'][string]
    const proposed = await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/alpha', 'epic with surviving pty')
    act(() => {
      session = usePromptSessions.getState().approveProposed(proposed.id)!
    })
    ;(api.pty as Record<string, unknown>).alive = vi
      .fn()
      .mockImplementation((ids: string[]) => Promise.resolve(ids.filter((id) => id === session!.claudeSessionId)))

    mount(<EpicsWorkspace />)
    await flushAsync(2)

    const { useEpicTerminal } = await import('../../state/epicTerminal')
    expect(useEpicTerminal.getState().modes[session!.id]).toBe('terminal')
    expect(useEpicTerminal.getState().isAttached(session!.id)).toBe(true)
  })

  // Terminal.tsx mounts EpicsWorkspace with `cwd` for a dormant SessionTab
  // (retiring the old TerminalChat surface) — these cover the scoping +
  // preselect behavior that swap depends on.
  describe('cwd scoping (dormant SessionTab mount)', () => {
    it('shows only the scoped project\'s Epics when `cwd` is passed', async () => {
      installWindowApiMock()
      await act(async () => {
        await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/alpha', 'alpha epic')
        await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/beta', 'beta epic')
      })

      const el = mount(<EpicsWorkspace cwd="/home/bilko/Projects/alpha" showList />)
      const rows = el.querySelectorAll('[data-testid="epic-queue-row"]')
      expect(rows).toHaveLength(1)
      expect(el.textContent).toContain('alpha epic')
      expect(el.textContent).not.toContain('beta epic')
    })

    it('with no `cwd` prop, scopes to the active tab\'s cwd (the only reachable state via the Epics nav)', async () => {
      installWindowApiMock()
      await act(async () => {
        await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/alpha', 'alpha epic')
        await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/beta', 'beta epic')
      })

      const el = mount(<EpicsWorkspace showList />)
      const rows = el.querySelectorAll('[data-testid="epic-queue-row"]')
      expect(rows).toHaveLength(1)
      expect(el.textContent).toContain('alpha epic')
      expect(el.textContent).not.toContain('beta epic')
    })

    it('with no `cwd` prop and no active tab, shows an empty state instead of a project picker', async () => {
      installWindowApiMock()
      useSessions.setState({ tabs: [], activeTabId: null })
      await act(async () => {
        await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/alpha', 'alpha epic')
      })

      const el = mount(<EpicsWorkspace />)
      expect(el.querySelector('[data-testid="epics-project-filter"]')).toBeNull()
      expect(el.querySelectorAll('[data-testid="epic-queue-row"]')).toHaveLength(0)
      expect(el.textContent).toContain('No project open')
    })

    it('preselects the scoped project\'s most recently active Epic on mount', async () => {
      installWindowApiMock()
      let older: ReturnType<typeof usePromptSessions.getState>['sessions'][string]
      let newer: ReturnType<typeof usePromptSessions.getState>['sessions'][string]
      await act(async () => {
        older = await createStartedEpic('/home/bilko/Projects/alpha', 'older alpha epic')
        newer = await createStartedEpic('/home/bilko/Projects/alpha', 'newer alpha epic')
      })
      // Force a deterministic activity ordering regardless of same-millisecond createdAt.
      act(() => {
        usePromptSessions.setState((s) => ({
          events: {
            ...s.events,
            [older!.id]: [{ ...s.events[older!.id][0], at: '2020-01-01T00:00:00.000Z' }],
            [newer!.id]: [{ ...s.events[newer!.id][0], at: '2020-06-01T00:00:00.000Z' }],
          },
        }))
      })

      const el = mount(<EpicsWorkspace cwd="/home/bilko/Projects/alpha" />)
      const detail = el.querySelector('[data-testid="epic-detail"]')
      expect(detail).not.toBeNull()
      expect(detail!.textContent).toContain('newer alpha epic')
    })

    it('does not preselect when the scoped project has no Epics yet', async () => {
      installWindowApiMock()
      await act(async () => {
        await usePromptSessions.getState().createPromptSession('/home/bilko/Projects/beta', 'beta epic')
      })

      const el = mount(<EpicsWorkspace cwd="/home/bilko/Projects/alpha" />)
      expect(el.querySelector('[data-testid="epic-detail"]')).toBeNull()
      expect(el.textContent).toContain('No session selected')
    })
  })

  describe('shared selection store', () => {
    const ALPHA = '/home/bilko/Projects/alpha'
    const BETA = '/home/bilko/Projects/beta'
    const BETA_TAB: SessionTab = { ...ALPHA_TAB, id: 'tab-beta', sessionId: 'tab-beta', label: 'beta', cwd: BETA }
    const detailText = (el: HTMLElement) => el.querySelector('[data-testid="epic-detail"]')?.textContent ?? null
    const activate = (id: string) => act(() => useSessions.setState({ activeTabId: id }))

    async function seedBoth() {
      installWindowApiMock()
      const a = await createStartedEpic(ALPHA, 'alpha epic')
      const b = await createStartedEpic(BETA, 'beta epic')
      useSessions.setState({ tabs: [ALPHA_TAB, BETA_TAB], activeTabId: ALPHA_TAB.id })
      return { a, b }
    }

    it('select() from outside the component opens that session', async () => {
      const { a } = await seedBoth()
      const el = mount(<EpicsWorkspace />)
      expect(detailText(el)).toBeNull()
      act(() => useSessionSelection.getState().select(ALPHA, a.id))
      expect(detailText(el)).toContain('alpha epic')
    })

    it("switching project A -> B -> A restores A's selection", async () => {
      const { a, b } = await seedBoth()
      const el = mount(<EpicsWorkspace />)
      act(() => useSessionSelection.getState().select(ALPHA, a.id))
      activate(BETA_TAB.id)
      expect(detailText(el)).toBeNull()
      act(() => useSessionSelection.getState().select(BETA, b.id))
      expect(detailText(el)).toContain('beta epic')
      activate(ALPHA_TAB.id)
      expect(detailText(el)).toContain('alpha epic')
    })

    it('a deep link after a tab switch selects under the tab on screen', async () => {
      const { b } = await seedBoth()
      const el = mount(<EpicsWorkspace />)
      activate(BETA_TAB.id)
      act(() => {
        window.dispatchEvent(new CustomEvent('sm:select-prompt-session', { detail: b.id }))
      })
      expect(detailText(el)).toContain('beta epic')
      expect(useSessionSelection.getState().selectedByCwd).toEqual({ [BETA]: b.id })
    })

    it("a deep link to another project's session still shows it", async () => {
      const { b } = await seedBoth()
      const el = mount(<EpicsWorkspace />)
      act(() => {
        window.dispatchEvent(new CustomEvent('sm:select-prompt-session', { detail: b.id }))
      })
      expect(detailText(el)).toContain('beta epic')
    })

    it('a pending restore for this folder opens the New Session card, even with sessions to preselect', async () => {
      await seedBoth()
      const session = {
        sessionId: 's-1', title: 'old work', firstPrompt: 'hi', lastPrompt: null, gitBranch: null,
        headless: false, mtimeMs: 0, sizeBytes: 1, recentlyActive: false,
      }
      usePendingRestore.setState({ pick: { cwd: ALPHA, session } })
      const el = mount(<EpicsWorkspace cwd={ALPHA} />)
      await flushAsync(2)
      expect(el.querySelector('[data-testid="new-epic-card"]')).not.toBeNull()
      expect(detailText(el)).toBeNull()
      // Cancel, so the prefilled card does not autosave a draft during teardown.
      act(() => {
        el.querySelector('[data-testid="new-epic-cancel"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(el.querySelector('[data-testid="new-epic-card"]')).toBeNull()
      usePendingRestore.setState({ pick: null })
    })

    it('a stored selection that no longer exists is cleared and preselect takes over', async () => {
      const { a } = await seedBoth()
      useSessionSelection.getState().select(ALPHA, 'gone')
      const el = mount(<EpicsWorkspace cwd={ALPHA} />)
      expect(useSessionSelection.getState().selectedByCwd[ALPHA]).toBe(a.id)
      expect(detailText(el)).toContain('alpha epic')
    })

    it('a session removed while on screen leaves No session selected', async () => {
      const { a } = await seedBoth()
      await createStartedEpic(ALPHA, 'other alpha epic')
      useSessionSelection.getState().select(ALPHA, a.id)
      const el = mount(<EpicsWorkspace cwd={ALPHA} />)
      expect(detailText(el)).toContain('alpha epic')
      act(() => {
        usePromptSessions.setState((s) => {
          const { [a.id]: _gone, ...rest } = s.sessions
          return { sessions: rest }
        })
      })
      expect(useSessionSelection.getState().selectedByCwd[ALPHA]).toBeNull()
      expect(el.textContent).toContain('No session selected')
    })
  })
})
