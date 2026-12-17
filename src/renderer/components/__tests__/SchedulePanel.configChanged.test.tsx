// @vitest-environment jsdom
import { it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SchedulePanel } from '../SchedulePanel'
import { useScheduleState } from '../../state/scheduleState'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
type H = (info: unknown) => void
let handlers: H[]
const fire = async (info: unknown) => { await act(async () => { handlers.forEach((h) => h(info)); await new Promise((r) => setTimeout(r, 0)) }) }
const health = vi.fn()
beforeEach(() => {
  handlers = []; health.mockReset()
  ;(window as unknown as { api: unknown }).api = {
    schedule: { listPrds: async () => [], health, onState: () => () => {}, setConfig: async () => ({ ok: true }), forceTick: async () => ({ ok: true }) },
    config: { onChanged: vi.fn((h: H) => { handlers.push(h); return () => { handlers = handlers.filter((x) => x !== h) } }) },
  }
  useScheduleState.setState({ snapshot: null, loaded: false })
})

it('re-reads health on area scheduler only, tolerates failure, unsubscribes on unmount', async () => {
  health.mockResolvedValue({ ok: true })
  const root = createRoot(document.createElement('div'))
  await act(async () => { root.render(createElement(SchedulePanel)); await new Promise((r) => setTimeout(r, 0)) })
  expect(health).toHaveBeenCalledTimes(1)
  await fire({ area: 'updater', path: '' })
  expect(health).toHaveBeenCalledTimes(1)
  await fire({ area: 'scheduler', path: '' })
  expect(health).toHaveBeenCalledTimes(2)
  health.mockRejectedValue(new Error('boom'))
  await fire({ area: 'scheduler', path: '' })
  expect(health).toHaveBeenCalledTimes(3)
  act(() => root.unmount())
  expect(handlers).toHaveLength(0)
})
