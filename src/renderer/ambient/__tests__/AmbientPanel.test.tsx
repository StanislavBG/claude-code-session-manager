// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AmbientPanel, type AmbientPanelProps } from '../AmbientPanel'

let container: HTMLDivElement
let root: Root
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const on = (state: string, extra: Record<string, unknown> = {}) => ({ enabled: true, state, ...extra }) as unknown as AmbientPanelProps['status']

function render(p: Partial<AmbientPanelProps> = {}) {
  const props: AmbientPanelProps = { status: on('listening'), entries: [], now: 1000, onSend: vi.fn(), onStop: vi.fn(), ...p }
  act(() => root.render(createElement(AmbientPanel, props)))
  return props
}

beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('AmbientPanel header', () => {
  const cases: Array<[string, Partial<AmbientPanelProps>, string, string]> = [
    ['listening', {}, 'Listening', 'Say “stop” any time'],
    ['thinking', { status: on('thinking') }, 'Thinking', 'Working out what you asked'],
    ['acting', { status: on('acting'), activity: 'Opening PR', driver: 'git', step: '2 of 3' }, 'Opening PR', 'git · 2 of 3'],
    ['speaking', { status: on('speaking') }, 'Speaking', 'while I talk'],
    ['confirm', { status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'Merge', secondsLeft: 15 } }, 'Waiting for you', 'Confirm or deny'],
    ['needs', { needs: { title: 'burrow', question: 'Legacy too?' } }, 'burrow needs you', 'Answer with “prompt to burrow: …”'],
    ['error', { entries: [{ kind: 'error', text: 'boom', at: 900 }] }, 'Didn’t work', 'Say it again, or type it'],
  ]
  for (const [phase, p, label, sub] of cases) {
    it(`renders ${phase}`, () => {
      render(p)
      expect(q('ambient-panel')!.dataset.phase).toBe(phase)
      expect(q('ambient-panel-label')!.textContent).toBe(label)
      expect(q('ambient-panel-sub')!.textContent).toBe(sub)
      if (phase === 'speaking') {
        expect(q('ambient-panel-mic')!.dataset.mic).toBe('paused'); expect(q('ambient-panel-mic-dot')).toBeNull()
      } else {
        expect(q('ambient-panel-mic')!.textContent).toBe('Mic on'); expect(q('ambient-panel-mic-dot')).not.toBeNull()
      }
      expect(q('ambient-panel-mark')!.dataset.mark).toBe(phase === 'confirm' ? 'countdown' : phase)
    })
  }
  it('header is the drag handle; buttons are no-drag', () => {
    render()
    expect(q("ambient-panel-header")!.dataset.drag).toBe("drag")
    for (const b of Array.from(container.querySelectorAll('button'))) expect(b.dataset.drag).toBe("no-drag")
  })
})

describe('AmbientPanel conversation', () => {
  it('renders entry kinds, typed mark and now marker', () => {
    render({ status: on('speaking'), entries: [
      { kind: 'you', text: 'hi', source: 'typed' }, { kind: 'you', text: 'yo', source: 'voice' },
      { kind: 'error', text: 'bad', at: 0 }, { kind: 'system', text: 'Stopped · confirm denied' }, { kind: 'agent', text: 'hello' },
    ] })
    const es = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="ambient-entry"]'))
    expect(es.map((e) => e.dataset.kind)).toEqual(['you', 'you', 'error', 'system', 'agent'])
    expect(es[0].querySelector('[data-testid="ambient-entry-typed"]')).not.toBeNull()
    expect(es[1].querySelector('[data-testid="ambient-entry-typed"]')).toBeNull()
    expect(es[0].getAttribute('style')).toMatch(/flex-end/)
    expect(es[0].innerHTML).toContain('var(--you)')
    expect(es[3].textContent).toBe('Stopped · confirm denied')
    expect(es[4].dataset.now).toBe('true')
    expect(q('ambient-panel-empty')).toBeNull()
  })
  it('shows the empty hint', () => {
    render()
    expect(q('ambient-panel-empty')!.textContent).toBe('Say “stop” any time')
  })
  it('scrolls only its own scroller', () => {
    const spy = vi.fn()
    ;(HTMLElement.prototype as unknown as { scrollBy: unknown }).scrollBy = spy
    const orig = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const top = this.dataset.testid === 'ambient-panel-scroller' ? 0 : 500
      return { top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    }
    try {
      render({ entries: [{ kind: 'agent', text: 'a' }] })
      expect(spy).toHaveBeenCalled()
      expect(spy.mock.contexts[0]).toBe(q('ambient-panel-scroller'))
    } finally { HTMLElement.prototype.getBoundingClientRect = orig }
  })
})

describe('AmbientPanel cards', () => {
  it('confirm card math and buttons', () => {
    const onConfirm = vi.fn(), onDeny = vi.fn()
    render({ status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'Merge the parser PR', step: 'Step 2 of 3', secondsLeft: 12 }, onConfirm, onDeny })
    const card = q('ambient-panel-confirm')!
    expect(card.textContent).toContain('Confirm?')
    expect(q('ambient-panel-confirm-secs')!.textContent).toBe('12 s')
    expect(q('ambient-panel-confirm-summary')!.textContent).toBe('Merge the parser PR')
    expect(q('ambient-panel-confirm-step')!.textContent).toBe('Step 2 of 3')
    expect(q('ambient-panel-confirm-bar')!.style.width).toBe('40%')
    expect(card.textContent).toContain('Or say “confirm” or “deny”.')
    act(() => { q('ambient-panel-confirm-yes')!.click(); q('ambient-panel-confirm-no')!.click() })
    expect(onConfirm).toHaveBeenCalledTimes(1); expect(onDeny).toHaveBeenCalledTimes(1)
  })
  it('confirm card without step', () => {
    render({ status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'X', secondsLeft: 30 } })
    expect(q('ambient-panel-confirm-step')).toBeNull()
    expect(q('ambient-panel-confirm-bar')!.style.width).toBe('100%')
  })
  it('needs card', () => {
    render({ needs: { title: 'burrow', question: 'Cover legacy too?' } })
    expect(q('ambient-panel-needs-title')!.textContent).toBe('burrow needs you')
    expect(q('ambient-panel-needs-question')!.textContent).toContain('Cover legacy too?')
    expect(q('ambient-panel-needs-hint')!.textContent).toBe('Answer with “prompt to burrow: …”')
  })
})

describe('AmbientPanel footer', () => {
  it('Enter sends via onSend and clears; Stop calls onStop', () => {
    const p = render()
    const input = q('ambient-panel-input') as HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  hello ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(p.onSend).toHaveBeenCalledWith('hello')
    expect(input.value).toBe('')
    act(() => { q('ambient-panel-stop')!.click() })
    expect(p.onStop).toHaveBeenCalledTimes(1)
  })
  it('never auto-focuses; input is the only text field', () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    render({ entries: [{ kind: 'agent', text: 'a' }] })
    expect(focus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(document.body)
    expect(container.querySelectorAll('input, textarea, [contenteditable]').length).toBe(1)
    expect(container.querySelector('[autofocus]')).toBeNull()
    focus.mockRestore()
  })
})
