// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { AgentLibrary } from '../AgentLibrary'
import type { AgentPersona } from '../../../../preload/api'
import { useConfigSearchFocus } from '../../../state/configSearchFocus'
import { setPendingPersonaName } from '../../../lib/agentLibraryDeepLink'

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

/**
 * AgentLibrary is a component-local fetch (no store) list+detail page, per
 * Skills.tsx's canonical shape — mirrors Skills.navface.test.tsx's
 * window.api mocking approach but with no NavFace-driven scope switcher
 * (this page is Home-face-only).
 */

const PERSONAS: AgentPersona[] = [
  {
    name: 'builder',
    loadout: 'unbound',
    description: 'Watch git history and drive the next publish.',
    tools: ['Read', 'Grep', 'Glob', 'Bash'],
    model: null,
    effort: null, color: null,
    tags: [], projects: [], action: null, actionLabel: null,
    path: '/home/bilko/.claude/agents/builder.md',
    body: 'You are the Builder agent.',
    shadowedIn: [{ project: 'session-manager', cwd: '/home/bilko/Projects/session-manager' }],
  },
  {
    name: 'debugger',
    loadout: 'unbound',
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

// Pinned to a concrete model id outside AgentLibrary's fixed MODELS tuple —
// the Choice control must still render this as selected (never blank, never
// silently overwritten on first click).
const PINNED_MODEL_PERSONA: AgentPersona = {
  name: 'pinned-model-agent',
  loadout: 'unbound',
  description: 'Pinned to a concrete model id outside the standard list.',
  tools: [],
  model: 'claude-opus-5',
  effort: null, color: null,
  tags: [], projects: [], action: null, actionLabel: null,
  path: '/home/bilko/.claude/agents/pinned-model-agent.md',
  body: 'You are pinned to a concrete model.',
  shadowedIn: [],
}

function installWindowApiMock(personas: AgentPersona[] = PERSONAS) {
  const changedHandlers: Array<() => void> = []
  const api = {
    agents: {
      listPersonas: vi.fn().mockResolvedValue(personas),
      listMissions: vi.fn().mockResolvedValue([]),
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
      listDir: vi.fn().mockResolvedValue([]),
      readText: vi.fn().mockResolvedValue(''),
      exists: vi.fn().mockResolvedValue(false),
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

async function mountRoster() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(AgentLibrary))
    await Promise.resolve()
    await Promise.resolve()
  })
  return container
}

async function mount() {
  await mountRoster()
  // The roster is the landing; open the first persona's sheet like the old auto-selection did.
  await act(async () => {
    container!.querySelector<HTMLElement>('[data-testid="agent-card"]')?.click()
    await Promise.resolve()
  })
  return container!
}

beforeEach(() => {
  installWindowApiMock()
  useConfigSearchFocus.getState().clear()
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  delete (window as unknown as { api?: unknown }).api
})

describe('AgentLibrary', () => {
  it('mounts the retire notice for a retired persona', async () => {
    installWindowApiMock([{ ...PERSONAS[1], name: 'architect', retire: { kind: 'retired', replacedBy: 'sm', edited: false } } as AgentPersona])
    const el = await mount()
    expect(el.querySelector('[data-testid="persona-retire-notice"]')).toBeTruthy()
  })

  it('fetches personas on mount and lists them', async () => {
    const el = await mount()
    expect(el.textContent).toContain('builder')
    expect(el.textContent).toContain('debugger')
    const card = el.querySelector('[data-testid="config-file-card"]')!
    expect(card.textContent).toContain('AGENTS FOLDER')
    expect(card.textContent).toContain('~/.claude/agents/')
    expect(card.textContent).toContain('2')
    expect(card.textContent).toContain('The actor a session opens with')
  })

  it('selects the first persona by default and shows its detail, incl. the shadowed notice for a project carrying its own builder.md', async () => {
    const el = await mount()
    expect(el.textContent).toContain('Watch git history and drive the next publish.')
    expect(el.querySelector('[data-testid="agent-shadowed-notice"]')!.textContent).toContain('session-manager')
    expect(el.textContent).toContain('Read')
  })

  it('surfaces the model field as this persona\'s per-Epic default model (agent-model-nav-consolidation)', async () => {
    const el = await mount()
    const runtime = el.querySelector('[data-testid="agent-runtime-card"]')!
    for (const label of ['model', 'effort', 'runs on']) expect(runtime.textContent).toContain(label)
    expect(el.querySelector('[data-testid="agent-tools-row"]')).toBeTruthy()
    expect(el.querySelector('[data-testid="agent-overrides-row"]')).toBeNull()
    expect((el.querySelector('[data-testid="model-select"]') as HTMLSelectElement).title).toContain("This persona's default model for its Epics")
  })

  it('clicking another persona swaps the detail pane', async () => {
    const el = await mount()
    const debuggerRow = el.querySelector('[data-agent-row="debugger"] [data-testid="config-list-row"]')
    await act(async () => {
      debuggerRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    expect(el.textContent).toContain('Diagnose a failing test.')
    expect(el.querySelector('[data-testid="agent-overrides-row"]')).toBeNull()
  })

  it('has no Action section, and a save passes existing projects/action/actionLabel through untouched', async () => {
    const actionPersona: AgentPersona = { ...PERSONAS[0], projects: ['*'], action: 'Sweep it.', actionLabel: 'Sweep' }
    const { api } = installWindowApiMock([actionPersona, PERSONAS[1]])
    const el = await mount()
    expect(el.textContent).not.toContain('action — appears in')
    expect(el.textContent).not.toContain('every project')
    const tag = Array.from(el.querySelectorAll('button')).find((b) => /^#/.test(b.textContent ?? ''))!
    await act(async () => { tag.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    const save = el.querySelector('[data-testid="agent-save"]') as HTMLElement
    await act(async () => { save.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    expect(api.agents.savePersona).toHaveBeenCalledTimes(1)
    expect(api.agents.savePersona.mock.calls[0][0]).toMatchObject({ projects: ['*'], action: 'Sweep it.', actionLabel: 'Sweep' })
  })

  it('filters the list by name', async () => {
    const el = await mount()
    const input = el.querySelector('input[placeholder="Filter"]') as HTMLInputElement
    // React tracks the input's previous value internally; setting .value via
    // plain JS before dispatching 'input' doesn't register as a change
    // unless we go through the native setter React itself overrides.
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(input, 'debug')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const rowNames = Array.from(el.querySelectorAll('[data-agent-row]')).map((r) => r.getAttribute('data-agent-row') ?? '')
    expect(rowNames.some((t) => t.includes('debugger'))).toBe(true)
    expect(rowNames.some((t) => t.startsWith('builder'))).toBe(false)
  })

  it('re-fetches personas when agents:changed fires — another writer can change the same file', async () => {
    const { api, emitChanged } = installWindowApiMock()
    const el = await mount()
    expect(api.agents.listPersonas).toHaveBeenCalledTimes(1)

    api.agents.listPersonas.mockResolvedValueOnce([
      { ...PERSONAS[0], tags: ['feature'] },
      PERSONAS[1],
    ])
    await act(async () => {
      emitChanged()
      await Promise.resolve()
    })
    expect(api.agents.listPersonas).toHaveBeenCalledTimes(2)
    expect(el.textContent).toContain('builder')
  })

  it('deletes a persona directly from the list row via its inline delete action', async () => {
    const { api } = installWindowApiMock()
    const el = await mount()
    const debuggerRow = el.querySelector('[data-agent-row="debugger"]')!
    const deleteBtn = Array.from(debuggerRow.querySelectorAll('button')).find((b) => b.title === 'Delete debugger')!
    await act(async () => {
      deleteBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    const confirmBtn = Array.from(debuggerRow.querySelectorAll('button')).find((b) => b.textContent === 'confirm')!
    await act(async () => {
      confirmBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    expect(api.agents.deletePersona).toHaveBeenCalledWith({ name: 'debugger' })
  })

  it('renders an out-of-list model as a selected, marked option and keeps it selected across a re-render', async () => {
    installWindowApiMock([PINNED_MODEL_PERSONA, ...PERSONAS])
    const el = await mount()

    const row = el.querySelector('[data-agent-row="pinned-model-agent"] [data-testid="config-list-row"]')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    const modelSelect = () => el.querySelector('[data-testid="model-select"]') as HTMLSelectElement
    const current = () => Array.from(modelSelect().options).find((o) => o.textContent === 'claude-opus-5 (current)')

    expect(current()).toBeTruthy()
    expect(modelSelect().value).toBe('claude-opus-5')

    // Force a re-render (toggling a tool) and confirm the pinned model is still
    // selected — it must never be silently swapped to one of the fixed options.
    const toolButton = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Read')!
    await act(async () => {
      toolButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    expect(current()).toBeTruthy()
    expect(modelSelect().value).toBe('claude-opus-5')
  })

  it('editing the description of a persona with a title saves the same title', async () => {
    const titled: AgentPersona = { ...PERSONAS[0], title: 'Engineering — Software Engineer' }
    const { api } = installWindowApiMock([titled, PERSONAS[1]])
    const el = await mount()
    const field = el.querySelector('[data-testid="agent-detail-description"]') as HTMLTextAreaElement
    expect(field.value).toBe('Watch git history and drive the next publish.')
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(field, 'Edited description.')
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const save = el.querySelector('[data-testid="agent-save"]') as HTMLElement
    await act(async () => { save.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve() })
    expect(api.agents.savePersona).toHaveBeenCalledTimes(1)
    expect(api.agents.savePersona.mock.calls[0][0]).toMatchObject({ description: 'Edited description.', title: 'Engineering — Software Engineer' })
  })

  it('rows show the mono name, the model on the right and a one-line description', async () => {
    installWindowApiMock([{ ...PERSONAS[0], model: 'opus' }, PERSONAS[1]])
    const el = await mount()
    const row = el.querySelector('[data-agent-row="builder"]')!
    expect(row.querySelector('[data-testid="agent-row-model"]')!.textContent).toBe('opus')
    expect(el.querySelector('[data-agent-row="debugger"] [data-testid="agent-row-model"]')!.textContent).toBe('inherit')
    expect(row.textContent).toContain('Unbound — every tool')
    expect(row.textContent).not.toContain('Watch git history')
    expect(row.querySelector('[data-testid="agent-row-loadout"]')).toBeTruthy()
  })

  it('detail header reads AGENT · USER · <path>, with Duplicate and ⋯ (Delete agent… confirms then deletes)', async () => {
    const { api } = installWindowApiMock()
    const el = await mount()
    const header = el.querySelector('[data-testid="config-detail-header"]')!
    expect(header.textContent).toContain('AGENT · USER · ~/.claude/agents/builder.md')
    expect(header.textContent).toContain('builder')
    expect(Array.from(header.querySelectorAll('button')).some((b) => b.textContent === 'Duplicate')).toBe(true)
    expect(el.textContent).toContain('CLAUDE READS THIS TO PICK THE AGENT')
    await act(async () => { (el.querySelector('[data-testid="agent-detail-more"]') as HTMLElement).click(); await Promise.resolve() })
    await act(async () => { (el.querySelector('[data-testid="agent-detail-delete"]') as HTMLElement).click(); await Promise.resolve() })
    const confirm = el.querySelector('[data-testid="agent-detail-delete-confirm"]')!
    const del = Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent === 'Delete')!
    await act(async () => { del.click(); await Promise.resolve() })
    expect(api.agents.deletePersona).toHaveBeenCalledWith({ name: 'builder' })
  })

  it('tools render allowed filled and the rest dashed', async () => {
    installWindowApiMock([{ ...PERSONAS[0], loadout: 'equipped' }, ...PERSONAS.slice(1)])
    const el = await mount()
    await act(async () => { (el.querySelector('[data-agent-row="builder"] [data-testid="config-list-row"]') as HTMLElement).click(); await Promise.resolve() })
    const tool = (t: string) => el.querySelector(`[data-testid="agent-tools-row"] [data-tool="${t}"]`) as HTMLElement
    expect(tool('Read').getAttribute('aria-pressed')).toBe('true')
    expect(tool('Read').className).not.toContain('border-dashed')
    expect(tool('Write').getAttribute('aria-pressed')).toBe('false')
    expect(tool('Write').className).toContain('border-dashed')
  })

  it('an agent with no tools field shows every tool filled with an "All tools" note; restricting one writes the rest', async () => {
    const { api } = installWindowApiMock()
    const el = await mount()
    await act(async () => { (el.querySelector('[data-agent-row="debugger"] [data-testid="config-list-row"]') as HTMLElement).click(); await Promise.resolve() })
    const row = el.querySelector('[data-testid="agent-tools-row"]')!
    for (const b of Array.from(row.querySelectorAll('[data-tool]'))) {
      expect(b.getAttribute('aria-pressed')).toBe('true')
      expect(b.className).not.toContain('border-dashed')
    }
    expect(el.querySelector('[data-testid="agent-tools-note"]')!.textContent).toContain('All tools')
    await act(async () => { (row.querySelector('[data-tool="Bash"]') as HTMLElement).click(); await Promise.resolve() })
    expect((row.querySelector('[data-tool="Bash"]') as HTMLElement).className).toContain('border-dashed')
    await act(async () => { (el.querySelector('[data-testid="agent-save"]') as HTMLElement).click(); await Promise.resolve() })
    const sent = api.agents.savePersona.mock.calls[0][0].tools as string[]
    expect(sent).not.toContain('Bash')
    expect(sent).toContain('Read')
  })

  it('the This agent card holds MODEL, EFFORT, RUNS ON, Tools and SANDBOX, help as a title', async () => {
    const el = await mount()
    const card = el.querySelector('[data-testid="agent-runtime-card"]')!
    expect(card.textContent).toContain('This agent')
    expect(card.textContent).toContain("saved in this agent's file")
    const row = el.querySelector('[data-testid="agent-runtime-row"]')!
    const selects = Array.from(row.querySelectorAll('select'))
    expect(selects.map((s) => s.getAttribute('data-testid'))).toEqual(['model-select', 'effort-select', 'agent-persona-cli-select', 'agent-sandbox-select'])
    for (const s of selects) expect(s.title.length).toBeGreaterThan(0)
    expect(row.querySelector('[data-testid="agent-tools-choice"]')).toBeTruthy()
    expect(row.textContent).not.toContain("This persona's default model for its Epics")
  })

  it('changing the sandbox marks the draft dirty', async () => {
    const el = await mount()
    const s = el.querySelector('[data-testid="agent-sandbox-select"]') as HTMLSelectElement
    expect(s.value).toBe('headless-default')
    await act(async () => {
      const opt = document.createElement('option'); opt.value = 'strict-net'; s.appendChild(opt)
      s.value = 'strict-net'
      s.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    expect(el.querySelector('[data-testid="config-detail-pill"]')!.textContent).toBe('edited')
  })

  it('MODEL, EFFORT and RUNS ON are styled like the Settings row selects, each with its own chevron', async () => {
    const el = await mount()
    const row = el.querySelector('[data-testid="agent-runtime-row"]')!
    for (const id of ['model-select', 'effort-select', 'agent-persona-cli-select']) {
      const s = row.querySelector(`[data-testid="${id}"]`) as HTMLSelectElement
      const cls = s.className.split(/\s+/)
      for (const c of ['appearance-none', 'bg-bg-hi', 'border-line', 'rounded']) expect(cls).toContain(c)
      const chevron = row.querySelector(`[data-testid="${id}-chevron"]`)!
      expect(chevron.getAttribute('class')).toContain('text-fg-faint')
      expect(chevron.parentElement).toBe(s.parentElement)
    }
  })

  it('the sheet fills the pane at least, grows with its content (scrolled by the workbench), with a right column and the save bar', async () => {
    const el = await mount()
    const detail = el.querySelector('[data-testid="agent-sheet"]')!
    expect(detail.parentElement!.getAttribute('data-testid')).toBe('config-workbench-detail')
    const detailCls = detail.className.split(/\s+/)
    for (const c of ['flex', 'flex-col', 'min-h-full', 'shrink-0']) expect(detailCls).toContain(c)
    expect(detailCls).not.toContain('min-h-0')
    expect(el.querySelector('[data-testid="agent-detail-body"]')!.className).not.toContain('min-h-0')
    for (const id of ['agent-gear-slot', 'agent-root-rules', 'agent-save-bar']) expect(el.querySelector(`[data-testid="${id}"]`)).toBeTruthy()
    for (const id of ['agent-applies-to', 'agent-runs-today', 'agent-undecided-choice', 'agent-constraints-slot', 'constraints-environment']) expect(el.querySelector(`[data-testid="${id}"]`)).toBeNull()
    // The persona body editor opens full screen from the preview, not inline.
    expect(el.querySelector('[data-testid="agent-detail-editor"]')).toBeNull()
    await act(async () => { (el.querySelector('[data-testid="agent-open-editor"]') as HTMLElement).click(); await Promise.resolve() })
    expect(el.querySelector('[data-testid="agent-detail-editor"]')!.className).toContain('fixed inset-0')
  })

  it('the ⋯ menu carries re-check and the model catalog info', async () => {
    const el = await mount()
    await act(async () => { (el.querySelector('[data-testid="agent-detail-more"]') as HTMLElement).click(); await Promise.resolve() })
    expect(el.querySelector('[data-testid="agent-detail-recheck"]')).toBeTruthy()
    expect(el.querySelector('[data-testid="agent-detail-catalog-info"]')!.textContent).toMatch(/catalog|claude/i)
  })

  it('colour and tags sit in a Details disclosure of the sheet', async () => {
    const el = await mount()
    const details = el.querySelector('[data-testid="agent-details"]')!
    expect(details.tagName).toBe('DETAILS')
    expect(details.querySelector('[data-testid="agent-detail-name"]')).toBeTruthy()
    expect(Array.from(details.querySelectorAll('button')).some((b) => /^#/.test(b.textContent ?? ''))).toBe(true)
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('builder')
  })

  it('the Agents | Missions switch lives in the AGENTS FOLDER card, swaps in Missions and swaps back', async () => {
    const el = await mount()
    const card = () => el.querySelector('[data-testid="config-file-card"]')!
    const pill = card().querySelector('[data-testid="agent-view-switch"]')!
    expect(pill.getAttribute('role')).toBe('group')
    expect(pill.className).toContain('rounded')
    expect(pill.className).toContain('bg-bg-hi')
    const btn = (label: string) => Array.from(el.querySelectorAll('[data-testid="agent-view-switch"] button')).find((b) => b.textContent === label) as HTMLButtonElement
    expect(btn('Agents').getAttribute('aria-pressed')).toBe('true')
    expect(btn('Agents').className).toContain('shadow-sm')
    expect(btn('Missions').getAttribute('aria-pressed')).toBe('false')
    await act(async () => { btn('Missions').click(); await Promise.resolve() })
    expect(btn('Missions').getAttribute('aria-pressed')).toBe('true')
    expect(btn('Missions').className).toContain('shadow-sm')
    expect(btn('Agents').getAttribute('aria-pressed')).toBe('false')
    expect(el.querySelector('[data-agent-row]')).toBeNull()
    expect(el.querySelector('[data-testid="missions-view"]')).toBeTruthy()
    await act(async () => { btn('Agents').click(); await Promise.resolve() })
    expect(el.querySelector('[data-testid="missions-view"]')).toBeNull()
    expect(card()).toBeTruthy()
    expect(el.querySelector('[data-testid="config-detail-header"]')!.textContent).toContain('builder')
  })

  it('a shadowed persona: no scope switch, no pill, the shadowed notice names the project', async () => {
    installWindowApiMock([{ ...PERSONAS[1], shadowedIn: [{ project: 'Self', cwd: '/home/bilko/Self' }] }])
    const el = await mount()
    expect(el.querySelector('[data-testid="agent-scope-switch"]')).toBeNull()
    expect(el.querySelector('[data-testid="agent-project-pill"]')).toBeNull()
    expect(el.querySelector('[data-testid="agent-shadowed-notice"]')!.textContent).toContain('Self')
  })

  it('the body is edited in DocumentEditorPane (Document mode) and saved as the body, Revert discards it', async () => {
    const { api } = installWindowApiMock()
    const el = await mount()
    expect(el.querySelector('[data-testid="document-editor-pane"]')).toBeNull()
    await act(async () => { (el.querySelector('[data-testid="agent-open-editor"]') as HTMLElement).click(); await Promise.resolve() })
    const pane = el.querySelector('[data-testid="document-editor-pane"]')!
    expect(pane.getAttribute('data-mode')).toBe('document')
    const body = el.querySelector('[data-testid="document-editor-body"]') as HTMLTextAreaElement
    expect(body.value).toBe('You are the Builder agent.')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => { setter.call(body, 'Edited body.'); body.dispatchEvent(new Event('input', { bubbles: true })); await Promise.resolve() })
    await act(async () => { (el.querySelector('[data-testid="agent-revert"]') as HTMLElement).click(); await Promise.resolve() })
    expect((el.querySelector('[data-testid="document-editor-body"]') as HTMLTextAreaElement).value).toBe('You are the Builder agent.')
    const body2 = el.querySelector('[data-testid="document-editor-body"]') as HTMLTextAreaElement
    await act(async () => { setter.call(body2, 'Edited body.'); body2.dispatchEvent(new Event('input', { bubbles: true })); await Promise.resolve() })
    await act(async () => { (el.querySelector('[data-testid="agent-save"]') as HTMLElement).click(); await Promise.resolve() })
    expect(api.agents.savePersona).toHaveBeenCalledTimes(1)
    expect(api.agents.savePersona.mock.calls[0][0]).toMatchObject({ name: 'builder', body: 'Edited body.', description: 'Watch git history and drive the next publish.' })
  })
})

describe('AgentLibrary config-search focus', () => {
  const selectedRow = (el: HTMLElement) =>
    Array.from(el.querySelectorAll('[data-agent-row]')).find(
      (r) => r.querySelector('[data-testid="config-list-row"]')?.getAttribute('aria-selected') === 'true',
    )?.getAttribute('data-agent-row')
  const typeFilter = async (el: HTMLElement, v: string) => {
    const input = el.querySelector('input[placeholder="Filter"]') as HTMLInputElement
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      nativeSetter.call(input, v)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
  }

  it('selects the persona a search result names, clearing a filter that hides it, then clears the request', async () => {
    const el = await mount()
    await typeFilter(el, 'build')
    expect(selectedRow(el)).toBe('builder')
    await act(async () => {
      useConfigSearchFocus.getState().set('agents', 'agents:debugger')
      await Promise.resolve()
    })
    expect(selectedRow(el)).toBe('debugger')
    expect((el.querySelector('input[placeholder="Filter"]') as HTMLInputElement).value).toBe('')
    expect(el.querySelector('[data-testid="agent-overrides-row"]')).toBeNull()
    expect(useConfigSearchFocus.getState()).toMatchObject({ tab: null, id: null })
  })

  it('keeps the current selection for an id that matches nothing, and still clears the request', async () => {
    const el = await mount()
    await act(async () => {
      (el.querySelector('[data-agent-row="debugger"] [data-testid="config-list-row"]') as HTMLElement).click()
      await Promise.resolve()
    })
    await act(async () => {
      useConfigSearchFocus.getState().set('agents', 'agents:no-such-agent')
      await Promise.resolve()
    })
    expect(selectedRow(el)).toBe('debugger')
    expect(useConfigSearchFocus.getState()).toMatchObject({ tab: null, id: null })
  })
})

describe('AgentLibrary claude page', () => {
  const CLAUDE_FILE: AgentPersona = { ...PERSONAS[1], name: 'claude', path: '/home/bilko/.claude/agents/claude.md', body: 'My own claude.' }
  const page = (el: HTMLElement) => el.querySelector('[data-testid="claude-agent-page"]')
  const roster = (el: HTMLElement) => el.querySelector('[data-testid="agent-roster"]')
  const sheetTitle = (el: HTMLElement) => el.querySelector('[data-testid="config-detail-header"]')?.textContent ?? ''
  const click = (node: Element | null | undefined) => act(async () => { (node as HTMLElement).click(); await Promise.resolve() })
  const select = (name: string) => act(async () => { window.dispatchEvent(new CustomEvent('sm:select-persona', { detail: name })); await Promise.resolve() })
  const openPage = async () => {
    const el = await mountRoster()
    await click(el.querySelector('[data-testid="claude-agent-card"]'))
    expect(page(el)).toBeTruthy()
    return el
  }

  it('opens from the card and goes back to the roster', async () => {
    const el = await openPage()
    expect(roster(el)).toBeNull()
    await click(Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '← All agents'))
    expect(page(el)).toBeNull()
    expect(roster(el)).toBeTruthy()
  })

  it('the select event opens it, also over an open agent sheet and from the Missions view', async () => {
    const el = await mount()
    expect(sheetTitle(el)).toContain('builder')
    await select('claude')
    expect(page(el)).toBeTruthy()
    await click(Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '← All agents'))
    await click(Array.from(el.querySelectorAll('[data-testid="agent-view-switch"] button')).find((b) => b.textContent === 'Missions'))
    expect(roster(el)).toBeNull()
    await select('claude')
    expect(page(el)).toBeTruthy()
  })

  it('a deep-link event for another agent closes it and shows that agent', async () => {
    const el = await openPage()
    await select('debugger')
    expect(page(el)).toBeNull()
    expect(sheetTitle(el)).toContain('debugger')
  })

  it('a config search pick closes it and shows that agent; a miss leaves it open', async () => {
    const el = await openPage()
    await act(async () => { useConfigSearchFocus.getState().set('agents', 'agents:no-such-agent'); await Promise.resolve() })
    expect(page(el)).toBeTruthy()
    await act(async () => { useConfigSearchFocus.getState().set('agents', 'agents:debugger'); await Promise.resolve() })
    expect(page(el)).toBeNull()
    expect(sheetTitle(el)).toContain('debugger')
  })

  it('+ New after visiting it shows the new-agent sheet, and claude drops that draft', async () => {
    const el = await openPage()
    await click(Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '← All agents'))
    const newBtn = () => Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '+ New')
    await click(newBtn())
    expect(page(el)).toBeNull()
    expect(el.querySelector('[data-agent-row-new]')).toBeTruthy()
    await select('claude')
    expect(page(el)).toBeTruthy()
    await select('debugger')
    expect(el.querySelector('[data-agent-row-new]')).toBeNull()
    expect(sheetTitle(el)).toContain('debugger')
  })

  it('a pending persona name taken at mount opens that agent, or the claude page for claude', async () => {
    setPendingPersonaName('debugger')
    let el = await mountRoster()
    expect(page(el)).toBeNull()
    expect(sheetTitle(el)).toContain('debugger')
    act(() => root!.unmount()); container!.remove()
    setPendingPersonaName('claude')
    el = await mountRoster()
    expect(page(el)).toBeTruthy()
  })

  it('a claude deep link waits for the personas: the page opens without a claude.md', async () => {
    const { api } = installWindowApiMock()
    let resolve!: (l: AgentPersona[]) => void
    api.agents.listPersonas.mockReturnValue(new Promise<AgentPersona[]>((r) => { resolve = r }))
    const el = await mountRoster()
    await select('claude')
    expect(page(el)).toBeNull()
    await act(async () => { resolve(PERSONAS); await Promise.resolve() })
    expect(page(el)).toBeTruthy()
  })

  it('a later choice made before the personas load replaces a waiting claude link', async () => {
    const { api } = installWindowApiMock()
    let resolve!: (l: AgentPersona[]) => void
    api.agents.listPersonas.mockReturnValue(new Promise<AgentPersona[]>((r) => { resolve = r }))
    const el = await mountRoster()
    await select('claude')
    await select('debugger')
    await act(async () => { resolve(PERSONAS); await Promise.resolve() })
    expect(page(el)).toBeNull()
    expect(sheetTitle(el)).toContain('debugger')
  })

  it('a real claude.md wins the deep link and opens its own sheet from its own card', async () => {
    installWindowApiMock([...PERSONAS, CLAUDE_FILE])
    const el = await mountRoster()
    expect(el.querySelector('[data-testid="claude-agent-card"]')).toBeTruthy()
    await click(el.querySelector('[data-testid="agent-card"][data-agent-row="claude"]'))
    expect(page(el)).toBeNull()
    expect(sheetTitle(el)).toContain('claude.md')
    await click(el.querySelector('[data-testid="agent-back-to-roster"]'))
    await click(el.querySelector('[data-testid="claude-agent-card"]'))
    expect(page(el)).toBeTruthy()
    await select('claude')
    expect(page(el)).toBeNull()
    expect(sheetTitle(el)).toContain('claude.md')
  })
})
