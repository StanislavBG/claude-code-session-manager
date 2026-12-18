// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/handleChatLinkClick', () => ({ readLinkifiedFileText: vi.fn() }))
import { readLinkifiedFileText } from '../../../lib/handleChatLinkClick'
import { ChatPanelProvider, ChatPanelHost, useChatPanel, type ChatPanelApi } from '../ChatPanel'
import type { ChatTurn } from '../../../state/chat'

let container: HTMLDivElement
let root: Root
let api: ChatPanelApi | null = null
const readRef = vi.fn()
const writeText = vi.fn().mockResolvedValue({ ok: true })

function Grab() {
  api = useChatPanel()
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

function render(extra?: ReactNode) {
  act(() => {
    root.render(
      createElement(ChatPanelProvider, null, createElement(Grab), createElement(ChatPanelHost, { turns: TURNS, linkRoot: '/proj', about: extra })),
    )
  })
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

beforeEach(() => {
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
})
