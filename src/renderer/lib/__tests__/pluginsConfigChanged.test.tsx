// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { flushAsync } from '../../testUtils/domFlush'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Plugins re-reads its list on config:changed area plugins', () => {
  it('re-reads on area plugins, ignores other areas, unsubscribes on unmount', async () => {
    const handlers: Array<(info: unknown) => void> = []
    const fire = (i: unknown) => handlers.slice().forEach((h) => h(i))
    const off = vi.fn()
    const MANIFEST = '/home/test/.claude/plugins/installed_plugins.json'
    const api = {
      app: { homeDir: vi.fn().mockResolvedValue('/home/test'), seedStatus: vi.fn().mockResolvedValue(null) },
      config: {
        readJson: vi.fn(async (_p: string) => ({ exists: true, parseError: false, data: { version: 2, plugins: {} } })),
        exists: vi.fn(async () => false),
        listDir: vi.fn(async () => ({ ok: true, entries: [] })),
        readText: vi.fn(async () => ({ exists: false, text: '' })),
        watch: vi.fn(),
        unwatch: vi.fn(),
        onChanged: vi.fn((h: (info: unknown) => void) => { handlers.push(h); return off }),
      },
      plugins: { list: vi.fn(async () => []) },
    }
    ;(window as unknown as { api: unknown }).api = api
    const { Plugins } = await import('../../components/tabs/Plugins')
    const container = document.createElement('div')
    const root = createRoot(container)
    act(() => root.render(createElement(Plugins, {})))
    await flushAsync(10)
    const loads = () => api.config.readJson.mock.calls.filter((c) => c[0] === MANIFEST).length
    expect(loads()).toBe(1)
    await act(async () => { fire({ area: 'scheduler', path: '' }) })
    await flushAsync(10)
    expect(loads()).toBe(1)
    await act(async () => { fire({ area: 'plugins', path: '' }) })
    await flushAsync(10)
    expect(loads()).toBe(2)
    act(() => root.unmount())
    expect(off).toHaveBeenCalled()
  })
})
