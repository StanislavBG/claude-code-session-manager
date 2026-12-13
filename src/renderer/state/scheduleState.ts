/**
 * Singleton scheduler-state subscription.
 *
 * Before: 5 components (SchedulePanel, Overview, SchedulerPrdsView, LeftNav,
 * AgentView) each opened their own `window.api.schedule.onState(...)`
 * subscription. Every snapshot fanned out 5 times, and a `schedule:state`
 * broadcast cost N IPC reads where N was the number of mounted consumers.
 *
 * This module owns a single subscription and exposes the latest snapshot via
 * zustand. Consumers `useScheduleState()`; the timer/subscription start once
 * at app mount via `startSchedulePolling()`.
 */
import { create } from 'zustand'
import type { ScheduleStateSnapshot } from '../../preload/api'
import { toast } from './toast'
import { withTimeout } from '../lib/withTimeout'
import { scheduleTimeoutGraceToast, type GraceWindowHandle } from '../lib/timeoutGraceToast'

const SCHEDULE_IPC_TIMEOUT_MS = 5_000
// Boot hydrate retry: main pushes `schedule:state` only on queue mutation, so a
// failed first state() (e.g. the handler not registered yet) would otherwise
// leave snapshot === null — and SchedulePanel rendering nothing — until the
// next mutation. Retry with backoff until any snapshot lands.
const HYDRATE_RETRY_BASE_MS = 2_000
const HYDRATE_RETRY_MAX_MS = 30_000

interface ScheduleState {
  snapshot: ScheduleStateSnapshot | null
  loaded: boolean
}

export const useScheduleState = create<ScheduleState>(() => ({ snapshot: null, loaded: false }))

let started = false
let offSubscription: (() => void) | null = null
let offStallSubscription: (() => void) | null = null
let toastedFailure = false
let pendingGraceHandle: GraceWindowHandle | null = null
// undefined = not yet seeded; null = no pause; string = pause reason
let prevPauseReason: string | null | undefined = undefined
let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null

function scheduleHydrateRetry(attempt: number): void {
  if (!started || hydrateRetryTimer || useScheduleState.getState().snapshot) return
  const delay = Math.min(HYDRATE_RETRY_BASE_MS * 2 ** attempt, HYDRATE_RETRY_MAX_MS)
  hydrateRetryTimer = setTimeout(() => {
    hydrateRetryTimer = null
    if (!started || useScheduleState.getState().snapshot) return
    fetchState().then(
      (snap) => {
        if (!started || useScheduleState.getState().snapshot) return
        useScheduleState.setState({ snapshot: snap, loaded: true })
        prevPauseReason = snap.paused?.reason ?? null
      },
      () => scheduleHydrateRetry(attempt + 1),
    )
  }, delay)
}

function fetchState(): Promise<ScheduleStateSnapshot> {
  return withTimeout(window.api.schedule.state(), SCHEDULE_IPC_TIMEOUT_MS, 'schedule.state')
}

export async function startSchedulePolling(): Promise<void> {
  if (started) return
  started = true
  try {
    const snap = await fetchState()
    useScheduleState.setState({ snapshot: snap, loaded: true })
    // Seed without toasting — we don't fire on pre-existing pause at boot.
    prevPauseReason = snap.paused?.reason ?? null
  } catch (e) {
    prevPauseReason = null
    const handle = scheduleTimeoutGraceToast({
      error: e,
      retry: fetchState,
      onRetrySuccess: (snap) => {
        pendingGraceHandle = null
        useScheduleState.setState({ snapshot: snap, loaded: true })
        prevPauseReason = snap.paused?.reason ?? null
      },
      onStillFailing: (message) => {
        pendingGraceHandle = null
        if (!toastedFailure) {
          toastedFailure = true
          toast.error(`Scheduler state hydrate: ${message}`)
        }
        scheduleHydrateRetry(0)
      },
    })
    if (handle) {
      pendingGraceHandle = handle
    } else if (!toastedFailure) {
      toastedFailure = true
      const msg = e instanceof Error ? e.message : String(e)
      toast.error(`Scheduler state hydrate failed: ${msg}`)
    }
    if (!handle) scheduleHydrateRetry(0)
  }
  // Install the live subscription regardless of whether the initial hydrate
  // succeeded — if the first state() timed out, broadcasts will still drive
  // useScheduleState once main starts responding.
  offSubscription = window.api.schedule.onState((s) => {
    if (pendingGraceHandle) {
      pendingGraceHandle.cancel()
      pendingGraceHandle = null
    }
    const incoming = s.paused?.reason ?? null
    if (prevPauseReason !== undefined && incoming !== prevPauseReason) {
      if (incoming === 'auth') {
        toast.error(
          'Scheduler paused: Claude sign-in expired or invalid. Restart the app or re-run `claude login`, then Resume.',
        )
      } else if (incoming === 'network') {
        toast.error(
          'Scheduler paused: billing endpoint unreachable. Will auto-resume in 30 minutes.',
        )
      }
      // rate_limit is normal designed behavior — no error toast
    }
    prevPauseReason = incoming
    useScheduleState.setState({ snapshot: s, loaded: true })
  })
  // Heartbeat-driven stall alert — main process rate-limits this to one push
  // per stall episode, so surfacing every push as a toast is correct here
  // (no additional de-dup needed on the renderer side).
  offStallSubscription = window.api.schedule.onStall((event) => {
    toast.error(event.message)
  })
}

/**
 * On-demand re-pull of the scheduler snapshot (the Dashboard's Refresh).
 * Rejects with the state() error and leaves the previous snapshot in place.
 * Deliberately leaves `prevPauseReason` and `started` alone: the live onState
 * listener stays the one place that toasts a pause change, and refreshing
 * never toasts.
 */
export async function refreshScheduleState(): Promise<void> {
  const snap = await fetchState()
  if (pendingGraceHandle) {
    pendingGraceHandle.cancel()
    pendingGraceHandle = null
  }
  useScheduleState.setState({ snapshot: snap, loaded: true })
}

export function stopSchedulePolling(): void {
  if (offSubscription) {
    offSubscription()
    offSubscription = null
  }
  if (offStallSubscription) {
    offStallSubscription()
    offStallSubscription = null
  }
  if (pendingGraceHandle) {
    pendingGraceHandle.cancel()
    pendingGraceHandle = null
  }
  if (hydrateRetryTimer) {
    clearTimeout(hydrateRetryTimer)
    hydrateRetryTimer = null
  }
  started = false
  prevPauseReason = undefined
}
