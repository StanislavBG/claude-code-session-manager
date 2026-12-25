// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AgentLibrary } from '../../AgentLibrary'
import { changedFields } from '../AgentSheet'
import { toDraft } from '../AgentDetail'
import { useSessions } from '../../../../state/sessions'
import { __resetModelCatalogForTests } from '../../../../lib/useModelCatalog'
import type { AgentPersona } from '../../../../../preload/api'

vi.mock('../../../../lib/uiSettingsPrefs', () => ({
  readUiSettingsPrefs: async () => ({ agentsListExpanded: true }),
  writeUiSettingsPrefs: async () => {},
}))
vi.mock('../../editor/DocumentEditorPane', () => ({
  DocumentEditorPane: () => createElement('div', { 'data-testid': 'document-editor-pane' }),
}))

const persona = (loadout: string, tools: string[], extra: object = {}): AgentPersona => ({
  name: 'dev-lead', description: 'd', tools, model: 'sonnet', effort: null, color: null,
  tags: [], projects: [], action: null, actionLabel: null, path: '/x/dev-lead.md', body: 'b',
  shadowedIn: [], loadout, ...extra,
}) as unknown as AgentPersona

let container: HTMLDivElement | null = null
let root: Root | null = null
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }

async function mount(p: AgentPersona) {
  ;(window as unknown as { api: unknown }).api = {
    agents: {
      listPersonas: vi.fn().mockResolvedValue([p]),
      armory: vi.fn().mockResolvedValue({ builtins: ['Read', 'Grep', 'Edit'].map((id) => ({ id, label: id, badges: [] })), bundledSkills: [], mcpServers: [], packs: [], unpackedSkills: [], errors: [] }),
      savePersona: vi.fn(), deletePersona: vi.fn(), onChanged: vi.fn(() => () => {}),
    },
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    config: {
      listDir: vi.fn().mockResolvedValue([]), readText: vi.fn().mockResolvedValue(''), exists: vi.fn().mockResolvedValue(false),
      watch: vi.fn(), unwatch: vi.fn(), onChanged: vi.fn(() => () => {}),
    },
    models: undefined,
  }
  useSessions.setState({ tabs: [], activeTabId: null })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(createElement(AgentLibrary)); await flush() })
  await act(async () => { container!.querySelector<HTMLElement>('[data-testid="agent-card"]')?.click(); await flush() })
  return container
}
const badge = (el: HTMLElement) => el.querySelector('[data-testid="agent-loadout-badge"]')!.textContent

beforeEach(() => __resetModelCatalogForTests())
afterEach(() => {
  act(() => root?.unmount())
  container?.remove(); container = null; root = null
  delete (window as unknown as { api?: unknown }).api
  vi.restoreAllMocks()
})

describe('AgentSheet header summary', () => {
  it('saved Bare reads floor only', async () => {
    expect(badge(await mount(persona('bare', [])))).toBe('Bare · floor only')
  })
  it('saved Unbound (tools *) reads every tool', async () => {
    expect(badge(await mount(persona('unbound', ['*'])))).toBe('Unbound · every tool')
  })
  it('Grant all on a Bare agent reads every tool, not 0 tools', async () => {
    const el = await mount(persona('bare', []))
    await act(async () => { el.querySelector<HTMLElement>('[data-testid="agent-tools-all"]')?.click(); await flush() })
    expect(badge(el)).toBe('Unbound · every tool')
  })
  it('Undecided reads no decision', async () => {
    expect(badge(await mount(persona('undecided', [])))).toBe('Undecided · no decision — every tool')
  })
  it('Equipped counts tools, servers and packs', async () => {
    const el = await mount(persona('equipped', ['Read', 'Grep', 'mcp__blender__a', 'mcp__blender__b'], { packs: ['p1'] }))
    expect(badge(el)).toBe('Equipped · 2 tools · 1 server · 1 pack')
  })
})

describe('AgentSheet missions wording', () => {
  it('says missions, never tags, in the details section', async () => {
    const el = await mount(persona('bare', []))
    const details = el.querySelector('[data-testid="agent-details"]')!
    const text = details.textContent!
    expect(text).toContain('edit name · colour · missions')
    expect(text).toContain('no missions')
    expect(text).toContain('Missions this agent is offered in New Session. See them all under Missions.')
    expect([...details.querySelectorAll('*')].some((n) => n.children.length === 0 && n.textContent === 'missions')).toBe(true)
    expect(el.textContent).not.toMatch(/\btags\b/i)
  })
  it('names a changed mission list "missions" in the unsaved-changes labels', () => {
    const saved = persona('bare', [])
    expect(changedFields({ ...toDraft(saved), tags: ['bug'] }, saved, false)).toEqual(['missions'])
  })
})

describe('AgentSheet layout', () => {
  it('an Undecided agent gets the This agent card with five controls, GearPanel and the Root rules card — no duplicates', async () => {
    const el = await mount(persona('undecided', []))
    const card = el.querySelector('[data-testid="agent-runtime-card"]')!
    expect(card.textContent).toContain('This agent')
    for (const id of ['model-select', 'effort-select', 'agent-persona-cli-select', 'agent-tools-choice', 'agent-sandbox-select']) {
      expect(card.querySelector(`[data-testid="${id}"]`), id).toBeTruthy()
    }
    expect(el.querySelector('[data-testid="agent-tools-undecided"]')).toBeTruthy()
    expect(el.querySelector('[data-testid="agent-gear-slot"]')).toBeTruthy()
    expect(el.querySelector('[data-testid="agent-root-rules"]')).toBeTruthy()
    for (const id of ['agent-applies-to', 'agent-runs-today', 'agent-undecided-choice', 'agent-constraints-slot', 'constraints-environment']) {
      expect(el.querySelector(`[data-testid="${id}"]`), id).toBeNull()
    }
  })
  it('the sandbox select lists armory environments and a change marks the draft dirty', async () => {
    const el = await mount(persona('bare', []))
    const api = (window as unknown as { api: { agents: { armory: ReturnType<typeof vi.fn> } } }).api
    api.agents.armory.mockResolvedValue({ builtins: [], bundledSkills: [], mcpServers: [], packs: [], unpackedSkills: [], errors: [], environments: [{ name: 'headless-default', summary: 'default' }, { name: 'net-off', summary: 'no network' }] })
    expect(el.querySelector('[data-testid="config-detail-pill"]')).toBeNull()
    const s = el.querySelector('[data-testid="agent-sandbox-select"]') as HTMLSelectElement
    expect(s.value).toBe('headless-default')
    await act(async () => {
      const o = document.createElement('option'); o.value = 'net-off'; s.appendChild(o)
      s.value = 'net-off'; s.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    })
    expect(el.querySelector('[data-testid="config-detail-pill"]')!.textContent).toBe('edited')
  })
})
