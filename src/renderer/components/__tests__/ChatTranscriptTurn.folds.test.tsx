// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

/**
 * Turn's `clampBodyChars` / `toolStripVariant='hidden'` props — the rendering
 * half of the chat verbosity dial (lib/chatVerbosity.ts). The filtering half
 * is covered by lib/__tests__/chatVerbosity.test.ts.
 */

function installWindowApiMock() {
  const api = {
    chat: {
      run: async () => undefined,
      cancel: async () => undefined,
      onQueued: () => {},
      onRunStarted: () => {},
      onOutput: () => {},
      onToolUse: () => {},
      onComplete: () => () => {},
      onNeedsInput: () => {},
      onError: () => {},
      onNotice: () => {},
      onExternalSend: () => {},
      classifyTicket: async () => 'inline' as const,
      createPrd: async () => ({ ok: true as const, nn: 1, filename: '1-fake.md' }),
    },
    transcripts: { pathFor: async () => '/tmp/f.jsonl', readRef: async () => ({ ok: false as const }) },
    config: { exists: async () => true },
    logs: { write: () => {} },
    clipboard: { writeText: vi.fn(async () => ({ ok: true })) },
  }
  ;(window as unknown as { api: typeof api }).api = api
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

const base = { cwd: '/tmp/proj', tabId: 'tab-1', sessionId: 'sess-1', toolStripVariant: 'collapsible' }
const turn = {
  id: 'a-1', role: 'assistant' as const, text: 'Done reading.', at: Date.now(),
  toolUses: [
    { id: 'x1', kind: 'tool', label: 'Read', path: '/tmp/a.ts', result: 'file body' },
    { id: 'x2', kind: 'tool', label: 'Bash', result: 'ok' },
  ],
}

describe('Turn — assistant folds and message menu', () => {
  beforeEach(() => installWindowApiMock())
  afterEach(() => {
    if (root && container) { act(() => root!.unmount()); container.remove() }
    container = null; root = null
    delete (window as unknown as { api?: unknown }).api
  })

  it('tools fold is closed at standard and toggles open', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, { turn, ...base, level: 'standard' } as any))
    const fold = el.querySelector('[data-testid="chat-fold-tools"]') as HTMLButtonElement
    expect(fold.textContent).toContain('Used 2 tools')
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('[data-testid="chat-fold-tools-body"]')).toBeFalsy()
    act(() => fold.click())
    expect(el.querySelectorAll('[data-testid="chat-tool-row"]').length).toBe(2)
    expect(el.querySelector('[data-testid="chat-tool-row-output"]')).toBeFalsy()
    expect(el.querySelector('[data-testid="chat-turn-avatar"]')!.textContent).toBe('C')
    expect(el.querySelector('[data-testid="chat-turn-assistant-footer"]')).toBeFalsy()
  })

  it('tools wrapper fills the turn width only while the fold is open', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, { turn, ...base, level: 'standard' } as any))
    const fold = el.querySelector('[data-testid="chat-fold-tools"]') as HTMLButtonElement
    const wrapperClasses = () => fold.parentElement!.parentElement!.className.split(' ')
    expect(wrapperClasses()).toEqual(['min-w-0'])
    act(() => fold.click())
    expect(wrapperClasses()).toEqual(['w-full', 'min-w-0'])
    act(() => fold.click())
    expect(wrapperClasses()).toEqual(['min-w-0'])
  })

  it('tools fold is open at detail with outputs', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, { turn, ...base, level: 'detail' } as any))
    expect(el.querySelector('[data-testid="chat-fold-tools"]')!.getAttribute('aria-expanded')).toBe('true')
    expect(el.querySelectorAll('[data-testid="chat-tool-row"]').length).toBe(2)
    expect(el.querySelectorAll('[data-testid="chat-tool-row-output"]').length).toBe(0)
  })

  for (const level of ['standard', 'brief'] as const) {
    it(`user sender label renders inside the card (${level})`, async () => {
      const { Turn } = await import('../ChatTranscriptTurn')
      const user = { id: 'u', role: 'user', at: Date.now(), text: 'Hello there' }
      const el = mount(createElement(Turn, { ...base, turn: user, level } as any))
      const card = el.querySelector('[data-testid="chat-turn-user-card"]')!
      expect(card).toBeTruthy()
      expect(card.firstElementChild!.getAttribute('data-testid')).toBe('chat-turn-sender')
    })
  }

  it('open question card has no left indent', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const q = { id: 'q', role: 'question', at: Date.now(), text: 'Which?', questions: ['Which?'] }
    const el = mount(createElement(Turn, { ...base, turn: q, questionCardState: 'open' } as any))
    const wrap = el.querySelector('[data-testid="chat-turn-question-open"]')!
    expect(wrap).toBeTruthy()
    expect(wrap.className).not.toContain('pl-[30px]')
  })

  it('MessageMenu Copy copies the reply; Show raw omitted without the prop', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, { turn, ...base } as any))
    act(() => (el.querySelector('[data-testid="chat-message-menu"]') as HTMLButtonElement).click())
    expect(el.querySelector('[data-testid="chat-message-menu-raw"]')).toBeFalsy()
    await act(async () => (el.querySelector('[data-testid="chat-message-menu-copy"]') as HTMLButtonElement).click())
    const api = (window as unknown as { api: { clipboard: { writeText: ReturnType<typeof vi.fn> } } }).api
    expect(api.clipboard.writeText).toHaveBeenCalledWith('Done reading.')
  })

  it('Show raw appears when onShowRaw is given', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const onShowRaw = vi.fn()
    const el = mount(createElement(Turn, { turn, ...base, onShowRaw } as any))
    act(() => (el.querySelector('[data-testid="chat-message-menu"]') as HTMLButtonElement).click())
    act(() => (el.querySelector('[data-testid="chat-message-menu-raw"]') as HTMLButtonElement).click())
    expect(onShowRaw).toHaveBeenCalled()
  })

  it('thinking event turns hide below detail', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const th = { id: 'th', role: 'event' as const, kind: 'content_thinking', text: '', signal: { text: 'pondering' }, at: Date.now() }
    expect(mount(createElement(Turn, { turn: th, ...base, level: 'standard' } as any)).textContent).not.toContain('pondering')
    act(() => root!.unmount()); container!.remove()
    expect(mount(createElement(Turn, { turn: th, ...base, level: 'detail' } as any)).querySelector('[data-testid="thinking-block"]')).toBeTruthy()
  })
})
