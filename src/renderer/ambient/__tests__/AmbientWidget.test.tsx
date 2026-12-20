// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

const stopSpeaking = vi.fn()
vi.mock('../../lib/speechSynthesis', () => ({ stopSpeaking: () => stopSpeaking() }))

const voice = { error: null as string | null, heard: '', level: 0, ttsError: null as string | null }
const voiceCalls: boolean[] = []
vi.mock('../useAmbientVoice', () => ({ useAmbientVoice: (on: boolean) => { voiceCalls.push(on); return voice } }))

type RoCb = (items: Array<{ contentRect: { width: number; height: number } }>) => void
let roCb: RoCb | null = null
let roMade = 0, roDisconnects = 0
class FakeRO { constructor(cb: RoCb) { roCb = cb; roMade++ } observe() {} disconnect() { roDisconnects++ } }

import { AmbientWidget } from '../AmbientWidget'
import { ERROR_SHOW_MS } from '../phase'

const st = (o: Record<string, unknown>) => ({ ok: true, status: { enabled: true, state: 'listening', drivers: [], lastTurns: [], needs: [], ...o } })
const ps = (o: Record<string, unknown>) => st(o).status

type Cb = (s: unknown) => void
let push: Cb
let unsub: ReturnType<typeof vi.fn>
let api: Record<string, ReturnType<typeof vi.fn>>
let container: HTMLDivElement
let root: Root
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const phase = () => (q('ambient-capsule') ?? q('ambient-panel'))?.getAttribute('data-phase')

async function mount(status: unknown = st({})) {
  api.status.mockResolvedValue(status)
  act(() => root.render(createElement(AmbientWidget)))
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  unsub = vi.fn()
  stopSpeaking.mockClear(); voiceCalls.length = 0
  voice.error = null; voice.heard = ''; voice.level = 0; voice.ttsError = null
  roCb = null; roMade = 0; roDisconnects = 0
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeRO
  api = {
    status: vi.fn(),
    onState: vi.fn((cb: Cb) => { push = cb; return unsub }),
    answer: vi.fn().mockResolvedValue({ ok: true }),
    turn: vi.fn().mockResolvedValue({ ok: true }),
    stop: vi.fn().mockResolvedValue({ ok: true }),
    setMode: vi.fn().mockResolvedValue({ ok: true }),
    fit: vi.fn().mockResolvedValue({ ok: true }),
    speakState: vi.fn().mockResolvedValue({ ok: true }),
    openSession: vi.fn().mockResolvedValue({ ok: true }),
  }
  ;(window as unknown as { api: unknown }).api = { ambient: api }
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers() })

describe('AmbientWidget', () => {
  it('mini by default, chevrons switch via setMode, widget.mode is honored, unsubscribes', async () => {
    await mount()
    expect(q('ambient-capsule')).not.toBeNull()
    expect(voiceCalls[voiceCalls.length - 1]).toBe(true)
    act(() => q('ambient-capsule-expand')!.click())
    expect(api.setMode).toHaveBeenCalledWith({ mode: 'panel' })
    expect(q('ambient-panel')).not.toBeNull()
    act(() => q('ambient-panel-collapse')!.click())
    expect(api.setMode).toHaveBeenLastCalledWith({ mode: 'mini' })
    expect(q('ambient-capsule')).not.toBeNull()
    act(() => push(ps({ widget: { corner: 'top-right', offsetX: 0, offsetY: 0, mode: 'panel' } })))
    expect(q('ambient-panel')).not.toBeNull()
    act(() => root.unmount()); root = createRoot(container)
    expect(unsub).toHaveBeenCalled()
  })

  it('Off renders nothing', async () => {
    await mount(st({ enabled: false, state: 'off' }))
    expect(q('ambient-capsule')).toBeNull()
    expect(q('ambient-panel')).toBeNull()
    expect(voiceCalls.every((v) => !v)).toBe(true)
  })

  it('confirm grows the capsule until pending is gone; countdown ticks locally', async () => {
    await mount()
    act(() => push(ps({ state: 'acting', pending: { confirmId: 'c1', summary: 'Delete it?', countdownS: 5 } })))
    expect(phase()).toBe('confirm')
    expect(q('ambient-capsule-hint')!.textContent).toContain('in 5 s')
    act(() => { vi.advanceTimersByTime(1000) })
    expect(q('ambient-capsule-hint')!.textContent).toContain('in 4 s')
    act(() => q('ambient-capsule-confirm')!.click())
    expect(api.answer).toHaveBeenCalledWith({ confirmId: 'c1', approved: true })
    act(() => push(ps({ state: 'acting', pending: { confirmId: 'c1', summary: 'Delete it?', countdownS: 1 } })))
    expect(q('ambient-capsule-hint')!.textContent).toContain('in 4 s')
    act(() => push(ps({})))
    expect(phase()).toBe('listening')
  })

  it('needs grows the capsule until it leaves status.needs', async () => {
    await mount()
    act(() => push(ps({ needs: [{ epicId: 'e', title: 'Burrow', question: 'Ship?' }] })))
    expect(phase()).toBe('needs')
    expect(q('ambient-capsule-label')!.textContent).toBe('Burrow needs you')
    act(() => push(ps({ needs: [] })))
    expect(phase()).toBe('listening')
  })

  it('error shows for ERROR_SHOW_MS, or until the next entry', async () => {
    await mount()
    act(() => push(ps({ entry: { at: 1, who: 'agent', kind: 'error', code: 'x', text: 'Broke' } })))
    expect(phase()).toBe('error')
    expect(q('ambient-capsule-sub')!.textContent).toBe('Broke')
    act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS - 10) })
    expect(phase()).toBe('error')
    act(() => { vi.advanceTimersByTime(20) })
    expect(phase()).toBe('listening')
    act(() => push(ps({ entry: { at: 2, who: 'agent', kind: 'error', text: 'Again' } })))
    expect(phase()).toBe('error')
    act(() => push(ps({ state: 'thinking', entry: { at: 3, who: 'you', kind: 'you', text: 'next' } })))
    expect(phase()).toBe('thinking')
  })

  it('a user-chosen panel is never auto-collapsed', async () => {
    await mount()
    act(() => q('ambient-capsule-expand')!.click())
    act(() => push(ps({ pending: { confirmId: 'c', summary: 's', countdownS: 3 } })))
    act(() => push(ps({})))
    act(() => push(ps({ entry: { at: 1, who: 'agent', kind: 'error', text: 'e' } })))
    act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS + 100) })
    expect(q('ambient-panel')).not.toBeNull()
  })

  it('passes heard and level to the capsule', async () => {
    voice.heard = 'open the'; voice.level = 1
    await mount()
    expect(q('ambient-capsule-sub')!.textContent).toBe('“open the…”')
    const bars = q('ambient-capsule-bars')!.querySelectorAll('i')
    expect(parseInt((bars[0] as HTMLElement).style.height)).toBeGreaterThan(3)
  })

  it('voice error shows as Error phase with mic-error and its message', async () => {
    await mount()
    voice.error = 'Voice: mic denied'
    act(() => root.render(createElement(AmbientWidget)))
    expect(phase()).toBe('error')
    expect(q('ambient-panel')).not.toBeNull()
    expect(q('ambient-panel')!.textContent).toContain('Microphone is blocked')
    expect(q('ambient-panel')!.textContent).not.toContain('Voice: mic denied')
  })

  it('mic blocked: a newer non-mic error keeps the mini on Can’t hear you, panel still shows it', async () => {
    await mount()
    voice.error = 'Voice: mic denied'
    act(() => root.render(createElement(AmbientWidget)))
    act(() => push(ps({ entry: { at: 5, who: 'agent', kind: 'error', code: 'no-slot', text: 'Busy now' } })))
    expect(q('ambient-panel')!.textContent).toContain('Busy now')
    act(() => q('ambient-panel-collapse')!.click())
    expect(q('ambient-capsule-label')!.textContent).toBe('Can’t hear you')
    expect(q('ambient-capsule-sub')!.textContent).toBe('Microphone is blocked')
  })

  it('mic-error opens the panel without saving the mode and stays until the mic works', async () => {
    await mount()
    voice.error = 'Voice: mic denied'
    act(() => root.render(createElement(AmbientWidget)))
    expect(q('ambient-panel')).not.toBeNull()
    expect(api.setMode).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS + 1000) })
    expect(q('ambient-panel')).not.toBeNull()
    expect(q('ambient-panel-label')!.textContent).toBe('Can’t hear you')
    voice.error = null
    act(() => root.render(createElement(AmbientWidget)))
    expect(q('ambient-capsule')).not.toBeNull()
  })

  it('mic-error header returns to Listening once voice.error clears (panel mode)', async () => {
    await mount()
    act(() => push(ps({ widget: { corner: 'top-right', offsetX: 0, offsetY: 0, mode: 'panel' } })))
    voice.error = 'Voice: mic denied'
    act(() => root.render(createElement(AmbientWidget)))
    act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS + 1000) })
    expect(q('ambient-panel-label')!.textContent).toBe('Can’t hear you')
    voice.error = null
    act(() => root.render(createElement(AmbientWidget)))
    expect(q('ambient-panel-label')!.textContent).toBe('Listening')
  })

  it('mic error: auto-open survives pushes, user collapse shows the Can’t hear you mini, clearing returns to derived phase', async () => {
    await mount()
    voice.error = 'Voice: mic denied'
    act(() => root.render(createElement(AmbientWidget)))
    expect(q('ambient-panel')).not.toBeNull()
    expect(api.setMode).not.toHaveBeenCalled()
    act(() => push(ps({ widget: { corner: 'top-right', offsetX: 0, offsetY: 0, mode: 'mini' } })))
    expect(q('ambient-panel')).not.toBeNull()
    act(() => q('ambient-panel-collapse')!.click())
    expect(api.setMode).toHaveBeenLastCalledWith({ mode: 'mini' })
    expect(q('ambient-capsule')).not.toBeNull()
    expect(q('ambient-capsule-label')!.textContent).toBe('Can’t hear you')
    expect(q('ambient-capsule-sub')!.textContent).toBe('Microphone is blocked')
    act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS + 1000) })
    expect(q('ambient-capsule-label')!.textContent).toBe('Can’t hear you')
    expect(q('ambient-widget-root')!.getAttribute('data-phase')).toBe('error')
    act(() => push(ps({ widget: { corner: 'top-right', offsetX: 0, offsetY: 0, mode: 'panel' } })))
    expect(q('ambient-capsule')).not.toBeNull()
    act(() => push(ps({ widget: { corner: 'top-right', offsetX: 0, offsetY: 0, mode: 'mini' } })))
    voice.error = null
    act(() => root.render(createElement(AmbientWidget)))
    expect(q('ambient-widget-root')!.getAttribute('data-phase')).toBe('listening')
    expect(q('ambient-capsule')).not.toBeNull()
  })

  it('quick (non-mic) errors keep the capsule', async () => {
    await mount()
    act(() => push(ps({ entry: { at: 1, who: 'agent', kind: 'error', code: 'request-failed', text: 'Broke' } })))
    expect(q('ambient-capsule')).not.toBeNull()
    expect(q('ambient-panel')).toBeNull()
  })

  it('Open session calls openSession with the epicId; failures add one error entry', async () => {
    await mount(st({ needs: [{ epicId: 'e-1', title: 'burrow', question: '…' }], widget: { mode: 'panel' } }))
    const errs = () => q('ambient-panel')!.querySelectorAll('[data-testid=ambient-entry][data-kind=error]').length
    act(() => q('ambient-panel-needs-open')!.click())
    await flush()
    expect(api.openSession).toHaveBeenCalledWith({ epicId: 'e-1' })
    expect(errs()).toBe(0)
    api.openSession.mockResolvedValueOnce({ ok: false, reason: 'no-window' })
    act(() => q('ambient-panel-needs-open')!.click())
    await flush(); await flush()
    expect(errs()).toBe(1)
    expect(q('ambient-panel')!.textContent).toContain('Could not open burrow: no-window')
    api.openSession.mockRejectedValueOnce(new Error('boom'))
    act(() => q('ambient-panel-needs-open')!.click())
    await flush(); await flush()
    expect(errs()).toBe(2)
  })

  it('root is content-sized; fit only on change, rounded', async () => {
    await mount()
    const r = q('ambient-widget-root')!
    expect(r.className).toContain('w-fit')
    expect(r.className).not.toMatch(/h-screen|w-screen/)
    act(() => roCb!([{ contentRect: { width: 340.4, height: 58.2 } }]))
    act(() => roCb!([{ contentRect: { width: 340.1, height: 57.9 } }]))
    expect(api.fit).toHaveBeenCalledTimes(1)
    expect(api.fit).toHaveBeenCalledWith({ width: 420, height: 142 })
    act(() => roCb!([{ contentRect: { width: 360, height: 500 } }]))
    expect(api.fit).toHaveBeenCalledTimes(2)
    expect(api.fit).toHaveBeenLastCalledWith({ width: 440, height: 584 })
  })

  it('root carries shadow padding; panel has no fixed wrapper; fit is padded in both modes', async () => {
    await mount()
    const r = q('ambient-widget-root')!
    expect([r.style.paddingTop, r.style.paddingRight, r.style.paddingBottom, r.style.paddingLeft]).toEqual(['28px', '40px', '56px', '40px'])
    act(() => roCb!([{ contentRect: { width: 340, height: 58 } }]))
    expect(api.fit).toHaveBeenLastCalledWith({ width: 420, height: 142 })
    act(() => q('ambient-capsule-expand')!.click())
    expect(q('ambient-widget-content')!.firstElementChild).toBe(q('ambient-panel'))
    expect(container.innerHTML).not.toContain('380px')
    act(() => roCb!([{ contentRect: { width: 360, height: 500 } }]))
    expect(api.fit).toHaveBeenLastCalledWith({ width: 440, height: 584 })
  })

  it('a single observer across re-renders and phase changes; disconnects on unmount', async () => {
    await mount()
    act(() => push(ps({ state: 'thinking' })))
    act(() => q('ambient-capsule-expand')!.click())
    act(() => push(ps({ enabled: false, state: 'off' })))
    act(() => push(ps({})))
    expect(roMade).toBe(1)
    expect(roDisconnects).toBe(0)
    act(() => root.unmount()); root = createRoot(container)
    expect(roDisconnects).toBe(1)
  })

  it('seeds entries from status.lastTurns, oldest first', async () => {
    await mount(st({ lastTurns: [
      { at: 1, source: 'voice', text: 'open burrow', say: 'Opened Burrow.' },
      { at: 2, source: 'typed', text: 'status?', say: '' },
    ] }))
    act(() => q('ambient-capsule-expand')!.click())
    const txt = q('ambient-panel')!.textContent!
    expect(txt.indexOf('open burrow')).toBeGreaterThan(-1)
    expect(txt.indexOf('open burrow')).toBeLessThan(txt.indexOf('Opened Burrow.'))
    expect(txt.indexOf('Opened Burrow.')).toBeLessThan(txt.indexOf('status?'))
  })

  it('root carries data-phase in every branch, including off', async () => {
    await mount(st({ enabled: false, state: 'off' }))
    expect(q('ambient-widget-root')!.getAttribute('data-phase')).toBe('off')
    act(() => push(ps({ state: 'thinking' })))
    expect(q('ambient-widget-root')!.getAttribute('data-phase')).toBe('thinking')
  })

  it('rejecting fit/setMode never throws into render', async () => {
    api.fit.mockRejectedValue(new Error('f')); api.setMode.mockRejectedValue(new Error('m'))
    await mount()
    act(() => roCb!([{ contentRect: { width: 1, height: 1 } }]))
    act(() => q('ambient-capsule-expand')!.click())
    await flush()
    expect(q('ambient-panel')).not.toBeNull()
  })

  it('Stop calls stop() and stopSpeaking()', async () => {
    await mount()
    act(() => q('ambient-capsule-stop')!.click())
    expect(api.stop).toHaveBeenCalledTimes(1)
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
  })

  describe('tts-unavailable', () => {
    const TTS = 'No speech voice on this computer — replies are shown as text only.'
    const ttsEntries = () => Array.from(container.querySelectorAll('[data-testid="ambient-entry"][data-kind="error"]'))
    const ttsCoded = () => Array.from(container.querySelectorAll('[data-testid="ambient-entry"][data-kind="error"][data-code="tts-unavailable"]'))
    it('voice.ttsError adds exactly one error entry', async () => {
      voice.ttsError = TTS
      await mount(st({ widget: { mode: 'panel' } }))
      act(() => push(ps({ widget: { mode: 'panel' } })))
      act(() => push(ps({ widget: { mode: 'panel' }, state: 'thinking' })))
      act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS + 100) })
      expect(ttsCoded().length).toBe(1)
      expect(ttsCoded()[0].textContent).toContain(TTS)
      act(() => push(ps({ widget: { mode: 'panel' }, entry: { at: 9, who: 'agent', kind: 'error', code: 'request-failed', text: 'Broke' } })))
      expect(container.querySelectorAll('[data-testid="ambient-entry"][data-kind="error"][data-code="request-failed"]').length).toBe(1)
      expect(ttsCoded().length).toBe(1)
    })
    it('ttsError null adds none', async () => {
      await mount(st({ widget: { mode: 'panel' } }))
      act(() => push(ps({ widget: { mode: 'panel' } })))
      act(() => { vi.advanceTimersByTime(ERROR_SHOW_MS + 100) })
      expect(ttsCoded().length).toBe(0)
      expect(container.querySelectorAll('[data-kind="error"]').length).toBe(0)
    })
  })
})
