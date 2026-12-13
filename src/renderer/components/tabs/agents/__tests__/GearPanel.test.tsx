// @vitest-environment jsdom
import { createElement, useState } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { GearPanel } from '../GearPanel'
import { BLANK_DRAFT, type Draft } from '../AgentDetail'
import { useToast } from '../../../../state/toast'

const item = (id: string, badges: Array<'risky' | 'banned' | 'floor'> = []) => ({ id, label: id, badges })
const ARMORY = {
  builtins: [item('Read', ['floor']), item('Bash', ['risky']), item('Edit'), item('Task', ['banned'])],
  bundledSkills: [],
  mcpServers: [
    { ...item('blender'), status: 'checked', scope: 'user', tools: [item('mcp__blender__a'), item('mcp__blender__b')] },
    { ...item('pw'), status: 'failing', scope: 'user', tools: [] },
  ],
  packs: [{ ...item('dev'), skills: ['develop', 'builder'], source: 'plugin' }],
  unpackedSkills: [],
  errors: [],
}

let container: HTMLDivElement
let root: Root
let latest: Draft
const armory = vi.fn()

async function mount(initial: Partial<Draft>) {
  ;(window as unknown as { api: unknown }).api = { agents: { armory, onChanged: () => () => {} } }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const Host = () => {
    const [d, setD] = useState<Draft>({ ...BLANK_DRAFT, ...initial })
    latest = d
    return createElement(GearPanel, { obj: d, set: (p: Partial<Draft>) => setD((x) => ({ ...x, ...p })) })
  }
  await act(async () => { root.render(createElement(Host)); await Promise.resolve() })
}
const q = (sel: string) => container.querySelector(sel) as HTMLElement
afterEach(() => { act(() => root.unmount()); container.remove(); armory.mockReset() })

describe('GearPanel', () => {
  it('toggles a built-in chip into the draft', async () => {
    armory.mockResolvedValue(ARMORY)
    await mount({ tools: ['Edit'] })
    expect(q('[data-tool="Bash"]').className).toContain('border-dashed')
    expect(q('[data-tool="Bash"] [data-badge="risky"]')).toBeTruthy()
    expect(q('[data-tool="Bash"] [data-badge="risky"]').className).not.toContain('honey')
    await act(async () => { q('[data-tool="Bash"]').click() })
    expect(latest.tools).toContain('Bash')
    await act(async () => { q('[data-tool="Edit"]').click() })
    expect(latest.tools).not.toContain('Edit')
  })

  it('floor chips are shown and are not buttons', async () => {
    armory.mockResolvedValue(ARMORY)
    await mount({ tools: ['Edit'] })
    expect(q('[data-floor="Read"]')).toBeTruthy()
    expect(q('[data-floor="Read"]').tagName).toBe('SPAN')
    expect(q('[data-tool="Read"]')).toBeNull()
  })

  it('has no honey class, equipped chips are solid and the floor is badged', async () => {
    armory.mockResolvedValue({ ...ARMORY, builtins: [...ARMORY.builtins, item('Agent', ['floor'])] })
    await mount({ tools: ['Edit', 'Bash'] })
    expect(container.innerHTML).not.toContain('honey')
    expect(q('[data-tool="Edit"]').className).not.toContain('border-dashed')
    expect(q('[data-floor="Agent"]').textContent).toContain('floor')
    expect(q('[data-testid="agent-gear-hint"]').textContent).toContain('Drag items here from the Armory, or Open Armory')
  })

  it('dashed slots open the armory', async () => {
    armory.mockResolvedValue(ARMORY)
    await mount({ tools: ['Edit'] })
    expect(q('[data-testid="agent-mcp-slot"]').textContent).toBe('Drop an MCP server')
    expect(q('[data-testid="agent-pack-slot"]').textContent).toBe('Drop a pack')
    expect(q('[data-testid="agent-armory"]')).toBeNull()
    await act(async () => { q('[data-testid="agent-pack-slot"]').click() })
    expect(q('[data-testid="agent-armory"]')).toBeTruthy()
  })

  it('slots seed the armory tab; the hint resets it to All', async () => {
    armory.mockResolvedValue(ARMORY)
    await mount({ tools: ['Edit'] })
    const sel = () => q('[data-testid="armory-tab"][aria-selected="true"]').getAttribute('data-tab')
    await act(async () => { q('[data-testid="agent-mcp-slot"]').click() })
    expect(sel()).toBe('mcp')
    await act(async () => { q('[data-testid="armory-close"]').click() })
    await act(async () => { q('[data-testid="agent-pack-slot"]').click() })
    expect(sel()).toBe('pack')
    await act(async () => { q('[data-testid="armory-close"]').click() })
    await act(async () => { q('[data-testid="agent-gear-hint-open"]').click() })
    expect(sel()).toBe('all')
  })

  it('removing an MCP server keeps tools and mcpServers in step', async () => {
    armory.mockResolvedValue(ARMORY)
    await mount({ tools: ['Edit', 'mcp__blender__a', 'mcp__blender__b'], mcpServers: ['blender'] })
    expect(q('[data-testid="agent-mcp-item"]').textContent).toContain('2 of 2 tools')
    expect(q('[data-testid="agent-mcp-powers-open"]').textContent).toBe('Tools ›')
    await act(async () => { q('[data-testid="agent-mcp-remove"]').click() })
    expect(latest.mcpServers).toEqual([])
    expect(latest.tools).toEqual(['Edit'])
  })

  it('removes an equipped pack', async () => {
    armory.mockResolvedValue(ARMORY)
    await mount({ tools: ['Edit'], packs: ['dev'] })
    expect(q('[data-testid="agent-pack-item"]').textContent).toContain('/develop')
    await act(async () => { q('[data-testid="agent-pack-remove"]').click() })
    expect(latest.packs).toEqual([])
  })

  it('an armory failure toasts and still renders the persona gear', async () => {
    armory.mockRejectedValue(new Error('boom'))
    const before = useToast.getState().history.length
    await mount({ tools: ['Edit', 'mcp__blender__a'] })
    const h = useToast.getState().history
    expect(h.length).toBe(before + 1)
    expect(h[h.length - 1]?.message ?? h[0]?.message).toContain('boom')
    expect(q('[data-tool="Edit"]').getAttribute('aria-pressed')).toBe('true')
    expect(q('[data-server="blender"]')).toBeTruthy()
  })
  describe('reads the explicit loadout, never an empty tools list', () => {
    it('Bare: nothing lit, floor only, Bare note', async () => {
      armory.mockResolvedValue(ARMORY)
      await mount({ tools: [], loadout: 'bare' })
      expect(q('[data-tool="Edit"]').getAttribute('aria-pressed')).toBe('false')
      expect(q('[data-floor="Read"]')).toBeTruthy()
      expect(q('[data-testid="agent-tools-note"]').textContent).toContain('Bare — only the always-granted tools')
      expect(q('[data-testid="agent-tools-note"]').textContent).not.toContain('All tools')
    })
    it('Unbound: all lit, every tool granted', async () => {
      armory.mockResolvedValue(ARMORY)
      await mount({ tools: ['*'], loadout: 'unbound' })
      expect(q('[data-tool="Edit"]').getAttribute('aria-pressed')).toBe('true')
      expect(q('[data-testid="agent-tools-note"]').textContent).toContain('every tool')
      expect(q('[data-testid="agent-tools-note"]').textContent).not.toContain('Undecided')
    })
    it('Undecided: same display, labelled Undecided', async () => {
      armory.mockResolvedValue(ARMORY)
      await mount({ tools: [], loadout: 'undecided' })
      expect(q('[data-tool="Edit"]').getAttribute('aria-pressed')).toBe('true')
      expect(q('[data-testid="agent-tools-note"]').textContent).toContain('Undecided')
      expect(q('[data-testid="agent-tools-note"]').textContent).not.toContain('Unbound')
    })
    it('Equipped: only chosen tools lit', async () => {
      armory.mockResolvedValue(ARMORY)
      await mount({ tools: ['Edit'], loadout: 'equipped' })
      expect(q('[data-tool="Edit"]').getAttribute('aria-pressed')).toBe('true')
      expect(q('[data-tool="Bash"]').getAttribute('aria-pressed')).toBe('false')
    })
    it('Grant all tools sets loadout unbound; clicking a built-in then restricts to equipped', async () => {
      armory.mockResolvedValue(ARMORY)
      await mount({ tools: [], loadout: 'bare' })
      await act(async () => { q('[data-testid="agent-tools-all"]').click() })
      expect(latest.loadout).toBe('unbound')
      expect(q('[data-tool="Edit"]').getAttribute('aria-pressed')).toBe('true')
      await act(async () => { q('[data-tool="Bash"]').click() })
      expect(latest.loadout).toBe('equipped')
      expect(latest.tools).not.toContain('Bash')
      expect(latest.tools).toContain('Edit')
    })
  })
})
