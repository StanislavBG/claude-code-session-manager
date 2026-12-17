// @vitest-environment jsdom
import { it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))
vi.mock('../../../state/toast', () => ({ toast: { error: toastError } }))
import { SettingsStartAtLogin } from '../SettingsStartAtLogin'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
type H = (info: unknown) => void
let handlers: H[]
const fire = async (info: unknown) => { await act(async () => { handlers.forEach((h) => h(info)); await new Promise((r) => setTimeout(r, 0)) }) }
const status = vi.fn()
beforeEach(() => {
  handlers = []; status.mockReset(); toastError.mockReset()
  ;(window as unknown as { api: unknown }).api = {
    loginItem: { status, setEnabled: vi.fn() },
    config: { onChanged: vi.fn((h: H) => { handlers.push(h); return () => { handlers = handlers.filter((x) => x !== h) } }) },
  }
})

it('re-reads on area loginItem only, keeps state on failure, unsubscribes on unmount', async () => {
  status.mockResolvedValue({ supported: true, enabled: false, starts: 'app' })
  const el = document.createElement('div')
  const root = createRoot(el)
  await act(async () => { root.render(createElement(SettingsStartAtLogin)); await new Promise((r) => setTimeout(r, 0)) })
  expect(status).toHaveBeenCalledTimes(1)
  await fire({ area: 'scheduler', path: '' })
  expect(status).toHaveBeenCalledTimes(1)
  status.mockResolvedValue({ supported: true, enabled: true, starts: 'npx' })
  await fire({ area: 'loginItem', path: '' })
  expect(status).toHaveBeenCalledTimes(2)
  expect(el.textContent).toMatch(/npx/)
  status.mockRejectedValue(new Error('boom'))
  await fire({ area: 'loginItem', path: '' })
  expect(el.textContent).toMatch(/npx/)
  expect(toastError).not.toHaveBeenCalled()
  act(() => root.unmount())
  expect(handlers).toHaveLength(0)
})
