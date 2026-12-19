// @vitest-environment jsdom
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { FoldLine, FoldTimeline } from '../FoldLine'

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })
const render = (el: ReactElement) => act(() => root.render(el))
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

describe('FoldLine', () => {
  it('updates: plural/singular, tone dot, chevron', () => {
    render(createElement(FoldLine, { variant: 'updates', count: 3, summary: 'tests pass', tone: 'done', open: false, onToggle: () => {} }))
    const b = q('chat-fold-updates')!
    expect(b.textContent).toContain('3 updates')
    expect(b.textContent).toContain('tests pass')
    expect(b.textContent).toContain('›')
    expect(b.textContent).not.toMatch(/[\u25B8\u25BE]/)
    expect(q('chat-fold-dot')!.className).toContain('bg-sage')
    render(createElement(FoldLine, { variant: 'updates', count: 1, summary: '', tone: 'needs', open: true, onToggle: () => {} }))
    expect(q('chat-fold-updates')!.textContent).toContain('1 update')
    expect(q('chat-fold-updates')!.textContent).not.toContain('1 updates')
    expect(q('chat-fold-updates')!.textContent).toContain('⌄')
    expect(q('chat-fold-dot')!.className).toContain('bg-accent')
  })

  it('tools label with names; singular', () => {
    render(createElement(FoldLine, { variant: 'tools', count: 3, summary: '', names: ['Read', 'Grep', 'Bash'], open: false, onToggle: () => {} }))
    expect(q('chat-fold-tools')!.textContent).toBe('›Used 3 tools· Read, Grep, Bash')
    render(createElement(FoldLine, { variant: 'tools', count: 1, summary: '', names: ['Read'], open: false, onToggle: () => {} }))
    expect(q('chat-fold-tools')!.textContent).toContain('Used 1 tool·')
  })

  it('followups label', () => {
    render(createElement(FoldLine, { variant: 'followups', count: 4, summary: '', open: false, onToggle: () => {} }))
    expect(q('chat-fold-followups')!.textContent).toContain('4 follow-ups closed')
    render(createElement(FoldLine, { variant: 'followups', count: 1, summary: '', open: false, onToggle: () => {} }))
    expect(q('chat-fold-followups')!.textContent).toContain('1 follow-up closed')
  })

  it('toggle, aria-expanded, body only when open', () => {
    const onToggle = vi.fn()
    const child = createElement('p', null, 'inside')
    render(createElement(FoldLine, { variant: 'tools', count: 2, summary: '', open: false, onToggle }, child))
    expect(q('chat-fold-tools')!.getAttribute('aria-expanded')).toBe('false')
    expect(q('chat-fold-tools-body')).toBeNull()
    act(() => q('chat-fold-tools')!.click())
    expect(onToggle).toHaveBeenCalledTimes(1)
    render(createElement(FoldLine, { variant: 'tools', count: 2, summary: '', open: true, onToggle }, child))
    expect(q('chat-fold-tools')!.getAttribute('aria-expanded')).toBe('true')
    expect(q('chat-fold-tools-body')!.textContent).toBe('inside')
  })
})

describe('FoldTimeline', () => {
  it('renders rows', () => {
    render(createElement(FoldTimeline, { rows: [
      { time: '9:01', tone: 'done', text: 'a' }, { time: '9:02', tone: 'needs', text: 'b' },
    ] }))
    const rows = host.querySelectorAll('[data-testid="chat-fold-timeline-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[1].textContent).toBe('9:02b')
  })
})
