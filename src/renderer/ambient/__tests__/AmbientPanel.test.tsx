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
    ['acting', { status: on('acting'), activity: 'Opening burrow', driver: 'Session Manager', stepNum: 2, steps: 3 }, 'Acting', 'Opening burrow'],
    ['speaking', { status: on('speaking') }, 'Speaking', 'while I talk'],
    ['confirm', { status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'Merge', secondsLeft: 15 } }, 'Waiting for you', 'Confirm or deny'],
    ['needs', { needs: { title: 'burrow', question: 'Legacy too?' } }, 'Listening', 'Say “stop” any time'],
    ['error', { entries: [{ kind: 'error', text: 'boom', at: 900 }] }, 'Listening', 'Say “stop” any time'],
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
      expect(q('ambient-panel-mark')!.dataset.mark).toBe(phase === 'confirm' ? 'countdown' : phase === 'needs' ? 'listening' : phase)
    })
  }
  it('frame is exactly 360x500 with board chrome', () => {
    render()
    const st = q('ambient-panel')!.style
    expect(st.width).toBe('360px'); expect(st.height).toBe('500px'); expect(st.borderRadius).toBe('20px')
    expect(st.border).toBe('1px solid var(--line)'); expect(st.background).toBe('var(--surf)')
    expect(st.boxShadow).toBe('0 14px 40px var(--shadow)')
  })
  it('menu uses an SVG three-dot icon', () => {
    render()
    expect(q('ambient-panel-menu')!.textContent).toBe('')
    expect(q('ambient-panel-menu')!.querySelectorAll('svg circle').length).toBe(3)
  })
  it('confirm ring shows the seconds numeral', () => {
    render({ status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'Set theme to dark', secondsLeft: 24 } })
    expect(q('ambient-panel-ring-secs')!.textContent).toBe('24')
    expect(q('ambient-panel-confirm-secs')!.textContent).toBe('24 s')
    expect(q('ambient-panel-confirm')!.textContent).toContain('Set theme to dark')
  })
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
  it('acting card shows summary over driver line with spinner', () => {
    render({ status: on('acting'), activity: 'Opening burrow', driver: 'Session Manager', stepNum: 2, steps: 3, entries: [{ kind: 'you', text: 'open the burrow session' }] })
    const card = q('ambient-panel-activity')!
    expect(q('ambient-panel-activity-summary')!.textContent).toBe('Opening burrow')
    expect(q('ambient-panel-activity-driver')!.textContent).toBe('Session Manager')
    expect(q('ambient-panel-activity-bar')).not.toBeNull()
    render({ status: on('acting'), activity: 'Opening burrow', driver: 'Session Manager' })
    expect(q('ambient-panel-activity-driver')!.textContent).toBe('Session Manager')
  })
  it('needs card', () => {
    render({ status: on('listening'), needs: { title: 'burrow', question: 'Cover legacy too?', epicId: 'e1' } })
    expect(q('ambient-panel-label')!.textContent).toBe('Listening')
    expect(q('ambient-panel-mic')!.textContent).toBe('Mic on')
    expect(q('ambient-panel-sub')!.textContent).toBe('Say “stop” any time')
    expect(q('ambient-panel-needs-bell')!.querySelector('path')!.getAttribute('d')).toBe('M4 11V7.25a4 4 0 018 0V11l1.25 1.25H2.75zM6.5 13.75h3')
    expect(q('ambient-panel-needs-title')!.textContent).toBe('burrow needs you')
    expect(q('ambient-panel-needs-question')!.textContent).toBe('“Cover legacy too?”')
    expect(q('ambient-panel-needs-open')!.textContent).toBe('Open session')
    expect(q('ambient-panel-needs-hint')!.textContent).toBe('or say “prompt to burrow: …”')
  })
  describe('Open session', () => {
    const setApi = (openSession: unknown) => { (window as unknown as { api: unknown }).api = { ambient: { openSession } } }
    afterEach(() => { delete (window as unknown as { api?: unknown }).api })
    const press = async (onError = vi.fn()) => {
      render({ status: on('listening'), needs: { title: 'burrow', question: 'Q', epicId: 'e1' }, onError })
      await act(async () => { q('ambient-panel-needs-open')!.click(); await new Promise((r) => setTimeout(r, 0)) })
      return onError
    }
    it('ok calls openSession and no error', async () => {
      const fn = vi.fn().mockResolvedValue({ ok: true }); setApi(fn)
      const onError = await press()
      expect(fn).toHaveBeenCalledWith({ epicId: 'e1' }); expect(onError).not.toHaveBeenCalled()
    })
    it('ok:false calls onError', async () => {
      setApi(vi.fn().mockResolvedValue({ ok: false, reason: 'gone' }))
      const onError = await press()
      expect(onError).toHaveBeenCalledTimes(1); expect(onError.mock.calls[0][0]).toContain('gone')
    })
    it('rejection calls onError, no unhandled rejection', async () => {
      setApi(vi.fn().mockRejectedValue(new Error('boom')))
      const onError = await press()
      expect(onError).toHaveBeenCalledTimes(1); expect(onError.mock.calls[0][0]).toContain('boom')
    })
  })
})

describe('AmbientPanel board polish', () => {
  it('needs card buttons stay on one line', () => {
    render({ needs: { title: 'a very long session title indeed', question: 'Q', epicId: 'e' } })
    expect(q('ambient-panel-needs-open')!.style.whiteSpace).toBe('nowrap')
    const h = q('ambient-panel-needs-hint')!.style
    expect(h.whiteSpace).toBe('nowrap'); expect(h.textOverflow).toBe('ellipsis'); expect(h.overflow).toBe('hidden')
  })
  it('acting: arrow mark and step bar', () => {
    render({ status: on('acting'), activity: 'Opening', stepNum: 2, steps: 3 })
    expect(q('ambient-panel-mark')!.dataset.mark).toBe('acting')
    expect(q('ambient-panel-mark-acting-arrow')!.querySelector('path')!.getAttribute('d')).toBe('M3.5 2.5l9 4.25-4 1.25-1.25 4z')
    expect(q('ambient-panel-activity-bar')!.style.width).toBe('67%')
    render({ status: on('acting'), activity: 'Opening', stepNum: 5, steps: 3 })
    expect(q('ambient-panel-activity-bar')!.style.width).toBe('100%')
    render({ status: on('acting'), activity: 'Opening' })
    expect(q('ambient-panel-activity-bar')).toBeNull()
  })
  it('speaking: speaker glyph, mic-slash, spoken line weight 500', () => {
    render({ status: on('speaking'), entries: [{ kind: 'agent', text: 'hi' }] })
    expect(q('ambient-panel-mark')!.dataset.mark).toBe('speaking')
    expect(q('ambient-panel-mark-speaking-glyph')).not.toBeNull()
    expect(q('ambient-panel-mic')!.querySelector('[data-testid="ambient-panel-mic-slash"]')).not.toBeNull()
    const line = container.querySelector('[data-now="true"] div') as HTMLElement
    expect(line.style.fontWeight).toBe('500')
  })
  it('thinking row shows even without a you entry', () => {
    render({ status: on('thinking') })
    expect(q('ambient-panel-thinking-row')!.textContent).toBe('Thinking…')
    render()
    expect(q('ambient-panel-thinking-row')).toBeNull()
  })
  it('listening: heard partial is a dashed italic interim bubble; empty renders none', () => {
    render({ heard: 'open the bur' })
    const b = q('ambient-entry-interim')!.firstElementChild as HTMLElement
    expect(b.textContent).toContain('open the bur')
    expect(b.style.border).toContain('dashed'); expect(b.style.fontStyle).toBe('italic')
    render({ heard: '   ' })
    expect(q('ambient-entry-interim')).toBeNull()
    render({ status: on('thinking'), heard: 'x' })
    expect(q('ambient-entry-interim')).toBeNull()
  })
  it('error: listening header, triangle glyph, 85% width, mic-blocked card', () => {
    render({ entries: [{ kind: 'error', text: 'boom', at: 900 }] })
    expect(q('ambient-panel-label')!.textContent).toBe('Listening')
    const e = container.querySelector('[data-testid="ambient-entry"][data-kind="error"]') as HTMLElement
    expect(e.style.maxWidth).toBe('85%')
    expect(e.querySelector('[data-testid="ambient-entry-error-glyph"] path')!.getAttribute('d')).toBe('M8 2.25l6 10.5H2z')
    render({ entries: [{ kind: 'error', code: 'mic-error', text: 'denied', at: 900 }] })
    const m = q('ambient-panel-mic-blocked')!
    expect(m.textContent).toContain('Microphone is blocked')
    expect(m.textContent).toContain('Ambient can’t hear you until Session Manager is allowed to use the microphone in your system settings. You can still type below.')
    expect(m.querySelector('button')).toBeNull()
    render({ entries: [{ kind: 'error', code: 'mic-error', text: 'Voice: mic denied', at: 900 }], micBlocked: true })
    expect(q('ambient-panel')!.textContent).not.toContain('Voice: mic denied')
    expect(container.querySelectorAll('[data-testid="ambient-entry"][data-kind="error"]').length).toBe(0)
  })
  it('micBlocked: listening/error/needs header reads Can’t hear you, still after ERROR_SHOW_MS', () => {
    const entry = { kind: 'error' as const, code: 'mic-error', text: 'denied', at: 900 }
    for (const p of [{}, { entries: [entry], now: 900 + 7000 }, { needs: { title: 'Burrow', question: '?' } }] as Partial<AmbientPanelProps>[]) {
      render({ ...p, micBlocked: true })
      expect(q('ambient-panel-label')!.textContent).toBe('Can’t hear you')
      expect(q('ambient-panel-sub')!.textContent).toBe('Mic off · typing still works')
      expect(q('ambient-panel-mark')!.querySelector('[data-testid="ambient-panel-mic-slash"]')).not.toBeNull()
      expect(q('ambient-panel-mic')).toBeNull()
      expect(q('ambient-panel-header')!.textContent).not.toContain('Mic on')
    }
    render({ micBlocked: false })
    expect(q('ambient-panel-label')!.textContent).toBe('Listening')
    expect(q('ambient-panel-mic')!.textContent).toBe('Mic on')
  })
  it('micBlocked on a busy phase keeps its label but the chip reads Mic off', () => {
    for (const s of ['thinking', 'acting', 'speaking']) {
      render({ status: on(s), micBlocked: true })
      expect(q('ambient-panel-mic')!.textContent).toBe('Mic off')
      expect(q('ambient-panel-header')!.querySelectorAll('[data-testid="ambient-panel-mic-slash"]').length).toBe(1)
      expect(q('ambient-panel-header')!.textContent).not.toContain('Mic on')
    }
    render({ status: on('acting'), micBlocked: true })
    expect(q('ambient-panel-label')!.textContent).toBe('Acting')
    render({ status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'X', secondsLeft: 10 }, micBlocked: true })
    expect(q('ambient-panel-label')!.textContent).toBe('Waiting for you')
    expect(q('ambient-panel-mic')!.textContent).toBe('Mic off')
  })
  it('confirm summary and Confirm label weigh 500', () => {
    render({ status: on('listening', { pending: { confirmId: 'c' } }), pending: { summary: 'X', secondsLeft: 10 } })
    expect(q('ambient-panel-confirm-summary')!.style.fontWeight).toBe('500')
    expect(q('ambient-panel-confirm-yes')!.style.fontWeight).toBe('500')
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
    expect(q('ambient-panel-stop')!.textContent).toBe('Stop')
  })
  it('has no send button; placeholder is Type instead…', () => {
    render()
    expect(q('ambient-panel-send')).toBeNull()
    expect(container.querySelector('[aria-label="Send"]')).toBeNull()
    expect((q('ambient-panel-input') as HTMLInputElement).placeholder).toBe('Type instead…')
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
