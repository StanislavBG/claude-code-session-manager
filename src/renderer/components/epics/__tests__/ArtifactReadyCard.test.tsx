// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, afterEach, vi } from 'vitest'
import type { PromptSessionEvent } from '../../../state/promptSessions'

const reveal = vi.fn()
vi.mock('../../../lib/revealInFileExplorer', () => ({ revealInFileExplorer: (p: string) => reveal(p) }))

import { ArtifactReadyCard } from '../ArtifactReadyCard'
import { ChatPanelProvider } from '../../chat/ChatPanel'
import { ARTIFACTS_TAB, useChatPanelStore } from '../../../state/chatPanel'

/** The 'artifact-ready' notice card (lib/epic/artifactNotice.cjs posts the event). */

let root: Root | null = null
let container: HTMLDivElement | null = null

function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(node))
  return container
}

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
  reveal.mockReset()
  useChatPanelStore.setState(useChatPanelStore.getInitialState(), true)
  delete (window as unknown as { api?: unknown }).api
})

function event(overrides: Partial<PromptSessionEvent>): PromptSessionEvent {
  return {
    id: 'pevt-1',
    promptSessionId: 'epic-1',
    kind: 'response',
    causedByEventId: null,
    at: '2026-11-24T10:00:00.000Z',
    text: 'Artifact ready: Tour',
    notice: 'artifact-ready',
    artifacts: [{ title: 'Tour', kind: 'video', path: 'artifacts/epic-1/tour.mp4', size: 2048 }],
    ...overrides,
  } as PromptSessionEvent
}

describe('ArtifactReadyCard', () => {
  it('renders one row with title, kind and size, and no "+N more"', () => {
    const el = mount(createElement(ArtifactReadyCard, { event: event({}), cwd: '/p' }))
    expect(el.querySelector('[data-testid="artifact-ready-card"]')).not.toBeNull()
    const rows = el.querySelectorAll('[data-testid="artifact-ready-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('Tour')
    expect(rows[0].textContent).toContain('video')
    expect(rows[0].textContent).toContain('2.0 KB')
    expect(el.textContent).not.toMatch(/more/)
  })

  it('renders several rows plus "+N more" from moreCount', () => {
    const el = mount(createElement(ArtifactReadyCard, {
      event: event({
        text: '3 artifacts ready',
        artifacts: [
          { title: 'A', kind: 'image', path: 'a.png', size: 10 },
          { title: 'B', kind: 'doc', path: 'b.md', size: 20 },
          { title: 'C', kind: 'other', path: 'c.bin', size: 30 },
        ],
        moreCount: 4,
      }),
      cwd: '/p',
    }))
    expect(el.querySelectorAll('[data-testid="artifact-ready-row"]')).toHaveLength(3)
    expect(el.querySelector('[data-testid="artifact-ready-more"]')?.textContent).toContain('+4 more')
  })

  const STORE = 'session-manager-operations/artifacts'

  /** Mounts a one-row card, inside a session's panel provider or bare, and returns the row. */
  function mountRow(path: string, { provider }: { provider: boolean }): HTMLElement {
    const card = createElement(ArtifactReadyCard, {
      event: event({ artifacts: [{ title: 'Tour', kind: 'video', path, size: 2048 }] }),
      cwd: '/home/me/proj',
    })
    const el = mount(provider
      ? createElement(ChatPanelProvider, { scopeId: 'epic-1', sessionId: 'epic-1', cwd: '/home/me/proj' }, card)
      : card)
    return el.querySelector('[data-testid="artifact-ready-row"]') as HTMLElement
  }

  /** Clicks the row and reports what it said and did. */
  function press(row: HTMLElement) {
    act(() => row.click())
    return { title: row.title, revealed: reveal.mock.calls.map(([p]) => p), panelOpen: useChatPanelStore.getState().open }
  }
  const revealOf = (path: string) => ({
    title: `Reveal ${path} in the File Explorer`,
    revealed: [`/home/me/proj/${path}`],
    panelOpen: false,
  })

  it.each([
    ['a session artifact', 'epic-1/tour.mp4'],
    ['a Task artifact', '_tasks/t1/tour.mp4'],
  ])('clicking %s opens it in the right panel, not the File Explorer', (_what, key) => {
    const row = mountRow(`${STORE}/${key}`, { provider: true })
    expect(press(row)).toEqual({ title: 'Open tour.mp4 in the right panel', revealed: [], panelOpen: true })
    expect(useChatPanelStore.getState().scopes['epic-1']).toMatchObject({ activeId: ARTIFACTS_TAB, selectedArtifact: key })
  })

  it('a path outside the store reveals in the File Explorer', () => {
    expect(press(mountRow('docs/tour.mp4', { provider: true }))).toEqual(revealOf('docs/tour.mp4'))
  })

  it('without a panel provider the row reveals in the File Explorer', () => {
    const path = `${STORE}/epic-1/tour.mp4`
    expect(press(mountRow(path, { provider: false }))).toEqual(revealOf(path))
  })

  it('on the web remote the row reveals in the File Explorer', () => {
    ;(window as unknown as { api: unknown }).api = { __remote: true }
    const path = `${STORE}/epic-1/tour.mp4`
    expect(press(mountRow(path, { provider: true }))).toEqual(revealOf(path))
  })
})
