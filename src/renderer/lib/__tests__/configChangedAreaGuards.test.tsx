// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { appSettingsFile } from '../appSettingsFile'
import { useConfigDirWatch } from '../useConfigDirWatch'
import { useFileAges } from '../useFileAges'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type H = (info: unknown) => void
let handlers: H[]
const fire = (info: unknown) => handlers.forEach((h) => h(info))
const fileLess = [{ path: '', mtimeMs: 1, kind: 'change', area: 'plugins' }, { area: 'scheduler' }, { path: 7, area: 'x' }]

beforeEach(() => {
  handlers = []
  ;(window as unknown as { api: unknown }).api = {
    config: {
      readJson: vi.fn(async () => ({ exists: false })),
      readText: vi.fn(async () => ({ exists: true, mtimeMs: 1, text: '' })),
      exists: vi.fn(async () => true),
      watch: vi.fn(),
      unwatch: vi.fn(),
      onChanged: vi.fn((h: H) => { handlers.push(h); return () => { handlers = handlers.filter((x) => x !== h) } }),
    },
  }
})

describe('config:changed listeners ignore empty / non-string / non-matching paths', () => {
  it('appSettingsFile', () => {
    const cb = vi.fn()
    const off = appSettingsFile('~/.claude/session-manager/guard.json').subscribe(cb)
    expect(() => fileLess.forEach(fire)).not.toThrow()
    fire({ path: '/home/u/.claude/session-manager/other.json', area: 'app' })
    expect(cb).not.toHaveBeenCalled()
    off()
  })

  it('useConfigDirWatch', () => {
    const cb = vi.fn()
    function P() { useConfigDirWatch(['/a/dir'], cb); return null }
    const root = createRoot(document.createElement('div'))
    act(() => root.render(createElement(P)))
    expect(() => fileLess.forEach(fire)).not.toThrow()
    fire({ path: '/other', area: 'claude' })
    expect(cb).not.toHaveBeenCalled()
    fire({ path: '/a/dir' })
    expect(cb).toHaveBeenCalledTimes(1)
    act(() => root.unmount())
  })

  it('useFileAges', async () => {
    const api = (window as unknown as { api: { config: { readText: ReturnType<typeof vi.fn> } } }).api
    const sources = [{ path: '/a/f.json', kind: 'file' as const }]
    function P() { useFileAges(sources); return null }
    const root = createRoot(document.createElement('div'))
    act(() => root.render(createElement(P)))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    const n = api.config.readText.mock.calls.length
    expect(() => fileLess.forEach(fire)).not.toThrow()
    fire({ path: '/b/other.json', area: 'claude' })
    expect(api.config.readText.mock.calls.length).toBe(n)
    act(() => root.unmount())
  })

  it('appSettingsFile fires once for its exact path', () => {
    const cb = vi.fn()
    const off = appSettingsFile('~/.claude/session-manager/guard.json').subscribe(cb)
    fire({ path: '/home/u/.claude/session-manager/guard.json', area: 'app' })
    expect(cb).toHaveBeenCalledTimes(1)
    off()
  })

  it('useFileAges re-reads on its own path', async () => {
    const api = (window as unknown as { api: { config: { readText: ReturnType<typeof vi.fn> } } }).api
    const sources = [{ path: '/a/f.json', kind: 'file' as const }]
    function P() { useFileAges(sources); return null }
    const root = createRoot(document.createElement('div'))
    act(() => root.render(createElement(P)))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    const n = api.config.readText.mock.calls.length
    await act(async () => { fire({ path: '/a/f.json' }); await new Promise((r) => setTimeout(r, 0)) })
    expect(api.config.readText.mock.calls.length).toBeGreaterThan(n)
    act(() => root.unmount())
  })
})
