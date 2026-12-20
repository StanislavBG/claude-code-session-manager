// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

/**
 *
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
const at = Date.now() - 60_000
const user = { id: 'u-1', role: 'user' as const, text: 'hello', at }
const reply = { id: 'a-1', role: 'assistant' as const, text: 'Hi there.', at }
const event = { id: 'e-1', role: 'event' as const, kind: 'mode', text: 'plan', at }

describe('Turn — per-turn times follow the Detail dial', () => {
  beforeEach(() => installWindowApiMock())
  afterEach(() => {
    if (root && container) { act(() => root!.unmount()); container.remove() }
    container = null; root = null
    delete (window as unknown as { api?: unknown }).api
  })

  for (const level of ['detail', 'raw'] as const) {
    it(`shows the time on user and assistant turns at ${level}`, async () => {
      const { Turn } = await import('../ChatTranscriptTurn')
      const { formatTurnTime, formatTurnTimeFull } = await import('../../lib/formatTime')
      for (const t of [user, reply]) {
        const el = mount(createElement(Turn, { turn: t, ...base, level } as any))
        const time = el.querySelector('[data-testid="chat-turn-time"]')!
        expect(time.textContent).toBe(formatTurnTime(at))
        expect(time.getAttribute('title')).toBe(formatTurnTimeFull(at))
        act(() => root!.unmount()); container!.remove(); root = null; container = null
      }
    })
  }

  for (const level of ['summary', 'brief', 'standard'] as const) {
    it(`shows no per-turn time at ${level}`, async () => {
      const { Turn } = await import('../ChatTranscriptTurn')
      for (const t of [user, reply]) {
        const el = mount(createElement(Turn, { turn: t, ...base, level } as any))
        expect(el.querySelector('[data-testid="chat-turn-time"]')).toBeFalsy()
        act(() => root!.unmount()); container!.remove(); root = null; container = null
      }
    })
  }

  it('event turns are unchanged at detail', async () => {
    const { Turn } = await import('../ChatTranscriptTurn')
    const el = mount(createElement(Turn, { turn: event, ...base, level: 'detail' } as any))
    expect(el.querySelector('[data-testid="chat-turn-time"]')).toBeFalsy()
  })

  it('coarse markers only at brief and standard', async () => {
    const { showsTimeMarkers } = await import('../../lib/chatTimeMarkers')
    expect(['summary', 'brief', 'standard', 'detail', 'raw'].filter(showsTimeMarkers)).toEqual(['brief', 'standard'])
  })
})
