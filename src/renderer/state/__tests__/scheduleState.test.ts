import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ScheduleStateSnapshot } from '../../../preload/api'

/**
 * scheduleState.ts's startSchedulePolling toasts the instant its 5s
 * withTimeout(...) rejects — even for a TIMEOUT, which the onState
 * subscription (installed right after, regardless of hydrate outcome) tends
 * to self-heal within seconds. These tests cover the grace-window policy:
 * a TIMEOUT rejection gets a 30s grace window (cancelled by a live snapshot,
 * or resolved by one retry) before it may toast; a non-timeout rejection
 * still toasts immediately. window.api is mocked since vitest runs this
 * suite in a node environment; fake timers make the 30s window assertable
 * without a real wait.
 */

function fakeSnapshot(): ScheduleStateSnapshot {
  return { paused: null } as unknown as ScheduleStateSnapshot
}

function installWindowApiMock(stateImpl: () => Promise<ScheduleStateSnapshot>) {
  let stateHandler: ((s: ScheduleStateSnapshot) => void) | null = null
  const state = vi.fn(stateImpl)
  const onState = vi.fn((handler: (s: ScheduleStateSnapshot) => void) => {
    stateHandler = handler
    return () => {
      stateHandler = null
    }
  })
  const onStall = vi.fn(() => () => {})
  const api = { schedule: { state, onState, onStall } }
  vi.stubGlobal('window', { api })
  return { state, emitState: (s: ScheduleStateSnapshot) => stateHandler?.(s) }
}

/** A promise that never settles — forces withTimeout's own 5s deadline to fire. */
function pendingForever<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

describe('scheduleState.ts — timeout grace window', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a TIMEOUT rejection followed by a late live snapshot does not toast', async () => {
    const { emitState } = installWindowApiMock(() => pendingForever())
    const { startSchedulePolling, stopSchedulePolling } = await import('../scheduleState')
    const { useToast } = await import('../toast')

    const startPromise = startSchedulePolling()
    await vi.advanceTimersByTimeAsync(5_000) // withTimeout's own deadline fires -> TIMEOUT rejection
    await startPromise

    emitState(fakeSnapshot()) // live snapshot arrives during the grace window -> cancels it
    await vi.advanceTimersByTimeAsync(40_000) // past the 30s grace window + retry's own deadline

    expect(useToast.getState().history).toHaveLength(0)
    stopSchedulePolling()
  })

  it('a TIMEOUT with no snapshot and a failed retry toasts exactly once, naming the IPC and a busy main process', async () => {
    installWindowApiMock(() => pendingForever())
    const { startSchedulePolling, stopSchedulePolling } = await import('../scheduleState')
    const { useToast } = await import('../toast')

    const startPromise = startSchedulePolling()
    await vi.advanceTimersByTimeAsync(5_000) // initial timeout
    await startPromise

    await vi.advanceTimersByTimeAsync(30_000) // grace window elapses -> fires the retry
    await vi.advanceTimersByTimeAsync(5_000) // the retry's own withTimeout deadline fires too

    const history = useToast.getState().history
    expect(history).toHaveLength(1)
    expect(history[0].kind).toBe('error')
    expect(history[0].message).toContain('schedule.state')
    expect(history[0].message).toContain('main process was busy')
    stopSchedulePolling()
  })

  it('a non-timeout rejection toasts immediately, without waiting for the grace window', async () => {
    installWindowApiMock(() => Promise.reject(new Error('reconcile skipped: queue.json unreadable (EACCES)')))
    const { startSchedulePolling, stopSchedulePolling } = await import('../scheduleState')
    const { useToast } = await import('../toast')

    await startSchedulePolling()

    const history = useToast.getState().history
    expect(history).toHaveLength(1)
    expect(history[0].kind).toBe('error')
    expect(history[0].message).toContain('queue.json unreadable')
    stopSchedulePolling()
  })

  it('teardown during the grace window cancels the pending toast', async () => {
    installWindowApiMock(() => pendingForever())
    const { startSchedulePolling, stopSchedulePolling } = await import('../scheduleState')
    const { useToast } = await import('../toast')

    const startPromise = startSchedulePolling()
    await vi.advanceTimersByTimeAsync(5_000) // initial timeout
    await startPromise

    stopSchedulePolling() // torn down before the 30s grace window elapses

    await vi.advanceTimersByTimeAsync(40_000) // would have fired the retry + toast, if not cancelled

    expect(useToast.getState().history).toHaveLength(0)
  })
})

describe('scheduleState.ts — refreshScheduleState', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('re-pulls state(), sets { snapshot, loaded: true }, and never toasts', async () => {
    const first = fakeSnapshot()
    const second = { paused: { reason: 'auth' } } as unknown as ScheduleStateSnapshot
    const { state } = installWindowApiMock(() => Promise.resolve(first))
    const { startSchedulePolling, stopSchedulePolling, refreshScheduleState, useScheduleState } =
      await import('../scheduleState')
    const { useToast } = await import('../toast')

    await startSchedulePolling()
    state.mockImplementation(() => Promise.resolve(second))
    await refreshScheduleState()

    expect(state).toHaveBeenCalledTimes(2)
    expect(useScheduleState.getState()).toEqual({ snapshot: second, loaded: true })
    // A paused snapshot pulled by refresh must not toast — only onState does.
    expect(useToast.getState().history).toHaveLength(0)
    stopSchedulePolling()
  })

  it('leaves prevPauseReason alone, so the next live auth-pause still toasts', async () => {
    const paused = { paused: { reason: 'auth' } } as unknown as ScheduleStateSnapshot
    const { state, emitState } = installWindowApiMock(() => Promise.resolve(fakeSnapshot()))
    const { startSchedulePolling, stopSchedulePolling, refreshScheduleState } = await import('../scheduleState')
    const { useToast } = await import('../toast')

    await startSchedulePolling()
    state.mockImplementation(() => Promise.resolve(paused))
    await refreshScheduleState()
    emitState(paused)

    const history = useToast.getState().history
    expect(history).toHaveLength(1)
    expect(history[0].message).toContain('Scheduler paused')
    stopSchedulePolling()
  })

  it('cancels a pending grace handle on success, so no toast fires later', async () => {
    const { state } = installWindowApiMock(() => pendingForever())
    const { startSchedulePolling, stopSchedulePolling, refreshScheduleState, useScheduleState } =
      await import('../scheduleState')
    const { useToast } = await import('../toast')

    const startPromise = startSchedulePolling()
    await vi.advanceTimersByTimeAsync(5_000) // TIMEOUT -> grace window armed
    await startPromise

    const snap = fakeSnapshot()
    state.mockImplementation(() => Promise.resolve(snap))
    await refreshScheduleState()
    expect(useScheduleState.getState().snapshot).toBe(snap)

    state.mockImplementation(() => pendingForever())
    await vi.advanceTimersByTimeAsync(40_000) // would have retried + toasted if not cancelled
    expect(useToast.getState().history).toHaveLength(0)
    stopSchedulePolling()
  })

  it('works before startSchedulePolling and does not mark polling started', async () => {
    const snap = fakeSnapshot()
    installWindowApiMock(() => Promise.resolve(snap))
    const { startSchedulePolling, stopSchedulePolling, refreshScheduleState, useScheduleState } =
      await import('../scheduleState')

    await refreshScheduleState()
    expect(useScheduleState.getState()).toEqual({ snapshot: snap, loaded: true })
    await startSchedulePolling()
    expect((window as unknown as { api: { schedule: { onState: { mock: { calls: unknown[] } } } } })
      .api.schedule.onState.mock.calls).toHaveLength(1)
    stopSchedulePolling()
  })

  it('rejects with the state() error and keeps the previous snapshot, without toasting', async () => {
    const first = fakeSnapshot()
    const { state } = installWindowApiMock(() => Promise.resolve(first))
    const { startSchedulePolling, stopSchedulePolling, refreshScheduleState, useScheduleState } =
      await import('../scheduleState')
    const { useToast } = await import('../toast')

    await startSchedulePolling()
    const err = new Error('boom')
    state.mockImplementation(() => Promise.reject(err))
    await expect(refreshScheduleState()).rejects.toBe(err)

    expect(useScheduleState.getState().snapshot).toBe(first)
    expect(useToast.getState().history).toHaveLength(0)
    stopSchedulePolling()
  })
})

describe('scheduleState.ts — boot hydrate retries until a snapshot lands (no push needed)', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a non-timeout boot rejection is retried, so a store that never receives a push still gets a snapshot', async () => {
    let calls = 0
    const { state } = installWindowApiMock(() => {
      calls += 1
      return calls === 1
        ? Promise.reject(new Error("No handler registered for 'schedule:state'"))
        : Promise.resolve(fakeSnapshot())
    })
    const { startSchedulePolling, stopSchedulePolling, useScheduleState } = await import('../scheduleState')

    await startSchedulePolling()
    expect(useScheduleState.getState().snapshot).toBeNull()

    await vi.advanceTimersByTimeAsync(10_000) // no onState push is ever emitted

    expect(state.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(useScheduleState.getState().snapshot).not.toBeNull()
    expect(useScheduleState.getState().loaded).toBe(true)
    stopSchedulePolling()
  })

  it('a TIMEOUT whose grace retry also fails keeps retrying until a snapshot lands', async () => {
    let calls = 0
    installWindowApiMock(() => {
      calls += 1
      return calls <= 2 ? pendingForever() : Promise.resolve(fakeSnapshot())
    })
    const { startSchedulePolling, stopSchedulePolling, useScheduleState } = await import('../scheduleState')

    const p = startSchedulePolling()
    await vi.advanceTimersByTimeAsync(5_000)
    await p
    await vi.advanceTimersByTimeAsync(35_000) // grace retry times out too
    await vi.advanceTimersByTimeAsync(30_000)

    expect(useScheduleState.getState().snapshot).not.toBeNull()
    stopSchedulePolling()
  })

  it('stopSchedulePolling cancels a pending hydrate retry', async () => {
    const { state } = installWindowApiMock(() => Promise.reject(new Error('boom')))
    const { startSchedulePolling, stopSchedulePolling } = await import('../scheduleState')
    await startSchedulePolling()
    stopSchedulePolling()
    const before = state.mock.calls.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(state.mock.calls.length).toBe(before)
  })
})
