// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

const stopSpeaking = vi.fn()
vi.mock('../../lib/speechSynthesis', () => ({ stopSpeaking: () => stopSpeaking() }))

const voiceCalls: boolean[] = []
vi.mock('../useAmbientVoice', () => ({ useAmbientVoice: (on: boolean) => { voiceCalls.push(on); return { error: null } } }))
const st = (o: Record<string, unknown>) => ({ ok: true, status: { drivers: [], lastTurns: [], ...o } })

import { AmbientWidget } from '../AmbientWidget'

type Cb = (s: unknown) => void
let push: Cb
let unsub: ReturnType<typeof vi.fn>
let api: Record<string, ReturnType<typeof vi.fn>>
let container: HTMLDivElement
let root: Root
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }

async function mount(status: unknown = st({ enabled: true, state: 'listening' })) {
  api.status.mockResolvedValue(status)
  act(() => root.render(createElement(AmbientWidget)))
  await flush()
}
function setInput(el: HTMLInputElement, v: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  vi.useFakeTimers()
  unsub = vi.fn()
  stopSpeaking.mockClear(); voiceCalls.length = 0
  api = {
    status: vi.fn(),
    onState: vi.fn((cb: Cb) => { push = cb; return unsub }),
    answer: vi.fn().mockResolvedValue({ ok: true }),
    turn: vi.fn().mockResolvedValue({ ok: true }),
    stop: vi.fn().mockResolvedValue({ ok: true }),
  }
  ;(window as unknown as { api: unknown }).api = { ambient: api }
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers() })

describe('AmbientWidget', () => {
  it('seeds from status once with no push, then applies pushes, unsubscribes on unmount', async () => {
    await mount(st({ enabled: true, state: 'thinking' }))
    expect(api.status).toHaveBeenCalledTimes(1)
    expect(q('ambient-status')!.textContent).toBe('Thinking')
    expect(voiceCalls[voiceCalls.length - 1]).toBe(true)
    act(() => push({ enabled: true, state: 'speaking', entry: { at: 1, who: 'agent', text: 'hi' } }))
    expect(q('ambient-status')!.textContent).toBe('Speaking')
    const es = container.querySelectorAll('[data-testid="ambient-entry"]')
    expect(es.length).toBe(1)
    expect(es[0].getAttribute('data-who')).toBe('agent')
    act(() => root.unmount())
    expect(unsub).toHaveBeenCalled()
    root = createRoot(container)
  })

  it('keeps only last 30 entries', async () => {
    await mount()
    act(() => { for (let i = 0; i < 35; i++) push({ enabled: true, state: 'listening', entry: { at: i, who: i % 2 ? 'you' : 'agent', text: `t${i}` } }) })
    const es = container.querySelectorAll('[data-testid="ambient-entry"]')
    expect(es.length).toBe(30)
    expect(es[0].textContent).toContain('t5')
  })

  it('shows error + Off for {ok:false} or rejected status', async () => {
    await mount({ ok: false, reason: 'boom' })
    expect(q('ambient-error')!.textContent).toBe('boom')
    expect(q('ambient-status')!.textContent).toBe('Off')
    expect(voiceCalls.every((v) => v === false)).toBe(true)
    act(() => root.unmount()); root = createRoot(container)
    api.status.mockRejectedValue(new Error('gone'))
    act(() => root.render(createElement(AmbientWidget)))
    await flush()
    expect(q('ambient-error')!.textContent).toBe('gone')
    expect(q('ambient-status')!.textContent).toBe('Off')
  })

  it('confirm/deny call answer; countdown disables at 0 and row stays until push', async () => {
    await mount()
    act(() => push({ enabled: true, state: 'acting', pending: { confirmId: 'c1', summary: 'Delete it?', countdownS: 3 } }))
    expect(q('ambient-confirm')!.textContent).toContain('Delete it?')
    expect(q('ambient-countdown')!.textContent).toBe('3s')
    act(() => q('ambient-confirm-yes')!.click())
    expect(api.answer).toHaveBeenCalledWith({ confirmId: 'c1', approved: true })
    act(() => q('ambient-confirm-no')!.click())
    expect(api.answer).toHaveBeenCalledWith({ confirmId: 'c1', approved: false })
    act(() => { vi.advanceTimersByTime(1000) })
    expect(q('ambient-countdown')!.textContent).toBe('2s')
    act(() => { vi.advanceTimersByTime(2500) })
    expect(q('ambient-countdown')!.textContent).toBe('0s')
    expect((q('ambient-confirm-yes') as HTMLButtonElement).disabled).toBe(true)
    expect((q('ambient-confirm-no') as HTMLButtonElement).disabled).toBe(true)
    expect(q('ambient-confirm')).not.toBeNull()
    act(() => push({ enabled: true, state: 'listening' }))
    expect(q('ambient-confirm')).toBeNull()
  })

  it('typed send on Enter clears; empty is ignored; {ok:false} reply shows inline', async () => {
    await mount()
    const input = q('ambient-input') as HTMLInputElement
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(api.turn).not.toHaveBeenCalled()
    api.turn.mockResolvedValue({ ok: false, reason: 'nope' })
    act(() => setInput(input, 'hello'))
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(api.turn).toHaveBeenCalledWith({ source: 'typed', text: 'hello' })
    expect((q('ambient-input') as HTMLInputElement).value).toBe('')
    await flush()
    expect(q('ambient-error')!.textContent).toBe('nope')
  })

  it('Stop calls stop() and stopSpeaking()', async () => {
    await mount()
    act(() => q('ambient-stop')!.click())
    expect(api.stop).toHaveBeenCalledTimes(1)
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
  })
})
