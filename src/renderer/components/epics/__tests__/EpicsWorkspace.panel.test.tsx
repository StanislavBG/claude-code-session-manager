// @vitest-environment jsdom
/**
 * The right-hand panel as part of the Sessions workspace: available in chat,
 * Terminal and with no session, opened from the edge strip, and never
 * remounting the session beside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options = {}
    write = vi.fn()
    focus = vi.fn()
    dispose = vi.fn()
    loadAddon = vi.fn()
    open = vi.fn()
    onData = vi.fn(() => () => {})
    onResize = vi.fn(() => () => {})
  },
}))
const fit = vi.hoisted(() => vi.fn())
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit = fit } }))
const explorer = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }))
vi.mock('../../artifacts/ArtifactExplorer', () => ({
  ArtifactExplorer: (p: Record<string, unknown>) => {
    explorer.props = p
    return <div data-testid="explorer" />
  },
}))

import { EpicsWorkspace } from '../EpicsWorkspace'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessionSelection } from '../../../state/sessionSelection'
import { useSessions } from '../../../state/sessions'
import { useChat, type ChatTurn } from '../../../state/chat'
import { useChatPanelStore } from '../../../state/chatPanel'
import { useEpicTerminal } from '../../../state/epicTerminal'
import { useLayout } from '../../../state/layout'
import { flushAsync } from '../../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

const CWD = '/tmp/proj'
const list = vi.fn()
const spawn = vi.fn()
let container: HTMLDivElement
let root: Root
let observers: { cb: () => void; el: Element }[] = []

const q = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`)
const click = (id: string) => act(() => { q(id)!.click() })
const settle = () => act(async () => { await flushAsync(4) })
const tabIds = () => [...container.querySelectorAll('[data-testid="side-panel"] [role="tab"]')].map((t) => t.getAttribute('data-testid'))
const rows = (...owners: string[]) => ({ ok: true, artifacts: owners.map((ownerId, i) => ({ ownerId, name: `f${i}.md`, epicTitle: null })) })
const hidden = (el: Element | null) => !!el!.closest('.hidden')

function setNarrow(matches: boolean) {
  window.matchMedia = vi.fn(() => ({ matches, addEventListener() {}, removeEventListener() {} })) as never
}

async function startEpic(goal = 'ship it') {
  const p = await usePromptSessions.getState().createPromptSession(CWD, goal, 'feature')
  return usePromptSessions.getState().approveProposed(p.id)!
}

async function mount(el = <EpicsWorkspace cwd={CWD} />) {
  act(() => root.render(el))
  await settle()
}

function typeDraft(text: string) {
  const ta = q<HTMLTextAreaElement>('epic-composer-textarea')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return ta
}

beforeEach(() => {
  const unsub = () => () => {}
  list.mockReset().mockResolvedValue(rows())
  spawn.mockReset().mockResolvedValue({ pid: 1, reattached: true })
  fit.mockClear()
  observers = []
  explorer.props = null
  ;(globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(private cb: () => void) {}
    observe(el: Element) { observers.push({ cb: this.cb, el }) }
    disconnect() {}
  }
  setNarrow(false)
  ;(window as unknown as { api: unknown }).api = {
    app: { homeDir: async () => '/home/u', gitBranch: async () => null },
    artifacts: { list },
    pty: { kill: vi.fn(), spawn, write: vi.fn(), resize: vi.fn(), onData: unsub, onExit: unsub },
    chat: { cancel: async () => undefined },
    transcripts: { pathFor: async () => '/t.jsonl', usageFor: async () => ({}), exists: async () => true },
    config: {
      exists: async () => true,
      readText: async () => ({ exists: false, text: '' }),
      readJson: async () => ({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null }),
      writeJson: async () => ({ ok: true }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    logs: { write: vi.fn() },
    schedule: { listPrds: async () => [] },
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
  }
  usePromptSessions.setState({
    sessions: {}, events: {},
    hydrate: vi.fn().mockResolvedValue(undefined), hydrateArchived: vi.fn().mockResolvedValue(undefined),
  })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  useSessions.setState({ tabs: [], activeTabId: null })
  useChat.setState({ chats: {}, hydratedTabs: {} })
  useEpicTerminal.setState({ modes: {}, attached: {} })
  useLayout.setState({ focusedPanelId: 'terminal' })
  useChatPanelStore.setState(useChatPanelStore.getInitialState(), true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete (window as { matchMedia?: unknown }).matchMedia
  delete (window as unknown as { api?: unknown }).api
})

describe('edge strip', () => {
  it('is a labelled 28px button with the session count, and opens the panel on Artifacts', async () => {
    const e = await startEpic()
    list.mockResolvedValue(rows(e.id, e.id, 'someone-else'))
    act(() => useChatPanelStore.setState({ scopes: { [e.id]: { items: [], activeId: 'activity', selectedArtifact: null } } }))
    await mount()
    const strip = q('artifact-strip')!
    expect(strip.tagName).toBe('BUTTON')
    expect(strip.className).toContain('w-7')
    expect(strip.getAttribute('aria-label')).toBe('Open artifacts (2 in this session)')
    expect(strip.querySelector('svg')).not.toBeNull()
    expect(q('artifact-strip-count')!.textContent).toBe('2')
    act(() => strip.click())
    expect(q('artifact-strip')).toBeNull()
    expect(q('side-panel-tab-artifacts')!.getAttribute('aria-selected')).toBe('true')
    click('side-panel-close')
    expect(q('artifact-strip')).not.toBeNull()
  })

  it('shows no number before the first answer or at zero, and still opens', async () => {
    const e = await startEpic()
    let answer!: (v: unknown) => void
    list.mockReturnValue(new Promise((r) => { answer = r }))
    await mount()
    expect(q('artifact-strip-count')).toBeNull()
    await act(async () => { answer(rows('someone-else')); await flushAsync(2) })
    expect(q('artifact-strip-count')).toBeNull()
    expect(q('artifact-strip')!.getAttribute('aria-label')).toBe('Open artifacts')
    click('artifact-strip')
    expect(explorer.props).toMatchObject({ cwd: CWD, sessionId: e.id })
  })

  it('re-reads when the selected session gets a new event', async () => {
    const e = await startEpic()
    await mount()
    expect(q('artifact-strip-count')).toBeNull()
    list.mockResolvedValue(rows(e.id))
    const before = list.mock.calls.length
    await settle()
    expect(list.mock.calls.length).toBe(before)
    act(() => {
      const events = usePromptSessions.getState().events
      const own = events[e.id] ?? []
      usePromptSessions.setState({ events: { ...events, [e.id]: [...own, { id: 'new', promptSessionId: e.id, causedByEventId: null, at: new Date().toISOString(), kind: 'response', text: 'x' } as never] } })
    })
    await settle()
    expect(list.mock.calls.length).toBe(before + 1)
    expect(q('artifact-strip-count')!.textContent).toBe('1')
  })

  it('is absent on the web remote, which lists nothing', async () => {
    await startEpic()
    ;(window.api as unknown as { __remote: boolean }).__remote = true
    await mount()
    expect(q('epic-detail')).not.toBeNull()
    expect(q('artifact-strip')).toBeNull()
    expect(list).not.toHaveBeenCalled()
  })
})

describe('where the panel is available', () => {
  it('with no session selected: Artifacts only, at project scope', async () => {
    await mount()
    expect(q('epics-workspace')!.textContent).toContain('No session selected')
    click('artifact-strip')
    expect(tabIds()).toEqual(['side-panel-tab-artifacts'])
    expect(explorer.props).toMatchObject({ cwd: CWD, sessionId: null })
    expect(Object.keys(useChatPanelStore.getState().scopes)).toEqual([`project:${CWD}`])
  })

  it('beside the New Session card too, at project scope', async () => {
    await startEpic()
    await mount()
    act(() => useSessionSelection.getState().openNew(CWD))
    click('artifact-strip')
    expect(q('new-epic-card')).not.toBeNull()
    expect(tabIds()).toEqual(['side-panel-tab-artifacts'])
  })

  it('in every detail view and in Terminal view, staying open across the switch', async () => {
    const e = await startEpic()
    await mount()
    click('epic-activity-open')
    expect(tabIds()).toEqual(['side-panel-tab-artifacts', 'side-panel-tab-activity'])
    const panel = q('side-panel')
    act(() => { [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === 'Changes')!.click() })
    expect(q('side-panel')).toBe(panel)
    act(() => useEpicTerminal.getState().setMode(e.id, 'terminal'))
    await settle()
    expect(q('epic-terminal-host')).not.toBeNull()
    expect(q('side-panel')).toBe(panel)
    expect(q('chat-activity')).not.toBeNull()
  })

  it('renders one host, outside the session detail', async () => {
    await startEpic()
    await mount()
    click('artifact-strip')
    expect(container.querySelectorAll('[data-testid="side-panel"]')).toHaveLength(1)
    expect(q('epic-detail')!.contains(q('side-panel'))).toBe(false)
  })
})

describe('Activity', () => {
  const turn = { id: 'a1', role: 'assistant', text: 'done', at: 2, toolUses: [{ id: 't1', kind: 'tool', label: 'Bash', detail: 'ls' }] } as ChatTurn

  it('shows live steps and About, and follows the selected session', async () => {
    const a = await startEpic('first')
    const b = await startEpic('second')
    useSessionSelection.getState().select(CWD, a.id)
    const chat = { turns: [turn], running: true, queuedPosition: 0, stream: '', liveToolUses: [{ id: 'l1', kind: 'tool', label: 'Edit', detail: 'x.ts' }], queue: [], ticketHistory: [] }
    useChat.setState({ chats: { [a.id]: chat as never }, hydratedTabs: { [a.id]: true } })
    await mount()
    click('epic-activity-open')
    expect(q('chat-activity')!.textContent).toContain('Edit')
    expect(q('chat-activity-about')!.querySelector('[data-testid="epic-no-agent-chip"]')).not.toBeNull()
    act(() => useChat.setState({ chats: { [a.id]: { ...chat, liveToolUses: [...chat.liveToolUses, { id: 'l2', kind: 'tool', label: 'Glob', detail: '*' }] } as never } }))
    expect(q('chat-activity')!.textContent).toContain('Glob')
    act(() => useSessionSelection.getState().select(CWD, b.id))
    await settle()
    click('side-panel-tab-activity')
    expect(container.querySelectorAll('[data-testid="chat-activity"]')).toHaveLength(1)
    expect(q('chat-activity-empty')).not.toBeNull()
  })

  it('Escape inside Activity closes the panel', async () => {
    await startEpic()
    await mount()
    click('epic-activity-open')
    act(() => { q('chat-activity')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(q('side-panel')).toBeNull()
  })
})

describe('the session beside the panel is never remounted', () => {
  it('chat: open, resize, expand, restore and close keep the same nodes and the draft', async () => {
    await startEpic()
    await mount()
    const input = typeDraft('half a thought')
    const feed = q('epic-detail-body')
    const same = () => {
      expect(q('epic-composer-textarea')).toBe(input)
      expect(q('epic-detail-body')).toBe(feed)
      expect(input.value).toBe('half a thought')
    }
    click('artifact-strip')
    same()
    expect(hidden(input)).toBe(false)
    act(() => { q('side-panel-resize')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    same()
    click('side-panel-expand')
    same()
    expect(hidden(input)).toBe(true)
    expect(hidden(feed)).toBe(true)
    expect(hidden(q('side-panel'))).toBe(false)
    click('side-panel-expand')
    same()
    expect(hidden(input)).toBe(false)
    click('side-panel-expand')
    click('side-panel-close')
    same()
    expect(hidden(input)).toBe(false)
  })

  it('expanded also hides the Simple-mode list, so the panel is the only column', async () => {
    await startEpic()
    await mount(<EpicsWorkspace cwd={CWD} showList />)
    click('artifact-strip')
    expect(hidden(q('epics-session-column'))).toBe(false)
    click('side-panel-expand')
    expect(hidden(q('epics-session-column'))).toBe(true)
    click('side-panel-expand')
    expect(hidden(q('epics-session-column'))).toBe(false)
  })

  it('terminal: same host, one spawn, and it refits when it shows again', async () => {
    const e = await startEpic()
    useEpicTerminal.getState().setMode(e.id, 'terminal')
    await mount()
    const host = q('epic-terminal-host')!
    click('artifact-strip')
    click('side-panel-expand')
    expect(hidden(host)).toBe(true)
    click('side-panel-expand')
    expect(q('epic-terminal-host')).toBe(host)
    expect(hidden(host)).toBe(false)
    expect(spawn).toHaveBeenCalledTimes(1)
    // jsdom has no layout: give the host a size and fire its observer, as the browser does on Restore.
    Object.defineProperty(host, 'clientWidth', { value: 600 })
    Object.defineProperty(host, 'clientHeight', { value: 400 })
    fit.mockClear()
    observers.filter((o) => o.el === host).forEach((o) => o.cb())
    expect(fit).toHaveBeenCalled()
  })
})

describe('below 1100px', () => {
  it('covers the session, and Back returns to it with the draft', async () => {
    setNarrow(true)
    await startEpic()
    await mount()
    const input = typeDraft('keep me')
    expect(q('chat-panel-back')).toBeNull()
    click('artifact-strip')
    expect(hidden(input)).toBe(true)
    expect(q('side-panel')!.style.width).toBe('100%')
    click('chat-panel-back')
    expect(q('side-panel')).toBeNull()
    expect(q('epic-composer-textarea')).toBe(input)
    expect(hidden(input)).toBe(false)
    expect(input.value).toBe('keep me')
  })
})

describe('polling', () => {
  it('is live only while the terminal panel is focused and the document visible', async () => {
    await startEpic()
    await mount()
    click('artifact-strip')
    expect(explorer.props!.live).toBe(true)
    act(() => useLayout.setState({ focusedPanelId: 'scheduler' }))
    expect(explorer.props!.live).toBe(false)
    act(() => useLayout.setState({ focusedPanelId: 'terminal' }))
    expect(explorer.props!.live).toBe(true)
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(explorer.props!.live).toBe(false)
    vis.mockRestore()
  })
})

describe('the two mounts of the workspace', () => {
  it('keep the tabs and the open file when one replaces the other', async () => {
    const e = await startEpic()
    useSessions.setState({ tabs: [{ id: 't', sessionId: 't', cwd: CWD, label: 'p', status: 'dormant', generation: 0 } as never], activeTabId: 't' })
    await mount(<EpicsWorkspace key="terminal" cwd={CWD} />)
    act(() => {
      useChatPanelStore.getState().openItem(e.id, { id: '/x.png', label: 'x.png', kind: 'image', path: '/x.png' })
      useChatPanelStore.getState().selectArtifact(e.id, `${e.id}/f0.md`)
    })
    await mount(<EpicsWorkspace key="stage" />)
    expect(tabIds()).toContain('side-panel-tab-/x.png')
    expect(q('chat-panel-image')).not.toBeNull()
    expect(explorer.props!.selectedKey).toBe(`${e.id}/f0.md`)
  })
})
