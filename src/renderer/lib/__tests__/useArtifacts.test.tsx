// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { artifactPath, artifactsDir, groupArtifacts, parseArtifactPath, useArtifacts, type ArtifactsState } from '../useArtifacts'
import { useToast } from '../../state/toast'
import type { ArtifactEntry, ArtifactsListResult } from '../../../preload/api'

const A = '/home/u/a'
const B = '/home/u/b'

const entry = (over: Partial<ArtifactEntry> = {}): ArtifactEntry => ({
  name: 'a.txt',
  createdAt: '2026-11-01T00:00:00.000Z',
  ownerId: 'e1',
  epicTitle: 'Epic One',
  ...over,
})
const ok = (...names: string[]): ArtifactsListResult => ({ ok: true, artifacts: names.map((name) => entry({ name })) })

interface Call { cwd: string; resolve: (r: ArtifactsListResult) => void; reject: (e: unknown) => void }
let calls: Call[] = []
const list = vi.fn(({ cwd }: { cwd: string }) =>
  new Promise<ArtifactsListResult>((resolve, reject) => { calls.push({ cwd, resolve, reject }) }))

let visibility: DocumentVisibilityState = 'visible'

/** One mounted hook, recording every render's value. */
class Probe {
  renders: Array<ArtifactsState & { refresh: () => void }> = []
  private root: Root = createRoot(document.createElement('div'))
  private Comp = ({ cwd, live }: { cwd: string | null; live: boolean }) => {
    this.renders.push(useArtifacts(cwd, { live }))
    return null
  }
  render(cwd: string | null, live = false) {
    const { Comp } = this
    act(() => this.root.render(<Comp cwd={cwd} live={live} />))
    return this
  }
  unmount() { act(() => this.root.unmount()) }
  get now() { return this.renders[this.renders.length - 1] }
  get names() { return this.now.artifacts.map((a) => a.name) }
}
let probes: Probe[] = []
const mount = (cwd: string | null, live = false) => {
  const p = new Probe()
  probes.push(p)
  return p.render(cwd, live)
}

const settle = (i: number, r: ArtifactsListResult) => act(async () => { calls[i].resolve(r) })
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')) })
const errorToasts = () => useToast.getState().history.filter((t) => t.kind === 'error')

beforeEach(() => {
  vi.useFakeTimers()
  calls = []
  probes = []
  list.mockClear()
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  useToast.setState({ toasts: [], history: [], unreadCount: 0 })
  ;(window as unknown as { api: unknown }).api = { artifacts: { list } }
})

afterEach(() => {
  for (const p of probes) p.unmount()
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete (window as unknown as { api?: unknown }).api
})

describe('helpers', () => {
  it('builds store paths', () => {
    expect(artifactsDir(`${A}/`)).toBe(`${A}/session-manager-operations/artifacts`)
    expect(artifactPath(A, { ownerId: '_tasks/t1', name: 'x.json' }))
      .toBe(`${A}/session-manager-operations/artifacts/_tasks/t1/x.json`)
  })

  it('parses a project-relative store path back to owner and name', () => {
    const store = 'session-manager-operations/artifacts'
    expect(parseArtifactPath(`${store}/e1/a b.md`)).toEqual({ ownerId: 'e1', name: 'a b.md' })
    expect(parseArtifactPath(`${store}/_tasks/t1/x.json`)).toEqual({ ownerId: '_tasks/t1', name: 'x.json' })
  })

  it.each([
    'docs/tour.md',
    'session-manager-operations/artifacts-old/e1/a.md',
    'session-manager-operations/artifacts',
    'session-manager-operations/artifacts/a.md',
    'session-manager-operations/artifacts/e1/',
    'session-manager-operations/artifacts/_tasks/t1',
    'session-manager-operations/artifacts/e1/sub/a.md',
    'session-manager-operations/artifacts/../secret.md',
    '/abs/session-manager-operations/artifacts/e1/a.md',
    '',
  ])('parses %j as not a store file', (path) => {
    expect(parseArtifactPath(path)).toBeNull()
  })

  it('groups by owner, newest group and newest row first', () => {
    const groups = groupArtifacts([
      entry({ name: 'old', ownerId: 'e1', createdAt: '2026-10-01T00:00:00Z' }),
      entry({ name: 'mid', ownerId: '_tasks/t1', epicTitle: null, createdAt: '2026-10-02T00:00:00Z' }),
      entry({ name: 'new', ownerId: 'e1', createdAt: '2026-10-03T00:00:00Z' }),
      entry({ name: 'undated', ownerId: 'e9', epicTitle: null, createdAt: undefined }),
    ])
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.name)])).toEqual([
      ['Epic One', ['new', 'old']],
      ['Task t1', ['mid']],
      ['e9', ['undated']],
    ])
  })
})

describe('reads', () => {
  it('live polls every 5 s, only while the document is visible', async () => {
    mount(A, true)
    expect(list).toHaveBeenCalledTimes(1)
    await settle(0, ok('x'))
    await advance(4999)
    expect(list).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(list).toHaveBeenCalledTimes(2)
    await settle(1, ok('x'))
    visibility = 'hidden'
    await advance(20_000)
    expect(list).toHaveBeenCalledTimes(2)
    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('not live reads only on mount, focus and refresh()', async () => {
    const p = mount(A)
    await settle(0, ok('x'))
    await advance(30_000)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(list).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await focus()
    expect(list).toHaveBeenCalledTimes(2)
    await settle(1, ok('x'))
    act(() => p.now.refresh())
    expect(list).toHaveBeenCalledTimes(3)
  })
})

describe('sharing', () => {
  it('shares one timer; polls while at least one mount is live; last unmount clears it', async () => {
    const base = vi.getTimerCount()
    const live1 = mount(A, true)
    await settle(0, ok('x'))
    const live2 = mount(A, true)
    const idle = mount(A)
    await settle(1, ok('x'))
    await settle(2, ok('x'))
    expect(calls).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(base + 1)
    await advance(5000)
    expect(calls).toHaveLength(4)
    await settle(3, ok('x'))

    live1.unmount()
    expect(vi.getTimerCount()).toBe(base + 1)
    live2.render(A, false)
    expect(vi.getTimerCount()).toBe(base)
    idle.render(A, true)
    expect(vi.getTimerCount()).toBe(base + 1)
    idle.unmount()
    live2.unmount()
    expect(vi.getTimerCount()).toBe(base)
    const n = calls.length
    await focus()
    await advance(10_000)
    expect(calls).toHaveLength(n)
  })

  it('queues exactly one follow-up read behind an in-flight one', async () => {
    const p1 = mount(A)
    const p2 = mount(A)
    act(() => { p1.now.refresh(); p2.now.refresh() })
    expect(calls).toHaveLength(1)
    await settle(0, ok('before'))
    expect(calls).toHaveLength(2)
    await settle(1, ok('after'))
    expect(calls).toHaveLength(2)
    expect(p1.names).toEqual(['after'])
    expect(p2.now.artifacts).toBe(p1.now.artifacts)
  })

  it('a poll tick does not queue behind an in-flight read', async () => {
    mount(A, true)
    await advance(15_000)
    expect(calls).toHaveLength(1)
    await settle(0, ok('x'))
    expect(calls).toHaveLength(1)
  })

  it('runs the queued read after a failed one', async () => {
    const p = mount(A)
    act(() => p.now.refresh())
    await act(async () => { calls[0].reject(new Error('gone')) })
    expect(calls).toHaveLength(2)
    await settle(1, ok('x'))
    expect(p.now).toMatchObject({ error: null, loaded: true })
    expect(p.names).toEqual(['x'])
  })

  it('drops the cache with the last subscriber', async () => {
    const p1 = mount(A)
    await settle(0, ok('x'))
    p1.unmount()
    const p2 = mount(A)
    expect(p2.renders[0]).toMatchObject({ artifacts: [], loaded: false })
    expect(calls).toHaveLength(2)
  })
})

describe('cwd change', () => {
  it('never shows the previous rows and drops a late answer', async () => {
    const p = mount(A)
    await settle(0, ok('a1'))
    act(() => p.now.refresh())
    const before = p.renders.length
    p.render(B)
    for (const r of p.renders.slice(before)) expect(r).toMatchObject({ artifacts: [], loaded: false })
    expect(calls[2].cwd).toBe(B)
    await settle(1, ok('a-late'))
    expect(p.now).toMatchObject({ artifacts: [], loaded: false })
    await settle(2, ok('b1'))
    expect(p.names).toEqual(['b1'])
  })
})

describe('state', () => {
  it('a failure keeps the rows, sets error, and toasts once per streak', async () => {
    const p = mount(A)
    mount(A)
    await settle(0, ok('x'))
    await settle(1, ok('x'))
    const step = async (r: ArtifactsListResult) => {
      act(() => p.now.refresh())
      await settle(calls.length - 1, r)
    }
    await step({ ok: false, error: 'boom' })
    await step({ ok: false, error: 'boom2' })
    expect(p.names).toEqual(['x'])
    expect(p.now.error).toBe('boom2')
    expect(errorToasts()).toHaveLength(1)
    await step(ok('x'))
    expect(p.now.error).toBeNull()
    await step({ ok: false, error: 'again' })
    expect(errorToasts()).toHaveLength(2)
  })

  it('an unchanged answer keeps the array and does not re-render', async () => {
    const p = mount(A)
    await settle(0, ok('x'))
    const rows = p.now.artifacts
    const renders = p.renders.length
    act(() => p.now.refresh())
    await settle(1, ok('x'))
    expect(p.renders).toHaveLength(renders)
    act(() => p.now.refresh())
    await settle(2, ok('x', 'y'))
    expect(p.now.artifacts).not.toBe(rows)
    expect(p.names).toEqual(['x', 'y'])
  })

  it('loaded turns true on the first settle, even a failed or empty one', async () => {
    const p = mount(A)
    expect(p.now).toMatchObject({ loaded: false, error: null })
    await settle(0, { ok: false, error: 'boom' })
    expect(p.now).toMatchObject({ artifacts: [], loaded: true, error: 'boom' })
    expect(errorToasts().map((t) => t.message)).toEqual([expect.stringContaining('boom')])
    const q = mount(B)
    expect(q.now.loaded).toBe(false)
    await settle(1, ok())
    expect(q.now).toMatchObject({ artifacts: [], loaded: true, error: null })
  })

  it('is empty and idle without a cwd or an artifacts API', async () => {
    const idle = { artifacts: [], loaded: true, error: null }
    expect(mount(null, true).now).toMatchObject(idle)
    ;(window as unknown as { api: unknown }).api = {}
    const p = mount(A, true)
    expect(p.now).toMatchObject(idle)
    act(() => p.now.refresh())
    expect(vi.getTimerCount()).toBe(0)
    expect(list).not.toHaveBeenCalled()
  })
})
