// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { RootRulesCard } from '../RootRulesCard'

const item = (id: string, badges: Array<'risky' | 'banned' | 'floor'> = []) => ({ id, label: id, badges })
const ARMORY = { builtins: [item('Task', ['banned']), item('Bash', ['risky'])], bundledSkills: [], mcpServers: [], packs: [], unpackedSkills: [], errors: [],
  environments: [{ name: 'headless-default', summary: 'OS sandbox' }] }

let container: HTMLDivElement
let root: Root

async function mount(overrides: { toolRiskRejects?: boolean; noConfig?: boolean; configResult?: unknown } = {}) {
  ;(window as unknown as { api: unknown }).api = {
    agents: { armory: vi.fn().mockResolvedValue(ARMORY) },
    toolRisk: { read: overrides.toolRiskRejects ? vi.fn().mockRejectedValue(new Error('boom'))
      : vi.fn().mockResolvedValue({ ok: true, marks: { 'mcp__x__post': 'public', 'mcp__x__rm': 'irreversible', Read: 'read' } }) },
    claudeConfig: overrides.noConfig ? {} : { read: vi.fn().mockResolvedValue('configResult' in overrides ? overrides.configResult
      : { path: '', data: { permissions: { allow: ['a', 'b', 'c'], deny: ['d'] } } }) },
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root.render(createElement(RootRulesCard)); await Promise.resolve() })
  await act(async () => { await Promise.resolve() })
}
const q = (sel: string) => container.querySelector(sel) as HTMLElement
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('RootRulesCard', () => {
  it('renders the Root heading, collapsed rows with counts, no environment control', async () => {
    await mount()
    const card = q('[data-testid="agent-root-rules"]')
    expect(card.textContent).toContain('Root')
    expect(card.textContent).toContain('every agent inherits')
    expect(q('[data-testid="root-risk-marks-summary"]').textContent).toBe('2 risk marks')
    expect(q('[data-testid="root-banned-summary"]').textContent).toBe('1 banned in unattended runs')
    expect(q('[data-testid="root-settings-summary"]').textContent).toBe('3 allow · 1 deny')
    for (const id of ['root-risk-marks', 'root-banned', 'root-settings']) {
      expect(q(`[data-testid="${id}-toggle"]`).getAttribute('aria-expanded')).toBe('false')
      expect(q(`[data-testid="${id}-list"]`)).toBeNull()
    }
    expect(container.querySelector('[role="radio"], [role="radiogroup"], [data-environment]')).toBeNull()
    expect(container.textContent).not.toContain('headless-default')
  })

  it('expanding a row reveals its list', async () => {
    await mount()
    await act(async () => { q('[data-testid="root-risk-marks-toggle"]').click() })
    expect(q('[data-testid="root-risk-marks-toggle"]').getAttribute('aria-expanded')).toBe('true')
    expect(q('[data-risk-mark="public"] [data-badge="risky"]').textContent).toBe('PUBLIC')
    expect(q('[data-risk-mark="read"]')).toBeNull()
    await act(async () => { q('[data-testid="root-banned-toggle"]').click() })
    expect(q('[data-banned="Task"]')).toBeTruthy()
    expect(q('[data-banned="Bash"]')).toBeNull()
    await act(async () => { q('[data-testid="root-banned-toggle"]').click() })
    expect(q('[data-banned="Task"]')).toBeNull()
  })

  it('shows unavailable when a call rejects or is missing', async () => {
    await mount({ toolRiskRejects: true, noConfig: true })
    expect(q('[data-testid="root-risk-marks-summary"]').textContent).toBe('unavailable')
    expect(q('[data-testid="root-settings-summary"]').textContent).toBe('unavailable')
    expect(q('[data-testid="root-banned-summary"]').textContent).toBe('1 banned in unattended runs')
  })

  it.each([['null', null], ['ok:false', { ok: false }], ['no data', { path: '' }]])('settings row shows unavailable when read resolves %s', async (_n, res) => {
    await mount({ configResult: res })
    expect(q('[data-testid="root-settings-summary"]').textContent).toBe('unavailable')
    await act(async () => { q('[data-testid="root-settings-toggle"]').click() })
    expect(q('[data-testid="root-settings-list"]').textContent).toContain('unavailable')
  })

  it('a settings.json with no permissions block still shows 0 allow · 0 deny', async () => {
    await mount({ configResult: { path: 'x', data: {} } })
    expect(q('[data-testid="root-settings-summary"]').textContent).toBe('0 allow · 0 deny')
  })

  it('link buttons navigate to Settings', async () => {
    await mount()
    const seen: string[] = []
    const h = (e: Event) => seen.push((e as CustomEvent<string>).detail)
    window.addEventListener('sm:navigate', h)
    expect(q('[data-testid="root-risk-marks-link"]').textContent).toBe('Edit in Settings ›')
    expect(q('[data-testid="root-settings-link"]').textContent).toBe('Open Settings ›')
    await act(async () => { q('[data-testid="root-risk-marks-link"]').click() })
    await act(async () => { q('[data-testid="root-settings-link"]').click() })
    window.removeEventListener('sm:navigate', h)
    expect(seen).toEqual(['settings', 'settings'])
  })
})
