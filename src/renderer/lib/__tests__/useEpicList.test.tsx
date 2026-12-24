// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

vi.mock('../useKnownProjects', () => ({
  useKnownProjects: () => ({ projects: [{ cwd: '/a' }], rows: [], enriched: {}, loading: false, resolving: false }),
}))
vi.mock('../inboundAutoApprove', () => ({ approveStampedInbound: vi.fn().mockResolvedValue(undefined) }))

import { useEpicSync, useEpicListData } from '../useEpicList'
import { usePromptSessions } from '../../state/promptSessions'
import { approveStampedInbound } from '../inboundAutoApprove'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const hydrate = vi.fn().mockResolvedValue(undefined)
const hydrateArchived = vi.fn().mockResolvedValue(undefined)
const off = vi.fn()
let handler: ((e: { cwd: string }) => void) | null = null
const onEventAppended = vi.fn((h: (e: { cwd: string }) => void) => { handler = h; return off })

function Sync({ cwd }: { cwd: string | null }) { useEpicSync(cwd); return null }
let data: ReturnType<typeof useEpicListData> | null = null
function Data({ cwd }: { cwd: string | null }) { data = useEpicListData(cwd); return null }

let container: HTMLDivElement
let roots: Root[] = []
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  hydrate.mockClear(); hydrateArchived.mockClear(); off.mockClear(); onEventAppended.mockClear()
  vi.mocked(approveStampedInbound).mockClear()
  ;(window as unknown as { api: unknown }).api = {
    promptSessions: { onEventAppended },
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
  }
  usePromptSessions.setState({ sessions: {}, events: {}, hydrate, hydrateArchived } as never)
  container = document.createElement('div')
  document.body.appendChild(container)
})
afterEach(() => {
  for (const r of roots) act(() => r.unmount())
  roots = []
  container.remove()
  vi.useRealTimers()
  delete (window as unknown as { api?: unknown }).api
})

const two = (cwd: string | null) => {
  const c2 = document.createElement('div')
  const r1 = createRoot(container), r2 = createRoot(c2)
  roots.push(r1, r2)
  return { r1, r2 }
}

describe('useEpicSync', () => {
  it('hydrates every cwd (known + effective) and approves inbound', async () => {
    const { r1 } = two('/b')
    await act(async () => { r1.render(<Sync cwd="/b" />) })
    expect(hydrate).toHaveBeenCalledWith('/a')
    expect(hydrate).toHaveBeenCalledWith('/b')
    expect(hydrateArchived).toHaveBeenCalledWith('/a')
    expect(hydrateArchived).toHaveBeenCalledWith('/b')
    expect(approveStampedInbound).toHaveBeenCalledWith('/a')
  })

  it('two mounts share one listener and one poll; teardown after last unmount', async () => {
    const { r1, r2 } = two('/b')
    await act(async () => { r1.render(<Sync cwd="/b" />); r2.render(<Sync cwd="/b" />) })
    expect(onEventAppended).toHaveBeenCalledTimes(1)
    hydrate.mockClear()
    await advance(15_000)
    expect(hydrate).toHaveBeenCalledTimes(2) // 2 cwds, one poll
    act(() => r1.unmount())
    expect(off).not.toHaveBeenCalled()
    hydrate.mockClear()
    await act(async () => { handler?.({ cwd: '/a' }) })
    expect(hydrate).toHaveBeenCalledWith('/a')
    hydrate.mockClear()
    act(() => r2.unmount())
    expect(off).toHaveBeenCalledTimes(1)
    await advance(30_000)
    expect(hydrate).not.toHaveBeenCalled()
  })

  it('does not throw without onEventAppended and still polls', async () => {
    ;(window as unknown as { api: unknown }).api = { schedule: { listPrds: vi.fn().mockResolvedValue([]) } }
    const { r1 } = two('/b')
    await act(async () => { r1.render(<Sync cwd="/b" />) })
    hydrate.mockClear()
    await advance(15_000)
    expect(hydrate).toHaveBeenCalled()
  })
})

describe('useEpicListData', () => {
  it('scopes epics to cwd; none when null', async () => {
    usePromptSessions.setState({
      sessions: { x: { id: 'x', cwd: '/a' }, y: { id: 'y', cwd: '/b' } },
    } as never)
    const { r1 } = two('/a')
    await act(async () => { r1.render(<Data cwd="/a" />) })
    expect(data!.epics.map((e) => e.id)).toEqual(['x'])
    expect(Object.keys(data!.snapshots).sort()).toEqual(['chats', 'jobs', 'prds', 'sessions', 'usage'])
    await act(async () => { r1.render(<Data cwd={null} />) })
    expect(data!.epics).toEqual([])
  })
})
