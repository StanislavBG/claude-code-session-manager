// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AgentLibrary } from '../AgentLibrary'
import { useSessions } from '../../../state/sessions'
import { toast } from '../../../state/toast'
import type { AgentPersona } from '../../../../preload/api'

const ctxMock = vi.hoisted(() => vi.fn())
const openMock = vi.hoisted(() => vi.fn())
vi.mock('../../../lib/agentContextLayers', () => ({ computeAgentContext: ctxMock }))
vi.mock('../../../lib/openClaudeConfig', () => ({ openClaudeConfig: openMock }))

vi.mock('../editor/DocumentEditorPane', () => ({
  DocumentEditorPane: (p: { value: string }) => createElement('div', { 'data-testid': 'document-editor-pane' }, p.value),
}))

const persona = (name: string, extra: Partial<AgentPersona> = {}): AgentPersona => ({
  name, description: `${name} does things.`, tools: ['Read', 'Bash'], model: 'opus', effort: 'high', color: 'blue',
  tags: [], projects: [], action: null, actionLabel: null, path: `/home/u/.claude/agents/${name}.md`, body: `You are ${name}.`,
  shadowedIn: [], ...extra,
})
const PERSONAS = [persona('architect', { loadout: 'equipped' } as Partial<AgentPersona>), persona('builder')]

// The prefs file lives behind window.api.config; keep it in memory so persistence survives a remount.
let prefsFile: Record<string, unknown> = {}
let writeJson: ReturnType<typeof vi.fn>

function installApi() {
  writeJson = vi.fn(async (_p: string, data: Record<string, unknown>) => { prefsFile = data })
  ;(window as unknown as { api: unknown }).api = {
    agents: {
      listPersonas: vi.fn().mockResolvedValue(PERSONAS),
      savePersona: vi.fn().mockResolvedValue({ ok: true, path: '' }),
      deletePersona: vi.fn(), onChanged: vi.fn(() => () => {}),
    },
    app: { homeDir: vi.fn().mockResolvedValue('/home/u') },
    config: {
      listDir: vi.fn().mockResolvedValue([]), readText: vi.fn().mockResolvedValue(''), exists: vi.fn().mockResolvedValue(false),
      readJson: vi.fn(async () => ({ exists: true, data: prefsFile })),
      writeJson,
      watch: vi.fn(), unwatch: vi.fn(), onChanged: vi.fn(() => () => {}),
    },
  }
}

let container: HTMLDivElement | null = null
let root: Root | null = null
const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }) }

async function mountSheet() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(createElement(AgentLibrary)) })
  await flush()
  await act(async () => { container!.querySelector<HTMLElement>('[data-testid="agent-card"]')?.click() })
  await flush()
  return container
}
const unmount = () => { act(() => root?.unmount()); container?.remove(); container = null; root = null }

beforeEach(() => { prefsFile = {}; installApi() })
afterEach(() => { unmount(); delete (window as unknown as { api?: unknown }).api })

const col = (el: HTMLElement) => el.querySelector('[data-testid="agent-list-column"]')!
const toggle = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('[data-testid="agent-list-toggle"]')!

describe('AgentSheet list column', () => {
  it('is a collapsed avatar rail by default, with names on aria-label and a » toggle', async () => {
    const el = await mountSheet()
    expect(col(el).getAttribute('data-expanded')).toBe('false')
    expect(el.querySelector('[data-testid="agent-rail"]')).toBeTruthy()
    expect(el.querySelector('[data-agent-row]')).toBeNull()
    const items = el.querySelectorAll<HTMLButtonElement>('[data-agent-rail]')
    expect(items).toHaveLength(2)
    expect(items[0].tagName).toBe('BUTTON')
    expect(items[0].getAttribute('aria-label')).toContain('architect')
    expect(items[0].getAttribute('data-loadout')).toBe('equipped')
    expect(items[0].querySelector('[data-testid="agent-rail-dot"]')).toBeTruthy()
    expect(toggle(el).tagName).toBe('BUTTON')
    expect(toggle(el).textContent).toBe('»')
  })

  it('» expands to the 316 px list and « collapses it again', async () => {
    const el = await mountSheet()
    await act(async () => { toggle(el).click() })
    expect(col(el).getAttribute('data-expanded')).toBe('true')
    expect(col(el).className).toContain('w-[316px]')
    expect(toggle(el).textContent).toBe('«')
    expect(el.querySelector('[data-agent-row="builder"]')).toBeTruthy()
    await act(async () => { toggle(el).click() })
    expect(col(el).getAttribute('data-expanded')).toBe('false')
    expect(col(el).className).toContain('w-16')
  })

  it('persists the choice across a remount (restart)', async () => {
    let el = await mountSheet()
    await act(async () => { toggle(el).click() })
    await flush()
    expect(writeJson).toHaveBeenCalled()
    expect(prefsFile.agentsListExpanded).toBe(true)
    unmount()
    el = await mountSheet()
    expect(col(el).getAttribute('data-expanded')).toBe('true')
    await act(async () => { toggle(el).click() })
    await flush()
    expect(prefsFile.agentsListExpanded).toBe(false)
    unmount()
    el = await mountSheet()
    expect(col(el).getAttribute('data-expanded')).toBe('false')
  })

  it('selecting a rail item opens that agent and rings it', async () => {
    const el = await mountSheet()
    const rail = (n: string) => el.querySelector<HTMLButtonElement>(`[data-agent-rail="${n}"]`)!
    await act(async () => { rail('architect').click() })
    expect(el.querySelector('[data-testid="agent-sheet"]')!.textContent).toContain('architect')
    expect(rail('architect').getAttribute('aria-current')).toBe('true')
    expect(rail('architect').className).toContain('ring-accent')
    await act(async () => { rail('builder').click() })
    expect(rail('builder').getAttribute('aria-current')).toBe('true')
    expect(rail('architect').getAttribute('aria-current')).toBeNull()
    expect(el.querySelector('[data-testid="agent-detail-name"]')).toBeTruthy()
    expect((el.querySelector('[data-testid="agent-detail-name"]') as HTMLInputElement).value).toBe('builder')
  })
})

describe('AgentSheet save bar', () => {
  it('is quiet when clean and summarises unsaved changes, then saves through savePersona', async () => {
    const el = await mountSheet()
    const bar = () => el.querySelector('[data-testid="agent-save-summary"]')!.textContent
    const save = () => el.querySelector<HTMLButtonElement>('[data-testid="agent-save"]')!
    expect(save().disabled).toBe(true)
    const desc = el.querySelector('[data-testid="agent-detail-description"]') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => { setter.call(desc, 'Changed.'); desc.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(bar()).toBe('1 unsaved change · description · applies to new sessions only')
    expect(el.querySelector('[data-testid="config-detail-pill"]')!.textContent).toBe('edited')
    await act(async () => { save().click() })
    await flush()
    expect((window as unknown as { api: { agents: { savePersona: ReturnType<typeof vi.fn> } } }).api.agents.savePersona).toHaveBeenCalledTimes(1)
  })
})

describe('AgentSheet shadowed notice', () => {
  it('renders no scope switch, pill or picker; with an empty shadowedIn there is no notice', async () => {
    const el = await mountSheet()
    expect(el.querySelector('[data-testid="agent-detail"]')).toBeTruthy()
    expect(el.querySelector('[data-testid="agent-scope-switch"]')).toBeNull()
    expect(el.querySelector('[data-testid="agent-project-pill"]')).toBeNull()
    expect(el.querySelector('[data-testid="agent-project-menu"]')).toBeNull()
    expect(el.querySelector('[data-testid="agent-shadowed-notice"]')).toBeNull()
  })

  it('names every shadowing project and says Claude Code may still use the file for in-session subagents', async () => {
    const shadowedIn = [{ project: 'Self', cwd: '/w/Self' }, { project: 'Kiln', cwd: '/w/Kiln' }]
    ;(window as unknown as { api: { agents: { listPersonas: ReturnType<typeof vi.fn> } } }).api.agents.listPersonas
      .mockResolvedValue(PERSONAS.map((p) => ({ ...p, shadowedIn })))
    {
      const el = await mountSheet()
      const n = el.querySelector('[data-testid="agent-shadowed-notice"]')!
      expect(n.textContent).toContain('Self')
      expect(n.textContent).toContain('Kiln')
      expect(n.textContent).toMatch(/\.claude\/agents\/(architect|builder)\.md/)
      expect(n.textContent).toContain('Claude Code may still use it for in-session subagents')
    }
  })
})

describe('AgentSheet context section', () => {
  const row = (key: string, name: string, open: unknown) => ({ key, name, detail: 'd', tokens: null, warning: null, open })
  const ctx = (agent: string, errors: string[] = []) => ({
    totalTokens: null, measuredAt: null, remainderTokens: null, errors,
    layers: [
      { key: 'system', label: 'Your system', note: 'n', rows: [
        row('sys-mcp', 'MCP servers', { face: 'home', tab: 'mcp' }), row('sys-agent', `${agent}.md`, { face: 'home', tab: 'agents' })] },
      { key: 'project', label: 'Project', note: 'n', rows: [row('proj-memory', 'Memory index', { face: 'project', tab: 'memory' })] },
    ],
  })
  const initial = useSessions.getState()
  const armory = vi.fn()
  const pluginsList = vi.fn()
  let toastError: ReturnType<typeof vi.spyOn>
  const setActiveCwd = (cwd: string | null) =>
    useSessions.setState({ tabs: cwd ? [{ id: 't', cwd }] : [], activeTabId: cwd ? 't' : null } as never)

  beforeEach(() => {
    ctxMock.mockReset(); openMock.mockReset(); armory.mockReset(); pluginsList.mockReset()
    ctxMock.mockImplementation(async (i: { agent: { name: string } }) => ctx(i.agent.name))
    armory.mockResolvedValue({ builtins: [], bundledSkills: [], mcpServers: [{ scope: 'user', status: 'failing', badges: [], tools: [] }] })
    pluginsList.mockResolvedValue([])
    const api = (window as unknown as { api: Record<string, Record<string, unknown>> }).api
    api.agents.armory = armory
    api.plugins = { list: pluginsList }
    toastError = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never)
    setActiveCwd('/p/a')
  })
  afterEach(() => { unmount(); toastError.mockRestore(); useSessions.setState(initial, true) })

  const section = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-testid="agent-context-section"]')
  const sectionToggle = (el: HTMLElement) => section(el)!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  const openSection = async (el: HTMLElement) => { await act(async () => { sectionToggle(el).click() }); await settle() }
  const pick = async (el: HTMLElement, n: string) => {
    await act(async () => { el.querySelector<HTMLButtonElement>(`[data-agent-rail="${n}"]`)!.click() })
    await settle()
  }

  it('is closed by default and reads nothing until opened', async () => {
    const el = await mountSheet()
    await settle()
    expect(section(el)!.textContent).toContain('What it starts with')
    expect(sectionToggle(el).getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('[data-testid="context-structure"]')).toBeNull()
    expect(ctxMock).not.toHaveBeenCalled()
    expect(pluginsList).not.toHaveBeenCalled()
  })

  it('opens for the active project with the agent file as a row without an Open button', async () => {
    const el = await mountSheet()
    await pick(el, 'architect')
    await openSection(el)
    expect(sectionToggle(el).getAttribute('aria-expanded')).toBe('true')
    expect(ctxMock.mock.calls.at(-1)![0]).toMatchObject({
      home: '/home/u', cwd: '/p/a', failingUserServers: 1,
      agent: { name: 'architect', path: '/home/u/.claude/agents/architect.md' },
    })
    expect(el.querySelector('[data-testid="context-row-system-sys-agent"]')!.textContent).toContain('architect.md')
    expect(el.querySelector('[data-testid="context-row-system-sys-agent"] button')).toBeNull()
    act(() => { el.querySelector<HTMLElement>('[aria-label="Open MCP servers"]')!.click() })
    expect(openMock).toHaveBeenCalledWith({ face: 'home', tab: 'mcp' })
    act(() => { el.querySelector<HTMLElement>('[aria-label="Open Memory index"]')!.click() })
    expect(openMock).toHaveBeenCalledWith({ face: 'project', cwd: '/p/a', tab: 'memory' })
  })

  it('asks for no project when no tab is active', async () => {
    setActiveCwd(null)
    const el = await mountSheet()
    await openSection(el)
    expect(ctxMock.mock.calls.at(-1)![0].cwd).toBeNull()
  })

  it('never shows the previous agent or project while a new read is pending, or when it lands late', async () => {
    const el = await mountSheet()
    await pick(el, 'architect')
    await openSection(el)
    expect(section(el)!.textContent).toContain('architect.md')
    const pending: Array<() => void> = []
    ctxMock.mockImplementation((i: { agent: { name: string } }) => new Promise((r) => { pending.push(() => r(ctx(i.agent.name))) }))
    await act(async () => { setActiveCwd('/p/b') })
    await settle()
    expect(el.querySelector('[data-testid="context-structure"]')).toBeNull()
    await pick(el, 'builder')
    expect(section(el)!.textContent).not.toContain('architect.md')
    await act(async () => { pending.forEach((f) => f()) })
    await settle()
    expect(section(el)!.textContent).not.toContain('architect.md')
    ctxMock.mockImplementation(async (i: { agent: { name: string } }) => ctx(i.agent.name))
    await openSection(el)
    expect(section(el)!.textContent).toContain('builder.md')
    expect(section(el)!.textContent).not.toContain('architect.md')
  })

  it('a new unsaved agent has no section', async () => {
    const el = await mountSheet()
    const dup = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Duplicate')!
    await act(async () => { dup.click() })
    await settle()
    expect(el.querySelector('[data-testid="config-detail-pill"]')!.textContent).toBe('unsaved draft')
    expect(section(el)).toBeNull()
  })

  it('an agent on another CLI shows a note and reads nothing', async () => {
    ;(window as unknown as { api: { agents: { listPersonas: ReturnType<typeof vi.fn> } } }).api.agents.listPersonas
      .mockResolvedValue([persona('architect', { agentCli: 'codex' } as Partial<AgentPersona>)])
    const el = await mountSheet()
    await openSection(el)
    expect(section(el)!.textContent).toContain('Shown for Claude Code agents only.')
    expect(ctxMock).not.toHaveBeenCalled()
    expect(pluginsList).not.toHaveBeenCalled()
  })

  it('computes once per opened agent and project, even when the plugin list lands late', async () => {
    let landPlugins!: (v: unknown[]) => void
    const late = new Promise<unknown[]>((r) => { landPlugins = r })
    pluginsList.mockImplementation(() => late)
    const el = await mountSheet()
    await pick(el, 'architect')
    await openSection(el)
    await act(async () => { landPlugins([{ enabled: true }]) })
    await settle()
    const targets = () => ctxMock.mock.calls.map((c) => [c[0].agent.name, c[0].cwd])
    expect(targets()).toEqual([['architect', '/p/a']])
    await act(async () => { setActiveCwd('/p/b') })
    await settle()
    expect(targets()).toEqual([['architect', '/p/a'], ['architect', '/p/b']])
    await pick(el, 'builder')
    await openSection(el)
    expect(targets()).toEqual([['architect', '/p/a'], ['architect', '/p/b'], ['builder', '/p/b']])
  })

  it('a failed read toasts once and keeps the rows', async () => {
    ctxMock.mockImplementation(async (i: { agent: { name: string } }) => ctx(i.agent.name, ['Could not read a.', 'Could not read b.']))
    const el = await mountSheet()
    await openSection(el)
    expect(toastError.mock.calls.map((c: unknown[]) => c[0])).toEqual(['Could not read a. Could not read b.'])
    expect(section(el)!.textContent).toContain('MCP servers')
  })
})
