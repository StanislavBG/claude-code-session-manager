// @vitest-environment jsdom
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { SessionSummaryCard, splitHeadline, stripMarkdown, useReplySummaries, type ReplySummaries } from '../SessionSummaryCard'
import { useToast } from '../../../state/toast'

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove(); delete (window as unknown as { api?: unknown }).api })
const render = (el: ReactElement) => act(() => root.render(el))
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

describe('SessionSummaryCard', () => {
  it('renders nothing-needs-you footer and chips', () => {
    const onRead = vi.fn(); const chip = vi.fn()
    render(createElement(SessionSummaryCard, { meta: 'm', headline: 'H', body: 'B', chips: [{ label: 'Diff', onClick: chip }], onReadConversation: onRead }))
    expect(q('chat-summary-headline')!.className).toContain('text-[24px]')
    expect(q('chat-summary-headline')!.className).toContain('line-clamp-2')
    expect(q('chat-summary-headline')!.className).toContain('font-semibold')
    expect(q('chat-summary-headline')!.getAttribute('title')).toBe('H')
    expect(q('chat-session-summary')!.textContent).toContain('Nothing needs you right now.')
    expect(q('chat-summary-meta')!.textContent).toBe('Session summary · m')
    expect(q('chat-summary-meta')!.textContent!.split('Session summary · ').length).toBe(2)
    expect(q('chat-summary-read')!.className).toContain('border border-line rounded-[8px] px-[14px] py-2')
    act(() => q('chat-summary-read')!.click()); expect(onRead).toHaveBeenCalled()
    act(() => q('chat-summary-chip')!.click()); expect(chip).toHaveBeenCalled()
  })
  it('renders needs-you footer with Show me', () => {
    const jump = vi.fn()
    render(createElement(SessionSummaryCard, { meta: 'm', headline: 'H', body: 'B', chips: [], needsYou: 'Pick a db', onReadConversation: vi.fn(), onJumpToNeedsYou: jump }))
    expect(q('chat-summary-read')).toBeNull()
    expect(q('chat-summary-needs-you')!.textContent).toBe('Pick a db')
    act(() => q('chat-summary-show-me')!.click()); expect(jump).toHaveBeenCalled()
  })
})

describe('stripMarkdown', () => {
  it('strips markdown to plain text', () => {
    expect(stripMarkdown('')).toBe('')
    expect(stripMarkdown('**')).toBe('')
    expect(stripMarkdown('```ts\nconst a = 1\n```')).toBe('const a = 1')
    expect(stripMarkdown('[a](b)')).toBe('a')
    expect(stripMarkdown('call snake_case_identifier now')).toBe('call snake_case_identifier now')
    expect(stripMarkdown('## Done\n\n- **Fixed** `foo` and _bar_')).toBe('Fixed foo and bar')
    expect(stripMarkdown('## A\nB. C')).toBe('B. C')
    expect(stripMarkdown('A\nB')).toBe('A. B')
    expect(stripMarkdown('A.\nB')).toBe('A. B')
    expect(stripMarkdown('## Only')).toBe('Only')
  })
})

describe('splitHeadline', () => {
  it('handles cases', () => {
    expect(splitHeadline('')).toEqual({ headline: '', body: '' })
    expect(splitHeadline('no punctuation here')).toEqual({ headline: 'no punctuation here', body: '' })
    expect(splitHeadline('Shipped v0.1. Next we test.')).toEqual({ headline: 'Shipped v0.1.', body: 'Next we test.' })
    expect(splitHeadline('Use e.g. x then. Done')).toEqual({ headline: 'Use e.g. x then.', body: 'Done' })
    expect(splitHeadline('Up 3. 5 more')).toEqual({ headline: 'Up 3. 5 more', body: '' })
    const first = 'word '.repeat(60).trim() + '.'
    const long = splitHeadline(first + ' Second sentence here.')
    expect(long).toEqual({ headline: first, body: 'Second sentence here.' })
    expect(long.headline).not.toContain('…')
    const huge = 'x'.repeat(600)
    expect(splitHeadline(huge)).toEqual({ headline: huge, body: '' })
  })
})

let got: ReplySummaries | null = null
function Probe() { got = useReplySummaries('/p', 's1'); return null }
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

describe('useReplySummaries', () => {
  beforeEach(() => { got = null; useToast.setState({ toasts: [], history: [], unreadCount: 0 }) })
  it('reads summaries, skipping degraded empty ones', async () => {
    const list = vi.fn().mockResolvedValue([
      { ts: '2026-01-02T00:00:00Z', summary: 'second', sessionId: 's1', cwd: '/p', prompt: '', result: '' },
      { ts: '2026-01-01T00:00:00Z', summary: 'first', sessionId: 's1', cwd: '/p', prompt: '', result: '' },
      { ts: '2026-01-03T00:00:00Z', summary: '', degraded: true, sessionId: 's1', cwd: '/p', prompt: '', result: '' },
    ])
    ;(window as unknown as { api: unknown }).api = { exchanges: { list } }
    render(createElement(Probe)); await flush()
    expect(list).toHaveBeenCalledWith({ cwd: '/p', sessionId: 's1', limit: 500 })
    expect(got!.byTs.size).toBe(2)
    expect(got!.byTs.get('2026-01-01T00:00:00Z')).toBe('first')
    expect(got!.latest).toBe('second')
  })
  it('missing API → empty, no toast', async () => {
    render(createElement(Probe)); await flush()
    expect(got!.latest).toBeNull(); expect(useToast.getState().toasts).toHaveLength(0)
  })
  it('web remote → empty, no call, no toast', async () => {
    const list = vi.fn().mockRejectedValue(new Error('x'))
    ;(window as unknown as { api: unknown }).api = { __remote: true, exchanges: { list } }
    render(createElement(Probe)); await flush()
    expect(list).not.toHaveBeenCalled(); expect(useToast.getState().toasts).toHaveLength(0)
  })
  it('rejected call toasts once', async () => {
    const list = vi.fn().mockRejectedValue(new Error('boom'))
    ;(window as unknown as { api: unknown }).api = { exchanges: { list } }
    render(createElement(Probe)); await flush()
    const t = useToast.getState().toasts
    expect(t).toHaveLength(1); expect(t[0].kind).toBe('error')
  })
})
