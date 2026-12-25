// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest'
import { useCompleteSession } from '../useCompleteSession'

let root: Root | null = null
let container: HTMLDivElement | null = null
let api: ReturnType<typeof useCompleteSession>

function Host({ complete }: { complete: () => void }) {
  api = useCompleteSession({ cwd: '/p', epicId: 'e1', complete })
  return createElement('div', null, api.dialog)
}
function mount(complete: () => void) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(createElement(Host, { complete })))
}
const draft = (o: Record<string, unknown> = {}) => ({
  entryId: 'x', status: 'waiting', dispatch: { epicId: 'e1' }, ...o,
})
function setList(fn: unknown) {
  ;(window as any).api = { projectPages: { reviewList: fn }, logs: { write: vi.fn() } }
}
const tid = (t: string) => document.querySelector(`[data-testid="${t}"]`) as HTMLElement | null
const warningText = () => tid('complete-session-draft-warning')?.querySelector('p')?.textContent
async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = null
  vi.useRealTimers()
  delete (window as any).api
})

describe('useCompleteSession', () => {
  it('ac-1/2: completes once when no counting draft waits', async () => {
    const complete = vi.fn()
    setList(vi.fn().mockResolvedValue([
      draft({ dispatch: { epicId: 'other' } }),
      draft({ status: 'approved' }),
      draft({ autoApproves: true }),
    ]))
    mount(complete)
    act(() => api.request())
    await flush()
    expect((window as any).api.projectPages.reviewList).toHaveBeenCalledWith({ cwd: '/p' })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(tid('complete-session-draft-warning')).toBeNull()
  })

  it('ac-3: warns; keep and Escape do not complete; anyway does', async () => {
    const complete = vi.fn()
    setList(vi.fn().mockResolvedValue([draft(), draft()]))
    mount(complete)
    act(() => api.request())
    await flush()
    expect(document.body.textContent).toContain('A video script is still waiting')
    expect(warningText()).toBe(
      '2 video scripts are still waiting for approval. They stay in Project Home, Video, where they can still be approved.',
    )
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(tid('complete-session-draft-warning')).toBeNull()
    expect(complete).not.toHaveBeenCalled()

    act(() => api.request())
    await flush()
    expect(tid('complete-session-draft-warning')).not.toBeNull()
    act(() => tid('complete-session-keep')!.click())
    expect(tid('complete-session-draft-warning')).toBeNull()
    expect(complete).not.toHaveBeenCalled()

    act(() => api.request())
    await flush()
    act(() => tid('complete-session-anyway')!.click())
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('warns in the singular for one waiting script', async () => {
    setList(vi.fn().mockResolvedValue([draft()]))
    mount(vi.fn())
    act(() => api.request())
    await flush()
    expect(warningText()).toBe(
      '1 video script is still waiting for approval. It stays in Project Home, Video, where it can still be approved.',
    )
  })

  it('ac-4: missing, rejecting and slow reviewList still complete once', async () => {
    const c1 = vi.fn()
    ;(window as any).api = { logs: { write: vi.fn() } }
    mount(c1)
    act(() => api.request())
    expect(c1).toHaveBeenCalledTimes(1)
    act(() => root!.unmount())
    container!.remove()

    const c2 = vi.fn()
    setList(vi.fn().mockRejectedValue(new Error('x')))
    mount(c2)
    act(() => api.request())
    await flush()
    expect(c2).toHaveBeenCalledTimes(1)
    expect((window as any).api.logs.write).toHaveBeenCalled()
    act(() => root!.unmount())
    container!.remove()

    const c3 = vi.fn()
    let resolve!: (v: unknown) => void
    setList(vi.fn(() => new Promise((r) => { resolve = r })))
    mount(c3)
    act(() => api.request())
    act(() => { vi.advanceTimersByTime(3000) })
    expect(c3).toHaveBeenCalledTimes(1)
    resolve([draft()])
    await flush()
    expect(c3).toHaveBeenCalledTimes(1)
    expect(tid('complete-session-draft-warning')).toBeNull()
  })

  it('ac-5: second request is ignored; unmount while checking does nothing', async () => {
    const complete = vi.fn()
    let resolve!: (v: unknown) => void
    const list = vi.fn(() => new Promise((r) => { resolve = r }))
    setList(list)
    mount(complete)
    act(() => api.request())
    expect(api.busy).toBe(true)
    act(() => api.request())
    expect(list).toHaveBeenCalledTimes(1)
    act(() => root!.unmount())
    root = null
    resolve([])
    await flush()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(complete).not.toHaveBeenCalled()
  })

  it('ac-5: request while dialog open does nothing', async () => {
    const list = vi.fn().mockResolvedValue([draft()])
    setList(list)
    mount(vi.fn())
    act(() => api.request())
    await flush()
    act(() => api.request())
    expect(list).toHaveBeenCalledTimes(1)
  })
})
