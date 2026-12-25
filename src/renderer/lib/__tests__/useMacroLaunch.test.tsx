// @vitest-environment jsdom
/**
 * useMacroLaunch — shared mint -> approve -> send path for pressing a Macro.
 * Default behaviour must stay byte-for-byte what SessionActionsBar always
 * did; job macros add a readiness gate + strict persona check.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { useMacroLaunch } from '../useMacroLaunch'
import { usePromptSessions } from '../../state/promptSessions'
import { useSessions } from '../../state/sessions'
import { useChat } from '../../state/chat'
import { useToast } from '../../state/toast'
import { useMacroCostPrompt, type MacroCostChoice } from '../../state/macroCostPrompt'
import { fakePromptSessionsCreate } from '../../testUtils/fakePromptSessionsCreate'
import type { AgentPersona, Macro } from '../../../preload/api'

const CWD = '/home/bilko/Projects/alpha'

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

const createPromptSessionSpy = vi.fn(usePromptSessions.getState().createPromptSession)
const approveProposedSpy = vi.fn()
const sendSpy = vi.fn()
const JOB = { estimateMinutes: 10, artifactPaths: [] }
const READY = { ok: true, checks: [] }

let container: HTMLDivElement | null = null
let root: Root | null = null

async function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(el) })
  return container
}

/** What each press of the Harness button resolved to, in order. */
const results: boolean[] = []

function Harness({ personas, onSelect, extraInstructions, macroOver, inputValues, reviewStage, epicId, sessionTitle }: {
  personas: AgentPersona[]
  onSelect: (id: string) => void
  extraInstructions?: string
  macroOver?: Partial<Macro>
  inputValues?: Record<string, string>
  reviewStage?: boolean
  epicId?: string
  sessionTitle?: string
}) {
  const { launch, launching } = useMacroLaunch(onSelect, personas)
  const opts = {
    ...(reviewStage === undefined ? {} : { reviewStage }),
    ...(epicId ? { epicId } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
  }
  return (
    <button
      type="button"
      disabled={launching !== null}
      onClick={() =>
        void launch(macro(macroOver), extraInstructions, inputValues, Object.keys(opts).length ? opts : undefined)
          .then((started) => results.push(started))
      }
    >
      Launch
    </button>
  )
}

beforeEach(() => {
  results.length = 0
  usePromptSessions.setState({ sessions: {}, events: {} })
  usePromptSessions.setState({ createPromptSession: createPromptSessionSpy, approveProposed: approveProposedSpy })
  createPromptSessionSpy.mockClear()
  approveProposedSpy.mockClear()
  sendSpy.mockClear()
  useChat.setState({ send: sendSpy })
  useSessions.setState({ tabs: [{ id: 'tab-1', cwd: CWD } as any], activeTabId: 'tab-1' })
  ;(globalThis as any).window.api = {
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
    app: { delegationReadiness: vi.fn().mockResolvedValue(READY) },
  }
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  useToast.setState({ toasts: [], history: [], unreadCount: 0 })
})

describe('useMacroLaunch', () => {
  it('default path: mints, approves, sends and selects', async () => {
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    const [cwd, , tag, , agentType, openingPrompt] = createPromptSessionSpy.mock.calls[0]
    expect(cwd).toBe(CWD)
    expect(tag).toBe('bug')
    expect(agentType).toBe('scout')
    expect(openingPrompt).toContain('Sweep it.')
    const created = Object.values(usePromptSessions.getState().sessions)[0]
    expect(approveProposedSpy).toHaveBeenCalledWith(created.id, 'SessionActionsBar scout')
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ tabId: created.id, cwd: CWD }))
    expect(onSelect).toHaveBeenCalledWith(created.id)
    expect(createPromptSessionSpy.mock.calls[0][7]).toEqual({ macroId: 'm1' })
    expect((globalThis as any).window.api.promptSessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ source: { producer: 'new-epic-ui', macroId: 'm1' } }),
    )
  })

  it('extraInstructions omitted or blank: goal is unchanged', async () => {
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} extraInstructions="   " />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    const [, goalText] = createPromptSessionSpy.mock.calls[0]
    expect(goalText).toBe('Sweep\n\nSweep it.\nSecond line')
  })

  it('extraInstructions provided: appended as an Additional instructions paragraph', async () => {
    const onSelect = vi.fn()
    const el = await mount(
      <Harness personas={[persona()]} onSelect={onSelect} extraInstructions="  focus on the auth flow  " />,
    )
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    const [, goalText, , , , openingPrompt] = createPromptSessionSpy.mock.calls[0]
    expect(goalText).toBe('Sweep\n\nSweep it.\nSecond line\n\nAdditional instructions: focus on the auth flow')
    expect(openingPrompt).toContain('Additional instructions: focus on the auth flow')
  })

  it('a job-less macro mints a new Epic even when an active Epic with the same agent and tag exists', async () => {
    usePromptSessions.setState({
      sessions: {
        existing: {
          id: 'existing', cwd: CWD, goalText: 'Sweep', claudeSessionId: 'sess-1', status: 'active',
          createdAt: '2026-08-02T00:00:00.000Z', completedAt: null, tag: 'bug', agentType: 'scout',
        } as any,
      },
    })
    const onSelect = vi.fn()
    const el = await mount(
      <Harness
        personas={[persona()]}
        onSelect={onSelect}
        macroOver={{ prompt: 'run stream={{stream}}', inputs: [{ name: 'stream', label: 'Stream', default: 'x' }] } as Partial<Macro>}
        inputValues={{ stream: 'math' }}
      />,
    )
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    const [, goalText, tag, , agentType] = createPromptSessionSpy.mock.calls[0]
    expect(goalText).toBe('Sweep\n\nrun stream=math')
    expect(tag).toBe('bug')
    expect(agentType).toBe('scout')
    expect(createPromptSessionSpy.mock.calls[0][7]).toEqual({ macroId: 'm1' })
    const created = Object.values(usePromptSessions.getState().sessions).find((s) => s.id !== 'existing')!
    expect(onSelect).toHaveBeenCalledWith(created.id)
    expect(onSelect).not.toHaveBeenCalledWith('existing')
  })

  it('a job-less macro never calls delegationReadiness', async () => {
    const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect((globalThis as any).window.api.app.delegationReadiness).not.toHaveBeenCalled()
    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
  })

  it('a completed Epic for the same (cwd, agentName, tag) still mints a new one', async () => {
    usePromptSessions.setState({
      sessions: {
        done: {
          id: 'done',
          cwd: CWD,
          goalText: 'Sweep',
          claudeSessionId: 'sess-1',
          status: 'completed',
          createdAt: '2026-08-02T00:00:00.000Z',
          completedAt: '2026-08-03T00:00:00.000Z',
          tag: 'bug',
          agentType: 'scout',
        } as any,
      },
    })
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    const created = Object.values(usePromptSessions.getState().sessions).find((s) => s.id !== 'done')!
    expect(onSelect).toHaveBeenCalledWith(created.id)
  })

  it('job macro: delegationReadiness ok:false blocks the mint and toasts the failing checks', async () => {
    ;(globalThis as any).window.api.app.delegationReadiness = vi.fn().mockResolvedValue({
      ok: false,
      checks: [{ id: 'x', label: 'Scheduler MCP server answers tools/list', ok: false, detail: 'timeout', fix: null }],
    })
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} macroOver={{ job: JOB }} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
    expect(
      useToast.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('Scheduler MCP server answers tools/list')),
    ).toBe(true)
  })

  it('job macro: delegationReadiness throwing blocks the mint and toasts', async () => {
    ;(globalThis as any).window.api.app.delegationReadiness = vi.fn().mockRejectedValue(new Error('timeout'))
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} macroOver={{ job: JOB }} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).not.toHaveBeenCalled()
    expect(useToast.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('timeout'))).toBe(true)
  })

  it('job macro: a missing persona blocks even while the personas list is still empty', async () => {
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[]} onSelect={onSelect} macroOver={{ job: JOB }} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
    expect(
      useToast.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('scout')),
    ).toBe(true)
  })

  describe('macro inputs', () => {
    const withInputs = {
      prompt: 'run stream={{stream}}',
      inputs: [{ name: 'stream', label: 'Stream', default: 'education-veggies' }],
    } as Partial<Macro>

    it('no values passed: placeholders render with the input defaults', async () => {
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={withInputs} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

      const [, goalText] = createPromptSessionSpy.mock.calls[0]
      expect(goalText).toBe('Sweep\n\nrun stream=education-veggies')
    })

    it('values passed: the override replaces the default', async () => {
      const el = await mount(
        <Harness personas={[persona()]} onSelect={vi.fn()} macroOver={withInputs} inputValues={{ stream: 'math' }} />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

      const [, goalText] = createPromptSessionSpy.mock.calls[0]
      expect(goalText).toBe('Sweep\n\nrun stream=math')
    })

    it('a required input left empty toasts and mints nothing', async () => {
      const onSelect = vi.fn()
      const el = await mount(
        <Harness
          personas={[persona()]}
          onSelect={onSelect}
          macroOver={{
            prompt: 'run stream={{stream}}',
            inputs: [{ name: 'stream', label: 'Stream', required: true }],
          } as Partial<Macro>}
          inputValues={{ stream: '' }}
        />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(sendSpy).not.toHaveBeenCalled()
      expect(onSelect).not.toHaveBeenCalled()
      expect(
        useToast.getState().toasts.some(
          (t) => t.kind === 'error' && t.message === 'Cannot start "Sweep" — "Stream" is required',
        ),
      ).toBe(true)
    })

    it('a macro without inputs sends a goal identical to its prompt', async () => {
      const el = await mount(
        <Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ prompt: 'keep $& literal' }} />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

      const [, goalText] = createPromptSessionSpy.mock.calls[0]
      expect(goalText).toBe('Sweep\n\nkeep $& literal')
    })

    it('a macro without inputs but with a placeholder toasts and mints nothing', async () => {
      const el = await mount(
        <Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ prompt: 'keep {{this}} literal' }} />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(
        useToast.getState().toasts.some(
          (t) => t.kind === 'error' && t.message === 'Cannot start "Sweep" — prompt uses undeclared input {{this}}',
        ),
      ).toBe(true)
    })
  })

  describe('cost prompt', () => {
    const dispatchJob = vi.fn()
    let confirmSpy: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      confirmSpy = vi.spyOn(window, 'confirm')
      useMacroCostPrompt.setState({ hostMounted: true, request: null })
      dispatchJob.mockReset()
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
      ;(globalThis as any).window.api.macros = { dispatchJob }
      ;(globalThis as any).window.api.agents = { getPersonaBody: vi.fn().mockResolvedValue(null) }
    })
    afterEach(() => {
      confirmSpy.mockRestore()
      useMacroCostPrompt.setState({ hostMounted: false, request: null })
    })

    /** Press the button, wait for the prompt to open, then answer it. */
    async function pressAndAnswer(el: HTMLElement, choice: MacroCostChoice) {
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      const req = useMacroCostPrompt.getState().request
      expect(req).not.toBeNull()
      await act(async () => { useMacroCostPrompt.getState().answer(choice) })
      return req!
    }

    it('cancel: nothing is minted or readiness-checked', async () => {
      const onSelect = vi.fn()
      const el = await mount(
        <Harness personas={[persona({ effort: 'max' })]} onSelect={onSelect} macroOver={{ job: JOB }} />,
      )
      const req = await pressAndAnswer(el, { proceed: false })

      expect(req).toMatchObject({ cwd: CWD, macroLabel: 'Sweep', agentName: 'scout', effort: 'max' })
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(sendSpy).not.toHaveBeenCalled()
      expect(onSelect).not.toHaveBeenCalled()
      expect(dispatchJob).not.toHaveBeenCalled()
      expect((globalThis as any).window.api.app.delegationReadiness).not.toHaveBeenCalled()
    })

    it('run as-is: launches exactly once with no effort in the runtime argument', async () => {
      const onSelect = vi.fn()
      const el = await mount(<Harness personas={[persona({ effort: 'max' })]} onSelect={onSelect} />)
      await pressAndAnswer(el, { proceed: true, effort: null })

      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][7]).toEqual({ macroId: 'm1' })
      expect(onSelect).toHaveBeenCalledTimes(1)
    })

    it("run lower 'medium': mints with runtime effort 'medium'", async () => {
      const onSelect = vi.fn()
      const el = await mount(<Harness personas={[persona({ effort: 'max' })]} onSelect={onSelect} />)
      await pressAndAnswer(el, { proceed: true, effort: 'medium' })

      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][7]).toEqual({ macroId: 'm1', effort: 'medium' })
      expect(onSelect).toHaveBeenCalledTimes(1)
    })

    it("job macro, new Epic: dispatchJob gets effort 'medium'", async () => {
      const el = await mount(
        <Harness personas={[persona({ effort: 'max' })]} onSelect={vi.fn()} macroOver={{ job: JOB }} />,
      )
      await pressAndAnswer(el, { proceed: true, effort: 'medium' })

      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][7]).toEqual({ macroId: 'm1', effort: 'medium' })
      expect(dispatchJob).toHaveBeenCalledTimes(1)
      expect(dispatchJob.mock.calls[0][0]).toMatchObject({ macroId: 'm1', effort: 'medium' })
    })

    it("job macro, reuse active Epic: dispatchJob gets effort 'medium'", async () => {
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      const el = await mount(
        <Harness personas={[persona({ effort: 'max' })]} onSelect={vi.fn()} macroOver={{ job: JOB }} />,
      )
      await pressAndAnswer(el, { proceed: true, effort: 'medium' })

      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(dispatchJob).toHaveBeenCalledWith({
        cwd: CWD, macroId: 'm1', epicId: 'act1', extraInstructions: undefined, effort: 'medium', inputValues: {},
      })
    })

    it('job macro, reuse active Epic, run as-is: payload has no effort key', async () => {
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      const el = await mount(
        <Harness personas={[persona({ effort: 'max' })]} onSelect={vi.fn()} macroOver={{ job: JOB }} />,
      )
      await pressAndAnswer(el, { proceed: true, effort: null })

      expect(dispatchJob).toHaveBeenCalledTimes(1)
      expect(dispatchJob.mock.calls[0][0]).not.toHaveProperty('effort')
    })

    it('medium-effort persona: no prompt opens, launches', async () => {
      const askSpy = vi.spyOn(useMacroCostPrompt.getState(), 'ask')
      const onSelect = vi.fn()
      const el = await mount(<Harness personas={[persona({ effort: 'medium' })]} onSelect={onSelect} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

      expect(askSpy).not.toHaveBeenCalled()
      expect(useMacroCostPrompt.getState().request).toBeNull()
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      askSpy.mockRestore()
    })
  })

  it('default behaviour: a missing persona in an empty (still-loading) list does NOT block', async () => {
    const onSelect = vi.fn()
    const el = await mount(<Harness personas={[]} onSelect={onSelect} />)
    await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalled()
  })

  describe('job macros', () => {
    const dispatchJob = vi.fn()
    beforeEach(() => {
      dispatchJob.mockReset()
      ;(globalThis as any).window.api.macros = { dispatchJob }
      ;(globalThis as any).window.api.agents = { getPersonaBody: vi.fn().mockResolvedValue(null) }
    })

    it('reuses an active Epic: no mint, no select, no chat turn, success toast', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'act1' })
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      const onSelect = vi.fn()
      const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} macroOver={{ job: JOB }} extraInstructions="more" />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob).toHaveBeenCalledWith({ cwd: CWD, macroId: 'm1', epicId: 'act1', extraInstructions: 'more', inputValues: {} })
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(sendSpy).not.toHaveBeenCalled()
      expect(onSelect).not.toHaveBeenCalled()
      expect(useToast.getState().toasts.map((t) => t.message)).toContain('Sweep is building in the background')
    })

    it('mints when no active Epic, never selects, and toasts a refusal', async () => {
      dispatchJob.mockResolvedValue({ ok: false, error: 'a build is already running' })
      const onSelect = vi.fn()
      const el = await mount(<Harness personas={[persona()]} onSelect={onSelect} macroOver={{ job: JOB }} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(sendSpy).not.toHaveBeenCalled()
      expect(onSelect).not.toHaveBeenCalled()
      expect(useToast.getState().toasts.some((t) => t.message.includes('a build is already running') && t.message.includes('build was not queued'))).toBe(true)
    })

    const INPUTS = [{ name: 'topic', label: 'Topic', default: 'dogs' }]
    const TOOL_JOB = { estimateMinutes: 10, review: true, entryKind: 'video' as const }
    const toolOver = (over: Partial<Macro> = {}): Partial<Macro> => ({
      id: 'tool-1', surface: 'project-video', job: TOOL_JOB, prompt: 'Make {{topic}}', inputs: INPUTS, ...over,
    })

    it('existing Epic: the press values reach dispatchJob', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'act1' })
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      const el = await mount(
        <Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB, prompt: 'Do {{topic}}', inputs: INPUTS }} inputValues={{ topic: 'cats' }} />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob).toHaveBeenCalledWith({ cwd: CWD, macroId: 'm1', epicId: 'act1', extraInstructions: undefined, inputValues: { topic: 'cats' } })
    })

    it('mint path: the default values reach dispatchJob when the press passed none', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
      const el = await mount(
        <Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB, prompt: 'Do {{topic}}', inputs: INPUTS }} />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(dispatchJob).toHaveBeenCalledTimes(1)
      expect(dispatchJob.mock.calls[0][0]).toMatchObject({ macroId: 'm1', inputValues: { topic: 'dogs' } })
    })

    it('built-in job press: every other dispatch field is unchanged on the mint path', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} extraInstructions="more" />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      const created = Object.values(usePromptSessions.getState().sessions)[0]
      expect(dispatchJob.mock.calls[0][0]).toEqual({ cwd: CWD, macroId: 'm1', epicId: created.id, extraInstructions: 'more', inputValues: {} })
    })

    it('review press, existing Epic: dispatchJob gets reviewStage: true', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'act1' })
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} extraInstructions="more" reviewStage />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob).toHaveBeenCalledWith({ cwd: CWD, macroId: 'm1', epicId: 'act1', extraInstructions: 'more', inputValues: {}, reviewStage: true })
    })

    it('review press, mint path: dispatchJob gets reviewStage: true', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} extraInstructions="more" reviewStage />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      const created = Object.values(usePromptSessions.getState().sessions)[0]
      expect(dispatchJob.mock.calls[0][0]).toEqual({ cwd: CWD, macroId: 'm1', epicId: created.id, extraInstructions: 'more', inputValues: {}, reviewStage: true })
    })

    it('no review asked (false or absent): the payload omits reviewStage on both paths', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} reviewStage={false} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob.mock.calls[0][0]).not.toHaveProperty('reviewStage')
      dispatchJob.mockClear()
      act(() => root?.unmount())
      container?.remove()
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      const el2 = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} />)
      await act(async () => { (el2.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob.mock.calls[0][0]).toMatchObject({ epicId: 'act1' })
      expect(dispatchJob.mock.calls[0][0]).not.toHaveProperty('reviewStage')
    })

    describe('built-in tools sharing one agent and tag', () => {
      const SHARED = { agentName: 'sm', tag: 'project-home-builder', surface: 'project-home', job: JOB } as Partial<Macro>
      const active = (source?: object) =>
        ({ id: 'home', cwd: CWD, tag: 'project-home-builder', agentType: 'sm', status: 'active', ...(source ? { source } : {}) }) as any
      async function press(id: string) {
        dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
        const el = await mount(<Harness personas={[persona({ name: 'sm' })]} onSelect={vi.fn()} macroOver={{ ...SHARED, id }} />)
        await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
        expect(dispatchJob).toHaveBeenCalledTimes(1)
        return dispatchJob.mock.calls[0][0]
      }

      it("pressing another tool opens a new session instead of joining Project Home's", async () => {
        usePromptSessions.setState({ sessions: { home: active({ producer: 'new-epic-ui', macroId: 'builtin-project-home' }) } })
        const payload = await press('builtin-demo-video')
        expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
        const created = Object.values(usePromptSessions.getState().sessions).find((s) => s.id !== 'home')!
        expect(payload).toMatchObject({ macroId: 'builtin-demo-video', epicId: created.id })
      })

      it('pressing the same tool again reuses its own session', async () => {
        usePromptSessions.setState({ sessions: { home: active({ producer: 'new-epic-ui', macroId: 'builtin-project-home' }) } })
        const payload = await press('builtin-project-home')
        expect(createPromptSessionSpy).not.toHaveBeenCalled()
        expect(payload).toMatchObject({ macroId: 'builtin-project-home', epicId: 'home' })
      })

      it.each([
        ['no source', undefined],
        ['a source without macroId', { producer: 'new-epic-ui' }],
      ])('never reuses an active session with %s', async (_label, source) => {
        usePromptSessions.setState({ sessions: { home: active(source) } })
        const payload = await press('builtin-project-home')
        expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
        expect(payload.epicId).not.toBe('home')
      })
    })

    describe('video presses', () => {
      const epic = (id: string, macroId: string, over: object = {}) =>
        ({ id, cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId }, ...over }) as any
      const DEMO = { id: 'builtin-demo-video', surface: 'project-home', job: { ...JOB, entryKind: 'video' } } as Partial<Macro>
      const REBUILD = 'Video style: Fun\n  Replace entry: vid-1'
      const seeded = () => ({
        demo: epic('demo', 'builtin-demo-video'),
        other: epic('other', 'tool-2'),
        away: epic('away', 'tool-1', { cwd: '/elsewhere' }),
        done: epic('done', 'tool-1', { status: 'completed' }),
        mine: epic('mine', 'tool-1'),
      })
      async function press(props: Partial<Parameters<typeof Harness>[0]>) {
        dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
        const sessions = seeded()
        usePromptSessions.setState({ sessions })
        const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={toolOver()} {...props} />)
        await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
        expect(dispatchJob).toHaveBeenCalledTimes(1)
        return { payload: dispatchJob.mock.calls[0][0], seededIds: Object.keys(sessions) }
      }
      const mintOf = ({ payload, seededIds }: Awaited<ReturnType<typeof press>>) =>
        ({ mints: createPromptSessionSpy.mock.calls.length, joined: seededIds.includes(payload.epicId) })
      const ONE_NEW = { mints: 1, joined: false }

      it.each([
        ['project Video tool', toolOver()],
        ['Demo Video', DEMO],
      ])("%s: a second new video mints, never joining its own or another tool's active Epic", async (_label, macroOver) => {
        expect(mintOf(await press({ macroOver }))).toEqual(ONE_NEW)
        const message = useToast.getState().toasts.map((t) => t.message).join()
        expect(message).toContain('Sweep is queued')
        expect(message).toContain('scheduler builds it')
      })

      it('a new video mints even when an active epicId is passed', async () => {
        expect(mintOf(await press({ epicId: 'mine' }))).toEqual(ONE_NEW)
      })

      it('a rebuild joins its own active epicId', async () => {
        const { payload } = await press({ extraInstructions: REBUILD, epicId: 'mine' })
        expect(createPromptSessionSpy).not.toHaveBeenCalled()
        expect(payload).toEqual({ cwd: CWD, macroId: 'tool-1', epicId: 'mine', extraInstructions: REBUILD, inputValues: { topic: 'dogs' } })
      })

      it.each([
        ['a completed epicId', 'done'],
        ["another project's epicId", 'away'],
        ['an unknown epicId', 'gone'],
        ['no epicId', undefined],
      ])('a rebuild with %s mints instead of joining the macro\'s active Epic', async (_label, epicId) => {
        expect(mintOf(await press({ extraInstructions: REBUILD, epicId }))).toEqual(ONE_NEW)
      })

      it('a rebuild refused in its new session toasts the refusal after a single mint', async () => {
        dispatchJob.mockResolvedValue({ ok: false, error: 'a build is already running' })
        const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={toolOver()} extraInstructions={REBUILD} epicId="done" />)
        await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
        expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
        expect(useToast.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('a build is already running'))).toBe(true)
      })

      it('sessionTitle titles the new session; without it the macro label does', async () => {
        await press({ sessionTitle: 'Demo Video: pricing' })
        expect(createPromptSessionSpy.mock.calls[0][1]).toMatch(/^Demo Video: pricing\n/)
        createPromptSessionSpy.mockClear()
        dispatchJob.mockClear()
        act(() => root?.unmount())
        container?.remove()
        await press({})
        expect(createPromptSessionSpy.mock.calls[0][1]).toMatch(/^Sweep\n/)
      })
    })

    it('a project-video tool with no Epic of its own mints instead of joining a tag + agent match', async () => {
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'e' })
      usePromptSessions.setState({
        sessions: { demo: { id: 'demo', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'demo-video' } } as any },
      })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={toolOver()} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(dispatchJob.mock.calls[0][0].epicId).not.toBe('demo')
    })

    it('a project-video tool whose persona is project-local (not in the global list) is not blocked', async () => {
      dispatchJob.mockResolvedValue({ ok: false, error: 'persona local-cutter not found in this project' })
      const el = await mount(
        <Harness personas={[persona()]} onSelect={vi.fn()} macroOver={toolOver({ agentName: 'local-cutter' })} />,
      )
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      const messages = useToast.getState().toasts.map((t) => t.message)
      expect(messages.some((m) => m.includes('not found — edit the macro'))).toBe(false)
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(dispatchJob).toHaveBeenCalledTimes(1)
      expect(messages.some((m) => m.includes('persona local-cutter not found in this project'))).toBe(true)
    })

    it('a built-in job macro with a missing persona is still blocked', async () => {
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB, agentName: 'ghost' }} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob).not.toHaveBeenCalled()
      expect(useToast.getState().toasts.map((t) => t.message)).toContain('Agent ghost not found — edit the macro')
    })

    it('still runs the readiness check first', async () => {
      ;(globalThis as any).window.api.app.delegationReadiness = vi.fn().mockResolvedValue({ ok: false, checks: [{ ok: false, label: 'hooks' }] })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} />)
      await act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
      expect(dispatchJob).not.toHaveBeenCalled()
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
    })
  })

  describe('launch result', () => {
    const dispatchJob = vi.fn()
    const press = (el: HTMLElement) => act(async () => { (el.querySelector('button') as HTMLButtonElement).click() })
    const errors = () => useToast.getState().toasts.filter((t) => t.kind === 'error').map((t) => t.message)
    beforeEach(() => {
      dispatchJob.mockReset()
      dispatchJob.mockResolvedValue({ ok: true, slug: 's', epicId: 'act1' })
      ;(globalThis as any).window.api.macros = { dispatchJob }
      ;(globalThis as any).window.api.agents = { getPersonaBody: vi.fn().mockResolvedValue(null) }
    })
    afterEach(() => useMacroCostPrompt.setState({ hostMounted: false, request: null }))

    it('true for a chat press', async () => {
      await press(await mount(<Harness personas={[persona()]} onSelect={vi.fn()} />))
      expect(results).toEqual([true])
    })

    it('true for a job press, minted or joining its active Epic', async () => {
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} />)
      await press(el)
      usePromptSessions.setState({
        sessions: { act1: { id: 'act1', cwd: CWD, tag: 'bug', agentType: 'scout', status: 'active', source: { producer: 'new-epic-ui', macroId: 'm1' } } as any },
      })
      await press(el)
      expect(dispatchJob).toHaveBeenCalledTimes(2)
      expect(results).toEqual([true, true])
    })

    it('false for a cancelled cost dialog', async () => {
      useMacroCostPrompt.setState({ hostMounted: true, request: null })
      await press(await mount(<Harness personas={[persona({ effort: 'max' })]} onSelect={vi.fn()} />))
      expect(results).toEqual([])
      await act(async () => { useMacroCostPrompt.getState().answer({ proceed: false }) })
      expect(results).toEqual([false])
    })

    it('false for a missing agent', async () => {
      await press(await mount(<Harness personas={[persona({ name: 'other' })]} onSelect={vi.fn()} />))
      expect(results).toEqual([false])
    })

    it('false for a failed launch, which still toasts', async () => {
      createPromptSessionSpy.mockRejectedValueOnce(new Error('mint refused'))
      await press(await mount(<Harness personas={[persona()]} onSelect={vi.fn()} />))
      expect(results).toEqual([false])
      expect(errors()).toEqual(['mint refused'])
    })

    it('false for a refused job, a readiness refusal, a prompt error and no project', async () => {
      dispatchJob.mockResolvedValue({ ok: false, error: 'busy' })
      const el = await mount(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ job: JOB }} />)
      await press(el)
      ;(globalThis as any).window.api.app.delegationReadiness = vi.fn().mockResolvedValue({ ok: false, checks: [] })
      await press(el)
      ;(globalThis as any).window.api.app.delegationReadiness = vi.fn().mockRejectedValue(new Error('timeout'))
      await press(el)
      await act(async () => { root!.render(<Harness personas={[persona()]} onSelect={vi.fn()} macroOver={{ prompt: '{{nope}}' }} />) })
      await press(el)
      expect(errors()).toHaveLength(4)
      await act(async () => { useSessions.setState({ tabs: [], activeTabId: null }) })
      await press(el)
      expect(results).toEqual([false, false, false, false, false])
    })
  })
})
