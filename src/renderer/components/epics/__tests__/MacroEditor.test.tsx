// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MacroEditor } from '../MacroEditor'
import { useSessions } from '../../../state/sessions'
import type { AgentPersona, Macro } from '../../../../preload/api'

const CWD = '/p/alpha'
const agent = (name: string, tags: string[]): AgentPersona => ({
  name, description: null, tools: [], model: null, effort: null, color: null, tags: tags as any,
  projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [],
})
const agents = [agent('sm', ['feature', 'bug']), agent('builder', ['build'])]
const save = vi.fn()
;(globalThis as any).window.api = { macros: { save } }

let container: HTMLDivElement, root: Root
const onClose = vi.fn()
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement
function setValue(el: HTMLInputElement | HTMLTextAreaElement, v: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}
function mount(props: Partial<React.ComponentProps<typeof MacroEditor>> = {}) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(<MacroEditor cwd={CWD} agents={agents} onClose={onClose} {...props} />))
}
beforeEach(() => { save.mockReset(); save.mockResolvedValue({}); onClose.mockClear() })
afterEach(() => { act(() => root.unmount()); container.remove() })

describe('MacroEditor', () => {
  it('saves with the first agent, first tag and [cwd], then closes', async () => {
    mount()
    act(() => { setValue(q('macro-label') as HTMLInputElement, ' Go '); setValue(q('macro-prompt') as HTMLTextAreaElement, 'Do it') })
    await act(async () => { q('macro-save').click() })
    expect(save).toHaveBeenCalledWith({ label: 'Go', agentName: 'sm', tag: 'feature', prompt: 'Do it', projects: [CWD], surface: 'sessions', autoStartTargets: [], scriptStart: false })
    expect(onClose).toHaveBeenCalled()
  })

  describe('starting agent', () => {
    const picked = () => (q('new-epic-agent-select') as HTMLSelectElement).value
    const zed = [agent('aaa-mine', ['build']), agent('sm', ['feature', 'bug'])]
    const rerender = (list: AgentPersona[], macro?: Macro) =>
      act(() => root.render(<MacroEditor cwd={CWD} agents={list} macro={macro} onClose={onClose} />))

    it('a new macro starts on sm even when another agent sorts first', async () => {
      mount({ agents: zed })
      expect(picked()).toBe('sm')
      act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ agentName: 'sm', tag: 'feature' }))
    })

    it('starts on sm when the list arrives after the editor opens', () => {
      mount({ agents: [] })
      rerender(zed)
      expect(picked()).toBe('sm')
    })

    it('falls back to the first agent without sm, also when the list arrives late', () => {
      const noSm = [agent('aaa-mine', ['build']), agent('builder', ['build'])]
      mount({ agents: noSm })
      expect(picked()).toBe('aaa-mine')
      act(() => root.unmount()); container.remove()
      mount({ agents: [] })
      rerender(noSm)
      expect(picked()).toBe('aaa-mine')
    })

    it("editing keeps the macro's own agent, also when the list arrives late or the agent is hidden", () => {
      mount({ agents: zed, macro: mac({ agentName: 'aaa-mine', tag: 'build' }) })
      expect(picked()).toBe('aaa-mine')
      act(() => root.unmount()); container.remove()
      const own = mac({ agentName: 'forma-artist', tag: 'build' })
      mount({ agents: [], macro: own })
      rerender([...zed, agent('forma-artist', ['build'])], own)
      expect(picked()).toBe('forma-artist')
    })
  })

  it('"Show in every project" saves projects ["*"]', async () => {
    mount()
    act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b'); q('macro-everywhere').click() })
    await act(async () => { q('macro-save').click() })
    expect(save.mock.calls[0][0].projects).toEqual(['*'])
  })

  it('shows the error inline and stays open when save throws', async () => {
    save.mockRejectedValue(new Error('label taken'))
    mount()
    act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
    await act(async () => { q('macro-save').click() })
    expect(q('macro-error').textContent).toBe('label taken')
    expect(onClose).not.toHaveBeenCalled()
  })

  const pressed = () => Array.from(container.querySelectorAll('[data-testid="macro-tag"]')).filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-tag'))
  const mac = (over: Partial<Macro> = {}): Macro => ({ id: 'm', label: 'L', agentName: 'sm', tag: 'bug', prompt: 'p', projects: [CWD], surface: 'sessions', createdAt: '', updatedAt: '', ...over })
  function pickAgent(name: string) {
    const sel = q('new-epic-agent-select') as HTMLSelectElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, name)
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('mounts the agent picker without a no-persona option', () => {
    mount({ macro: mac() })
    const sel = q('new-epic-agent-select')
    expect(sel).not.toBeNull()
    const ids = Array.from(sel!.querySelectorAll('option')).map((o) => o.getAttribute('data-testid'))
    expect(ids).toEqual(['new-epic-agent-sm', 'new-epic-agent-builder'])
    expect(q('new-epic-agent-none')).toBeNull()
  })

  it('keeps the tag on open, then snaps to the first allowed tag when the user changes agent', () => {
    mount({ macro: mac() })
    expect(pressed()).toEqual(['bug'])
    pickAgent('builder')
    expect(pressed()).toEqual(['build'])
  })

  it('keeps the tag when the user changes to an agent that still allows it', () => {
    mount({ macro: mac({ tag: 'bug' }) })
    pickAgent('sm')
    expect(pressed()).toEqual(['bug'])
  })

  it('missing agent: keeps the macro tag, shows a warning, saves the tag unchanged', async () => {
    mount({ macro: mac({ agentName: 'ghost', tag: 'build' }) })
    expect(pressed()).toEqual(['build'])
    expect(q('macro-agent-missing').textContent).toBe('agent ghost not found')
    await act(async () => { q('macro-save').click() })
    expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ agentName: 'ghost', tag: 'build' }))
  })

  it('personas still loading: no snap, no warning', () => {
    mount({ agents: [], macro: mac({ tag: 'build' }) })
    expect(pressed()).toEqual(['build'])
    expect(q('macro-agent-missing')).toBeNull()
  })

  it('editing a "*" macro and unticking "every project" saves [cwd]', async () => {
    mount({ macro: mac({ projects: ['*'] }) })
    expect((q('macro-everywhere') as HTMLInputElement).checked).toBe(true)
    act(() => q('macro-everywhere').click())
    await act(async () => { q('macro-save').click() })
    expect(save.mock.calls[0][0].projects).toEqual([CWD])
  })

  it('saves projects from the live library macro, not the stale snapshot', async () => {
    const stale = mac({ projects: [CWD] })
    mount({ macro: stale, latest: mac({ projects: [CWD, '/p/beta'] }) })
    await act(async () => { q('macro-save').click() })
    expect(save.mock.calls[0][0].projects).toEqual([CWD, '/p/beta'])
  })

  it('Cancel and Escape close without saving', () => {
    mount()
    act(() => q('macro-cancel').click())
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(save).not.toHaveBeenCalled()
  })

  describe('auto-start targets', () => {
    const mode = () => (q('macro-auto-start-mode') as HTMLSelectElement).value
    const projs = () => Array.from(container.querySelectorAll('[data-testid="macro-auto-start-project"]')) as HTMLInputElement[]
    function setMode(v: string) {
      const sel = q('macro-auto-start-mode') as HTMLSelectElement
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, v)
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    const fillNew = () => act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
    const saved = async () => {
      await act(async () => { q('macro-save').click() })
      return save.mock.calls[0][0].autoStartTargets
    }
    beforeEach(() => {
      useSessions.setState({ tabs: [{ cwd: CWD }, { cwd: '/p/beta' }, { cwd: '/p/beta' }, { cwd: '/p/gamma' }] as any })
    })
    afterEach(() => { useSessions.setState({ tabs: [] }) })

    it('initial mode: absent/empty = off, "*" = all, list = selected', () => {
      mount({ macro: mac() })
      expect(mode()).toBe('off')
      act(() => root.unmount()); container.remove()
      mount({ macro: mac({ autoStartTargets: [] }) })
      expect(mode()).toBe('off')
      act(() => root.unmount()); container.remove()
      mount({ macro: mac({ autoStartTargets: ['*'] }) })
      expect(mode()).toBe('all')
      act(() => root.unmount()); container.remove()
      mount({ macro: mac({ autoStartTargets: ['/p/beta'] }) })
      expect(mode()).toBe('selected')
    })

    it('Off saves []; All saves ["*"]', async () => {
      mount({ macro: mac({ autoStartTargets: ['/p/beta'] }) })
      setMode('off')
      expect(await saved()).toEqual([])
      save.mockClear()
      setMode('all')
      expect(await saved()).toEqual(['*'])
    })

    it('Selected lists unique other open cwds with folder name + path title; saves checked', async () => {
      mount()
      fillNew()
      setMode('selected')
      expect(projs().map((p) => p.title)).toEqual(['/p/beta', '/p/gamma'])
      expect(container.textContent).toContain('beta')
      act(() => projs()[1].click())
      expect(await saved()).toEqual(['/p/gamma'])
    })

    it('Selected with nothing checked saves []', async () => {
      mount()
      fillNew()
      setMode('selected')
      expect(await saved()).toEqual([])
    })

    it('a stored target whose tab is closed stays listed, selected and saved', async () => {
      mount({ macro: mac({ autoStartTargets: ['/p/closed'] }) })
      const closed = projs().find((p) => p.title === '/p/closed')!
      expect(closed.checked).toBe(true)
      expect(await saved()).toEqual(['/p/closed'])
    })
  })

  describe('script start', () => {
    const box = () => q('macro-editor-script-start') as HTMLInputElement
    const fill = () => act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })

    it('is unchecked for a new macro, with its label and hint, and saves scriptStart: false', async () => {
      mount()
      expect(box().checked).toBe(false)
      expect(container.textContent).toContain('Can be started by a script')
      expect(container.textContent).toContain('A local script with the admin token (for example a systemd timer) may start this macro with POST /admin/macros/run, without a press. Its Can start work in other projects setting applies to those runs too.')
      fill()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ scriptStart: false, autoStartTargets: [] }))
    })

    it('ticking it saves scriptStart: true alongside autoStartTargets', async () => {
      mount()
      fill()
      act(() => box().click())
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ scriptStart: true, autoStartTargets: [] }))
    })

    it('starts checked from a macro with scriptStart: true; unticking saves false', async () => {
      mount({ macro: mac({ scriptStart: true }) })
      expect(box().checked).toBe(true)
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].scriptStart).toBe(true)
      save.mockClear()
      act(() => box().click())
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].scriptStart).toBe(false)
    })
  })

  describe('inputs', () => {
    const rows = () => Array.from(container.querySelectorAll('[data-testid="macro-input-row"]')) as HTMLElement[]
    const inRow = (r: HTMLElement, id: string) => r.querySelector(`[data-testid="${id}"]`) as HTMLInputElement
    const fill = () => act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'stream={{stream}}') })

    it('saves an added input with its default', async () => {
      mount()
      fill()
      act(() => q('macro-input-add').click())
      const r = rows()[0]
      act(() => { setValue(inRow(r, 'macro-input-name'), 'stream'); setValue(inRow(r, 'macro-input-default'), 'education-veggies') })
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].inputs).toEqual([{ name: 'stream', label: 'stream', default: 'education-veggies', required: false }])
    })

    it('an undeclared placeholder disables Save', () => {
      mount()
      act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'x={{x}}') })
      expect(q('macro-undeclared-placeholder')).not.toBeNull()
      expect((q('macro-save') as HTMLButtonElement).disabled).toBe(true)
    })

    it('an untouched legacy macro saves without an inputs key', async () => {
      mount({ macro: mac() })
      await act(async () => { q('macro-save').click() })
      expect('inputs' in save.mock.calls[0][0]).toBe(false)
    })

    it('removing every row of a macro that had inputs sends inputs: []', async () => {
      mount({ macro: mac({ prompt: 'p', inputs: [{ name: 'stream', label: 'Stream' }] }) })
      act(() => inRow(rows()[0], 'macro-input-remove').click())
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].inputs).toEqual([])
    })
  })

  const pickSurface = (v: string) => {
    const sel = q('macro-surface') as HTMLSelectElement
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, v)
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('sends the chosen surface on create', async () => {
    mount()
    act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
    pickSurface('project-home')
    await act(async () => { q('macro-save').click() })
    expect(save.mock.calls[0][0].surface).toBe('project-home')
  })

  it('prefills the surface on edit', async () => {
    mount({ macro: mac({ surface: 'project-home' }) })
    expect((q('macro-surface') as HTMLSelectElement).value).toBe('project-home')
    await act(async () => { q('macro-save').click() })
    expect(save.mock.calls[0][0].surface).toBe('project-home')
  })

  it('hides the surface control and omits surface for a built-in', async () => {
    mount({ macro: mac({ builtin: true, surface: 'project-home' }) })
    expect(q('macro-surface')).toBeNull()
    await act(async () => { q('macro-save').click() })
    expect('surface' in save.mock.calls[0][0]).toBe(false)
  })

  describe('defaultSurface', () => {
    it("presets a new macro's surface and saves it", async () => {
      mount({ defaultSurface: 'project-home' })
      expect((q('macro-surface') as HTMLSelectElement).value).toBe('project-home')
      act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ surface: 'project-home', projects: ['*'] }))
    })

    it('stays changeable before save', async () => {
      mount({ defaultSurface: 'project-home' })
      act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
      pickSurface('sessions')
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].surface).toBe('sessions')
    })

    it("never overrides an edited macro's own surface", () => {
      mount({ macro: mac({ surface: 'sessions' }), defaultSurface: 'project-home' })
      expect((q('macro-surface') as HTMLSelectElement).value).toBe('sessions')
    })

    it('absent: a new macro still starts on Sessions', () => {
      mount()
      expect((q('macro-surface') as HTMLSelectElement).value).toBe('sessions')
    })
  })

  describe("Project Home ▸ Video (surface 'project-video')", () => {
    const VIDEO_LABEL = 'Project Home ▸ Video — this project only'
    const options = () => Array.from((q('macro-surface') as HTMLSelectElement).options).map((o) => [o.value, o.textContent])
    const hasVideo = () => options().some(([v]) => v === 'project-video')
    const fill = () => act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })

    it('offers the Video choice for a macro of this one project, labelled for this project only', () => {
      mount({ macro: mac({ surface: 'sessions', projects: [CWD] }) })
      expect(options()).toContainEqual(['project-video', VIDEO_LABEL])
    })

    it('offers it for a new macro (which belongs to this project)', () => {
      mount()
      expect(hasVideo()).toBe(true)
    })

    it('does not offer it for a macro shown in every project or in several projects', () => {
      mount({ macro: mac({ surface: 'sessions', projects: ['*'] }) })
      expect(hasVideo()).toBe(false)
      act(() => root.unmount()); container.remove()
      mount({ macro: mac({ surface: 'sessions', projects: [CWD, '/p/beta'] }) })
      expect(hasVideo()).toBe(false)
      act(() => root.unmount()); container.remove()
      mount({ macro: mac({ surface: 'sessions', projects: ['/p/beta'] }) })
      expect(hasVideo()).toBe(false)
    })

    it('choosing it hides the project-scope controls and saves surface project-video with projects [cwd]', async () => {
      mount({ macro: mac({ surface: 'sessions', projects: [CWD] }) })
      expect(q('macro-everywhere')).not.toBeNull()
      pickSurface('project-video')
      expect(q('macro-everywhere')).toBeNull()
      expect(q('macro-everywhere-note')).toBeNull()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ id: 'm', surface: 'project-video', projects: [CWD] }))
    })

    it('a new macro with "every project" ticked still saves [cwd] once moved to Video', async () => {
      mount()
      fill()
      act(() => q('macro-everywhere').click())
      pickSurface('project-video')
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ surface: 'project-video', projects: [CWD] }))
    })

    it('never sends job, so a saved Video tool keeps its stored job', async () => {
      mount({ macro: mac({ surface: 'project-video', projects: [CWD], job: { estimateMinutes: 12, review: true } }) })
      expect((q('macro-surface') as HTMLSelectElement).value).toBe('project-video')
      expect(q('macro-everywhere')).toBeNull()
      await act(async () => { q('macro-save').click() })
      const sent = save.mock.calls[0][0]
      expect(sent).toEqual(expect.objectContaining({ surface: 'project-video', projects: [CWD] }))
      expect('job' in sent).toBe(false)
    })

    it('moves a Video tool back to Sessions with projects [cwd] and no job', async () => {
      mount({ macro: mac({ surface: 'project-video', projects: [CWD], job: { estimateMinutes: 12 } }) })
      pickSurface('sessions')
      expect(q('macro-everywhere')).not.toBeNull()
      await act(async () => { q('macro-save').click() })
      const sent = save.mock.calls[0][0]
      expect(sent).toEqual(expect.objectContaining({ surface: 'sessions', projects: [CWD] }))
      expect('job' in sent).toBe(false)
    })

    it('a built-in cannot change surface: no surface control and no surface sent', async () => {
      mount({ macro: mac({ builtin: true, surface: 'sessions', projects: [CWD], job: { estimateMinutes: 5 } }) })
      expect(q('macro-surface')).toBeNull()
      await act(async () => { q('macro-save').click() })
      const sent = save.mock.calls[0][0]
      expect('surface' in sent).toBe(false)
      expect('job' in sent).toBe(false)
    })
  })

  describe('Project Home tools are shown in every project', () => {
    const NOTE = "Project Home tools are part of every project's Project Home. What a tool generates stays with each project."
    const box = () => q('macro-everywhere') as HTMLInputElement
    const fill = () => act(() => { setValue(q('macro-label') as HTMLInputElement, 'a'); setValue(q('macro-prompt') as HTMLTextAreaElement, 'b') })
    const expectLocked = () => {
      expect(box().checked).toBe(true)
      expect(box().disabled).toBe(true)
      expect(q('macro-everywhere-note').textContent).toBe(NOTE)
    }

    it('locks the checkbox for a new Project Home macro and saves ["*"]', async () => {
      mount({ defaultSurface: 'project-home' })
      expectLocked()
      fill()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].projects).toEqual(['*'])
    })

    it('locks the checkbox for an edited Project Home macro stored as [cwd] and saves ["*"]', async () => {
      mount({ macro: mac({ surface: 'project-home', projects: [CWD] }) })
      expectLocked()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].projects).toEqual(['*'])
    })

    it('locks the checkbox for a built-in Project Home macro and saves ["*"]', async () => {
      mount({ macro: mac({ builtin: true, surface: 'project-home', projects: [CWD] }) })
      expectLocked()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].projects).toEqual(['*'])
    })

    it('a sessions macro switched to Project Home saves ["*"]', async () => {
      mount({ macro: mac({ surface: 'sessions', projects: [CWD] }) })
      expect(box().disabled).toBe(false)
      expect(q('macro-everywhere-note')).toBeNull()
      pickSurface('project-home')
      expectLocked()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].projects).toEqual(['*'])
    })

    it('an untouched sessions macro keeps its stored projects', async () => {
      mount({ macro: mac({ surface: 'sessions', projects: [CWD, '/p/beta'] }) })
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].projects).toEqual([CWD, '/p/beta'])
    })

    it("switching a new macro back to Sessions restores the user's own choice and saves [cwd]", async () => {
      mount({ defaultSurface: 'project-home' })
      fill()
      pickSurface('sessions')
      expect(box().checked).toBe(false)
      expect(box().disabled).toBe(false)
      expect(q('macro-everywhere-note')).toBeNull()
      await act(async () => { q('macro-save').click() })
      expect(save.mock.calls[0][0].projects).toEqual([CWD])
    })

    it('Shown on helper text says every project', () => {
      mount()
      expect(container.textContent).toContain("Project Home lists it under Tools on every project's Project Home page.")
    })
  })
})
