// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AgentLibrary } from '../AgentLibrary'
import { TAG_LIBRARY } from '../../../lib/tagLibrary'
import type { AgentPersona } from '../../../../preload/api'

// The real pane mounts Tiptap/Monaco; the stub keeps the contract this page relies on:
// controlled body text, Document mode by default, and the status bar's Save/Revert.
// These tests drive the expanded 316 px list; the default (collapsed rail) has its own spec, AgentSheet.test.tsx.
vi.mock('../../../lib/uiSettingsPrefs', () => ({
  readUiSettingsPrefs: async () => ({ agentsListExpanded: true }),
  writeUiSettingsPrefs: async () => {},
}))

vi.mock('../editor/DocumentEditorPane', () => ({
  DocumentEditorPane: (p: { path: string; value: string; defaultMode?: string; dirty?: boolean; onChange: (v: string) => void; onSave?: () => void; onRevert?: () => void }) =>
    createElement('div', { 'data-testid': 'document-editor-pane', 'data-mode': p.defaultMode, 'data-path': p.path }, [
      createElement('textarea', { key: 'ta', 'data-testid': 'document-editor-body', value: p.value, onChange: (e: { target: { value: string } }) => p.onChange(e.target.value) }),
      createElement('button', { key: 'r', 'data-testid': 'editor-revert', disabled: !p.dirty, onClick: () => p.onRevert?.() }, 'Revert'),
      createElement('button', { key: 's', 'data-testid': 'editor-save', disabled: !p.dirty, onClick: () => p.onSave?.() }, 'Save'),
    ]),
}))

/** AgentLibrary's Agents | Missions | Tools views. */

const PERSONAS: AgentPersona[] = [
  {
    name: 'builder',
    description: 'Watch git history and drive the next publish.',
    tools: ['Read', 'Grep'],
    model: null,
    effort: null, color: null,
    tags: ['feature'], projects: [], action: null, actionLabel: null,
    path: '/home/bilko/.claude/agents/builder.md',
    body: 'You are the Builder agent.',
    shadowedIn: [],
  },
  {
    name: 'debugger',
    description: 'Diagnose a failing test.',
    tools: [],
    model: null,
    effort: null, color: null,
    tags: [], projects: [], action: null, actionLabel: null,
    path: '/home/bilko/.claude/agents/debugger.md',
    body: 'You are the Debugger agent.',
    shadowedIn: [],
  },
]

const MISSION = {
  id: 'dev-lead', title: null, description: 'Executes one PRD.', tools: ['Read'], mcpServers: [], packs: [],
  loadout: 'equipped', source: 'mission', path: '/app/dev-lead.md', body: 'Do one PRD.',
}
const ARMORY = {
  builtins: [{ id: 'Read', label: 'Read', badges: [] }], bundledSkills: [], mcpServers: [], packs: [],
  unpackedSkills: [], environments: [], errors: [],
}

function installWindowApiMock(personas: AgentPersona[] = PERSONAS) {
  const changedHandlers: Array<() => void> = []
  const api = {
    agents: {
      listPersonas: vi.fn().mockResolvedValue(personas),
      listMissions: vi.fn().mockResolvedValue([MISSION]),
      armory: vi.fn().mockResolvedValue(ARMORY),
      savePersona: vi.fn().mockResolvedValue({ ok: true, path: '' }),
      deletePersona: vi.fn().mockResolvedValue({ ok: true }),
      onChanged: vi.fn((handler: () => void) => {
        changedHandlers.push(handler)
        return () => {
          const i = changedHandlers.indexOf(handler)
          if (i >= 0) changedHandlers.splice(i, 1)
        }
      }),
    },
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: true, mtimeMs: 1 }),
      watch: vi.fn(),
      unwatch: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return { api, emitChanged: () => changedHandlers.forEach((h) => h()) }
}

let container: HTMLDivElement | null = null
let root: Root | null = null

async function mount() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(AgentLibrary))
    await Promise.resolve()
    await Promise.resolve()
  })
  // The roster is the landing; open the first persona's sheet like the old auto-selection did.
  await act(async () => {
    container!.querySelector<HTMLElement>('[data-testid="agent-card"]')?.click()
    await Promise.resolve()
  })
  return container
}

beforeEach(() => {
  installWindowApiMock()
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  delete (window as unknown as { api?: unknown }).api
})

function clickText(el: HTMLElement, text: string) {
  const b = Array.from(el.querySelectorAll('button')).find((x) => x.textContent?.trim() === text)!
  return act(async () => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
    await Promise.resolve()
  })
}

const switchLabels = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('[data-testid="agent-view-switch"] button')).map((b) => b.textContent)
const click = (el: HTMLElement, testId: string) => act(async () => {
  el.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!.click()
  await Promise.resolve()
})
async function type(el: HTMLElement, text: string) {
  const input = el.querySelector<HTMLInputElement>('[aria-label="Filter missions"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('AgentLibrary views', () => {
  it('defaults to Agents with the real persona path in the detail eyebrow', async () => {
    const el = await mount()
    expect(el.querySelector('[data-agent-row="builder"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('~/.claude/agents/builder.md')
  })

  it('has the same switch in the folder card, the roster and the Missions header', async () => {
    const el = await mount()
    expect(switchLabels(el)).toEqual(['Agents', 'Missions', 'Tools'])
    await click(el, 'agent-back-to-roster')
    expect(el.querySelector('[data-testid="agent-roster"]')).not.toBeNull()
    expect(switchLabels(el)).toEqual(['Agents', 'Missions', 'Tools'])
    await clickText(el, 'Missions')
    expect(switchLabels(el)).toEqual(['Agents', 'Missions', 'Tools'])
  })

  it('Missions fills the page, without the list column, + New or Default configuration; Agents comes back', async () => {
    installWindowApiMock([{ ...PERSONAS[1], retire: { kind: 'retired', replacedBy: 'sm', edited: false } } as AgentPersona])
    const el = await mount()
    await click(el, 'agent-back-to-roster')
    expect(el.textContent).toContain('+ New')
    expect(el.textContent).toContain('Default configuration')
    await clickText(el, 'Missions')
    expect(el.querySelector('[data-testid="missions-view"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="config-file-card"]')).toBeNull()
    expect(el.querySelector('[data-agent-row]')).toBeNull()
    expect(el.textContent).not.toContain('+ New')
    expect(el.textContent).not.toContain('Default configuration')
    await clickText(el, 'Agents')
    expect(el.querySelector('[data-testid="missions-view"]')).toBeNull()
    expect(el.querySelector('[data-testid="agent-roster"]')).not.toBeNull()
  })

  it('the Missions filter narrows the missions and leaves the agents list alone', async () => {
    const el = await mount()
    await clickText(el, 'Missions')
    await type(el, 'no-such-mission')
    expect(el.querySelector('[data-testid="mission-card-start-feature"]')).toBeNull()
    await type(el, '')
    expect(el.querySelector('[data-testid="mission-card-start-feature"]')).not.toBeNull()
    await type(el, 'no-such-mission')
    await clickText(el, 'Agents')
    expect(el.querySelectorAll('[data-agent-row]')).toHaveLength(2)
  })

  it("clicking an agent in a mission's detail opens that agent in the Agents view", async () => {
    const el = await mount()
    // Leave another agent open, so landing on builder is the click's doing.
    await act(async () => { el.querySelector<HTMLElement>('[data-agent-row="debugger"] [role="option"]')!.click() })
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('debugger.md')
    await clickText(el, 'Missions')
    await click(el, 'mission-card-start-feature')
    await act(async () => { document.querySelector<HTMLElement>('[data-testid="mission-agent-builder"]')!.click() })
    expect(document.querySelector('[data-testid="mission-detail"]')).toBeNull()
    expect(el.querySelector('[data-testid="missions-view"]')).toBeNull()
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('builder.md')
  })

  const openUser = (el: HTMLElement, name: string) => act(async () => {
    el.querySelector<HTMLElement>(`[data-testid="tool-row-builtin-Read"] [data-user="${name}"]`)!.click()
    for (let i = 0; i < 5; i++) await Promise.resolve()
  })

  it('Tools is the third view; an agent there opens in the Agents view', async () => {
    const el = await mount()
    await clickText(el, 'Tools')
    expect(el.querySelector('[data-testid="tools-view"]')).not.toBeNull()
    expect(switchLabels(el)).toEqual(['Agents', 'Missions', 'Tools'])
    expect(el.querySelector('[aria-label="Filter tools"]')).not.toBeNull()
    await openUser(el, 'debugger')
    expect(el.querySelector('[data-testid="tools-view"]')).toBeNull()
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('debugger.md')
  })

  it('claude in Tools opens the built-in claude page', async () => {
    const el = await mount()
    await clickText(el, 'Tools')
    await openUser(el, 'claude')
    expect(el.querySelector('[data-testid="claude-agent-page"]')).not.toBeNull()
  })

  it('a mission in Tools opens its detail in the Missions view, once', async () => {
    const el = await mount()
    await clickText(el, 'Tools')
    await openUser(el, 'dev-lead')
    expect(el.querySelector('[data-testid="missions-view"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="mission-instructions"]')!.textContent).toBe('Do one PRD.')
    await act(async () => { document.querySelector<HTMLElement>('[data-testid="mission-detail-close"]')!.click() })
    expect(document.querySelector('[data-testid="mission-detail"]')).toBeNull()
    await clickText(el, 'Tools')
    await clickText(el, 'Missions')
    expect(document.querySelector('[data-testid="mission-detail"]')).toBeNull()
  })

  const eyebrow = `Missions · ${TAG_LIBRARY.length} you start`

  it('the Missions header counts the shipped missions, unfiltered, from one read', async () => {
    const { api } = installWindowApiMock()
    api.agents.listMissions.mockResolvedValue([MISSION, { ...MISSION, id: 'judge' }, { ...MISSION, id: 'own-job', source: 'project-mission' }])
    const el = await mount()
    await clickText(el, 'Missions')
    expect(el.textContent).toContain(`${eyebrow} · 2 run as jobs`)
    await type(el, 'no-such-mission')
    expect(el.textContent).toContain(`${eyebrow} · 2 run as jobs`)
    expect(api.agents.listMissions).toHaveBeenCalledTimes(1)
  })

  it('the Missions header leaves the job count out while the missions load and when the read fails', async () => {
    const { api } = installWindowApiMock()
    let fail: (e: Error) => void = () => {}
    api.agents.listMissions.mockReturnValue(new Promise((_, reject) => { fail = reject }))
    const el = await mount()
    await clickText(el, 'Missions')
    expect(el.textContent).toContain(eyebrow)
    expect(el.textContent).not.toContain('run as jobs')
    await act(async () => { fail(new Error('disk gone')); for (let i = 0; i < 5; i++) await Promise.resolve() })
    expect(el.textContent).toContain('Could not load missions.')
    expect(el.textContent).toContain(eyebrow)
    expect(el.textContent).not.toContain('run as jobs')
  })

  it.each([['Missions', 'missions-view'], ['Tools', 'tools-view']])('sm:select-persona sent in the %s view opens that agent in the Agents view', async (label, testId) => {
    const el = await mount()
    // An unsaved new agent must not cover the one the link names.
    await clickText(el, '+ New')
    expect(el.querySelector('[data-agent-row-new]')).not.toBeNull()
    await clickText(el, label)
    expect(el.querySelector(`[data-testid="${testId}"]`)).not.toBeNull()
    await act(async () => { window.dispatchEvent(new CustomEvent('sm:select-persona', { detail: 'debugger' })) })
    expect(el.querySelector(`[data-testid="${testId}"]`)).toBeNull()
    expect(el.querySelector('[data-agent-row-new]')).toBeNull()
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('debugger.md')
  })
})
