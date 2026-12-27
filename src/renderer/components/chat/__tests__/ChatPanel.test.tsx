// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/handleChatLinkClick', () => ({ readLinkifiedFileText: vi.fn() }))
const explorer = vi.hoisted(() => ({ props: null as null | Record<string, unknown>, mounts: 0 }))
vi.mock('../../artifacts/ArtifactExplorer', async () => {
  const { createElement: h, useEffect } = await import('react')
  return {
    ArtifactExplorer: (p: Record<string, unknown>) => {
      explorer.props = p
      useEffect(() => { explorer.mounts += 1 }, [])
      return h('div', { 'data-testid': 'explorer' })
    },
  }
})
import { readLinkifiedFileText } from '../../../lib/handleChatLinkClick'
import { ChatPanelActivity, ChatPanelProvider, ChatPanelHost, useChatPanel, useChatPanelOpen, type ChatPanelApi } from '../ChatPanel'
import { useChatPanelStore } from '../../../state/chatPanel'
import type { ChatTurn } from '../../../state/chat'

let container: HTMLDivElement
let root: Root
let api: ChatPanelApi | null = null
let panelOpen = false
const readRef = vi.fn()
const writeText = vi.fn().mockResolvedValue({ ok: true })

function Grab() {
  api = useChatPanel()
  panelOpen = useChatPanelOpen()
  return null
}

const TURNS: ChatTurn[] = [
  { id: 'u1', role: 'user', text: 'go', at: 1 },
  {
    id: 'a1', role: 'assistant', text: 'done', at: 2,
    toolUses: [
      { id: 't1', kind: 'tool', label: 'Bash', detail: 'ls', result: 'preview text' },
      { id: 't2', kind: 'tool', label: 'Read', detail: 'a.md', result: 'short', ref: { file: '/x.jsonl', line: 3 } as never },
      { id: 't3', kind: 'tool', label: 'Grep', detail: 'foo' },
    ],
  } as ChatTurn,
]

const SESSION_A = { scopeId: 'a', sessionId: 'a', cwd: '/proj' }
// `live` goes to the host; everything else is Activity data, which the session detail supplies.
function render(extra?: ReactNode, { live, ...props }: Record<string, unknown> = {}, scope: { scopeId: string; sessionId: string | null; cwd: string; key?: string } = SESSION_A) {
  act(() => {
    root.render(
      createElement(ChatPanelProvider, scope, createElement(Grab), createElement(ChatPanelActivity, { turns: TURNS, about: extra, ...props }), createElement(ChatPanelHost, { linkRoot: '/proj', live: live as boolean | undefined })),
    )
  })
}
const rowEls = () => container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-tool-row"]')
const LIVE = [
  { id: 'l1', kind: 'tool', label: 'Edit', detail: 'x.ts', result: 'live one' },
  { id: 'l2', kind: 'tool', label: 'Write', detail: 'y.ts' },
] as never[]
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

beforeEach(() => {
  useChatPanelStore.setState(useChatPanelStore.getInitialState(), true)
  explorer.props = null
  explorer.mounts = 0
  ;(window as unknown as { api: unknown }).api = { transcripts: { readRef }, clipboard: { writeText } }
  readRef.mockReset()
  writeText.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('useChatPanel', () => {
  it('returns null outside a provider', () => {
    act(() => root.render(createElement(Grab)))
    expect(api).toBeNull()
  })
})

describe('ChatPanelHost', () => {
  it('opens an item, holds multiple tabs, switches and closes', () => {
    render()
    expect(q('side-panel')).toBeNull()
    act(() => api!.openItem({ id: 'img', label: 'shot.png', kind: 'image', path: '/p/shot.png' }))
    expect(q('side-panel')).not.toBeNull()
    expect(q('chat-panel-image')).not.toBeNull()
    act(() => api!.openItem({ id: 'vid', label: 'clip.mp4', kind: 'video', path: '/p/clip.mp4' }))
    expect(q('side-panel-tab-img')).not.toBeNull()
    expect(q('side-panel-tab-vid')).not.toBeNull()
    expect(q('side-panel-tab-activity')).not.toBeNull()
    expect(q('chat-panel-video')?.hasAttribute('controls')).toBe(true)
    act(() => (q('side-panel-tab-img') as HTMLButtonElement).click())
    expect(q('chat-panel-image')).not.toBeNull()
    act(() => (q('side-panel-close') as HTMLButtonElement).click())
    expect(q('side-panel')).toBeNull()
  })

  it('toggles Fit / Actual size', () => {
    render()
    act(() => api!.openItem({ id: 'img', label: 'shot.png', kind: 'image', path: '/p/shot.png' }))
    expect(q('chat-panel-image')!.className).toContain('max-w-full')
    act(() => (q('chat-panel-actual') as HTMLButtonElement).click())
    expect(q('chat-panel-actual')!.getAttribute('aria-pressed')).toBe('true')
    expect(q('chat-panel-image')!.className).toContain('max-w-none')
    act(() => (q('chat-panel-fit') as HTMLButtonElement).click())
    expect(q('chat-panel-image')!.className).toContain('max-w-full')
  })

  it('renders a doc as markdown', async () => {
    vi.mocked(readLinkifiedFileText).mockResolvedValue('# Hello')
    render()
    act(() => api!.openItem({ id: 'd', label: 'notes.md', kind: 'doc', path: 'docs/notes.md' }))
    await flush()
    expect(readLinkifiedFileText).toHaveBeenCalledWith('docs/notes.md', '/proj', [])
    expect(q('chat-panel-doc')!.innerHTML).toContain('Hello')
  })

  it('shows Couldn’t open + Copy path for a missing doc', async () => {
    vi.mocked(readLinkifiedFileText).mockResolvedValue(null)
    render()
    act(() => api!.openItem({ id: 'd', label: 'gone.md', kind: 'doc', path: '/p/gone.md' }))
    await flush()
    expect(q('chat-panel-open-failed')!.textContent).toContain('Couldn’t open gone.md')
    act(() => (q('chat-panel-copy-path') as HTMLButtonElement).click())
    expect(writeText).toHaveBeenCalledWith('/p/gone.md')
  })

  it('Activity: lists the latest turn steps and shows a picked step output', async () => {
    render(createElement('span', null, 'chips'))
    act(() => api!.openActivity())
    expect(q('chat-activity')!.textContent).toContain('Every step of this turn. Pick one to see what it did.')
    expect(q('chat-activity-about')!.textContent).toContain('About this session')
    const rows = container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-tool-row"]')
    expect(rows).toHaveLength(3)
    act(() => rows[0].click())
    await flush()
    expect(q('chat-activity-detail')!.textContent).toContain('Bash')
    expect(q('chat-activity-detail-result')!.className.split(' ')).toEqual(expect.arrayContaining(['min-w-0', 'truncate']))
    expect(q('chat-activity-output')!.textContent).toBe('preview text')
    expect(readRef).not.toHaveBeenCalled()
  })

  it('Activity: readRef full text replaces the preview', async () => {
    readRef.mockResolvedValue({ ok: true, text: 'FULL BODY' })
    render()
    act(() => api!.openActivity())
    act(() => container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-tool-row"]')[1].click())
    await flush()
    expect(readRef).toHaveBeenCalled()
    expect(q('chat-activity-output')!.textContent).toBe('FULL BODY')
  })

  it('Activity: a step with no result and no ref shows the no-output line', async () => {
    render()
    act(() => api!.openActivity())
    act(() => container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-tool-row"]')[2].click())
    await flush()
    expect(q('chat-activity-no-output')!.textContent).toBe('No output recorded for this step.')
  })

  it('Activity: shows live tool uses while running', () => {
    render(undefined, { running: true, liveToolUses: LIVE })
    act(() => api!.openActivity())
    expect(rowEls()).toHaveLength(2)
    expect(q('chat-activity')!.textContent).toContain('Edit')
    expect(q('chat-activity')!.textContent).not.toContain('Grep')
  })

  it('Activity: running with zero live tools shows the empty state, not the last turn', () => {
    render(undefined, { running: true, liveToolUses: [] })
    act(() => api!.openActivity())
    expect(rowEls()).toHaveLength(0)
    expect(q('chat-activity-empty')!.textContent).toBe('No steps recorded for this turn yet.')
  })

  it('Activity: falls back to the latest assistant turn that has tools', () => {
    const turns = [...TURNS, { id: 'u2', role: 'user', text: 'hi', at: 3 }, { id: 'a2', role: 'assistant', text: 'plain', at: 4 } as ChatTurn]
    render(undefined, { turns, running: false, liveToolUses: LIVE })
    act(() => api!.openActivity())
    expect(rowEls()).toHaveLength(3)
    expect(q('chat-activity-empty')).toBeNull()
  })

  it('Activity: renders only in the slot the panel offers, and Escape there closes the panel', () => {
    render()
    expect(q('chat-activity')).toBeNull()
    act(() => api!.openActivity())
    expect(q('side-panel-body')!.contains(q('chat-activity'))).toBe(true)
    act(() => api!.openArtifacts())
    expect(q('chat-activity')).toBeNull()
    act(() => api!.openActivity())
    act(() => { rowEls()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(q('side-panel')).toBeNull()
  })

  it('Activity: turns=[] shows the empty state', () => {
    render(undefined, { turns: [] })
    act(() => api!.openActivity())
    expect(q('chat-activity-empty')!.textContent).toBe('No steps recorded for this turn yet.')
  })

  it('Activity: picked row survives live tool uses growing', async () => {
    render(undefined, { running: true, liveToolUses: LIVE })
    act(() => api!.openActivity())
    act(() => rowEls()[0].click())
    await flush()
    expect(q('chat-activity-detail')!.textContent).toContain('Edit')
    render(undefined, { running: true, liveToolUses: [...LIVE, { id: 'l3', kind: 'tool', label: 'Glob', detail: '*' }] })
    expect(q('chat-activity-detail')!.textContent).toContain('Edit')
    expect(q('chat-activity-output')!.textContent).toBe('live one')
    expect(rowEls()).toHaveLength(3)
    expect(q('chat-activity')!.textContent).toContain('Glob')
  })
})

describe('ChatPanel scopes', () => {
  const doc = (id: string) => ({ id, label: id, kind: 'image' as const, path: `/p/${id}` })
  const SESSION_B = { scopeId: 'b', sessionId: 'b', cwd: '/proj' }
  const PROJECT = { scopeId: 'project:/proj', sessionId: null, cwd: '/proj' }
  const tabIds = () => [...container.querySelectorAll('[role="tab"]')].map((t) => t.getAttribute('data-testid')!.replace('side-panel-tab-', ''))
  const active = () => container.querySelector('[role="tab"][aria-selected="true"]')!.getAttribute('data-testid')!.replace('side-panel-tab-', '')
  const click = (id: string) => act(() => { (q(id) as HTMLButtonElement).click() })
  const web = () => { (window.api as unknown as { __remote: boolean }).__remote = true }

  it.each([false, true])('A to B to A brings back tabs, active tab and artifact (remounted provider: %s)', (remount) => {
    const at = (s: typeof SESSION_A) => render(undefined, {}, remount ? { ...s, key: s.scopeId } : s)
    at(SESSION_A)
    act(() => api!.openArtifact('e1', 'x.md'))
    act(() => { api!.openItem(doc('1')); api!.openItem(doc('2')) })
    click('side-panel-tab-1')
    at(SESSION_B)
    expect(tabIds()).toEqual(['artifacts', 'activity'])
    expect(active()).toBe('artifacts')
    expect(explorer.props).toMatchObject({ sessionId: 'b', selectedKey: null })
    at(SESSION_A)
    expect(tabIds()).toEqual(['artifacts', 'activity', '1', '2'])
    expect(active()).toBe('1')
    expect(explorer.props).toMatchObject({ sessionId: 'a', selectedKey: 'e1/x.md' })
  })

  it('openArtifacts and openArtifact open the Artifacts tab for the cwd', () => {
    render()
    act(() => api!.openArtifacts())
    expect(active()).toBe('artifacts')
    expect(explorer.props).toMatchObject({ cwd: '/proj', sessionId: 'a', selectedKey: null, live: true })
    expect(q('side-panel-body')!.className).not.toContain('p-5')
    act(() => api!.openActivity())
    expect(q('side-panel-body')!.className).toContain('p-5')
    act(() => api!.openArtifact('e1', 'x.md'))
    expect(active()).toBe('artifacts')
    expect(explorer.props!.selectedKey).toBe('e1/x.md')
    act(() => (explorer.props!.onSelect as (k: string | null) => void)(null))
    expect(explorer.props!.selectedKey).toBeNull()
  })

  it('the explorer stays mounted, hidden and not live behind another tab; a new scope remounts it', () => {
    render()
    act(() => api!.openArtifacts())
    act(() => api!.openActivity())
    expect(q('explorer')!.parentElement!.className).toContain('hidden')
    expect(explorer.props!.live).toBe(false)
    act(() => api!.openArtifacts())
    expect(q('explorer')!.parentElement!.className).not.toContain('hidden')
    expect(explorer.props!.live).toBe(true)
    expect(explorer.mounts).toBe(1)
    render(undefined, {}, SESSION_B)
    expect(explorer.mounts).toBe(2)
  })

  it('live=false stops the poll even on the Artifacts tab', () => {
    render(undefined, { live: false })
    act(() => api!.openArtifacts())
    expect(explorer.props!.live).toBe(false)
    render(undefined, { live: true })
    expect(explorer.props!.live).toBe(true)
    expect(explorer.mounts).toBe(1)
  })

  it('no session: only Artifacts, and openActivity shows it', () => {
    render(undefined, {}, PROJECT)
    act(() => api!.openActivity())
    expect(tabIds()).toEqual(['artifacts'])
    expect(active()).toBe('artifacts')
    expect(q('chat-activity')).toBeNull()
  })

  it('file tabs close one by one; fixed tabs have no close button', () => {
    render()
    act(() => { api!.openItem(doc('1')); api!.openItem(doc('2')) })
    expect(q('side-panel-tab-close-artifacts')).toBeNull()
    expect(q('side-panel-tab-close-activity')).toBeNull()
    click('side-panel-tab-close-2')
    expect(active()).toBe('1')
    click('side-panel-tab-close-1')
    expect(tabIds()).toEqual(['artifacts', 'activity'])
    expect(active()).toBe('activity')
  })

  it('closing the panel keeps the tabs and clears expanded', () => {
    render()
    act(() => api!.openItem(doc('1')))
    expect(explorer.props!.expanded).toBe(false)
    click('side-panel-expand')
    expect(q('side-panel-expand')!.getAttribute('aria-label')).toBe('Restore panel')
    expect(explorer.props!.expanded).toBe(true)
    click('side-panel-close')
    expect(panelOpen).toBe(false)
    act(() => api!.openArtifacts())
    expect(tabIds()).toContain('1')
    expect(explorer.props!.expanded).toBe(false)
    expect(q('side-panel-expand')!.getAttribute('aria-label')).toBe('Expand panel')
  })

  it('a thirteenth file tab drops the oldest', () => {
    render()
    act(() => { for (let i = 1; i <= 13; i++) api!.openItem(doc(String(i))) })
    expect(tabIds()).toHaveLength(2 + 12)
    expect(tabIds()).not.toContain('1')
    expect(active()).toBe('13')
  })

  it('web remote: no Artifacts tab, Activity by default, same close, keep and cap rules', () => {
    web()
    render(undefined, {}, SESSION_B)
    act(() => useChatPanelStore.setState({ open: true }))
    expect(tabIds()).toEqual(['activity'])
    expect(active()).toBe('activity')
    expect(q('explorer')).toBeNull()
    act(() => { for (let i = 1; i <= 13; i++) api!.openItem(doc(String(i))) })
    expect(tabIds()).toHaveLength(1 + 12)
    click('side-panel-tab-close-13')
    expect(active()).toBe('12')
    click('side-panel-close')
    act(() => api!.openActivity())
    expect(tabIds()).toHaveLength(1 + 11)
  })

  it('web remote with no session and no files has nothing to show, so it is not open', () => {
    web()
    render(undefined, {}, PROJECT)
    act(() => api!.openArtifacts())
    expect(q('side-panel')).toBeNull()
    expect(panelOpen).toBe(false)
    act(() => api!.openItem(doc('1')))
    expect(tabIds()).toEqual(['1'])
    expect(panelOpen).toBe(true)
  })
})
