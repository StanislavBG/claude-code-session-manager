// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

/**
 * Home's refresh wiring: refresh on visit, refresh on re-focus after the 30 s
 * gap (useDashboardRefresh's real gate), and one toast per distinct failure set.
 */

const hooks = vi.hoisted(() => ({ focused: true, failed: null as string[] | null, runs: 0 }))

vi.mock('../../../lib/panelFocus', () => ({ usePanelFocus: () => hooks.focused }))

vi.mock('../../../lib/useDashboardRefresh', async (orig) => {
  const actual = await orig<typeof import('../../../lib/useDashboardRefresh')>()
  return {
    ...actual,
    useDashboardRefresh: (opts: Parameters<typeof actual.useDashboardRefresh>[0]) => {
      const r = actual.useDashboardRefresh({ ...opts, extra: () => { hooks.runs++; opts.extra?.() } })
      return hooks.failed ? { ...r, failedSources: hooks.failed } : r
    },
  }
})

vi.mock('../../../lib/useKnownProjects', async (orig) => {
  const actual = await orig<typeof import('../../../lib/useKnownProjects')>()
  return { ...actual, useKnownProjects: () => ({ projects: [], recentSessions: [], loading: false }) }
})

const toastError = vi.hoisted(() => vi.fn())
vi.mock('../../../state/toast', async (orig) => {
  const actual = await orig<typeof import('../../../state/toast')>()
  return { ...actual, toast: { ...actual.toast, error: toastError } }
})

import { Home } from '../Home'

let container: HTMLDivElement | null = null
let root: Root | null = null

beforeEach(() => {
  hooks.runs = 0
  hooks.focused = true
  hooks.failed = null
  toastError.mockClear()
  const EMPTY_JSON = { ok: true, exists: false, raw: '', data: null, parseError: null, error: null, mtimeMs: 0 }
  ;(window as unknown as { api: unknown }).api = new Proxy({}, {
    get: () => new Proxy(() => Promise.resolve(null), {
      get: (_t, m) => (m === 'readJson' ? () => Promise.resolve(EMPTY_JSON) : () => Promise.resolve(null)),
    }),
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root?.unmount() })
  container?.remove()
  container = null
  root = null
  vi.useRealTimers()
})

async function render() {
  await act(async () => {
    root!.render(createElement(Home, { onNavigate: () => {} }))
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })
}

const q = (id: string) => container!.querySelector(`[data-testid="${id}"]`)

describe('Home refresh', () => {
  it('refreshes on visit and has no Refresh button or Updated stamp', async () => {
    await render()
    expect(hooks.runs).toBeGreaterThan(0)
    expect(q('home-refresh')).toBeNull()
    expect(q('home-updated-at')).toBeNull()
  })

  it('refreshes again on re-focus after the 30 s gap, not before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await render()
    hooks.focused = false
    await render()
    const afterFirst = hooks.runs
    vi.setSystemTime(Date.now() + 5_000)
    hooks.focused = true
    await render()
    expect(hooks.runs).toBe(afterFirst)
    hooks.focused = false
    await render()
    vi.setSystemTime(Date.now() + 31_000)
    hooks.focused = true
    await render()
    expect(hooks.runs).toBeGreaterThan(afterFirst)
  })

  it('toasts a failure set once, and again only when the set changes', async () => {
    hooks.failed = ['projects']
    await render()
    await render()
    const ours = () => toastError.mock.calls.filter(([m]) => String(m).startsWith('Refresh failed'))
    expect(ours()).toEqual([['Refresh failed: projects']])
    hooks.failed = ['projects', 'jobs']
    await render()
    expect(ours()).toEqual([['Refresh failed: projects'], ['Refresh failed: projects, jobs']])
  })
})
