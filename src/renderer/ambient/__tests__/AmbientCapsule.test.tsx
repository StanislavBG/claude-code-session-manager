// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { derivePhase } from '../phase'
import { AmbientCapsule, RING_C, NEEDS_TITLE_MAX, type AmbientCapsuleProps } from '../AmbientCapsule'
import type { AmbientStatus } from '../../../preload/api'

let container: HTMLDivElement
let root: Root
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const base: AmbientStatus = { enabled: true, state: 'listening', drivers: [], lastTurns: [], needs: [] }
const cb = () => ({ onStop: vi.fn(), onExpand: vi.fn(), onConfirm: vi.fn(), onDeny: vi.fn() })

function render(p: Partial<AmbientCapsuleProps>) {
  const props: AmbientCapsuleProps = { status: base, entries: [], phase: 'listening', ...cb(), ...p }
  act(() => root.render(createElement(AmbientCapsule, props)))
  return props
}
const text = () => [q('ambient-capsule-label')?.textContent, q('ambient-capsule-sub')?.textContent]

beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('AmbientCapsule', () => {
  it('off renders nothing', () => { render({ phase: 'off' }); expect(container.innerHTML).toBe('') })

  it('listening: heard, last agent line, default', () => {
    render({ heard: 'open burrow' }); expect(text()).toEqual(['Listening', '“open burrow…”'])
    render({ entries: [{ who: 'agent', text: 'Done.' }, { who: 'you', text: 'hi' }] }); expect(text()[1]).toBe('Done.')
    render({}); expect(text()[1]).toBe('Say “stop” any time')
    expect(q('ambient-capsule-mark-listening')).toBeTruthy()
  })

  it('listening bars follow level', () => {
    render({ level: 1 })
    const h1 = [...q('ambient-capsule-bars')!.querySelectorAll('i')].map((i) => (i as HTMLElement).style.height)
    expect(h1).toEqual(['12px', '21px', '27px', '17px', '23px'])
    render({ level: 0 })
    const h0 = [...q('ambient-capsule-bars')!.querySelectorAll('i')].map((i) => (i as HTMLElement).style.height)
    expect(h0).toEqual(['8px', '14px', '18px', '11px', '15px'])
  })

  it('thinking / acting / speaking / error / needs text and marks', () => {
    render({ phase: 'thinking', entries: [{ who: 'you', text: 'run tests' }, { who: 'agent', text: 'ok' }] })
    expect(text()).toEqual(['Thinking', '“run tests”']); expect(q('ambient-capsule-mark-thinking')).toBeTruthy()
    render({ phase: 'acting', status: { ...base, activity: { summary: 'Opening burrow', driver: 'desktop', step: 2, steps: 4 } } })
    expect(text()).toEqual(['Opening burrow', 'desktop · Stop cancels']); expect(container.querySelector('.spin')).toBeTruthy()
    render({ phase: 'speaking', status: { ...base, speaking: { text: 'Two jobs running.' } } })
    expect(text()).toEqual(['Speaking', 'Two jobs running.']); expect(q('ambient-capsule-mark-speaking')).toBeTruthy()
    render({ phase: 'error', entries: [{ who: 'agent', kind: 'error', text: 'No driver.' }] })
    expect(text()).toEqual(['Didn’t work', 'No driver.']) // no code
    expect(q('ambient-capsule')!.style.border).toBe('1px solid var(--line)')
    render({ phase: 'needs', status: { ...base, needs: [{ epicId: 'e', title: 'burrow', question: 'Cover legacy?' }] } })
    expect(text()).toEqual(['burrow needs you', 'Cover legacy?'])
    expect(q('ambient-capsule')!.style.border).toBe('1.5px solid var(--clay)')
  })

  it('error titles map by code (board 23 In mini)', () => {
    const t = (e: Record<string, string>) => { render({ phase: 'error', entries: [{ who: 'you', text: 'x' }, { who: 'agent', kind: 'error', ...e }] }); return text() }
    expect(t({ code: 'not-understood', text: 'Say it again?' })).toEqual(['Didn’t catch that', 'Say it again?'])
    expect(t({ code: 'no-slot', text: 'All slots busy.' })).toEqual(['Busy', 'All slots busy.'])
    expect(t({ code: 'mic-error', text: 'NotAllowedError' })).toEqual(['Can’t hear you', 'Microphone is blocked'])
    expect(t({ code: 'intent-failed', text: 'I didn’t catch that.' })).toEqual(['Didn’t catch that', 'I didn’t catch that.'])
    expect(t({ code: 'intent-failed', text: "I didn't catch that." })[0]).toBe('Didn’t catch that')
    expect(t({ code: 'intent-failed', text: 'Model unreachable.' })).toEqual(['Couldn’t reach the model', 'Model unreachable.'])
    expect(t({ code: 'weird', text: 'boom' })).toEqual(['Didn’t work', 'boom'])
    expect(t({ text: 'boom' })).toEqual(['Didn’t work', 'boom'])
    expect(t({ code: 'no-slot' })).toEqual(['Busy', ''])
  })

  it('needs label: one inline block that wraps (board 20)', () => {
    render({ phase: 'needs', status: { ...base, needs: [{ epicId: 'e', title: 'burrow', question: 'q' }] } })
    const l = q('ambient-capsule-label')!
    expect(l.textContent).toBe('burrow needs you')
    expect(l.children.length).toBe(0)
    expect([l.style.whiteSpace, l.style.textOverflow, l.style.overflow, l.style.paddingLeft]).toEqual(['normal', '', 'hidden', ''])
    expect(l.style.display).toBe('-webkit-box')
    const ls = l.style as unknown as Record<string, string>
    expect(ls.webkitBoxOrient ?? ls.WebkitBoxOrient).toBe('vertical')
    expect(String(ls.webkitLineClamp ?? ls.WebkitLineClamp)).toBe('2')
    expect(q('ambient-capsule-label-title')).toBeNull(); expect(q('ambient-capsule-label-suffix')).toBeNull()
    expect(q('ambient-capsule')!.style.minHeight).toBe('60px'); expect(q('ambient-capsule')!.style.height).toBe('')
  })

  it('needs title over 16 chars is cut in JS so needs you stays visible', () => {
    const atMax = 'a'.repeat(NEEDS_TITLE_MAX)
    render({ phase: 'needs', status: { ...base, needs: [{ epicId: 'e', title: atMax, question: 'q' }] } })
    expect(q('ambient-capsule-label')!.textContent).toBe(atMax + ' needs you')
    render({ phase: 'needs', status: { ...base, needs: [{ epicId: 'e', title: 'b'.repeat(40), question: 'q' }] } })
    expect(q('ambient-capsule-label')!.textContent).toBe('b'.repeat(16) + '… needs you')
  })

  it('acting sub forms', () => {
    const sub = (activity: NonNullable<AmbientStatus['activity']>) => { render({ phase: 'acting', status: { ...base, activity } }); return text()[1] }
    expect(sub({ summary: 's', driver: 'desktop', step: 2, steps: 4 })).toBe('desktop · Stop cancels')
    expect(sub({ summary: 's', driver: 'desktop', step: 2 })).toBe('desktop · Stop cancels')
    expect(sub({ summary: 's', driver: '', step: 2, steps: 4 })).toBe('Stop cancels')
    expect(sub({ summary: 's', driver: 'desktop' })).toBe('desktop · Stop cancels')
    expect(sub({ summary: 's', driver: '' })).toBe('Stop cancels')
  })

  it('root font is Inter on idle and confirm capsules', () => {
    render({}); expect(q('ambient-capsule')!.style.fontFamily).toContain('Inter')
    render({ phase: 'confirm', status: { ...base, pending: { confirmId: 'c', summary: 'x', countdownS: 30 } } })
    expect(q('ambient-capsule')!.style.fontFamily).toContain('Inter')
  })

  it('thinking with no you entry shows the board fallback', () => {
    render({ phase: 'thinking', entries: [{ who: 'agent', text: 'ok' }] })
    expect(text()).toEqual(['Thinking', 'Working out what you asked'])
  })

  it('busy turn shows over needs, needs shows once idle', () => {
    const needs = [{ epicId: 'e', title: 'burrow', question: 'Cover legacy?' }]
    const st = (state: 'thinking' | 'listening'): AmbientStatus => ({ ...base, state, needs })
    const ph = (s: AmbientStatus) => derivePhase({ enabled: s.enabled, state: s.state, pending: s.pending, needs: s.needs.length > 0 }, [], 0)
    render({ status: st('thinking'), phase: ph(st('thinking')) })
    expect(q('ambient-capsule')!.getAttribute('data-phase')).toBe('thinking'); expect(q('ambient-capsule-mark-thinking')).toBeTruthy()
    render({ status: st('listening'), phase: ph(st('listening')) })
    expect(q('ambient-capsule')!.getAttribute('data-phase')).toBe('needs'); expect(text()).toEqual(['burrow needs you', 'Cover legacy?'])
  })

  it('capsule geometry, drag regions, stop/expand callbacks', () => {
    const p = render({})
    const c = q('ambient-capsule')!
    expect(c.style.width).toBe('340px'); expect(c.style.minHeight).toBe('60px'); expect(c.style.borderRadius).toBe('30px')
    expect(c.getAttribute('data-app-region')).toBe('drag')
    expect(q('ambient-capsule-stop')!.getAttribute('data-app-region')).toBe('no-drag')
    expect(q('ambient-capsule-expand')!.getAttribute('data-app-region')).toBe('no-drag')
    act(() => q('ambient-capsule-stop')!.click()); act(() => q('ambient-capsule-expand')!.click())
    expect(p.onStop).toHaveBeenCalledTimes(1); expect(p.onExpand).toHaveBeenCalledTimes(1)
  })

  it('confirm: ring math, summary, buttons, hint', () => {
    const p = render({ phase: 'confirm', secondsLeft: 12, status: { ...base, pending: { confirmId: 'c', summary: 'Merge the parser PR', countdownS: 12 } } })
    const c = 2 * Math.PI * 18.5
    expect(RING_C).toBeCloseTo(c)
    expect(q('ambient-capsule-ring-arc')!.getAttribute('stroke-dasharray')).toBe((c * 12 / 30).toFixed(1) + ' ' + c.toFixed(1))
    expect(q('ambient-capsule-ring')!.style.width).toBe('40px')
    expect(q('ambient-capsule-summary')!.textContent).toBe('Merge the parser PR')
    expect(q('ambient-capsule-hint')!.textContent).toBe('or say “confirm” or “deny” · silence cancels in 12 s')
    expect(q('ambient-capsule-confirm')!.style.background).toBe('var(--clay)')
    expect(q('ambient-capsule')!.style.borderRadius).toBe('22px')
    act(() => q('ambient-capsule-confirm')!.click()); act(() => q('ambient-capsule-deny')!.click()); act(() => q('ambient-capsule-stop')!.click())
    expect(p.onConfirm).toHaveBeenCalledTimes(1); expect(p.onDeny).toHaveBeenCalledTimes(1); expect(p.onStop).toHaveBeenCalledTimes(1)
  })

  it('label (except needs) and sub truncate to one line with an ellipsis for long text', () => {
    const long = 'x'.repeat(200)
    const check = (ids = ['ambient-capsule-label', 'ambient-capsule-sub']) => {
      for (const id of ids) {
        const st = q(id)!.style
        expect([st.whiteSpace, st.overflow, st.textOverflow]).toEqual(['nowrap', 'hidden', 'ellipsis'])
      }
      expect(q('ambient-capsule')!.style.minHeight).toBe('60px')
    }
    render({ phase: 'acting', status: { ...base, activity: { summary: long, driver: long, step: 1, steps: 2 } } }); check()
    render({ phase: 'listening', heard: long }); check()
    render({ phase: 'needs', status: { ...base, needs: [{ epicId: 'e', title: long, question: long }] } }); check(['ambient-capsule-sub'])
    expect(q('ambient-capsule-label')!.style.whiteSpace).toBe('normal')
  })
})
