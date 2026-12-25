// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

const ctxMock = vi.hoisted(() => vi.fn())
const openMock = vi.hoisted(() => vi.fn())
const toastErr = vi.hoisted(() => vi.fn())
vi.mock('../../../../lib/agentContextLayers', () => ({ computeAgentContext: ctxMock }))
vi.mock('../../../../lib/openClaudeConfig', () => ({ openClaudeConfig: openMock }))
vi.mock('../../../../lib/useHomeDir', () => ({ useHomeDir: () => '/home/u' }))
vi.mock('../../../../state/toast', () => ({ toast: { error: toastErr, info: vi.fn() } }))
vi.mock('../../../../state/sessions', () => ({
  useSessions: (sel: (s: unknown) => unknown) => sel({ tabs: [{ id: 't', cwd: '/p/b' }], activeTabId: 't' }),
}))

import { ClaudeAgentPage } from '../ClaudeAgentPage'

const projects = [{ cwd: '/p/a', name: 'a' }, { cwd: '/p/b', name: 'b' }]
const mk = (errors: string[] = [], open: unknown = { face: 'project', tab: 'memory' }): any => ({
  totalTokens: null, measuredAt: null, remainderTokens: null, errors,
  layers: [{ key: 'project', label: 'Project', note: 'n', rows: [{ key: 'r', name: 'Row', detail: 'd', tokens: null, warning: null, open }] }],
})
let root: Root | null = null
let host: HTMLDivElement | null = null
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
async function render(onBack = () => {}) {
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root!.render(<ClaudeAgentPage projects={projects} onBack={onBack} />) })
  await flush()
  return host
}
const api: any = { writes: vi.fn() }
beforeEach(() => {
  ctxMock.mockReset(); openMock.mockReset(); toastErr.mockReset()
  ctxMock.mockResolvedValue(mk())
  api.agents = { armory: vi.fn().mockResolvedValue({ mcpServers: [{ scope: 'user', status: 'failing' }, { scope: 'user', status: 'checked' }] }) }
  api.config = { readJson: vi.fn().mockResolvedValue({ data: { model: 'opus' } }), writeJson: api.writes, writeText: api.writes }
  ;(window as any).api = api
})
afterEach(() => { act(() => root?.unmount()); host?.remove() })

describe('ClaudeAgentPage', () => {
  it('shows header, model, allowed, back, and writes nothing', async () => {
    const onBack = vi.fn()
    const h = await render(onBack)
    expect(h.querySelector('[data-testid="claude-agent-page"]')).toBeTruthy()
    expect(h.textContent).toContain('Everything allowed')
    expect(h.textContent).toContain('Model: opus')
    act(() => { (Array.from(h.querySelectorAll('button')).find((b) => b.textContent === '← All agents') as HTMLElement).click() })
    expect(onBack).toHaveBeenCalled()
    expect(api.writes).not.toHaveBeenCalled()
    expect(ctxMock.mock.calls[0][0].failingUserServers).toBe(1)
  })
  it('falls back to default model', async () => {
    api.config.readJson.mockResolvedValue({ data: {} })
    expect((await render()).textContent).toContain('default model')
  })
  it('picker defaults to active project, switches, recomputes', async () => {
    const h = await render()
    const sel = h.querySelector('select') as HTMLSelectElement
    expect(Array.from(sel.options).map((o) => o.text)).toEqual(['No project', 'a', 'b'])
    expect(sel.value).toBe('/p/b')
    expect(ctxMock.mock.calls.at(-1)![0].cwd).toBe('/p/b')
    await act(async () => { sel.value = '/p/a'; sel.dispatchEvent(new Event('change', { bubbles: true })) })
    await flush()
    expect(ctxMock.mock.calls.at(-1)![0].cwd).toBe('/p/a')
  })
  it('a slower earlier result never replaces a newer one', async () => {
    let slow!: (v: unknown) => void
    ctxMock.mockImplementationOnce(() => new Promise((r) => { slow = r }))
    ctxMock.mockResolvedValue({ ...mk(), layers: [{ ...mk().layers[0], rows: [{ ...mk().layers[0].rows[0], name: 'Newer' }] }] })
    const h = await render()
    const sel = h.querySelector('select') as HTMLSelectElement
    await act(async () => { sel.value = '/p/a'; sel.dispatchEvent(new Event('change', { bubbles: true })) })
    await flush()
    await act(async () => { slow(mk()) })
    await flush()
    expect(h.textContent).toContain('Newer')
    expect(h.textContent).not.toContain('Row')
  })
  it('Open links call openClaudeConfig', async () => {
    ctxMock.mockResolvedValue({ ...mk(), layers: [{ key: 'project', label: 'P', note: '', rows: [
      { key: 'p', name: 'Proj', detail: '', tokens: null, warning: null, open: { face: 'project', tab: 'memory' } },
      { key: 'h', name: 'Home', detail: '', tokens: null, warning: null, open: { face: 'home', tab: 'mcp' } }] }] })
    const h = await render()
    act(() => { (h.querySelector('[aria-label="Open Proj"]') as HTMLElement).click() })
    expect(openMock).toHaveBeenCalledWith({ face: 'project', cwd: '/p/b', tab: 'memory' })
    act(() => { (h.querySelector('[aria-label="Open Home"]') as HTMLElement).click() })
    expect(openMock).toHaveBeenCalledWith({ face: 'home', tab: 'mcp' })
  })
  it('one toast naming model.errors; rows still render', async () => {
    ctxMock.mockResolvedValue(mk(['Could not read a.', 'Could not read b.']))
    const h = await render()
    expect(toastErr).toHaveBeenCalledTimes(1)
    expect(toastErr.mock.calls[0][0]).toContain('Could not read a.')
    expect(toastErr.mock.calls[0][0]).toContain('Could not read b.')
    expect(h.textContent).toContain('Row')
  })
  it('toasts on settings and armory read failures', async () => {
    api.config.readJson.mockRejectedValue(new Error('x'))
    api.agents.armory.mockRejectedValue(new Error('y'))
    const h = await render()
    expect(toastErr).toHaveBeenCalledTimes(2)
    expect(h.textContent).toContain('Row')
  })
  it('treats a malformed settings.json like a failed read', async () => {
    api.config.readJson.mockResolvedValue({ exists: true, data: null, parseError: 'Unexpected token', error: null })
    const h = await render()
    expect(toastErr.mock.calls.map((c: unknown[]) => c[0])).toEqual(['Could not read ~/.claude/settings.json.'])
    expect(h.textContent).toContain('default model')
  })
  it('header shows the avatar and says claude has no file', async () => {
    const h = await render()
    expect(h.textContent).toContain('Built in — your general agent. It has no file; it is your Claude setup.')
    expect(h.textContent).not.toContain('Plain Claude Code')
    const avatar = h.querySelector('section span[aria-hidden="true"]') as HTMLElement
    expect(avatar.textContent).toBe('C')
    expect(avatar.className).toContain('w-9 h-9')
    expect(avatar.style.background).toBe('rgb(138, 122, 96)')
  })
  it('shows a loading line until the model arrives', async () => {
    let done!: (v: unknown) => void
    ctxMock.mockImplementationOnce(() => new Promise((r) => { done = r }))
    const h = await render()
    const line = h.querySelector('[data-testid="claude-context-loading"]')!
    expect(line.textContent).toBe('Reading what claude starts with…')
    expect(line.getAttribute('role')).toBe('status')
    await act(async () => { done(mk()) })
    await flush()
    expect(h.querySelector('[data-testid="claude-context-loading"]')).toBeNull()
    expect(h.textContent).toContain('Row')
  })
})
