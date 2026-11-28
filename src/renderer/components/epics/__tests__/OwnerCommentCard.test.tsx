// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, afterEach } from 'vitest'
import { OwnerCommentCard } from '../OwnerCommentCard'
import type { PromptSessionEvent } from '../../../state/promptSessions'

let root: Root | null = null
let host: HTMLElement | null = null

function mount(event: PromptSessionEvent): HTMLElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root!.render(createElement(OwnerCommentCard, { event })))
  return host
}

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

function ev(mode: 'approve' | 'send-back', text: string): PromptSessionEvent {
  return { id: 'e1', promptSessionId: 's1', causedByEventId: null, kind: 'response', at: '2026-11-28T00:00:00Z', text, notice: 'owner-comment', ownerComment: { mode } } as PromptSessionEvent
}

describe('OwnerCommentCard', () => {
  it('approve mode shows the approved heading and verbatim text', () => {
    const el = mount(ev('approve', 'line one\nline two'))
    const card = el.querySelector('[data-testid="owner-comment-card"]')!
    expect(card.querySelector('[data-testid="owner-comment-heading"]')!.textContent).toBe('Your comment — approved with it')
    expect(card.querySelector('[data-testid="owner-comment-text"]')!.textContent).toBe('line one\nline two')
  })

  it('send-back mode shows the sent-back heading', () => {
    const el = mount(ev('send-back', 'no'))
    expect(el.querySelector('[data-testid="owner-comment-heading"]')!.textContent).toBe('Your comment — sent back to the sender')
  })

  it('renders HTML in the text literally', () => {
    const el = mount(ev('approve', '<b>x</b>'))
    const text = el.querySelector('[data-testid="owner-comment-text"]')!
    expect(text.textContent).toBe('<b>x</b>')
    expect(text.querySelector('b')).toBeNull()
  })
})
