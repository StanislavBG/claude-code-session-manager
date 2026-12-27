// @vitest-environment jsdom
import { createElement } from 'react'
import { it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SchedulerTopBands } from '../SchedulerTopBands'
import { __resetSessionSlotsForTests } from '../../../../lib/useSessionSlots'
import { useScheduleState } from '../../../../state/scheduleState'
import type { ScheduleStateSnapshot } from '../../../../../preload/api'

const queueHealth = vi.fn()
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = {
    schedule: { queueHealth, sessionSlots: vi.fn().mockRejectedValue(new Error('no snapshot')) },
    history: { dashboard: vi.fn().mockResolvedValue({ totals: {}, days: [] }) },
  }
  useScheduleState.setState({
    snapshot: {
      config: { enabled: true, offsetMinutes: 0, defaultCwd: '/p', firePolicy: 'when-available', utilizationThreshold: 90, schemaVersion: 1 },
      jobs: [], lastRunAt: null, nextReset: null, paused: null, utilization: 0,
      effectiveConcurrency: { cap: 5, free: 5, source: 'pool' },
    } as unknown as ScheduleStateSnapshot,
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  __resetSessionSlotsForTests()
  container.remove()
  delete (window as unknown as { api?: unknown }).api
})

it.each([
  [2, 'idle: 0 pending, 2 waiting'],
  [0, 'idle: 0 pending'],
])('idle headline with %i waiting reads "%s"', async (waiting, text) => {
  queueHealth.mockResolvedValue({
    unknown: false,
    verdict: { kind: 'idle', cwd: null, runningCount: 0, pending: 0, waiting, dispatchable: 0, needsReviewCount: 0, blockedChains: [] },
    slots: { inUse: 0, total: 5, free: 5, source: 'pool' },
    oldestRunningAgeMs: null, lastRunAt: null, lastDispatchAttemptAt: null,
  })
  await act(async () => {
    root.render(createElement(SchedulerTopBands, {
      scopeCwd: null, subView: 'queue', onSubView: vi.fn(), filterText: '', onFilterText: vi.fn(), planMode: 'graph', onPlanMode: vi.fn(),
    }))
    await Promise.resolve(); await Promise.resolve()
  })
  await act(async () => { container.querySelector<HTMLElement>('[data-testid="scheduler-verdict-info"]')!.click() })
  const lines = (document.querySelector('[data-testid="scheduler-info-popover"]')!.textContent ?? '')
  expect(lines).toContain(text)
  if (waiting === 0) expect(lines).not.toContain('waiting')
})
