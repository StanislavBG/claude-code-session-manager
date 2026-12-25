// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ToolsView } from '../ToolsView'
import { useToast } from '../../../../state/toast'

const item = (id: string, badges: string[] = []) => ({ id, label: id, badges })
const server = (id: string, status: string, risky = false) => ({ ...item(id), status, scope: 'user', tools: risky ? [item('publish', ['risky'])] : [] })
const ARMORY = {
  builtins: [item('Bash'), item('WebSearch')],
  bundledSkills: [],
  mcpServers: [server('gmail', 'not-checked'), server('host', 'checked', true), server('n8n', 'failing')],
  packs: [{ ...item('dev-pack'), skills: ['a', 'b'] }, { ...item('one-pack'), skills: ['a'] }],
  unpackedSkills: [], environments: [], errors: [] as string[],
}
const persona = (name: string, over: object = {}) => ({ name, tags: [], tools: ['Bash'], loadout: 'equipped', mcpServers: [], packs: [], ...over })
const PERSONAS = [persona('sm', { mcpServers: ['host', 'ghost'], packs: ['dev-pack'] }), persona('a1'), persona('a2'), persona('a3'), persona('claude')]
const MISSIONS = [{ id: 'dev-lead', title: null, description: '', tools: ['Bash'], mcpServers: [], packs: ['dev-pack'], loadout: 'equipped', source: 'mission', path: '', body: '' }]

let armory: ReturnType<typeof vi.fn>
let listPersonas: ReturnType<typeof vi.fn>
let listMissions: ReturnType<typeof vi.fn>
let container: HTMLDivElement
let root: Root
const onOpenAgent = vi.fn()
const onOpenClaude = vi.fn()
const onOpenMission = vi.fn()

async function render(filter = '') {
  await act(async () => {
    root.render(<ToolsView filter={filter} onOpenAgent={onOpenAgent} onOpenClaude={onOpenClaude} onOpenMission={onOpenMission} />)
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })
}
const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const text = (id: string) => q(id)?.textContent ?? ''
const rowIds = () => [...container.querySelectorAll('[data-testid^="tool-row-"]')].map((r) => r.getAttribute('data-testid')!.slice(9))
const users = (row: string) => [...q(`tool-row-${row}`)!.querySelectorAll('[data-user]')].map((b) => b.getAttribute('data-user'))
const click = async (row: string, sel: string) => { await act(async () => { q(`tool-row-${row}`)!.querySelector<HTMLElement>(sel)!.click() }) }
const errorToasts = () => useToast.getState().toasts.filter((t) => t.kind === 'error').map((t) => t.message)

beforeEach(() => {
  useToast.setState({ toasts: [], history: [] })
  for (const f of [onOpenAgent, onOpenClaude, onOpenMission]) f.mockReset()
  armory = vi.fn(async () => ARMORY)
  listPersonas = vi.fn(async () => PERSONAS)
  listMissions = vi.fn(async () => MISSIONS)
  ;(window as unknown as { api: unknown }).api = {
    agents: { armory, listPersonas, listMissions, onChanged: () => () => {} },
    app: { homeDir: async () => '/home/u' },
    config: { watch: vi.fn(), unwatch: vi.fn(), onChanged: () => () => {} },
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete (window as unknown as { api?: unknown }).api
})

describe('ToolsView', () => {
  it('lists three sections with statuses in words, skill counts and the risky label', async () => {
    await render()
    expect([...q('tools-view')!.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['MCP servers', 'Built-in tools', 'Packs'])
    const status = (row: string) => q(`tool-row-${row}`)!.querySelector('[data-testid="tool-status"]')!.textContent
    expect(status('server-gmail')).toBe('not checked')
    expect(status('server-host')).toBe('connected')
    expect(status('server-n8n')).toBe('not connecting')
    expect(status('server-ghost')).toBe('not set up here')
    expect(status('builtin-Bash')).toBe('')
    expect(status('pack-dev-pack')).toBe('2 skills')
    expect(status('pack-one-pack')).toBe('1 skill')
    expect(text('tool-row-server-host')).toContain('risky')
    expect(text('tool-row-server-gmail')).not.toContain('risky')
  })

  it("collapses more than five users behind '+N', which expands", async () => {
    await render()
    expect(users('server-host')).toEqual(['claude', 'sm'])
    expect(users('builtin-Bash')).toHaveLength(5)
    const more = q('tool-row-builtin-Bash')!.querySelector('[data-testid="tool-users-more"]')!
    expect(more.textContent).toBe('+2')
    await click('builtin-Bash', '[data-testid="tool-users-more"]')
    expect(users('builtin-Bash')).toHaveLength(7)
  })

  it('opens an agent, the claude page and a mission; a claude.md persona is an ordinary agent', async () => {
    await render()
    await click('pack-dev-pack', '[data-user="sm"]')
    expect(onOpenAgent).toHaveBeenCalledWith('sm')
    await click('pack-dev-pack', '[data-user="dev-lead"]')
    expect(onOpenMission).toHaveBeenCalledWith('dev-lead')
    await click('builtin-Bash', '[data-user="claude"]')
    expect(onOpenClaude).toHaveBeenCalledTimes(1)
    expect(onOpenAgent).toHaveBeenCalledTimes(1)
    await act(async () => { q('tool-row-builtin-Bash')!.querySelectorAll<HTMLElement>('[data-user="claude"]')[1].click() })
    expect(onOpenAgent).toHaveBeenLastCalledWith('claude')
    expect(onOpenClaude).toHaveBeenCalledTimes(1)
  })

  it('filters by tool name or user name and shows a matching user hidden behind +N', async () => {
    await render('WEBS')
    expect(rowIds()).toEqual(['builtin-WebSearch'])
    expect(text('tools-section-servers')).toContain('No tools match.')
    await render('dev-lead')
    expect(rowIds()).toEqual(['builtin-Agent', 'builtin-Bash', 'builtin-Skill', 'builtin-TodoWrite', 'builtin-ToolSearch', 'pack-dev-pack'])
    expect(users('builtin-Bash')).toContain('dev-lead')
  })

  it('names what could not be read in one line and lists the rest', async () => {
    armory.mockResolvedValue({ ...ARMORY, packs: [], errors: ['packs: bad json', 'toolFloor: gone'] })
    listPersonas.mockResolvedValue([])
    listMissions.mockResolvedValue([])
    await render()
    expect(text('tools-errors')).toBe('Could not read packs: bad json; toolFloor: gone')
    expect(q('tool-row-builtin-Bash')).not.toBeNull()
    expect(text('tools-section-packs')).toContain('None.')
  })

  it('has no control that changes access', async () => {
    await render()
    expect(q('tools-errors')).toBeNull()
    expect(q('tools-missing-users')).toBeNull()
    expect(q('tools-view')!.querySelector('input, select, textarea, [role="switch"]')).toBeNull()
  })

  it('says the tools could not be read when the armory fails', async () => {
    armory.mockRejectedValue(new Error('disk gone'))
    await render()
    expect(text('tools-view')).toBe('Could not read the tools.')
    expect(errorToasts()).toEqual([expect.stringMatching(/tools.*disk gone/)])
  })

  it('still lists the tools when agents or missions fail, naming the missing users', async () => {
    listPersonas.mockRejectedValue(new Error('no agents dir'))
    await render()
    expect(text('tools-missing-users')).toBe('Could not read the agents, so they are missing from the users below.')
    expect(users('builtin-Bash')).toEqual(['claude', 'dev-lead'])
    expect(errorToasts()).toEqual([expect.stringMatching(/agents.*no agents dir/)])
  })

  it('names the missions when only they fail', async () => {
    listMissions.mockRejectedValue(new Error('nope'))
    await render()
    expect(text('tools-missing-users')).toContain('the missions,')
    expect(users('server-host')).toEqual(['claude', 'sm'])
    expect(errorToasts()).toEqual([expect.stringMatching(/missions.*nope/)])
  })
})
