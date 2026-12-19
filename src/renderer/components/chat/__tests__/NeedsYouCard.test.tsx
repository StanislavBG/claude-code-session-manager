// @vitest-environment jsdom
import { createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { NeedsYouCard, NeedsYouAction, DecidedNotice } from '../NeedsYouCard'

let host: HTMLDivElement
let root: Root
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove() })
const render = (el: ReactElement) => act(() => root.render(el))
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

describe('NeedsYouCard', () => {
  it('renders kind, meta, headline, body with shell styling', () => {
    render(createElement(NeedsYouCard, { kind: 'question', meta: '2m ago', headline: 'Ship it?', body: 'Pick one', actions: null }))
    const c = q('chat-needs-you-card')!
    expect(c.className).toContain('border-accent')
    expect(c.className).toContain('bg-bg-hi')
    expect(q('chat-needs-you-kind')!.textContent).toBe('● Needs you · question')
    expect(q('chat-needs-you-meta')!.textContent).toBe('2m ago')
    expect(q('chat-needs-you-headline')!.className).toContain('font-serif')
    expect(c.textContent).toContain('Ship it?')
    expect(c.textContent).toContain('Pick one')
    expect(q('chat-needs-you-details-toggle')).toBeNull()
  })

  it('hides details by default and reveals on toggle', () => {
    render(createElement(NeedsYouCard, { kind: 'consent', headline: 'h', actions: null, details: 'secret stuff', detailsLabel: 'Why' }))
    const t = q('chat-needs-you-details-toggle')!
    expect(t.textContent).toContain('› Why')
    expect(q('chat-needs-you-details')).toBeNull()
    act(() => t.click())
    expect(q('chat-needs-you-details')!.textContent).toBe('secret stuff')
    expect(t.textContent).toContain('⌄ Why')
  })

  it('defaults details label', () => {
    render(createElement(NeedsYouCard, { kind: 'k', headline: 'h', actions: null, details: 'x' }))
    expect(q('chat-needs-you-details-toggle')!.textContent).toContain('Details')
  })
})

describe('NeedsYouCard controlled details', () => {
  it('renders details immediately when detailsOpen=true and reports toggles', () => {
    const onT = vi.fn()
    render(createElement(NeedsYouCard, { kind: 'k', headline: 'h', actions: null, details: 'body', detailsOpen: true, onDetailsToggle: onT }))
    expect(q('chat-needs-you-details')!.textContent).toBe('body')
    act(() => q('chat-needs-you-details-toggle')!.click())
    expect(onT).toHaveBeenCalledWith(false)
    expect(q('chat-needs-you-details')!.hidden).toBe(false)
    render(createElement(NeedsYouCard, { kind: 'k', headline: 'h', actions: null, details: 'body', detailsOpen: false, onDetailsToggle: onT }))
    expect(q('chat-needs-you-details')!.hidden).toBe(true)
  })
  it('renders no body when detailsOpen=true but no details', () => {
    render(createElement(NeedsYouCard, { kind: 'k', headline: 'h', actions: null, detailsOpen: true }))
    expect(q('chat-needs-you-details')).toBeNull()
  })
  it('uncontrolled toggles open and closed, calling onDetailsToggle', () => {
    const onT = vi.fn()
    render(createElement(NeedsYouCard, { kind: 'k', headline: 'h', actions: null, details: 'x', onDetailsToggle: onT }))
    expect(q('chat-needs-you-details')).toBeNull()
    act(() => q('chat-needs-you-details-toggle')!.click())
    expect(q('chat-needs-you-details')!.hidden).toBe(false)
    act(() => q('chat-needs-you-details-toggle')!.click())
    expect(q('chat-needs-you-details')!.hidden).toBe(true)
    expect(onT.mock.calls).toEqual([[true], [false]])
  })
})

describe('NeedsYouAction', () => {
  it('styles variants and fires clicks', () => {
    const p = vi.fn(); const s = vi.fn(); const qu = vi.fn()
    render(createElement(NeedsYouCard, {
      kind: 'k', headline: 'h',
      actions: [
        createElement(NeedsYouAction, { key: 1, variant: 'primary', onClick: p }, 'Yes'),
        createElement(NeedsYouAction, { key: 2, variant: 'secondary', onClick: s }, 'No'),
        createElement(NeedsYouAction, { key: 3, variant: 'quiet', onClick: qu, disabled: true }, 'Later'),
      ],
    }))
    const btn = (v: string) => host.querySelector(`[data-variant="${v}"]`) as HTMLButtonElement
    expect(btn('primary').className).toContain('bg-accent text-white font-semibold')
    expect(btn('secondary').className).toContain('bg-white')
    expect(btn('quiet').className).toContain('border-0')
    act(() => { btn('primary').click(); btn('secondary').click(); btn('quiet').click() })
    expect(p).toHaveBeenCalledTimes(1)
    expect(s).toHaveBeenCalledTimes(1)
    expect(qu).not.toHaveBeenCalled()
  })
})

describe('DecidedNotice', () => {
  it('renders without Undo', () => {
    render(createElement(DecidedNotice, { tone: 'neutral', text: 'Skipped' }))
    const n = q('chat-decided-notice')!
    expect(n.className).toContain('bg-bg-elev')
    expect(n.textContent).toBe('Skipped')
    expect(n.querySelector('button')).toBeNull()
  })
  it('renders Undo and calls it', () => {
    const u = vi.fn()
    render(createElement(DecidedNotice, { tone: 'done', text: 'Approved', onUndo: u }))
    const b = q('chat-decided-notice')!.querySelector('button')!
    expect(b.textContent).toBe('Undo')
    act(() => b.click())
    expect(u).toHaveBeenCalledTimes(1)
  })
})
