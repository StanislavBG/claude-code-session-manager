// @vitest-environment jsdom
/**
 * SessionActionsBar — hot-key strip: "+ New Session", project Macros, "New Macro",
 * and the manage panel. Launching a Macro goes through the same
 * mint -> approve -> send path the New Session card uses.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SessionActionsBar } from '../SessionActionsBar'
import { __resetMacrosCacheForTests } from '../../../lib/useMacros'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessions } from '../../../state/sessions'
import { useChat } from '../../../state/chat'
import { useUiChromePrefs } from '../../../state/uiChromePrefs'
import { toast } from '../../../state/toast'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'
import type { AgentPersona, Macro } from '../../../../preload/api'

const CWD = '/home/bilko/Projects/alpha'
const OTHER = '/home/bilko/Projects/beta'

function persona(over: Partial<AgentPersona> = {}): AgentPersona {
  return {
    name: 'scout', description: 'Looks around.', tools: [], model: null, effort: null, color: null,
    tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [], ...over,
  }
}
function macro(over: Partial<Macro> = {}): Macro {
  return {
    id: 'm1', label: 'Sweep', agentName: 'scout', tag: 'bug', prompt: 'Sweep it.\nSecond line', projects: [CWD],
    surface: 'sessions', createdAt: '', updatedAt: '', ...over,
  }
}

let library: Macro[] = []
let changed: (() => void) | null = null
const listPersonas = vi.fn(async (): Promise<AgentPersona[]> => [persona({ tags: ['bug', 'feature'] }), persona({ name: 'other', tags: ['discussion'] })])
const save = vi.fn(async (i: any) => macro({ ...i, id: i.id ?? 'new1' }))
const setProject = vi.fn(async () => ({ ok: true as const, macro: macro() }))
const del = vi.fn(async () => undefined)
const removeFromProject = vi.fn(async () => ({ ok: true as const, deleted: false, macro: macro() }))
const readJson = vi.fn(async (): Promise<any> => ({ exists: true, data: {} }))
const writeJson = vi.fn(async (..._args: any[]) => undefined)
const createPromptSessionSpy = vi.fn(usePromptSessions.getState().createPromptSession)
const approveProposedSpy = vi.fn()
const sendSpy = vi.fn()

;(globalThis as any).window.api = {
  agents: { listPersonas, onChanged: vi.fn(() => () => {}) },
  macros: {
    list: vi.fn(async () => library),
    save, setProject, delete: del, removeFromProject,
    onChanged: vi.fn((h: () => void) => { changed = h; return () => { changed = null } }),
  },
  config: { readJson, writeJson },
  promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
}

let container: HTMLDivElement | null = null
let root: Root | null = null

async function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(el) })
  return container
}
const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
/** The editor and the inputs form open in a Modal, portaled to document.body. */
const qm = (id: string) => q(document.body, id)
const qa = (el: HTMLElement, id: string) => Array.from(el.querySelectorAll(`[data-testid="${id}"]`)) as HTMLElement[]

function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  __resetMacrosCacheForTests()
  library = []
  useUiChromePrefs.setState({ collapsedColumns: [], hydrated: false })
  readJson.mockClear(); writeJson.mockClear()
  usePromptSessions.setState({ sessions: {}, events: {} })
  usePromptSessions.setState({ createPromptSession: createPromptSessionSpy, approveProposed: approveProposedSpy })
  createPromptSessionSpy.mockClear(); approveProposedSpy.mockClear(); sendSpy.mockClear()
  save.mockClear(); setProject.mockClear(); del.mockClear(); removeFromProject.mockClear()
  useChat.setState({ send: sendSpy })
  useSessions.setState({ tabs: [{ id: 'tab-1', cwd: CWD } as any], activeTabId: 'tab-1' })
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

describe('SessionActionsBar', () => {
  it('pending list on first mount shows hotkey-loading; resolving renders buttons', async () => {
    library = [macro()]
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const listMock = (globalThis as any).window.api.macros.list as ReturnType<typeof vi.fn>
    listMock.mockImplementationOnce(async () => { await gate; return library })
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    expect(q(el, 'hotkey-loading')?.textContent).toBe('Loading hot keys…')
    expect(q(el, 'hotkey-macro')).toBeNull()
    expect(q(el, 'hotkeys-toggle')!.textContent).toBe('Hot keys 0')
    await act(async () => { release(); await gate })
    expect(qa(el, 'hotkey-macro').length).toBe(1)
    expect(q(el, 'hotkey-loading')).toBeNull()
  })

  it('fresh install: exactly "+ New Session", the empty Hot keys toggle and "New Macro", no manage button', async () => {
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    const labels = Array.from(el.querySelectorAll('button')).map((b) => b.getAttribute('aria-label') ?? b.textContent)
    expect(labels).toEqual(['+ New Session', 'Hot keys 0', 'New Macro'])
    expect(q(el, 'hotkey-manage')).toBeNull()
  })

  it('+ New Session calls onNew', async () => {
    const onNew = vi.fn()
    const el = await mount(<SessionActionsBar onNew={onNew} onSelect={vi.fn()} />)
    act(() => q(el, 'epic-queue-new')!.click())
    expect(onNew).toHaveBeenCalledTimes(1)
  })

  it('disables New Macro without an active project', async () => {
    useSessions.setState({ tabs: [], activeTabId: null } as any)
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    expect((q(el, 'hotkey-new-macro') as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows this project\'s and "*" macros, not other projects\'', async () => {
    library = [macro({ id: 'a', label: 'Mine' }), macro({ id: 'b', label: 'Theirs', projects: [OTHER] }), macro({ id: 'c', label: 'Everywhere', projects: ['*'] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    expect(qa(el, 'hotkey-macro').map((b) => b.textContent)).toEqual(['Everywhere', 'Mine'])
    expect(q(el, 'hotkey-manage')).not.toBeNull()
    expect(qa(el, 'hotkey-macro')[1].title).toBe('Mine — Start a new bug session as "scout": Sweep it.')
  })

  it('clicking a macro mints + approves + sends with its agent, tag and prompt', async () => {
    library = [macro()]
    const onSelect = vi.fn()
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={onSelect} />)
    await act(async () => { qa(el, 'hotkey-macro')[0].click() })

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    const [cwd, , tag, , agentType, openingPrompt] = createPromptSessionSpy.mock.calls[0]
    expect(cwd).toBe(CWD)
    expect(tag).toBe('bug')
    expect(agentType).toBe('scout')
    expect(openingPrompt).toContain('You are acting as the "scout" agent')
    expect(openingPrompt).toContain('Sweep it.')
    const created = Object.values(usePromptSessions.getState().sessions)[0]
    expect(approveProposedSpy).toHaveBeenCalledWith(created.id, 'SessionActionsBar scout')
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ tabId: created.id, cwd: CWD, prompt: expect.stringContaining('Sweep it.') }))
    expect(onSelect).toHaveBeenCalledWith(created.id)
  })

  it('New Macro -> fill -> Save calls macros.save with projects [cwd]; button appears after macros:changed', async () => {
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-new-macro')!.click())
    expect(qm('macro-editor')).not.toBeNull()
    act(() => {
      setValue(qm('macro-label') as HTMLInputElement, 'Scan')
      setValue(qm('macro-prompt') as HTMLTextAreaElement, 'Scan everything')
    })
    await act(async () => { qm('macro-save')!.click() })
    expect(save).toHaveBeenCalledWith({ label: 'Scan', agentName: 'scout', tag: 'bug', prompt: 'Scan everything', projects: [CWD], surface: 'sessions', autoStartTargets: [], scriptStart: false })
    expect(qm('macro-editor')).toBeNull()

    library = [macro({ id: 'new1', label: 'Scan' })]
    await act(async () => { changed?.() })
    expect(qa(el, 'hotkey-macro').map((b) => b.textContent)).toEqual(['Scan'])
  })

  it('a macro removed from the library leaves the strip when macros:changed fires', async () => {
    library = [macro({ id: 'gone', label: 'Gone' })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    expect(qa(el, 'hotkey-macro')).toHaveLength(1)
    library = []
    await act(async () => { changed?.() })
    expect(qa(el, 'hotkey-macro')).toHaveLength(0)
  })

  it('blocks Save with empty label or prompt', async () => {
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-new-macro')!.click())
    const btn = qm('macro-save') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    act(() => setValue(qm('macro-label') as HTMLInputElement, 'X'))
    expect(btn.disabled).toBe(true)
    act(() => setValue(qm('macro-prompt') as HTMLTextAreaElement, 'Y'))
    expect(btn.disabled).toBe(false)
  })

  it('manage toggle calls setProject', async () => {
    library = [macro({ projects: [OTHER] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    const toggle = q(el, 'hotkey-manage-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(false)
    await act(async () => { toggle.click() })
    expect(setProject).toHaveBeenCalledWith({ id: 'm1', cwd: CWD, enabled: true })
  })

  it('"*" macros are checked and disabled in the manage panel', async () => {
    library = [macro({ projects: ['*'] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    const toggle = q(el, 'hotkey-manage-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(true)
    expect(toggle.disabled).toBe(true)
    expect(q(el, 'hotkey-manage-panel')!.textContent).toContain('every project')
  })

  it('manage panel chips project-home rows only', async () => {
    library = [macro(), macro({ id: 'm2', surface: 'project-home' })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    const rows = Array.from(el.querySelectorAll('[data-testid="hotkey-manage-row"]'))
    const chip = (r: Element) => r.querySelector('[data-testid="hotkey-manage-surface"]')
    expect(chip(rows.find((r) => r.getAttribute('data-macro-id') === 'm1')!)).toBeNull()
    expect(chip(rows.find((r) => r.getAttribute('data-macro-id') === 'm2')!)?.textContent).toBe('Project Home')
  })

  it("never renders a 'project-video' macro: not in the strip, not in the manage panel", async () => {
    library = [
      macro(),
      macro({ id: 'vid-here', label: 'Shorts', surface: 'project-video', projects: [CWD], job: { estimateMinutes: 10 } }),
      macro({ id: 'vid-other', label: 'Reels', surface: 'project-video', projects: [OTHER], job: { estimateMinutes: 10 } }),
    ]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    expect(qa(el, 'hotkey-macro').map((b) => b.getAttribute('data-macro-id'))).toEqual(['m1'])
    act(() => q(el, 'hotkey-manage')!.click())
    expect(qa(el, 'hotkey-manage-row').map((r) => r.getAttribute('data-macro-id'))).toEqual(['m1'])
    expect(qa(el, 'hotkey-manage-toggle')).toHaveLength(1)
    expect(el.textContent).not.toContain('Shorts')
    expect(el.textContent).not.toContain('Reels')
  })

  it("hides the manage button when the library holds only 'project-video' macros", async () => {
    library = [macro({ id: 'vid', surface: 'project-video', projects: [CWD] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    expect(qa(el, 'hotkey-macro')).toHaveLength(0)
    expect(q(el, 'hotkey-manage')).toBeNull()
  })

  it('delete requires a confirm step', async () => {
    library = [macro()]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    act(() => q(el, 'hotkey-delete')!.click())
    expect(del).not.toHaveBeenCalled()
    act(() => q(el, 'hotkey-delete-no')!.click())
    expect(del).not.toHaveBeenCalled()
    act(() => q(el, 'hotkey-delete')!.click())
    await act(async () => { q(el, 'hotkey-delete-yes')!.click() })
    expect(del).not.toHaveBeenCalled()
    expect(removeFromProject).toHaveBeenCalledWith({ id: 'm1', cwd: CWD })
  })

  it("a '*' row's Delete confirms 'Delete from every project?' and deletes everywhere", async () => {
    library = [macro({ projects: ['*'] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    act(() => q(el, 'hotkey-delete')!.click())
    expect(q(el, 'hotkey-manage-row')!.textContent).toContain('Delete from every project?')
    expect(q(el, 'hotkey-manage-row')!.textContent).not.toContain('Remove from this project?')
    await act(async () => { q(el, 'hotkey-delete-yes')!.click() })
    expect(del).toHaveBeenCalledTimes(1)
    expect(del).toHaveBeenCalledWith({ id: 'm1' })
    expect(removeFromProject).not.toHaveBeenCalled()
  })

  it("a project-scoped row's Delete confirms 'Remove from this project?' and removes from this project", async () => {
    library = [macro()]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    act(() => q(el, 'hotkey-delete')!.click())
    expect(q(el, 'hotkey-manage-row')!.textContent).toContain('Remove from this project?')
    expect(q(el, 'hotkey-manage-row')!.textContent).not.toContain('Delete from every project?')
    await act(async () => { q(el, 'hotkey-delete-yes')!.click() })
    expect(removeFromProject).toHaveBeenCalledWith({ id: 'm1', cwd: CWD })
    expect(del).not.toHaveBeenCalled()
  })

  it("a rejected '*' delete toasts the error and keeps the panel open", async () => {
    library = [macro({ projects: ['*'] })]
    del.mockRejectedValueOnce(new Error('disk full'))
    const errSpy = vi.spyOn(toast, 'error')
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    act(() => q(el, 'hotkey-delete')!.click())
    await act(async () => { q(el, 'hotkey-delete-yes')!.click() })
    expect(errSpy).toHaveBeenCalledWith('disk full')
    expect(q(el, 'hotkey-manage-panel')).not.toBeNull()
    expect(q(el, 'hotkey-manage-row')).not.toBeNull()
    errSpy.mockRestore()
  })

  it('built-in rows show no Delete control', async () => {
    library = [macro({ id: 'b1', builtin: true, projects: ['*'], surface: 'project-home' }), macro({ id: 'm2' })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    const rows = Array.from(el.querySelectorAll('[data-testid="hotkey-manage-row"]'))
    const del_ = (id: string) => rows.find((r) => r.getAttribute('data-macro-id') === id)!.querySelector('[data-testid="hotkey-delete"]')
    expect(del_('b1')).toBeNull()
    expect(del_('m2')).not.toBeNull()
  })

  it('rows not shown in this project show no Delete control', async () => {
    library = [macro({ id: 'other', projects: [OTHER] }), macro({ id: 'here' })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    const rows = Array.from(el.querySelectorAll('[data-testid="hotkey-manage-row"]'))
    const del_ = (id: string) => rows.find((r) => r.getAttribute('data-macro-id') === id)!.querySelector('[data-testid="hotkey-delete"]')
    expect(del_('other')).toBeNull()
    expect(del_('here')).not.toBeNull()
  })

  it('edit prefills and preserves the id and projects', async () => {
    library = [macro({ id: 'keep', label: 'Old', projects: [CWD, OTHER] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    act(() => q(el, 'hotkey-edit')!.click())
    expect((qm('macro-label') as HTMLInputElement).value).toBe('Old')
    act(() => setValue(qm('macro-label') as HTMLInputElement, 'Renamed'))
    await act(async () => { qm('macro-save')!.click() })
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'keep', label: 'Renamed', projects: [CWD, OTHER] }))
  })

  it('launching a macro whose agent is gone toasts and mints nothing', async () => {
    library = [macro({ agentName: 'ghost' })]
    const errSpy = vi.spyOn(toast, 'error')
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    await act(async () => { qa(el, 'hotkey-macro')[0].click() })
    expect(errSpy).toHaveBeenCalledWith('Agent ghost not found \u2014 edit the macro')
    expect(createPromptSessionSpy).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  describe('macro inputs form', () => {
    const withInputs = () =>
      macro({
        prompt: 'Work on {{stream}}',
        inputs: [{ name: 'stream', label: 'Stream', default: 'education-veggies', required: true }],
      } as Partial<Macro>)
    const submit = (el: HTMLElement) =>
      act(async () => { qm('macro-inputs-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })

    it('a macro without inputs launches on click with no form', async () => {
      library = [macro()]
      const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
      await act(async () => { qa(el, 'hotkey-macro')[0].click() })
      expect(qm('macro-inputs-form')).toBeNull()
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    })

    it('an inputs macro opens a prefilled form; Enter launches with the defaults', async () => {
      library = [withInputs()]
      const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
      await act(async () => { qa(el, 'hotkey-macro')[0].click() })
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect((qm('macro-input-stream') as HTMLInputElement).value).toBe('education-veggies')
      await submit(el)
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][5]).toContain('Work on education-veggies')
      expect(qm('macro-inputs-form')).toBeNull()
    })

    it('passes an edited value through', async () => {
      library = [withInputs()]
      const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
      await act(async () => { qa(el, 'hotkey-macro')[0].click() })
      act(() => setValue(qm('macro-input-stream') as HTMLInputElement, 'sales-leads'))
      await submit(el)
      expect(createPromptSessionSpy.mock.calls[0][5]).toContain('Work on sales-leads')
    })

    it('clearing a required field shows the error and does not launch', async () => {
      library = [withInputs()]
      const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
      await act(async () => { qa(el, 'hotkey-macro')[0].click() })
      act(() => setValue(qm('macro-input-stream') as HTMLInputElement, ''))
      await submit(el)
      expect(qm('macro-inputs-form')!.textContent).toContain('"Stream" is required')
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
    })

    it('Cancel closes the form without launching', async () => {
      library = [withInputs()]
      const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
      await act(async () => { qa(el, 'hotkey-macro')[0].click() })
      act(() => qm('macro-inputs-cancel')!.click())
      expect(qm('macro-inputs-form')).toBeNull()
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
    })
  })

  it('a manage toggle made while the editor is open is not reverted by Save', async () => {
    library = [macro({ id: 'k', projects: [CWD] })]
    const el = await mount(<SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />)
    act(() => q(el, 'hotkey-manage')!.click())
    act(() => q(el, 'hotkey-edit')!.click())
    // Another surface adds OTHER while the editor holds its CWD-only snapshot.
    library = [macro({ id: 'k', projects: [CWD, OTHER] })]
    await act(async () => { changed?.() })
    await act(async () => { qm('macro-save')!.click() })
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: 'k', projects: [CWD, OTHER] }))
  })

  describe('compact column', () => {
    const bar = () => <SessionActionsBar onNew={vi.fn()} onSelect={vi.fn()} />

    it('orders + New Session (full width), the Hot keys line, then the chips', async () => {
      library = [macro(), macro({ id: 'm2', label: 'Other' })]
      const el = await mount(bar())
      const ids = Array.from(el.querySelectorAll('button')).map((b) => b.dataset.testid)
      expect(ids).toEqual(['epic-queue-new', 'hotkeys-toggle', 'hotkey-new-macro', 'hotkey-manage', 'hotkey-macro', 'hotkey-macro'])
      expect(q(el, 'epic-queue-new')!.className).toContain('w-full')
      expect(q(el, 'hotkeys-toggle')!.textContent).toBe('Hot keys 2')
      expect(q(el, 'hotkeys-toggle')!.getAttribute('aria-expanded')).toBe('true')
      expect(q(el, 'hotkey-new-macro')!.getAttribute('aria-label')).toBe('New Macro')
      expect(q(el, 'hotkey-manage')!.getAttribute('aria-label')).toBe('Manage hot keys')
    })

    it('chips are 24px tall, wrap, and truncate with the full label in the title', async () => {
      const label = 'A very long hot key label that cannot fit in a narrow column'
      library = [macro({ label })]
      const el = await mount(bar())
      const chip = q(el, 'hotkey-macro')!
      for (const c of ['h-6', 'max-w-full', 'truncate']) expect(chip.classList.contains(c)).toBe(true)
      expect(chip.parentElement!.classList.contains('flex-wrap')).toBe(true)
      expect(chip.title).toContain(label)
    })

    it('fold hides the chips, keeps + New Session, persists, and survives a remount', async () => {
      library = [macro()]
      let el = await mount(bar())
      await act(async () => { q(el, 'hotkeys-toggle')!.click() })
      expect(q(el, 'hotkeys-toggle')!.getAttribute('aria-expanded')).toBe('false')
      expect(q(el, 'hotkey-macro')).toBeNull()
      expect(q(el, 'epic-queue-new')).not.toBeNull()
      expect(q(el, 'hotkeys-toggle')!.textContent).toBe('Hot keys 1')
      expect(JSON.stringify(writeJson.mock.calls)).toContain('sidebar-hotkeys')

      act(() => root!.unmount())
      container!.remove()
      // A fresh app start: the state comes back from the prefs file, not memory.
      useUiChromePrefs.setState({ collapsedColumns: [], hydrated: false })
      readJson.mockResolvedValueOnce({ exists: true, data: { collapsedColumns: ['sidebar-hotkeys'] } })
      el = await mount(bar())
      expect(q(el, 'hotkey-macro')).toBeNull()
      expect(q(el, 'epic-queue-new')).not.toBeNull()

      await act(async () => { q(el, 'hotkeys-toggle')!.click() })
      expect(q(el, 'hotkey-macro')).not.toBeNull()
      expect(useUiChromePrefs.getState().collapsedColumns).not.toContain('sidebar-hotkeys')
    })

    const openEditor = (el: HTMLElement) => act(async () => { q(el, 'hotkey-new-macro')!.click() })
    const openInputs = (el: HTMLElement) => act(async () => { q(el, 'hotkey-macro')!.click() })
    it.each([
      ['macro-editor', 'macro-cancel', openEditor],
      ['macro-inputs-form', 'macro-inputs-cancel', openInputs],
    ] as const)('%s opens in a scrolling modal; Cancel and Escape close it', async (form, cancel, open) => {
      library = [macro({ inputs: [{ name: 'stream', label: 'Stream' }] } as Partial<Macro>)]
      const el = await mount(bar())
      await open(el)
      expect(q(el, form)).toBeNull()
      expect(qm('modal-dialog')!.contains(qm(form))).toBe(true)
      const scroller = qm(form)!.parentElement!
      expect(scroller.classList.contains('max-h-[80vh]')).toBe(true)
      expect(scroller.classList.contains('overflow-y-auto')).toBe(true)
      act(() => qm(cancel)!.click())
      expect(qm('modal-dialog')).toBeNull()

      await open(el)
      expect(qm(form)).not.toBeNull()
      act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      expect(qm('modal-dialog')).toBeNull()
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
    })

    it('the manage panel stays inline, opens while folded, and its rows wrap', async () => {
      library = [macro()]
      useUiChromePrefs.setState({ collapsedColumns: ['sidebar-hotkeys'], hydrated: true })
      const el = await mount(bar())
      act(() => q(el, 'hotkey-manage')!.click())
      expect(q(el, 'hotkey-manage-panel')).not.toBeNull()
      expect(q(el, 'hotkey-manage-row')!.classList.contains('flex-wrap')).toBe(true)
    })
  })
})
