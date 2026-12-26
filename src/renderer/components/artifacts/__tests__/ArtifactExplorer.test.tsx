// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import type { ArtifactEntry } from '../../../../preload/api'

const hook = vi.hoisted(() => ({
  state: { artifacts: [] as unknown[], loaded: true, error: null as string | null },
  refresh: vi.fn(),
  liveArg: undefined as unknown,
}))
vi.mock('../../../lib/useArtifacts', async (orig) => ({
  ...(await orig<typeof import('../../../lib/useArtifacts')>()),
  useArtifacts: (_cwd: string, o: { live: boolean }) => { hook.liveArg = o.live; return { ...hook.state, refresh: hook.refresh } },
}))
vi.mock('../ArtifactViewer', () => ({ ArtifactViewer: (p: { path: string }) => <div data-testid="viewer">{p.path}</div> }))
const reveal = vi.fn()
vi.mock('../../../lib/revealInFileExplorer', () => ({ revealInFileExplorer: (p: string) => reveal(p) }))
const toastError = vi.fn()
vi.mock('../../../state/toast', () => ({ toast: { error: (m: string) => toastError(m) } }))

import { ArtifactExplorer } from '../ArtifactExplorer'

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const entry = (name: string, min: number, over: Partial<ArtifactEntry> = {}): ArtifactEntry => ({
  name, title: name.toUpperCase(), kind: 'doc', size: 1,
  createdAt: new Date(NOW - min * 60_000).toISOString(),
  producer: null, ownerId: 'e1', epicTitle: 'E', ...over,
}) as ArtifactEntry
const ROWS = [entry('a.md', 1), entry('b.md', 2), entry('c.md', 3), entry('z.md', 4, { ownerId: 'e2' })]

let container: HTMLDivElement
let root: Root
const onSelect = vi.fn()
const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const click = (id: string) => act(() => { q(id)!.click() })
const mount = (p: Partial<React.ComponentProps<typeof ArtifactExplorer>> = {}) =>
  act(() => root.render(<ArtifactExplorer cwd="/p" sessionId="e1" selectedKey={null} onSelect={onSelect} expanded={false} {...p} />))

beforeEach(() => {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  hook.state = { artifacts: ROWS, loaded: true, error: null }
  hook.refresh = vi.fn(); onSelect.mockReset(); reveal.mockReset(); toastError.mockReset()
  ;(window as unknown as { api: unknown }).api = { shell: { open: vi.fn().mockResolvedValue({ ok: true }) } }
})
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('ArtifactExplorer', () => {
  it('ac-1/10: passes live (default true) and starts at session scope', () => {
    mount()
    expect(hook.liveArg).toBe(true)
    expect(q('artifact-scope-session')!.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelectorAll('[data-testid="artifact-row"]')).toHaveLength(3)
    mount({ live: false, sessionId: null })
    expect(hook.liveArg).toBe(false)
    expect(container.querySelectorAll('[data-testid="artifact-row"]')).toHaveLength(4)
  })

  it('a row click selects that artifact by its owner and name', () => {
    mount({ sessionId: null })
    act(() => { container.querySelectorAll<HTMLElement>('[data-testid="artifact-row"]')[3].click() })
    expect(onSelect).toHaveBeenCalledWith('e2/z.md')
  })

  it('ac-2/3: bar with prev/next walks the shown order and stops at the ends', () => {
    mount({ selectedKey: 'e1/a.md' })
    expect(q('artifact-explorer-position')!.textContent).toBe('1 of 3')
    expect((q('artifact-explorer-prev') as HTMLButtonElement).disabled).toBe(true)
    click('artifact-explorer-next')
    expect(onSelect).toHaveBeenLastCalledWith('e1/b.md')
    mount({ selectedKey: 'e1/c.md' })
    expect((q('artifact-explorer-next') as HTMLButtonElement).disabled).toBe(true)
    click('artifact-explorer-prev')
    expect(onSelect).toHaveBeenLastCalledWith('e1/b.md')
    expect(q('viewer')!.textContent).toContain('/p/session-manager-operations/artifacts/e1/c.md')
  })

  it('ac-3/6: search is kept across Back and narrows the walk', () => {
    mount()
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'b.md')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    mount({ selectedKey: 'e1/b.md' })
    expect(q('artifact-explorer-position')!.textContent).toBe('1 of 1')
    mount({ selectedKey: null })
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('b.md')
  })

  it('ac-4: expanded shows a scaling list beside the viewer', () => {
    mount({ selectedKey: 'e1/a.md', expanded: true })
    const classes = q('artifact-explorer-list')!.className.split(' ')
    expect(classes).toEqual(expect.arrayContaining(['w-[clamp(240px,30%,420px)]', 'shrink-0']))
    expect(classes.join(' ')).not.toContain('320px')
    expect(q('viewer')).not.toBeNull()
    expect(q('artifact-explorer-list')!.className).not.toContain('hidden')
  })

  it('ac-5: reveal and open folder; failed open folder toasts', async () => {
    mount({ selectedKey: 'e1/a.md' })
    click('artifact-explorer-reveal')
    expect(reveal).toHaveBeenCalledWith('/p/session-manager-operations/artifacts/e1/a.md')
    const open = vi.fn().mockResolvedValue({ ok: false, error: 'nope' })
    ;(window as unknown as { api: { shell: { open: unknown } } }).api.shell.open = open
    await act(async () => { q('artifact-explorer-folder')!.click() })
    expect(open).toHaveBeenCalledWith({ as: 'revealPath', path: '/p/session-manager-operations/artifacts/e1/a.md' })
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('nope'))
    open.mockRejectedValue(new Error('bridge gone'))
    await act(async () => { q('artifact-explorer-folder')!.click() })
    expect(toastError).toHaveBeenLastCalledWith(expect.stringContaining('bridge gone'))
  })

  it('ac-6: Back calls onSelect(null) and keeps the list mounted', () => {
    mount({ selectedKey: 'e1/a.md' })
    expect(q('artifact-explorer-list')!.className).toContain('hidden')
    click('artifact-explorer-back')
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('ac-7: missing key refreshes once, Loading, then gone with Back', () => {
    mount({ selectedKey: 'e1/gone.md' })
    expect(hook.refresh).toHaveBeenCalledTimes(1)
    expect(q('artifact-explorer-loading')).not.toBeNull()
    act(() => { hook.refresh.mock.calls[0][0]() })
    expect(q('artifact-explorer-gone')).not.toBeNull()
    click('artifact-explorer-back')
    expect(onSelect).toHaveBeenCalledWith(null)
    expect(hook.refresh).toHaveBeenCalledTimes(1)
  })

  it('ac-7: a present but excluded key is shown without nav', () => {
    mount({ selectedKey: 'e2/z.md' }) // scope session excludes e2
    expect(q('viewer')).not.toBeNull()
    expect(q('artifact-explorer-position')).toBeNull()
    expect((q('artifact-explorer-prev') as HTMLButtonElement).disabled).toBe(true)
    expect((q('artifact-explorer-next') as HTMLButtonElement).disabled).toBe(true)
    expect(hook.refresh).not.toHaveBeenCalled()
  })

  it('ac-9: loading, error with retry, stale notice', () => {
    hook.state = { artifacts: [], loaded: false, error: null }
    mount()
    expect(q('artifact-explorer-loading')).not.toBeNull()
    hook.state = { artifacts: [], loaded: true, error: 'boom' }
    mount()
    expect(q('artifact-explorer-error')!.textContent).toContain('boom')
    click('artifact-explorer-retry')
    expect(hook.refresh).toHaveBeenCalled()
    hook.state = { artifacts: ROWS, loaded: true, error: 'boom' }
    mount()
    expect(q('artifact-explorer-stale')).not.toBeNull()
    expect(q('artifact-list')).not.toBeNull()
  })

  const settleRefresh = (n: number, error: string | null = null) => act(() => {
    hook.state = { ...hook.state, error }
    hook.refresh.mock.calls[n][0]()
  })

  it('reopening a missing file waits for its own refresh, not the last one', () => {
    mount({ selectedKey: 'e1/gone.md' })
    settleRefresh(0)
    expect(q('artifact-explorer-gone')).not.toBeNull()
    mount({ selectedKey: null })
    mount({ selectedKey: 'e1/gone.md' })
    expect(hook.refresh).toHaveBeenCalledTimes(2)
    expect(q('artifact-explorer-gone')).toBeNull()
    expect(q('artifact-explorer-loading')).not.toBeNull()
    settleRefresh(1)
    expect(q('artifact-explorer-gone')!.textContent).toContain('no longer listed')
  })

  it('a refresh left behind by Back does not settle the reopened file', () => {
    mount({ selectedKey: 'e1/gone.md' })
    mount({ selectedKey: null })
    mount({ selectedKey: 'e1/gone.md' })
    settleRefresh(0)
    expect(q('artifact-explorer-gone')).toBeNull()
    expect(q('artifact-explorer-loading')).not.toBeNull()
    settleRefresh(1)
    expect(q('artifact-explorer-gone')).not.toBeNull()
  })

  it.each([['a listed project', ROWS], ['an empty list', []]])('a failed check says so and offers Retry and Back (%s)', (_n, artifacts) => {
    hook.state = { artifacts, loaded: true, error: null }
    mount({ selectedKey: 'e1/gone.md' })
    settleRefresh(0, 'boom')
    expect(q('artifact-explorer-gone')).toBeNull()
    expect(q('artifact-explorer-unchecked')!.textContent).toContain('Couldn’t check for this file')
    expect(container.textContent).not.toContain('no longer listed')
    click('artifact-explorer-back')
    expect(onSelect).toHaveBeenCalledWith(null)
    click('artifact-explorer-retry')
    expect(hook.refresh).toHaveBeenCalledTimes(2)
    expect(q('artifact-explorer-loading')).not.toBeNull()
    settleRefresh(1)
    expect(q('artifact-explorer-gone')).not.toBeNull()
  })

  const rowsBox = () => q('artifact-rows')!
  const scrollRows = (top: number) => act(() => {
    rowsBox().scrollTop = top
    rowsBox().dispatchEvent(new Event('scroll'))
  })
  const chip = (label: string) => [...q('artifact-kinds')!.querySelectorAll('button')].find((b) => b.textContent!.startsWith(label))!
  const type = (value: string) => act(() => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

  it('Back finds the same chip, scope, search and scroll offset', () => {
    mount()
    click('artifact-scope-project')
    act(() => chip('HTML').click())
    type('md')
    scrollRows(90)
    mount({ selectedKey: 'e2/z.md' })
    rowsBox().scrollTop = 0 // a hidden element loses its offset
    mount({ selectedKey: null })
    expect(q('artifact-scope-project')!.getAttribute('aria-pressed')).toBe('true')
    expect(chip('HTML').getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('md')
    expect(rowsBox().scrollTop).toBe(90)
  })

  it('a new search, chip or scope starts the rows at the top', () => {
    mount()
    for (const change of [() => type('md'), () => act(() => chip('HTML').click()), () => click('artifact-scope-project')]) {
      scrollRows(90)
      change()
      expect(rowsBox().scrollTop).toBe(0)
    }
  })

  it('names every bar button and gives it the same tooltip', () => {
    mount({ selectedKey: 'e1/b.md' })
    const named = [...q('artifact-explorer-bar')!.querySelectorAll('button')].map((b) => [b.getAttribute('aria-label'), b.title])
    expect(named).toEqual(['Back', 'Previous', 'Next', 'Open in File Explorer', 'Open folder'].map((n) => [n, n]))
  })
})
