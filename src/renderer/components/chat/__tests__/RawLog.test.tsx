// @vitest-environment jsdom
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { RawLog, rawRowsFrom, type RawLogRow } from '../RawLog'
import type { ChatTurn } from '../../../state/chat'
import { summarizeSignal } from '../../../lib/chatSignals'

let host: HTMLDivElement
let root: Root
let readRef: ReturnType<typeof vi.fn>
const origIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
beforeEach(() => {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  readRef = vi.fn(async (r: { byteOffset: number }) => ({ ok: true, text: `{"line":${r.byteOffset}}` }))
  ;(window as unknown as { api: unknown }).api = { transcripts: { readRef } }
})
afterEach(() => {
  act(() => root.unmount()); host.remove()
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = origIO
})
const render = (el: ReactElement) => act(() => root.render(el))
const all = (id: string) => Array.from(host.querySelectorAll(`[data-testid="${id}"]`)) as HTMLElement[]
const flush = async () => { for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve() }) }

const turn = (p: Partial<ChatTurn> & { id: string }): ChatTurn => ({ role: 'assistant', text: 't', at: 1000, ...p })
const ref = (n: number) => ({ filePath: '/f.jsonl', byteOffset: n, byteLength: 10 })

type Cb = (e: { isIntersecting: boolean; target: Element }[]) => void
let observers: { cb: Cb; els: Element[] }[] = []
function stubIO() {
  observers = []
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
    o: { cb: Cb; els: Element[] }
    constructor(cb: Cb) { this.o = { cb, els: [] }; observers.push(this.o) }
    observe(el: Element) { this.o.els.push(el) }
    unobserve() {}
    disconnect() {}
  }
}
const noIO = () => { (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined }

describe('RawLog', () => {
  it('one row per input incl. plumbing events; glyph mapping', () => {
    noIO()
    const rows: RawLogRow[] = [
      { kind: 'turn', turn: turn({ id: 'a', role: 'error' }) },
      { kind: 'turn', turn: turn({ id: 'b', role: 'user' }) },
      { kind: 'turn', turn: turn({ id: 'c', role: 'event', kind: 'content_thinking' }) },
      { kind: 'turn', turn: turn({ id: 'd', role: 'event', kind: 'tool_use' }) },
      { kind: 'turn', turn: turn({ id: 'e', role: 'event', kind: 'tool_result' }) },
      { kind: 'turn', turn: turn({ id: 'f', role: 'assistant' }) },
      { kind: 'turn', turn: turn({ id: 'g', role: 'event', kind: 'system_init' }) },
      { kind: 'event', at: 1, text: 'ok', tone: 'passed' },
      { kind: 'event', at: 1, text: 'no', tone: 'failed' },
      { kind: 'event', at: 1, text: 'meh', tone: 'neutral' },
    ]
    render(createElement(RawLog, { rows }))
    expect(all('chat-raw-row')).toHaveLength(10)
    const g = all('chat-raw-glyph')
    expect(g.map((x) => x.textContent)).toEqual(['!', '›', '∴', '●', '●', '●', '◦', '✓', '!', '◦'])
    expect(g.every((x) => x.getAttribute('aria-label'))).toBe(true)
    expect(g[3].className).toContain('text-accent')
    expect(all('chat-raw-row')[0].textContent).toMatch(/\d\d:\d\d:\d\d/)
  })

  it('rawRowsFrom merges by time, stable', () => {
    const rows = rawRowsFrom(
      [turn({ id: 'a', at: 1 }), turn({ id: 'b', at: 3 })],
      [{ at: 2, text: 'x', tone: 'neutral' }, { at: 3, text: 'y', tone: 'passed' }],
    )
    expect(rows.map((r) => (r.kind === 'turn' ? r.turn.id : r.kind === 'event' ? r.text : r.trace.id))).toEqual(['a', 'x', 'b', 'y'])
  })

  it('reads each ref once when visible and shows the full line', async () => {
    stubIO()
    const r = ref(5)
    render(createElement(RawLog, { rows: [{ kind: 'turn', turn: turn({ id: 'a', ref: r, text: 'preview' }) }, { kind: 'turn', turn: turn({ id: 'b', ref: r, text: 'preview' }) }] }))
    expect(observers).toHaveLength(1)
    expect(host.textContent).toContain('preview')
    const o = observers[0]
    await act(async () => { o.cb(o.els.map((target) => ({ isIntersecting: true, target }))) })
    await flush()
    expect(readRef).toHaveBeenCalledTimes(1)
    expect(all('chat-raw-output')[0].textContent).toBe('{"line":5}')
  })

  it('failed read shows preview plus error', async () => {
    noIO()
    readRef.mockResolvedValue({ ok: false, error: 'gone' })
    render(createElement(RawLog, { rows: [{ kind: 'turn', turn: turn({ id: 'a', ref: ref(1), text: 'pv' }) }] }))
    await flush()
    expect(host.textContent).toContain('pv')
    expect(host.textContent).toContain('(full line unavailable: gone)')
  })

  it('without IntersectionObserver loads on mount', async () => {
    noIO()
    render(createElement(RawLog, { rows: [1, 2, 3, 4, 5, 6].map((n) => ({ kind: 'turn' as const, turn: turn({ id: `t${n}`, ref: ref(n) }) })) }))
    await flush()
    expect(readRef).toHaveBeenCalledTimes(6)
    expect(all('chat-raw-output')).toHaveLength(6)
  })

  it('caps in-flight reads at 4', async () => {
    noIO()
    const resolvers: (() => void)[] = []
    readRef.mockImplementation(() => new Promise((res) => resolvers.push(() => res({ ok: true, text: 'x' }))))
    render(createElement(RawLog, { rows: [1, 2, 3, 4, 5, 6].map((n) => ({ kind: 'turn' as const, turn: turn({ id: `t${n}`, ref: ref(n) }) })) }))
    await flush()
    expect(readRef).toHaveBeenCalledTimes(4)
    await act(async () => { resolvers.shift()!() })
    await flush()
    expect(readRef).toHaveBeenCalledTimes(5)
  })

  it('5,000-char assistant turn is unclamped; row has content-visibility', () => {
    noIO()
    const long = 'x'.repeat(5000)
    render(createElement(RawLog, { rows: [{ kind: 'turn', turn: turn({ id: 'a', text: long }) }] }))
    const t = all('chat-raw-text')[0]
    expect(t.textContent).toHaveLength(5000)
    expect(t.className).not.toMatch(/line-clamp|truncate/)
    expect(all('chat-raw-row')[0].style.contentVisibility).toBe('auto')
  })

  it('empty state', () => {
    render(createElement(RawLog, { rows: [] }))
    expect(host.querySelector('[data-testid="chat-raw-empty"]')!.textContent).toBe('Nothing recorded yet.')
  })

  it('2,000 rows, nothing visible → < 20 reads', async () => {
    stubIO()
    const rows = Array.from({ length: 2000 }, (_, n) => ({ kind: 'turn' as const, turn: turn({ id: `t${n}`, ref: ref(n) }) }))
    render(createElement(RawLog, { rows }))
    await flush()
    expect(all('chat-raw-row')).toHaveLength(2000)
    expect(observers).toHaveLength(1)
    expect(readRef.mock.calls.length).toBeLessThan(20)
  })

  describe('tool rows + renderAfter (PRD 5885)', () => {
    const tr = (id: string, p: Record<string, unknown> = {}) => ({ id, kind: 'tool' as const, label: 'Bash', detail: 'ls', ...p })
    it('inserts toolUses after their assistant turn, in order', () => {
      const rows = rawRowsFrom([
        turn({ id: 'a', at: 10, toolUses: [tr('t1'), tr('t2', { startedAt: 99999 })] }),
        turn({ id: 'b', at: 20, toolUses: [] }),
        turn({ id: 'c', at: 30 }),
      ], [])
      expect(rows.map((r) => r.kind === 'tool' ? r.trace.id : r.kind === 'turn' ? r.turn.id : '')).toEqual(['a', 't1', 't2', 'b', 'c'])
    })
    it('keeps the trace row and skips matching event turns built via summarizeSignal', () => {
      noIO()
      const rows = rawRowsFrom([
        turn({ id: 'a', at: 10, toolUses: [tr('t1', { result: 'out' }), tr('t2')] }),
        turn({ id: 'ev1', role: 'event', kind: 'tool_use', at: 11, signal: summarizeSignal('tool_use', { id: 't1', name: 'Bash' }, {}) }),
        turn({ id: 'res1', role: 'event', kind: 'tool_result', at: 12, signal: summarizeSignal('tool_result', {}, { message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }] } }) }),
        turn({ id: 'ev2', role: 'event', kind: 'tool_use', at: 13, signal: summarizeSignal('tool_use', { id: 't2', name: 'Bash' }, {}) }),
        turn({ id: 'res2', role: 'event', kind: 'tool_result', at: 14, signal: summarizeSignal('tool_result', { toolUseId: 't2' }, {}) }),
        turn({ id: 'lone', role: 'event', kind: 'tool_use', at: 15, signal: summarizeSignal('tool_use', { id: 'zz', name: 'Read' }, {}) }),
      ], [])
      expect(rows.map((r) => r.kind === 'tool' ? `x:${r.trace.id}` : r.kind === 'turn' ? r.turn.id : '')).toEqual(['a', 'x:t1', 'x:t2', 'res2', 'lone'])
      render(createElement(RawLog, { rows }))
      expect(all('chat-raw-row')).toHaveLength(5)
    })
    it('tool row shows name(detail) + result, full text via ref', async () => {
      noIO()
      render(createElement(RawLog, { rows: rawRowsFrom([turn({ id: 'a', toolUses: [tr('t1', { result: 'out!' })] })], []) }))
      expect(all('chat-raw-text').map((x) => x.textContent)).toContain('Bash(ls)')
      expect(all('chat-raw-tool-result')[0].textContent).toBe('out!')
      render(createElement(RawLog, { rows: rawRowsFrom([turn({ id: 'b', toolUses: [tr('t2', { result: 'x', ref: ref(7) })] })], []) }))
      await flush()
      expect(readRef).toHaveBeenCalled()
      expect(all('chat-raw-output').map((x) => x.textContent)).toContain('{"line":7}')
      expect(all('chat-raw-text').map((x) => x.textContent)).toContain('Bash(ls)')
    })
    it('renderAfter places content directly under each row kind', () => {
      noIO()
      const rows: RawLogRow[] = [
        { kind: 'turn', turn: turn({ id: 'a' }) },
        { kind: 'event', at: 2000, text: 'e', tone: 'neutral' },
        { kind: 'tool', trace: tr('t1'), at: 3000 },
      ]
      render(createElement(RawLog, { rows, renderAfter: (r: RawLogRow) => createElement('div', { 'data-testid': 'after', 'data-k': r.kind }) }))
      for (const r of all('chat-raw-row')) {
        expect((r.nextElementSibling as HTMLElement).getAttribute('data-testid')).toBe('after')
      }
      expect(all('after').map((x) => x.getAttribute('data-k'))).toEqual(['turn', 'event', 'tool'])
      render(createElement(RawLog, { rows, renderAfter: () => null }))
      expect(all('after')).toHaveLength(0)
    })
    it('thinking rows are italic', () => {
      noIO()
      render(createElement(RawLog, { rows: [{ kind: 'turn', turn: turn({ id: 'a', role: 'event', kind: 'content_thinking' }) }] }))
      expect(all('chat-raw-text')[0].className).toContain('italic')
      expect(all('chat-raw-text')[0].className).toContain('text-fg-dim')
    })
  })
})

describe('RawLog polish (PRD 5905)', () => {
  it('a replayed call shows exactly one mono Name(arg) row with a bold name', () => {
    const rows = rawRowsFrom([
      turn({ id: 'a', role: 'assistant', at: 10, toolUses: [{ id: 't1', kind: 'tool', label: 'Read', detail: 'src/x.ts' } as never] }),
      turn({ id: 'ev', role: 'event', kind: 'tool_use', at: 11, signal: summarizeSignal('tool_use', { id: 't1', name: 'Read' }, {}) }),
    ], [])
    render(createElement(RawLog, { rows }))
    const tools = all('chat-raw-text').filter((e) => e.textContent === 'Read(src/x.ts)')
    expect(tools).toHaveLength(1)
    expect(tools[0].className).toContain('font-mono')
    expect(tools[0].className).toContain('text-[12.5px]')
    expect(tools[0].querySelector('b')?.textContent).toBe('Read')
  })

  it('user rows prefix the sender by origin', () => {
    const rows: RawLogRow[] = [
      { kind: 'turn', turn: turn({ id: 'u1', role: 'user', text: 'a', at: 1 }) },
      { kind: 'turn', turn: turn({ id: 'u2', role: 'user', text: 'b', at: 2, origin: 'external' }) },
      { kind: 'turn', turn: turn({ id: 'u3', role: 'user', text: 'c', at: 3, origin: 'inbound-proposal' }) },
      { kind: 'turn', turn: turn({ id: 'a1', role: 'assistant', text: 'd', at: 4 }) },
    ]
    render(createElement(RawLog, { rows }))
    expect(all('chat-raw-sender').map((e) => e.textContent)).toEqual(['You:', 'Another project:', 'Proposal:'])
  })
})


describe('RawLog glyph + prefix (PRD 5913)', () => {
  it('accent ● rows share one class; unmatched tool_use renders mono Name(arg); prefix dim', () => {
    noIO()
    const turns: ChatTurn[] = [
      turn({ id: 'a', at: 10, toolUses: [{ id: 't1', label: 'Bash', detail: 'ls' } as never] }),
      turn({ id: 'u', role: 'user', at: 11, text: 'hi' }),
      turn({ id: 'ev', role: 'event', kind: 'tool_use', at: 12, text: 'preview', signal: { toolUseId: 'zz', tool: { kind: 'tool', label: 'Read' }, filePath: '/x.ts' } as never }),
      turn({ id: 'res', role: 'event', kind: 'tool_result', at: 13, signal: { toolUseId: 'yy' } as never }),
      turn({ id: 'ev2', role: 'event', kind: 'tool_use', at: 14, text: 'bare preview' }),
    ]
    render(createElement(RawLog, { rows: rawRowsFrom(turns, []) }))
    const glyphs = all('chat-raw-glyph')
    const accent = glyphs.filter((g) => g.textContent === '●' && g.getAttribute('aria-label') !== 'assistant')
    const asst = glyphs.find((g) => g.getAttribute('aria-label') === 'assistant')
    expect(asst).toBeTruthy()
    if (asst) { expect(asst.textContent).toBe('●'); expect(asst.className).toContain('text-[8px] leading-[20px] text-fg'); expect(asst.className).not.toContain('text-accent') }
    expect(accent.length).toBe(4)
    for (const g of accent) expect(g.className).toBe(accent[0].className)
    expect(accent[0].className).toContain('text-[8px] leading-[20px] text-accent')
    expect(accent[0].className).toContain('w-[14px]')
    const texts = all('chat-raw-text')
    const named = texts.find((t) => t.textContent === 'Read(/x.ts)')!
    expect(named.className).toContain('font-mono')
    expect(named.querySelector('b')?.textContent).toBe('Read')
    const bare = texts.find((t) => t.textContent === 'bare preview')!
    expect(bare.className).toContain('font-mono')
    const sender = all('chat-raw-sender')[0]
    expect(sender.className).toContain('text-fg-dim')
    expect(sender.className).toContain('font-normal')
    expect(sender.className).not.toContain('font-semibold')
  })
})

describe('RawLog per-row time', () => {
  it('user and assistant rows carry chat-raw-time with HH:MM:SS text and the full zoned tooltip', async () => {
    noIO()
    const { formatTurnTimeFull } = await import('../../../lib/formatTime')
    const at = new Date(2026, 11, 19, 22, 15, 7).getTime()
    render(createElement(RawLog, { rows: [
      { kind: 'turn', turn: turn({ id: 'u', role: 'user', at }) },
      { kind: 'turn', turn: turn({ id: 'a', role: 'assistant', at }) },
    ] }))
    const times = all('chat-raw-time')
    expect(times).toHaveLength(2)
    for (const t of times) {
      expect(t.getAttribute('title')).toBe(formatTurnTimeFull(at))
      expect(t.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/)
    }
  })
})
