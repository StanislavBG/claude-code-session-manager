// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AgentRoster, sortRoster } from '../AgentRoster'
import type { AgentPersona } from '../../../../../preload/api'
import { useToast } from '../../../../state/toast'

const mk = (name: string, loadout?: string): AgentPersona =>
  ({
    name, description: `${name} desc`, tools: ['Read'], model: 'opus', effort: 'high', color: 'red',
    tags: [], projects: [], action: null, actionLabel: null, path: `/x/${name}.md`, body: '',
    shadowedIn: [], ...(loadout ? { loadout } : {}),
  }) as AgentPersona

let container: HTMLDivElement
let root: Root
const onOpen = vi.fn()

const reset = vi.fn()
async function mount(personas: AgentPersona[]) {
  ;(window as unknown as { api: unknown }).api = { agents: { armory: vi.fn().mockResolvedValue({ mcpServers: [] }), resetDefaultConfig: reset } }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(AgentRoster, { personas, filter: '', onFilterChange: () => {}, onOpen, onNew: () => {}, view: 'personas', onView: () => {} }))
    await Promise.resolve()
  })
}
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click() })
const names = () => [...container.querySelectorAll('[data-testid="agent-card"]')].map((c) => c.getAttribute('data-agent-row'))

beforeEach(() => onOpen.mockClear())
afterEach(() => { act(() => root.unmount()); container.remove(); delete (window as unknown as { api?: unknown }).api })

const SET = [mk('zed', 'equipped'), mk('amy', 'bare'), mk('mid', 'undecided'), mk('bob', 'unbound'), mk('ann', 'undecided'), mk('eve', 'equipped')]

describe('AgentRoster', () => {
  it('chips carry counts and filter the cards', async () => {
    await mount(SET)
    const chip = (k: string) => container.querySelector(`[data-testid="roster-chip-${k}"]`)!
    expect(chip('all').textContent).toContain('6')
    expect(chip('undecided').textContent).toContain('2')
    expect(chip('equipped').textContent).toContain('2')
    expect(chip('bare').textContent).toContain('1')
    expect(chip('unbound').textContent).toContain('1')
    await click(chip('equipped'))
    expect(names()).toEqual(['eve', 'zed'])
    await click(chip('all'))
    expect(names()).toHaveLength(6)
  })

  it('banner shows for undecided agents and Review filters to them; hidden at 0', async () => {
    await mount(SET)
    expect(container.querySelector('[data-testid="roster-banner"]')!.textContent).toContain('2 agents have no loadout decision')
    await click(container.querySelector('[data-testid="roster-review"]'))
    expect(names()).toEqual(['ann', 'mid'])
    act(() => root.unmount()); container.remove()
    await mount([mk('a', 'equipped'), mk('b', 'bare')])
    expect(container.querySelector('[data-testid="roster-banner"]')).toBeNull()
  })

  it('sorts Undecided → Unbound → Equipped → Bare, then by name; unbound gets the hatch', async () => {
    expect(sortRoster(SET).map((p) => p.name)).toEqual(['ann', 'mid', 'bob', 'eve', 'zed', 'amy'])
    await mount(SET)
    expect(names()).toEqual(['ann', 'mid', 'bob', 'eve', 'zed', 'amy'])
    expect(container.querySelectorAll('[data-testid="agent-card-hatch"]')).toHaveLength(1)
  })

  it('undecided cards are dashed; equipped cards use border-line', async () => {
    await mount(SET)
    const u = container.querySelector('[data-agent-row="ann"]')!
    const e = container.querySelector('[data-agent-row="eve"]')!
    expect(u.classList.contains('border-dashed')).toBe(true)
    expect(e.classList.contains('border-line')).toBe(true)
    expect(e.classList.contains('border-dashed')).toBe(false)
    expect(u.className).not.toContain('${')
  })

  it('undecided cards offer a loadout; a shadowed persona gets no override footer', async () => {
    const o = { ...mk('olly', 'equipped'), shadowedIn: [{ project: 'Self', cwd: '/s' }] } as AgentPersona
    await mount([o, mk('u', 'undecided')])
    expect(container.querySelector('[data-agent-row="olly"] [data-testid="agent-card-note"]')).toBeNull()
    expect(container.querySelector('[data-agent-row="u"]')!.textContent).toContain('Choose a loadout →')
  })

  it('marks personas with an upgrade as newer version available; none otherwise', async () => {
    const up = { ...mk('old', 'equipped'), upgrade: { installedVersion: 2, bundledVersion: 5, edited: true, bundledBody: '' } } as AgentPersona
    await mount([up, { ...mk('cur', 'equipped'), upgrade: null } as AgentPersona, mk('plain', 'bare')])
    const badge = container.querySelector('[data-testid="agent-roster-upgrade-old"]')!
    expect(badge.textContent).toBe('newer version available')
    expect(badge.getAttribute('title')).toBe('v2 installed, v5 bundled')
    expect(container.querySelector('[data-testid="agent-roster-upgrade-cur"]')).toBeNull()
    expect(container.querySelector('[data-testid="agent-roster-upgrade-plain"]')).toBeNull()
    expect(container.querySelectorAll('[data-testid^="agent-roster-upgrade-"]')).toHaveLength(1)
  })

  it('arrow keys move focus and Enter opens the focused card', async () => {
    await mount(SET)
    const cards = [...container.querySelectorAll<HTMLElement>('[data-testid="agent-card"]')]
    cards[0].focus()
    await act(async () => { cards[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(document.activeElement).toBe(cards[1])
    await act(async () => { cards[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(onOpen).toHaveBeenCalledWith('mid')
    await click(cards[2])
    expect(onOpen).toHaveBeenLastCalledWith('bob')
  })
  const rt = (name: string, retire: object, extra: object = {}) => ({ ...mk(name, 'equipped'), retire, ...extra }) as AgentPersona
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`)
  it('retire chips per kind; upgrade wins', async () => {
    await mount([
      rt('a', { kind: 'retired', replacedBy: 'sm', edited: false }),
      rt('b', { kind: 'optional', edited: false }),
      rt('c', { kind: 'retired', replacedBy: 'sm', edited: true }),
      rt('d', { kind: 'retired', edited: false }, { upgrade: { installedVersion: 1, bundledVersion: 2, edited: false, bundledBody: '' } }),
    ])
    expect(q('agent-roster-retire-a')!.textContent).toBe('replaced by sm')
    expect(q('agent-roster-retire-b')!.textContent).toBe('installs on first use')
    expect(q('agent-roster-retire-c')!.textContent).toBe('edited — kept')
    expect(q('agent-roster-retire-d')).toBeNull()
    expect(q('agent-roster-upgrade-d')).toBeTruthy()
  })
  it('Default configuration hidden without eligible personas', async () => {
    await mount([mk('x', 'bare'), rt('c', { kind: 'retired', edited: true })])
    expect(q('agent-roster-default-config')).toBeNull()
  })
  it('confirm lists remove/keep and calls resetDefaultConfig', async () => {
    reset.mockReset().mockResolvedValue({ removed: ['a', 'b'], kept: ['c'] })
    const sp = vi.spyOn(useToast.getState(), 'show')
    await mount([rt('a', { kind: 'retired', edited: false }), rt('b', { kind: 'optional', edited: false }), rt('c', { kind: 'retired', edited: true })])
    await click(q('agent-roster-default-config'))
    expect(q('agent-roster-default-config-remove-list')!.textContent).toBe('a, b')
    expect(q('agent-roster-default-config-keep-list')!.textContent).toBe('c')
    await click(q('agent-roster-default-config-confirm-btn'))
    expect(reset).toHaveBeenCalled()
    expect(sp).toHaveBeenCalledWith('info', 'Removed 2 agents; kept 1')
    expect(q('agent-roster-default-config-confirm')).toBeNull()
    sp.mockRestore()
  })
  it('rejected reset toasts the error only and closes', async () => {
    reset.mockReset().mockRejectedValue(new Error('bad'))
    const sp = vi.spyOn(useToast.getState(), 'show')
    await mount([rt('a', { kind: 'retired', edited: false })])
    await click(q('agent-roster-default-config'))
    await click(q('agent-roster-default-config-confirm-btn'))
    expect(sp).toHaveBeenCalledWith('error', 'bad')
    expect(sp).toHaveBeenCalledTimes(1)
    expect(q('agent-roster-default-config-confirm')).toBeNull()
    sp.mockRestore()
  })
})
