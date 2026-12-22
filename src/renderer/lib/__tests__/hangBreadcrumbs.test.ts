import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { breadcrumb, startBootHeapSampler } from '../hangBreadcrumbs'

const w = globalThis as unknown as { window?: unknown }
let write: ReturnType<typeof vi.fn>
let stop: (() => void) | null = null

beforeEach(() => {
  vi.useFakeTimers()
  write = vi.fn()
  vi.stubGlobal('window', { api: { logs: { write } } })
  Object.defineProperty(performance, 'memory', {
    configurable: true,
    value: { usedJSHeapSize: 300 * 1048576 },
  })
})
afterEach(() => {
  stop?.()
  stop = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete (performance as unknown as { memory?: unknown }).memory
})

describe('breadcrumb', () => {
  it('writes the contract payload', () => {
    breadcrumb('chat.hydrate.done', { exchanges: 5 })
    expect(write).toHaveBeenCalledWith('renderer-breadcrumb', 'debug', 'chat.hydrate.done', { heapMb: 300, exchanges: 5 })
  })
  it('omits heapMb without performance.memory', () => {
    delete (performance as unknown as { memory?: unknown }).memory
    breadcrumb('boot.render')
    expect(write.mock.calls[0][3]).toEqual({})
  })
  it('sanitizes stage', () => {
    breadcrumb('Bad Stage /path')
    breadcrumb('a'.repeat(60))
    expect(write.mock.calls[0][2]).toBe('invalid')
    expect(write.mock.calls[1][2]).toBe('a'.repeat(40))
  })
  it('filters counts', () => {
    const counts = { a: 1, b: Number.NaN, c: Infinity, d: 'x', e: 2, f: 3, g: 4, h: 5, i: 6, j: 7 } as unknown as Record<string, number>
    breadcrumb('x', counts)
    const meta = write.mock.calls[0][3] as Record<string, unknown>
    expect(meta).toEqual({ heapMb: 300, a: 1, e: 2, f: 3, g: 4, h: 5 })
  })
  it('sends at most 5 counts plus heapMb (main keeps 6 keys)', () => {
    breadcrumb('x', { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 })
    const meta = write.mock.calls[0][3] as Record<string, unknown>
    expect(meta).toEqual({ heapMb: 300, a: 1, b: 2, c: 3, d: 4, e: 5 })
    expect(Object.keys(meta)).toHaveLength(6)
  })
  it('drops unsafe keys without using the budget', () => {
    const long = 'k'.repeat(30)
    breadcrumb('x', { 'a b': 9, '../x': 9, heapMb: 9, [long]: 9, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 })
    const meta = write.mock.calls[0][3] as Record<string, unknown>
    expect(meta).toEqual({ heapMb: 300, a: 1, b: 2, c: 3, d: 4, e: 5 })
  })
  it('never throws', () => {
    write.mockImplementation(() => { throw new Error('boom') })
    expect(() => breadcrumb('x')).not.toThrow()
    vi.stubGlobal('window', {})
    expect(() => breadcrumb('x')).not.toThrow()
    w.window = undefined
    expect(() => breadcrumb('x')).not.toThrow()
  })
})

describe('startBootHeapSampler', () => {
  it('fires 24 times in 120 s then stops', () => {
    stop = startBootHeapSampler()
    vi.advanceTimersByTime(120000)
    expect(write).toHaveBeenCalledTimes(24)
    vi.advanceTimersByTime(60000)
    expect(write).toHaveBeenCalledTimes(24)
    expect(write.mock.calls[0][2]).toBe('heap')
  })
  it('double start is one timer', () => {
    stop = startBootHeapSampler()
    startBootHeapSampler()
    vi.advanceTimersByTime(10000)
    expect(write).toHaveBeenCalledTimes(2)
  })
  it('stop function stops it', () => {
    stop = startBootHeapSampler()
    vi.advanceTimersByTime(5000)
    stop()
    vi.advanceTimersByTime(60000)
    expect(write).toHaveBeenCalledTimes(1)
  })
})
