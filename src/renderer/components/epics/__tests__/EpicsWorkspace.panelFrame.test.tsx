// @vitest-environment jsdom
/**
 * The right-hand panel and the session list mounted together, with the real
 * artifact explorer: media pauses out of sight, picking a session uncovers it,
 * and keys pressed inside the panel never move the session list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('../../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({ projects: [], rows: [], enriched: {}, loading: false, resolving: false }),
}))

import { EpicsWorkspace } from '../EpicsWorkspace'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessionSelection } from '../../../state/sessionSelection'
import { useSessions } from '../../../state/sessions'
import { useChat } from '../../../state/chat'
import { useChatPanelStore } from '../../../state/chatPanel'
import { useEpicTerminal } from '../../../state/epicTerminal'
import { useLayout } from '../../../state/layout'
import { setPendingPromptSessionId, takePendingPromptSessionId } from '../../../lib/promptSessionDeepLink'
import { flushAsync } from '../../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

const CWD = '/tmp/proj'
let container: HTMLDivElement
let root: Root
let narrow = false
let mqlListeners = new Set<() => void>()
const list = vi.fn()

const q = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`)
const all = (id: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)]
const click = (id: string) => act(() => { q(id)!.click() })
const settle = () => act(async () => { await flushAsync(4) })
const selected = () => useSessionSelection.getState().selectedByCwd[CWD]
const panel = () => { const { open, expanded } = useChatPanelStore.getState(); return { open, expanded } }
const hidden = (el: Element | null) => !!el!.closest('.hidden')
const setNarrow = (v: boolean) => act(() => { narrow = v; mqlListeners.forEach((f) => f()) })
const press = (el: Element, key: string) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })

async function startEpic(goal: string) {
  const p = await usePromptSessions.getState().createPromptSession(CWD, goal, 'feature')
  return usePromptSessions.getState().approveProposed(p.id)!
}

/** Two sessions, `a` selected, with three artifacts of `a`. */
async function mount() {
  const a = await startEpic('first')
  const b = await startEpic('second')
  list.mockResolvedValue({
    ok: true,
    artifacts: [['clip.mp4', 'video'], ['song.mp3', 'audio'], ['notes.md', 'doc']].map(([name, kind], i) => ({
      name, kind, title: null, size: 10, createdAt: new Date(1e12 - i * 1000).toISOString(), ownerId: a.id, epicTitle: 'first',
    })),
  })
  useSessionSelection.getState().select(CWD, a.id)
  act(() => root.render(<EpicsWorkspace cwd={CWD} showList />))
  await settle()
  return { a, b }
}
const pickRow = (id: string) => act(() => { container.querySelector<HTMLElement>(`[data-testid="epic-queue-row"][data-epic-id="${id}"]`)!.click() })
const openArtifact = async (name: string) => {
  act(() => { all('artifact-row').find((r) => r.textContent!.includes(name))!.click() })
  await settle()
}

beforeEach(() => {
  Element.prototype.scrollBy = vi.fn() as any // jsdom has none; j/k scroll the list
  const unsub = () => () => {}
  narrow = false
  mqlListeners = new Set()
  window.matchMedia = ((media: string) => ({
    media,
    get matches() { return media.includes('max-width: 1099px') && narrow },
    addEventListener: (_: string, f: () => void) => mqlListeners.add(f),
    removeEventListener: (_: string, f: () => void) => mqlListeners.delete(f),
  })) as never
  // jsdom has no player: `paused` follows play()/pause(), `currentTime` is a plain value.
  const playing = new WeakSet<object>()
  const time = new WeakMap<object, number>()
  const proto = HTMLMediaElement.prototype
  vi.spyOn(proto, 'paused', 'get').mockImplementation(function (this: object) { return !playing.has(this) })
  vi.spyOn(proto, 'play').mockImplementation(async function (this: object) { playing.add(this) } as never)
  vi.spyOn(proto, 'pause').mockImplementation(function (this: object) { playing.delete(this) } as never)
  vi.spyOn(proto, 'currentTime', 'get').mockImplementation(function (this: object) { return time.get(this) ?? 0 })
  vi.spyOn(proto, 'currentTime', 'set').mockImplementation(function (this: object, v: number) { time.set(this, v) } as never)
  ;(window as unknown as { api: unknown }).api = {
    app: { homeDir: async () => '/home/u', gitBranch: async () => null },
    agents: { listPersonas: async () => [] },
    artifacts: { list },
    macros: { list: async () => [], onChanged: unsub },
    pty: { kill: vi.fn(), spawn: vi.fn(), write: vi.fn(), resize: vi.fn(), onData: unsub, onExit: unsub },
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
    files: { read: async () => ({ ok: true, text: '# Notes', size: 7 }) },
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
  vi.restoreAllMocks()
  takePendingPromptSessionId()
  delete (window as { matchMedia?: unknown }).matchMedia
  delete (window as unknown as { api?: unknown }).api
})

describe('media out of sight', () => {
  const player = () => container.querySelector<HTMLMediaElement>('video, audio')
  const load = () => act(() => { player()!.dispatchEvent(new Event('loadedmetadata')) })
  const playAt = (t: number) => { load(); void player()!.play(); player()!.currentTime = t; expect(player()!.paused).toBe(false) }
  const openFile = (id: string) => act(() => useChatPanelStore.getState().openItem(id, { id: '/x.mp4', label: 'x.mp4', kind: 'video', path: '/x.mp4' }))

  it.each(['clip.mp4', 'song.mp3'])('an artifact (%s) pauses on a tab switch and keeps its place', async (name) => {
    await mount()
    click('artifact-strip')
    await openArtifact(name)
    playAt(12.5)
    const el = player()
    click('side-panel-tab-activity')
    expect(el!.paused).toBe(true)
    click('side-panel-tab-artifacts')
    expect(player()).toBe(el)
    expect(el).toMatchObject({ paused: true, currentTime: 12.5 })
  })

  it('an artifact comes back at its place, paused, after the panel closes', async () => {
    await mount()
    click('artifact-strip')
    await openArtifact('clip.mp4')
    playAt(7.25)
    const old = player()!
    click('side-panel-close')
    expect(old.paused).toBe(true)
    click('artifact-strip')
    await settle()
    expect(player()).not.toBe(old)
    expect(player()!.src).toBe(old.src)
    load()
    expect(player()).toMatchObject({ paused: true, currentTime: 7.25 })
  })

  it('a file tab does the same for a tab switch and for close then reopen', async () => {
    const { a } = await mount()
    openFile(a.id)
    playAt(3.5)
    let old = player()!
    click('side-panel-tab-activity')
    expect(old.paused).toBe(true)
    click('side-panel-tab-/x.mp4')
    load()
    expect(player()).toMatchObject({ paused: true, currentTime: 3.5 })
    playAt(9)
    old = player()!
    click('side-panel-close')
    expect(old.paused).toBe(true)
    openFile(a.id)
    // Closed again before the file loaded: the kept place must survive.
    click('side-panel-close')
    openFile(a.id)
    load()
    expect(player()).toMatchObject({ paused: true, currentTime: 9 })
  })

  it('the same file open in two sessions is two players', async () => {
    const { a, b } = await mount()
    openFile(b.id)
    openFile(a.id)
    playAt(4)
    const old = player()!
    pickRow(b.id)
    expect(old.paused).toBe(true)
    expect(player()).not.toBe(old)
    load()
    expect(player()!.currentTime).toBe(0)
  })

  it('pauses when the workspace goes off screen', async () => {
    const { a } = await mount()
    openFile(a.id)
    playAt(2)
    act(() => useLayout.setState({ focusedPanelId: 'scheduler' }))
    expect(player()).toMatchObject({ paused: true, currentTime: 2 })
  })
})

describe('stepping aside for a picked session', () => {
  it('expanded: picking a session, also the selected one, restores the width', async () => {
    const { a, b } = await mount()
    for (const id of [b.id, b.id, a.id]) {
      act(() => useChatPanelStore.setState({ open: true, expanded: true }))
      expect(hidden(q('epic-detail'))).toBe(true)
      pickRow(id)
      expect(selected()).toBe(id)
      expect(panel()).toEqual({ open: true, expanded: false })
      expect(hidden(q('epic-detail'))).toBe(false)
    }
  })

  it('expanded: + New Session and a session opened from another page restore it too', async () => {
    const { b } = await mount()
    click('artifact-strip')
    click('side-panel-expand')
    click('epic-queue-new')
    expect(panel()).toEqual({ open: true, expanded: false })
    expect(hidden(q('new-epic-card'))).toBe(false)
    click('side-panel-expand')
    act(() => setPendingPromptSessionId(b.id))
    expect(selected()).toBe(b.id)
    expect(panel()).toEqual({ open: true, expanded: false })
  })

  it.each([false, true])('below 1100px it closes the panel (expanded=%s)', async (expanded) => {
    const { a, b } = await mount()
    setNarrow(true)
    const reopen = () => act(() => useChatPanelStore.setState({ open: true, expanded }))
    for (const pick of [() => pickRow(b.id), () => pickRow(b.id), () => click('epic-queue-new'), () => act(() => setPendingPromptSessionId(a.id))]) {
      reopen()
      pick()
      expect(panel()).toEqual({ open: false, expanded: false })
    }
  })

  it('at normal width another session leaves the panel alone; a re-render or an artifact never closes it', async () => {
    const { b } = await mount()
    click('artifact-strip')
    const width = q('side-panel')!.style.width
    pickRow(b.id)
    expect(panel()).toEqual({ open: true, expanded: false })
    expect(q('side-panel')!.style.width).toBe(width)
    click('side-panel-expand')
    act(() => root.render(<EpicsWorkspace cwd={CWD} showList />))
    act(() => useChatPanelStore.getState().selectArtifact(b.id, 'x/y.md'))
    expect(panel()).toEqual({ open: true, expanded: true })
  })
})

describe('list and file side by side', () => {
  it('not below 1100px, and back again once the window widens', async () => {
    await mount()
    click('artifact-strip')
    await openArtifact('notes.md')
    click('side-panel-expand')
    expect(hidden(q('artifact-explorer-list'))).toBe(false)
    setNarrow(true)
    expect(hidden(q('artifact-explorer-list'))).toBe(true)
    expect(q('artifact-explorer-detail')).not.toBeNull()
    setNarrow(false)
    expect(hidden(q('artifact-explorer-list'))).toBe(false)
    expect(q('side-panel-expand')!.getAttribute('aria-label')).toBe('Restore panel')
  })
})

describe('keys inside the panel', () => {
  const KEYS = ['ArrowDown', 'ArrowUp', 'j', 'k']

  it('never change the session, collapse the panel or close it', async () => {
    const { a, b } = await mount()
    // Control: outside the panel the same keys do walk the list.
    const seen = ['ArrowUp', 'ArrowDown', 'k', 'j'].map((key) => { press(document.body, key); return selected() })
    expect(new Set(seen)).toEqual(new Set([a.id, b.id]))
    act(() => useSessionSelection.getState().select(CWD, a.id))

    click('artifact-strip')
    click('side-panel-expand')
    await settle()
    const targets = ['side-panel', 'side-panel-tab-artifacts', 'side-panel-expand', 'side-panel-close', 'artifact-row', 'artifact-scope-project']
    for (const id of targets) for (const key of KEYS) {
      press(q(id)!, key)
      expect(selected(), `${id} ${key}`).toBe(a.id)
      expect(panel(), `${id} ${key}`).toEqual({ open: true, expanded: true })
    }
  })

  it('arrows still move between artifact rows', async () => {
    const { a } = await mount()
    click('artifact-strip')
    const rows = all('artifact-row')
    act(() => rows[0].focus())
    press(rows[0], 'ArrowDown')
    expect(document.activeElement).toBe(rows[1])
    press(rows[1], 'ArrowUp')
    expect(document.activeElement).toBe(rows[0])
    expect(selected()).toBe(a.id)
  })

  it('focus stays in the panel when a click hides or removes its own button', async () => {
    await mount()
    click('artifact-strip')
    act(() => all('artifact-row')[2].focus())
    await openArtifact('notes.md')
    expect(document.activeElement).toBe(q('side-panel'))
    act(() => q('artifact-explorer-back')!.focus())
    click('artifact-explorer-back')
    expect(document.activeElement).toBe(q('side-panel'))
  })
})
