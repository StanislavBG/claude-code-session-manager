// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

interface Opts { onFinal: (t: string) => void; onError: (e: string) => void; onModelStatus?: (s: string, m: string) => void }
interface FakeHandle { opts: Opts; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; setVadThresholds: ReturnType<typeof vi.fn>; resolve: () => void; reject: (e: unknown) => void }
const handles: FakeHandle[] = []
vi.mock('../../lib/speechRecognition', () => ({
  VAD_DEFAULT_POSITIVE: 0.5, VAD_DEFAULT_NEGATIVE: 0.35, VAD_DUCKED_POSITIVE: 0.85, VAD_DUCKED_NEGATIVE: 0.7,
  createRecognition: (opts: Opts) => {
    const h = { opts, stop: vi.fn(), destroy: vi.fn(), setVadThresholds: vi.fn() } as unknown as FakeHandle
    h.start = vi.fn(() => new Promise<void>((res, rej) => { h.resolve = res; h.reject = rej }))
    handles.push(h)
    return h
  },
}))
const startL = new Set<() => void>()
const endL = new Set<() => void>()
const speak = vi.fn()
const stopSpeaking = vi.fn()
vi.mock('../../lib/speechSynthesis', () => ({
  speak: (t: string) => speak(t),
  stopSpeaking: () => stopSpeaking(),
  onSpeakStart: (f: () => void) => { startL.add(f); return () => startL.delete(f) },
  onSpeakEnd: (f: () => void) => { endL.add(f); return () => endL.delete(f) },
}))

import { useAmbientVoice } from '../useAmbientVoice'

let api: Record<string, ReturnType<typeof vi.fn>>
let onSpeakCb: (e: { text: string }) => void
let onStopCb: () => void
let container: HTMLDivElement
let root: Root
let lastError: string | null = null

function Harness({ enabled }: { enabled: boolean }) {
  lastError = useAmbientVoice(enabled).error
  return null
}
const render = (enabled: boolean) => act(() => root.render(createElement(Harness, { enabled })))
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const live = () => handles.filter((h) => h.destroy.mock.calls.length === 0)

beforeEach(() => {
  vi.useFakeTimers()
  handles.length = 0; startL.clear(); endL.clear(); speak.mockClear(); stopSpeaking.mockClear(); lastError = null
  api = {
    turn: vi.fn().mockResolvedValue({ ok: true }),
    onSpeak: vi.fn((cb) => { onSpeakCb = cb; return () => {} }),
    onStopSpeaking: vi.fn((cb) => { onStopCb = cb; return () => {} }),
  }
  ;(window as unknown as { api: unknown }).api = { ambient: api }
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers() })

describe('useAmbientVoice', () => {
  it('starts when enabled, destroys when disabled and on unmount', async () => {
    render(false)
    expect(handles.length).toBe(0)
    render(true)
    expect(handles.length).toBe(1)
    expect(handles[0].start).toHaveBeenCalledTimes(1)
    await act(async () => { handles[0].resolve() }); await flush()
    render(false)
    expect(handles[0].destroy).toHaveBeenCalled()
    render(true)
    await act(async () => { handles[1].resolve() }); await flush()
    act(() => root.unmount())
    expect(handles[1].destroy).toHaveBeenCalled()
    root = createRoot(container)
  })

  it('sends a cleaned final as a voice turn and drops empty finals', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    act(() => handles[0].opts.onFinal('  open the scheduler  '))
    expect(api.turn).toHaveBeenCalledWith({ source: 'voice', text: 'open the scheduler' })
    act(() => handles[0].opts.onFinal('   '))
    expect(api.turn).toHaveBeenCalledTimes(1)
  })

  it('ducks while speaking, ignores finals until 500 ms after end, then restores', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    const h = handles[0]
    act(() => onSpeakCb({ text: 'hello there' }))
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
    expect(speak).toHaveBeenCalledWith('hello there')
    act(() => startL.forEach((f) => f()))
    expect(h.setVadThresholds).toHaveBeenLastCalledWith(0.85, 0.7)
    act(() => h.opts.onFinal('echo one'))
    act(() => endL.forEach((f) => f()))
    act(() => { vi.advanceTimersByTime(300) })
    act(() => h.opts.onFinal('echo two'))
    expect(api.turn).not.toHaveBeenCalled()
    expect(h.setVadThresholds).toHaveBeenCalledTimes(1)
    act(() => { vi.advanceTimersByTime(250) })
    expect(h.setVadThresholds).toHaveBeenLastCalledWith(0.5, 0.35)
    act(() => h.opts.onFinal('real words'))
    expect(api.turn).toHaveBeenCalledWith({ source: 'voice', text: 'real words' })
    expect(h.stop).not.toHaveBeenCalled()
    expect(h.start).toHaveBeenCalledTimes(1)
  })

  it('onStopSpeaking stops speech at once', () => {
    render(true)
    act(() => onStopCb())
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
    expect(speak).not.toHaveBeenCalled()
  })

  it('shows a mic error inline and retries at most once', async () => {
    render(true)
    await act(async () => { handles[0].resolve() }); await flush()
    act(() => handles[0].opts.onError('mic denied'))
    expect(lastError).toContain('mic denied')
    expect(handles[0].destroy).toHaveBeenCalled()
    expect(handles.length).toBe(2)
    await act(async () => { handles[1].reject(new Error('still denied')) }); await flush()
    expect(lastError).toContain('still denied')
    expect(handles.length).toBe(2)
    expect(live().length).toBe(0)
  })

  it('disabling before start resolves leaves no live recognition', async () => {
    render(true)
    const h = handles[0]
    render(false)
    await act(async () => { h.resolve() }); await flush()
    expect(h.destroy).toHaveBeenCalled()
    expect(live().length).toBe(0)
  })
})
