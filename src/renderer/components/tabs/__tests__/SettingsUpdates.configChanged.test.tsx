// @vitest-environment jsdom
import { it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SettingsUpdates } from '../SettingsUpdates'
import { __resetAutoUpdaterForTests } from '../../../lib/useAutoUpdater'
import { useToast } from '../../../state/toast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
type H = (info: unknown) => void
let handlers: H[]
const fire = async (info: unknown) => { await act(async () => { handlers.forEach((h) => h(info)); await new Promise((r) => setTimeout(r, 0)) }) }
const status = vi.fn()
const base = { state: 'idle', current: '1.0.0', latest: '1.0.0', enabled: false }
beforeEach(() => {
  __resetAutoUpdaterForTests()
  handlers = []; status.mockReset()
  ;(window as unknown as { api: unknown }).api = {
    updater: { status, onStatus: () => () => {}, setEnabled: vi.fn(), check: vi.fn(), install: vi.fn(), cancelDeferred: vi.fn() },
    config: { onChanged: vi.fn((h: H) => { handlers.push(h); return () => { handlers = handlers.filter((x) => x !== h) } }) },
  }
})

it('re-reads on area updater only, keeps state on failure, unsubscribes on unmount', async () => {
  const show = vi.fn()
  useToast.setState({ show } as never)
  status.mockResolvedValue(base)
  const el = document.createElement('div')
  const root = createRoot(el)
  await act(async () => { root.render(createElement(SettingsUpdates)); await new Promise((r) => setTimeout(r, 0)) })
  expect(status).toHaveBeenCalledTimes(1)
  await fire({ area: 'loginItem', path: '' })
  expect(status).toHaveBeenCalledTimes(1)
  status.mockResolvedValue({ ...base, latest: '2.0.0' })
  await fire({ area: 'updater', path: '' })
  expect(status).toHaveBeenCalledTimes(2)
  expect(el.textContent).toMatch(/v2\.0\.0/)
  status.mockRejectedValue(new Error('boom'))
  await fire({ area: 'updater', path: '' })
  expect(el.textContent).toMatch(/v2\.0\.0/)
  expect(show).not.toHaveBeenCalled()
  act(() => root.unmount())
  expect(handlers).toHaveLength(0)
})
