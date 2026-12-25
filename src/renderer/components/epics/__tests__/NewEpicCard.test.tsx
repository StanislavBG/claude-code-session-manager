// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { NewEpicCard } from '../NewEpicCard'
import { usePromptSessions } from '../../../state/promptSessions'
import { useSessions } from '../../../state/sessions'
import { useChat } from '../../../state/chat'
import { useToast } from '../../../state/toast'
import { handleIpcSkew, __resetIpcSkewForTests } from '../../../lib/ipcSkew'
import { useConfig } from '../../../state/config'
import { usePendingRestore } from '../../../state/pendingRestore'
import { agentTagDef } from '../../../lib/agentTagDefs'
import { composeEpicIntake, GOAL_TEXT_MAX_CHARS } from '../../../lib/epicIntake'
import { CONTEXT_INJECTIONS } from '../../../lib/contextInjections'
import type { AgentPersona, PromptSessionsListRestorableResult, RestorableSession } from '../../../../preload/api'
import type { MainModelHalf } from '../../../lib/effectiveModelInfo'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'

const createPromptSessionSpy = vi.fn(usePromptSessions.getState().createPromptSession)
const sendSpy = vi.fn()
// Earlier Claude Code sessions of the project, as main's listRestorable answers (newest first).
const RESTORABLE_FIXTURE: RestorableSession[] = [
  {
    sessionId: 'aaaaaaaa-0000-4000-8000-00000000000a',
    title: 'Fix the login redirect',
    firstPrompt: 'the login page loops back to itself',
    lastPrompt: 'still looping',
    gitBranch: 'main',
    headless: false,
    mtimeMs: Date.now() - 10 * 60_000,
    sizeBytes: 4096,
    recentlyActive: false,
  },
  {
    sessionId: 'bbbbbbbb-0000-4000-8000-00000000000b',
    title: null,
    firstPrompt: 'Add a dark mode toggle to the settings page, persist the choice per user, and re-theme every chart when it flips',
    lastPrompt: null,
    gitBranch: null,
    headless: false,
    mtimeMs: Date.now() - 2 * 3_600_000,
    sizeBytes: 2048,
    recentlyActive: false,
  },
]
const listRestorableSpy = vi.fn(async (_payload: { cwd: string }): Promise<PromptSessionsListRestorableResult> => ({
  sessions: RESTORABLE_FIXTURE,
  hiddenClaimed: 0,
  scanned: RESTORABLE_FIXTURE.length,
  truncated: false,
}))
const listPersonasSpy = vi.fn(async (): Promise<AgentPersona[]> => [])
const getPersonaBodySpy = vi.fn(async (): Promise<{ path: string; text: string } | null> => null)
const resolveModelInfoSpy = vi.fn(async (): Promise<MainModelHalf> => ({
  agentType: 'architect',
  modelAlias: null,
  modelSource: 'fallback',
  resolvedModelId: null,
  resolvedFrom: null,
  effortEnvReachable: false,
  personaEffort: null,
  personaEffortSource: null,
}))

// useAgentCliDetect keeps module-scope rows between tests; `cliDetectPending` forces the
// "detect not answered yet" (rows null) state for one case without touching that module.
const cliDetectPending = vi.hoisted(() => ({ on: false }))
vi.mock('../../../lib/useAgentCliDetect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/useAgentCliDetect')>()
  return {
    ...actual,
    useAgentCliDetect: (enabled?: boolean) => {
      const r = actual.useAgentCliDetect(enabled)
      return cliDetectPending.on ? { ...r, rows: null } : r
    },
  }
})

vi.mock('../../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({
    projects: [
      { cwd: '/home/bilko/Projects/alpha', name: 'alpha', encoded: '-home-bilko-Projects-alpha', encodedIds: ['-home-bilko-Projects-alpha'], sessionCount: 0, sizeBytes: 0, lastSession: 0, details: {} },
      { cwd: '/home/bilko/Projects/beta', name: 'beta', encoded: '-home-bilko-Projects-beta', encodedIds: ['-home-bilko-Projects-beta'], sessionCount: 0, sizeBytes: 0, lastSession: 0, details: {} },
    ],
    rows: [],
    enriched: {},
    loading: false,
    resolving: false,
  }),
}))

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function pickAgent(el: HTMLElement, name: string) {
  const select = el.querySelector('[data-testid="new-epic-agent-select"]') as HTMLSelectElement
  act(() => {
    select.value = name
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

beforeEach(() => {
  useToast.setState({ toasts: [], history: [] } as never)
  usePromptSessions.setState({ sessions: {}, events: {} })
  usePromptSessions.setState({ createPromptSession: createPromptSessionSpy })
  createPromptSessionSpy.mockClear()
  useChat.setState({ send: sendSpy })
  sendSpy.mockClear()
  listRestorableSpy.mockClear()
  useSessions.setState({ tabs: [], activeTabId: null })
  listPersonasSpy.mockClear()
  listPersonasSpy.mockResolvedValue([])
  getPersonaBodySpy.mockClear()
  getPersonaBodySpy.mockResolvedValue(null)
  resolveModelInfoSpy.mockClear()
  resolveModelInfoSpy.mockResolvedValue({
    agentType: 'architect',
    modelAlias: null,
    modelSource: 'fallback',
    resolvedModelId: null,
    resolvedFrom: null,
    effortEnvReachable: false,
    personaEffort: null,
    personaEffortSource: null,
  })
  useConfig.setState({ files: {}, watchRefs: {} })
  ;(window as unknown as { api: unknown }).api = {
    agents: { listPersonas: listPersonasSpy, getPersonaBody: getPersonaBodySpy, resolveModelInfo: resolveModelInfoSpy },
    app: {
      homeDir: vi.fn().mockResolvedValue('/home/bilko'),
      gitBranch: vi.fn().mockResolvedValue('main'),
      delegationReadiness: vi.fn().mockResolvedValue({ ok: true, checks: [] }),
      installPrdWriteGuard: vi.fn().mockResolvedValue({ ok: true, action: 'installed', settingsPath: '/p/.claude/settings.json' }),
      installDestructiveGitGuard: vi.fn().mockResolvedValue({ ok: true, action: 'installed', settingsPath: '/p/.claude/settings.json' }),
      installInlineImplementationGuard: vi.fn().mockResolvedValue({ ok: true, action: 'installed', settingsPath: '/p/.claude/settings.json' }),
    },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: false, text: '', mtimeMs: 0, error: null }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true }),
      watch: vi.fn(),
      unwatch: vi.fn(),
      listDir: vi.fn().mockResolvedValue({ ok: true, entries: [], error: null }),
      exists: vi.fn().mockResolvedValue(false),
    },
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn(), listRestorable: listRestorableSpy },
    agentCli: { detect: vi.fn().mockResolvedValue([]) },
  }
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
})

describe('NewEpicCard', () => {
  it('grounds the session in the active tab cwd even when that project has no transcripts yet', () => {
    // A project opened for the first time is absent from useKnownProjects()
    // (it is derived from ~/.claude/projects/, a transcript store). It used to
    // fall through to knownCwds[0], so the first session in a new project
    // opened against a DIFFERENT project and had to be migrated by hand.
    useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/brand-new' } as never], activeTabId: 't1' })
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    expect(el.querySelector('[data-testid="new-prompt-cwd"]')).toBeNull()
    expect(el.querySelector('[data-testid="new-prompt-cwd-static"]')?.textContent).toContain('brand-new')
  })

  it('disables Create until a project and a goal are present', () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    expect(create.disabled).toBe(true)

    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Ship the thing'))
    expect(create.disabled).toBe(false)
  })

  it('calls createPromptSession(cwd, goal, tag) and fires onCreated with the new id on goal-only submission', async () => {
    const onCreated = vi.fn()
    const el = mount(<NewEpicCard onCreated={onCreated} onCancel={vi.fn()} />)

    const cwdSelect = el.querySelector('[data-testid="new-prompt-cwd"]') as HTMLSelectElement
    act(() => {
      cwdSelect.value = '/home/bilko/Projects/beta'
      cwdSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Fix the flaky test'))

    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})

    // Sliced to the first 4 args (cwd/goalText/tag/source) — openingPrompt/
    // sections (trailing args, PRD session-chat-conversion-into-simplified-chat)
    // are covered by their own dedicated tests below, not re-asserted here.
    expect(createPromptSessionSpy.mock.calls[0].slice(0, 4)).toEqual(['/home/bilko/Projects/beta', 'Fix the flaky test', 'feature', 'NewEpicCard'])
    const created = Object.values(usePromptSessions.getState().sessions)[0]
    expect(onCreated).toHaveBeenCalledWith(created.id)
  })

  it('folds a typed title in as a leading line and respects the selected kind pill', async () => {
    const onCreated = vi.fn()
    const el = mount(<NewEpicCard onCreated={onCreated} onCancel={vi.fn()} />)

    const title = el.querySelector('[data-testid="new-epic-title"]') as HTMLInputElement
    act(() => setNativeValue(title, 'Flaky test'))
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Make CI stop flaking'))
    const bugPill = el.querySelector('[data-testid="new-epic-kind-bug"]') as HTMLButtonElement
    act(() => bugPill.dispatchEvent(new MouseEvent('click', { bubbles: true })))

    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})

    expect(createPromptSessionSpy.mock.calls[0].slice(0, 4)).toEqual([
      '/home/bilko/Projects/alpha',
      'Flaky test\n\nMake CI stop flaking',
      'bug',
      'NewEpicCard',
    ])
  })

  it('folds attached reference paths into goalText as trailing "Reference:" lines', async () => {
    const onCreated = vi.fn()
    const el = mount(<NewEpicCard onCreated={onCreated} onCancel={vi.fn()} />)

    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Investigate the crash'))

    const fileInput = el.querySelector('[data-testid="new-epic-attach-input"]') as HTMLInputElement
    const file = new File(['x'], 'crash.log', { type: 'text/plain' })
    Object.defineProperty(file, 'path', { value: '/home/bilko/Downloads/crash.log' })
    Object.defineProperty(fileInput, 'files', { value: [file] })
    act(() => fileInput.dispatchEvent(new Event('change', { bubbles: true })))

    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})

    expect(createPromptSessionSpy.mock.calls[0].slice(0, 4)).toEqual([
      '/home/bilko/Projects/alpha',
      'Investigate the crash\n\nReference: /home/bilko/Downloads/crash.log',
      'feature',
      'NewEpicCard',
    ])
  })

  it('resets form state after a successful create and on Cancel', async () => {
    const onCreated = vi.fn()
    const onCancel = vi.fn()
    const el = mount(<NewEpicCard onCreated={onCreated} onCancel={onCancel} />)

    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Ship it'))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})
    expect((el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement).value).toBe('')

    act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'another goal'))
    const cancel = el.querySelector('[data-testid="new-epic-cancel"]') as HTMLButtonElement
    act(() => cancel.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(onCancel).toHaveBeenCalled()
    expect((el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement).value).toBe('')
  })

  it('auto-sends the title + objective as the Epic\'s first prompt, so it opens waiting on the agent', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)

    const title = el.querySelector('[data-testid="new-epic-title"]') as HTMLInputElement
    act(() => setNativeValue(title, 'Flaky test'))
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Make CI stop flaking'))

    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})

    const created = Object.values(usePromptSessions.getState().sessions)[0]
    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(sendSpy).toHaveBeenCalledWith({
      tabId: created.id,
      sessionId: created.claudeSessionId,
      cwd: '/home/bilko/Projects/alpha',
      prompt:
        `${CONTEXT_INJECTIONS['general-behavior'].text}\n\n` +
        `${CONTEXT_INJECTIONS['delegate-implementation'].text}\n\n` +
        'You are planning new functionality. Treat the goal below as the full objective — ' +
        'establish scope, then decompose and queue the substantial work as scheduled PRDs via the ' +
        '/develop skill; small provable tweaks follow the Actor\'s own rule for what to do here.\n\n' +
        'Goal: Flaky test\n\nMake CI stop flaking',
    })
  })

  it('sends into the Epic\'s own claude session, never a SessionTab id', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Just the objective'))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // handleCreate awaits attachment resolution (PRD 865) — flush it.
    await act(async () => {})

    const created = Object.values(usePromptSessions.getState().sessions)[0]
    const args = sendSpy.mock.calls[0][0]
    expect(args.sessionId).toBe(created.claudeSessionId)
    expect(args.sessionId).not.toBe(created.id)
    expect(args.prompt.endsWith('Just the objective')).toBe(true)
  })

  it('loads the Agent Library as a button list under "1 · agent", with no "Default" pseudo-agent', async () => {
    listPersonasSpy.mockResolvedValue([
      { name: 'builder', description: 'Ships releases.', tools: [], model: null, effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
      { name: 'debugger', description: 'Diagnoses failures.', tools: [], model: null, effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})

    expect(el.querySelector('[data-testid="new-epic-agent-default"]')).toBeNull()
    expect(el.textContent).not.toContain('Default')
    // Default is plain claude (no persona), never the first persona.
    const builder = el.querySelector('[data-testid="new-epic-agent-builder"]') as HTMLElement
    expect(builder.getAttribute('data-selected')).toBe('false')
    expect(el.querySelector('[data-testid="new-epic-agent-none"]')!.getAttribute('data-selected')).toBe('true')
    expect(el.querySelector('[data-testid="new-epic-agent-debugger"]')).not.toBeNull()
  })

  it('the Mission control title points at the Agents page, under Missions', () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    expect(el.querySelector('[title="The session\'s mission. See them all on the Agents page, under Missions. Sets how eagerly /develop fires."]')?.textContent).toBe('Mission')
  })

  it('warns inline when the selected Actor is executorOnly, and not for sm', async () => {
    const base = { description: 'x', tools: [], model: null, effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] }
    listPersonasSpy.mockResolvedValue([
      { ...base, name: 'dev-lead', executorOnly: true },
    ])
    // dev-lead is hidden from the picker; it is reachable only as the project's remembered agent.
    ;(window.api.config.readJson as ReturnType<typeof vi.fn>).mockResolvedValue({ exists: true, raw: '', data: { defaultEpicAgent: 'dev-lead' }, parseError: null, mtimeMs: 0, error: null })
    let el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const warn = el.querySelector('[data-testid="new-epic-executor-only-warning"]')
    expect(warn).not.toBeNull()
    expect(warn!.textContent).toContain('Executor agent')
    expect(warn!.textContent).toContain('sm is for app operations')
    act(() => root!.unmount())
    container!.remove()

    listPersonasSpy.mockResolvedValue([
      { ...base, name: 'sm' },
      { ...base, name: 'dev-lead', executorOnly: true },
    ])
    el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'sm')
    expect(el.querySelector('[data-testid="new-epic-executor-only-warning"]')).toBeNull()
  })

  it('defaults to claude (no persona) even when sm exists, and creates with agentType undefined', async () => {
    listPersonasSpy.mockResolvedValue([
      { name: 'sm', description: 'Owns overall plan and decomposition.', tools: [], model: 'opus', effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
      { name: 'builder', description: 'Ships releases.', tools: [], model: null, effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})

    const smBtn = el.querySelector('[data-testid="new-epic-agent-sm"]') as HTMLElement
    expect(smBtn.getAttribute('data-selected')).toBe('false')
    expect(el.querySelector('[data-testid="new-epic-agent-none"]')!.getAttribute('data-selected')).toBe('true')
    expect(el.querySelector('[data-testid="new-epic-agent-default"]')).toBeNull()
    // ...and it is not also repeated in the dropdown's option list.
    expect(el.querySelectorAll('[data-testid="new-epic-agent-sm"]').length).toBe(1)
    expect((el.querySelector('[data-testid="new-epic-agent-builder"]') as HTMLElement)
      .getAttribute('data-selected')).toBe('false')

    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Plan the next phase'))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    expect(createPromptSessionSpy.mock.calls[0].slice(0, 5)).toEqual([
      '/home/bilko/Projects/alpha',
      'Plan the next phase',
      'feature',
      'NewEpicCard',
      undefined,
    ])
  })

  it('still renders the agent line (not blank) when the runtime-effective IPC rejects', async () => {
    resolveModelInfoSpy.mockRejectedValue(new Error('IPC unavailable'))
    listPersonasSpy.mockResolvedValue([
      { name: 'planner', description: 'Owns overall plan and decomposition.', tools: ['Read', 'Edit'], model: 'opus', effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    // Flush both the persona load and the rejected resolveModelInfo round-trip.
    await act(async () => {})
    pickAgent(el, 'planner')
    await act(async () => {})
    await act(async () => {})

    expect(resolveModelInfoSpy).toHaveBeenCalled()
    // Degrades to the pre-existing bare-alias line rather than blanking the card.
    expect(el.textContent).toContain('opus')
    expect(el.textContent).toContain('Read Edit')
    expect(el.querySelector('[data-testid="new-epic-create"]')).not.toBeNull()
  })

  it('threads the selected agent into createPromptSession and grounds the opening prompt with its description', async () => {
    listPersonasSpy.mockResolvedValue([
      { name: 'builder', description: 'Ships releases end to end.', tools: [], model: null, effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})

    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Cut the next release'))

    pickAgent(el, 'builder')

    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    expect(createPromptSessionSpy.mock.calls[0].slice(0, 5)).toEqual([
      '/home/bilko/Projects/alpha',
      'Cut the next release',
      'feature',
      'NewEpicCard',
      'builder',
    ])
    const args = sendSpy.mock.calls[0][0]
    expect(args.prompt.startsWith('You are acting as the "builder" agent: Ships releases end to end.')).toBe(true)

    // INTERACTION EFFECT (session-chat-conversion-into-simplified-chat): the
    // opening prompt sent into chat (args.prompt) and the openingPrompt/
    // sections persisted on the Epic via createPromptSession's 6th/7th args
    // must be the exact same composeEpicIntake output, computed once — never
    // a second, independently re-derived copy.
    const [, , , , , persistedOpeningPrompt, persistedSections] = createPromptSessionSpy.mock.calls[0]
    expect(persistedOpeningPrompt).toBe(args.prompt)
    expect(Array.isArray(persistedSections)).toBe(true)
    const sections = persistedSections as Array<{ kind: string; part?: string; source?: string }>
    expect(sections[0]).toMatchObject({ kind: 'actor', part: 'persona', source: 'builder' })
    expect(sections.some((s) => s.kind === 'mission' && s.part === 'goal')).toBe(true)
  })

  it('leaves the agentType arg undefined and the prompt un-grounded (no actor section) when the Agent Library is empty', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Ship it'))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    expect(createPromptSessionSpy.mock.calls[0].slice(0, 4)).toEqual(['/home/bilko/Projects/alpha', 'Ship it', 'feature', 'NewEpicCard'])
    const [, , , , agentType, , sections] = createPromptSessionSpy.mock.calls[0]
    expect(agentType).toBeUndefined()
    expect((sections as Array<{ kind: string }>).some((s) => s.kind === 'actor')).toBe(false)
  })

  it('derives the Mission pills from the selected persona\'s own tags, and re-derives them when the agent changes', async () => {
    listPersonasSpy.mockResolvedValue([
      { name: 'planner', description: 'Plans.', tools: [], model: 'opus', effort: null, color: null, tags: ['feature', 'bug', 'discussion'], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
      { name: 'builder', description: 'Ships releases.', tools: [], model: null, effort: null, color: null, tags: ['build'], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
      { name: 'page-writer', description: 'Generates pages.', tools: [], model: null, effort: null, color: null, tags: ['project-home-builder'], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})

    expect(el.querySelector('[data-testid="new-epic-kind-feature"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="new-epic-kind-build"]')).toBeNull()

    pickAgent(el, 'builder')
    expect(el.querySelector('[data-testid="new-epic-kind-build"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="new-epic-kind-feature"]')).toBeNull()
    // The invalidated 'feature' pick snaps to the new agent's only mission.
    expect(el.textContent).toContain(agentTagDef('build').description)

    pickAgent(el, 'page-writer')
    expect(el.querySelector('[data-testid="new-epic-kind-project-home-builder"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="new-epic-kind-build"]')).toBeNull()
  })

  it('sends the tag from the selected agent\'s own tags into createPromptSession', async () => {
    listPersonasSpy.mockResolvedValue([
      { name: 'builder', description: 'Ships releases.', tools: [], model: null, effort: null, color: null, tags: ['build'], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')

    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Cut v1'))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    expect(createPromptSessionSpy.mock.calls[0].slice(0, 5)).toEqual([
      '/home/bilko/Projects/alpha', 'Cut v1', 'build', 'NewEpicCard', 'builder',
    ])
  })

  it('shows the Mission blurb from the single global agentTagDef source, never a local copy', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})

    expect(el.textContent).toContain(agentTagDef('feature').description)

    const bugPill = el.querySelector('[data-testid="new-epic-kind-bug"]') as HTMLButtonElement
    act(() => bugPill.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(el.textContent).toContain(agentTagDef('bug').description)

    const discussionPill = el.querySelector('[data-testid="new-epic-kind-discussion"]') as HTMLButtonElement
    act(() => discussionPill.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(el.textContent).toContain(agentTagDef('discussion').description)
  })

  it('flips to the grounding board on "advanced" and back, without losing form state', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Investigate the leak'))

    const toggle = el.querySelector('[data-testid="new-epic-advanced-toggle"]') as HTMLButtonElement
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(el.querySelector('[data-testid="grounding-group-system"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="grounding-group-project"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="grounding-group-local"]')).not.toBeNull()

    const back = el.querySelector('[data-testid="new-epic-flip-to-goal"]') as HTMLButtonElement
    act(() => back.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect((el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement).value).toBe('Investigate the leak')
  })

  it('INTERACTION EFFECT: populates sections on the board-already-computed path (advanced opened before submit), same as the fresh-computed path', async () => {
    // CLAUDE.md requires exactly one grounding-board fetch path — this proves
    // the cached `board` (from opening "advanced") is what composeEpicIntake
    // reads, not a second independent computeGroundingBoard call at submit.
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Investigate the leak'))

    const toggle = el.querySelector('[data-testid="new-epic-advanced-toggle"]') as HTMLButtonElement
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})
    const readTextCallsBeforeSubmit = (window.api.config.readText as ReturnType<typeof vi.fn>).mock.calls.length

    const back = el.querySelector('[data-testid="new-epic-flip-to-goal"]') as HTMLButtonElement
    act(() => back.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    // No second fs/IPC read fired at submit — the cached board was reused.
    expect((window.api.config.readText as ReturnType<typeof vi.fn>).mock.calls.length).toBe(readTextCallsBeforeSubmit)

    const [, , , , , persistedOpeningPrompt, persistedSections] = createPromptSessionSpy.mock.calls[0]
    const inputSection = (persistedSections as Array<{ kind: string; part?: string; text: string }>).find((s) => s.part === 'grounding')
    expect(inputSection).toBeTruthy()
    expect(persistedOpeningPrompt).toContain(inputSection!.text)
  })

  it('truncates a long real persona role/description instead of forcing the row to overflow', async () => {
    // Regression for a real bug: a flex row's children default to
    // min-width:auto, so `truncate` on the role span silently did nothing
    // until the row was given min-w-0 all the way down — with the short mock
    // personas used elsewhere in this file that never showed up, but a real
    // persona like project-home-builder's full-sentence description blew the
    // layout out sideways in the actual app.
    listPersonasSpy.mockResolvedValue([
      {
        name: 'page-writer',
        description:
          "Generates a project's static Project Home/Project Pages from that project's own saved component library and a computed project summary, if that pipeline exists in this repo yet.",
        tools: [],
        model: null,
        effort: null, color: null,
        tags: [], projects: [], action: null, actionLabel: null,
        path: '',
        body: '',
        shadowedIn: [],
      },
    ])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'page-writer')

    const picker = el.querySelector('[data-testid="new-epic-agent-picker"]') as HTMLElement
    const roleSpan = Array.from(picker.querySelectorAll('span')).find((s) => s.textContent?.includes('Generates a project'))
    expect(roleSpan).toBeTruthy()
    expect(roleSpan!.className).toContain('truncate')
  })

  it('defaults the "delegate implementation" injection ON for feature/bug and OFF for discussion, flipping when the tag changes', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const toggle = el.querySelector('[data-testid="new-epic-advanced-toggle"]') as HTMLButtonElement
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    const delegateCheckbox = () =>
      el.querySelector('[data-testid="context-injection-toggle-delegate-implementation"]') as HTMLInputElement
    // Default tag is 'feature' — on by default.
    expect(delegateCheckbox().checked).toBe(true)

    act(() => {
      const back = el.querySelector('[data-testid="new-epic-flip-to-goal"]') as HTMLButtonElement
      back.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const discussionPill = el.querySelector('[data-testid="new-epic-kind-discussion"]') as HTMLButtonElement
    act(() => discussionPill.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})
    expect(delegateCheckbox().checked).toBe(false)

    act(() => {
      const back = el.querySelector('[data-testid="new-epic-flip-to-goal"]') as HTMLButtonElement
      back.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const bugPill = el.querySelector('[data-testid="new-epic-kind-bug"]') as HTMLButtonElement
    act(() => bugPill.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})
    expect(delegateCheckbox().checked).toBe(true)
  })

  it('does not let a later tag change silently override an explicit human toggle of a Context Injection', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const toggle = el.querySelector('[data-testid="new-epic-advanced-toggle"]') as HTMLButtonElement
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})

    const delegateCheckbox = () =>
      el.querySelector('[data-testid="context-injection-toggle-delegate-implementation"]') as HTMLInputElement
    // Default tag 'feature' defaults this on — explicitly turn it OFF.
    expect(delegateCheckbox().checked).toBe(true)
    act(() => {
      delegateCheckbox().click()
    })
    expect(delegateCheckbox().checked).toBe(false)

    // Switching to 'bug' (also normally default-on) must NOT resurrect it —
    // the human's explicit OFF pick survives the tag change.
    act(() => {
      const back = el.querySelector('[data-testid="new-epic-flip-to-goal"]') as HTMLButtonElement
      back.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const bugPill = el.querySelector('[data-testid="new-epic-kind-bug"]') as HTMLButtonElement
    act(() => bugPill.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    act(() => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})
    expect(delegateCheckbox().checked).toBe(false)
  })

  describe('delegation readiness', () => {
    it('shows no warning and leaves the Input line unchanged when every check passes', async () => {
      ;(window.api.app.delegationReadiness as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, checks: [] })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})
      const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
      act(() => setNativeValue(goal, 'Ship it'))
      const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
      act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await act(async () => {})

      expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()
      const [, , , , , , persistedSections] = createPromptSessionSpy.mock.calls[0]
      const inputSection = (persistedSections as Array<{ kind: string; part?: string; text: string }>).find((s) => s.part === 'grounding')
      expect(inputSection!.text).not.toContain('delegation-ready')
      expect(inputSection!.text).toBe('Grounding: Local (working tree, Epic isolation)')
    })

    it('renders a warning naming the failing check and states the gap in the Input line when a check fails', async () => {
      ;(window.api.app.delegationReadiness as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: false,
        checks: [
          { id: 'scheduler-mcp', label: 'Scheduler MCP server registered', ok: false, detail: 'no entry', fix: 'claude mcp add session-manager-scheduler --scope user -- node scripts/scheduler-mcp-server.cjs' },
          { id: 'dev-plugin', label: 'session-manager-dev plugin enabled', ok: true, detail: 'enabled', fix: null },
        ],
      })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      const warning = el.querySelector('[data-testid="delegation-readiness-warning"]')
      expect(warning).not.toBeNull()
      expect(warning!.textContent).toContain('Scheduler MCP server registered')
      expect(warning!.textContent).toContain('claude mcp add session-manager-scheduler')
      // Only the failing check is listed, not the passing one.
      expect(el.querySelector('[data-testid="delegation-readiness-check-dev-plugin"]')).toBeNull()

      const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
      act(() => setNativeValue(goal, 'Ship it'))
      const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
      act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await act(async () => {})

      const [, , , , , , persistedSections] = createPromptSessionSpy.mock.calls[0]
      const inputSection = (persistedSections as Array<{ kind: string; part?: string; text: string }>).find((s) => s.part === 'grounding')
      expect(inputSection!.text).toContain('NOT delegation-ready')
      expect(inputSection!.text).toContain('Scheduler MCP server registered')
    })

    it('renders one row per failing check, however many the probe returns (not hard-coded to 4)', async () => {
      const checks = [
        { id: 'scheduler-mcp', label: 'a', ok: false, detail: 'd', fix: null },
        { id: 'scheduler-mcp-live', label: 'b', ok: false, detail: 'd', fix: null },
        { id: 'scheduler-mcp-project-duplicate', label: 'c', ok: true, warn: true, detail: 'd', fix: null },
        { id: 'dev-plugin', label: 'e', ok: false, detail: 'd', fix: null },
        { id: 'agent-personas', label: 'f', ok: false, detail: 'd', fix: null },
        { id: 'prd-write-guard', label: 'g', ok: false, detail: 'd', fix: null },
      ]
      ;(window.api.app.delegationReadiness as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: false, checks })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      // 5 of the 6 checks are !ok (the duplicate check is a warning, ok:true).
      const failingIds = checks.filter((c) => !c.ok).map((c) => c.id)
      expect(failingIds).toHaveLength(5)
      for (const id of failingIds) {
        expect(el.querySelector(`[data-testid="delegation-readiness-check-${id}"]`)).not.toBeNull()
      }
      expect(el.querySelector('[data-testid="delegation-readiness-check-scheduler-mcp-project-duplicate"]')).toBeNull()
    })

    it('degrades to unknown (no warning, no thrown error) when the probe rejects', async () => {
      ;(window.api.app.delegationReadiness as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'))
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()
      expect(el.querySelector('[data-testid="new-epic-create"]')).not.toBeNull()
    })

    it('does not block Epic creation while a delegation check is failing', async () => {
      ;(window.api.app.delegationReadiness as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: false,
        checks: [{ id: 'scheduler-mcp', label: 'Scheduler MCP server registered', ok: false, detail: 'no entry', fix: 'do X' }],
      })
      const onCreated = vi.fn()
      const el = mount(<NewEpicCard onCreated={onCreated} onCancel={vi.fn()} />)
      await act(async () => {})
      const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
      act(() => setNativeValue(goal, 'Ship it'))
      const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
      expect(create.disabled).toBe(false)
      act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await act(async () => {})
      expect(onCreated).toHaveBeenCalled()
    })

    it('drops the previous project banner and re-probes when the active tab cwd changes', async () => {
      const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
      readinessSpy.mockImplementation(async (cwd: string) => {
        if (cwd === '/home/bilko/Projects/alpha') {
          return {
            ok: false,
            checks: [
              { id: 'prd-write-guard', label: 'PRD write guard hook installed', ok: false, detail: 'missing', fix: `Add a PreToolUse hook to ${cwd}/.claude/settings.json` },
            ],
          }
        }
        return { ok: true, checks: [] }
      })
      useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/alpha' } as never], activeTabId: 't1' })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      expect(readinessSpy).toHaveBeenLastCalledWith('/home/bilko/Projects/alpha')
      const warningBefore = el.querySelector('[data-testid="delegation-readiness-warning"]')
      expect(warningBefore).not.toBeNull()
      expect(warningBefore!.textContent).toContain('/home/bilko/Projects/alpha')

      act(() => {
        useSessions.setState({ tabs: [{ id: 't2', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't2' })
      })
      await act(async () => {})

      expect(readinessSpy).toHaveBeenLastCalledWith('/home/bilko/Projects/beta')
      expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()
    })

    it('renders a Fix it button for a failing destructive-git-guard check; pressing it installs into the effective cwd and re-probes', async () => {
      const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
      const installSpy = window.api.app.installDestructiveGitGuard as ReturnType<typeof vi.fn>
      const prdInstallSpy = window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>
      const failing = {
        ok: false,
        checks: [
          { id: 'prd-write-guard', label: 'PRD-write guard hook installed', ok: true, detail: 'found', fix: null, fixAction: null },
          {
            id: 'destructive-git-guard', label: 'Destructive-git guard hook installed', ok: false,
            detail: 'no guard-destructive-git PreToolUse hook in /home/bilko/Projects/starry-night-ships/.claude/settings.json',
            fix: 'Add a PreToolUse hook matching Bash', fixAction: 'install-destructive-git-guard',
          },
        ],
      }
      readinessSpy.mockResolvedValue(failing)
      useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/starry-night-ships' } as never], activeTabId: 't1' })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      const btn = el.querySelector('[data-testid="delegation-readiness-fix-destructive-git-guard"]') as HTMLButtonElement
      expect(btn).not.toBeNull()
      expect(btn.textContent).toBe('Fix it')
      // Only the failing check gets a button — the passing prd-write-guard does not.
      expect(el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]')).toBeNull()

      // After the install, the re-probe reports green and the banner clears.
      readinessSpy.mockResolvedValue({ ok: true, checks: [] })
      act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await act(async () => {})

      expect(installSpy).toHaveBeenCalledTimes(1)
      expect(installSpy).toHaveBeenCalledWith('/home/bilko/Projects/starry-night-ships')
      expect(prdInstallSpy).not.toHaveBeenCalled()
      // Initial probe + the post-install re-probe, both against the effective cwd.
      expect(readinessSpy).toHaveBeenCalledTimes(2)
      expect(readinessSpy).toHaveBeenLastCalledWith('/home/bilko/Projects/starry-night-ships')
      expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()
    })

    it('renders no Fix it button for a fixAction this renderer does not know, instead of throwing at render', async () => {
      ;(window.api.app.delegationReadiness as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: false,
        checks: [{ id: 'prd-write-guard', label: 'PRD-write guard hook installed', ok: false, detail: 'missing', fix: 'Add it', fixAction: 'install-something-newer' }],
      })
      useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't1' })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})
      expect(el.querySelector('[data-testid="delegation-readiness-check-prd-write-guard"]')).not.toBeNull()
      expect(el.querySelectorAll('[data-testid^="delegation-readiness-fix-"]')).toHaveLength(0)
    })

    it('routes a failing prd-write-guard check through the same installer path to installPrdWriteGuard', async () => {
      const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
      const installSpy = window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>
      readinessSpy.mockResolvedValue({
        ok: false,
        checks: [{ id: 'prd-write-guard', label: 'PRD-write guard hook installed', ok: false, detail: 'missing', fix: 'Add it', fixAction: 'install-prd-write-guard' }],
      })
      useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't1' })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
      expect(btn).not.toBeNull()
      expect(el.querySelector('[data-testid="delegation-readiness-fix-destructive-git-guard"]')).toBeNull()
      act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await act(async () => {})
      expect(installSpy).toHaveBeenCalledWith('/home/bilko/Projects/beta')
      expect(window.api.app.installDestructiveGitGuard).not.toHaveBeenCalled()
    })

    it('fires the probe with the active tab cwd once one is set, after starting with no tabs', async () => {
      const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
      readinessSpy.mockResolvedValue({ ok: true, checks: [] })
      useSessions.setState({ tabs: [], activeTabId: null })
      mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})

      act(() => {
        useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't1' })
      })
      await act(async () => {})

      expect(readinessSpy).toHaveBeenLastCalledWith('/home/bilko/Projects/beta')
    })

    // "Fix it does nothing" — every branch of installGuard must now be
    // self-diagnosing: a console line under a stable prefix, and a toast on
    // every branch (including the two branches that used to be silent or
    // threw: an IPC rejection from an older main with no handler registered,
    // and a preload predating this api method entirely).
    describe('installGuard diagnostics (fix-it-does-nothing)', () => {
      beforeEach(() => { __resetIpcSkewForTests() })

      it('shows exactly one restart toast when an ambient no-handler rejection already raised one', async () => {
        useToast.setState({ toasts: [] } as never)
        expect(handleIpcSkew(new Error("No handler registered for 'ambient:status'"))).toBe(true)
        ;(window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>)
          .mockRejectedValue(new Error("No handler registered for 'app:install-prd-write-guard'"))
        const el = mountWithFailingPrdWriteGuard()
        await act(async () => {})
        const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        await act(async () => {})
        const restart = useToast.getState().toasts.filter((t) => t.message.includes('restart Session Manager'))
        expect(restart).toHaveLength(1)
      })

      function mountWithFailingPrdWriteGuard() {
        const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
        readinessSpy.mockResolvedValue({
          ok: false,
          checks: [{ id: 'prd-write-guard', label: 'PRD-write guard hook installed', ok: false, detail: 'missing', fix: 'Add it', fixAction: 'install-prd-write-guard' }],
        })
        useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't1' })
        return mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      }

      it('shows the explicit restart toast, not a generic error, when the install rejects with "No handler registered"', async () => {
        ;(window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>)
          .mockRejectedValue(new Error("No handler registered for 'app:install-prd-write-guard'"))
        const el = mountWithFailingPrdWriteGuard()
        await act(async () => {})

        const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        await act(async () => {})

        const toasts = useToast.getState().toasts
        expect(toasts.some((t) => t.kind === 'error' && t.message.includes('restart Session Manager'))).toBe(true)
        expect(toasts.some((t) => t.message.includes('No handler registered'))).toBe(false)
        expect(btn.disabled).toBe(false)
        expect(btn.textContent).toBe('Fix it')
      })

      it('shows the same restart toast (never a thrown TypeError) when the preload predates this api method', async () => {
        delete (window.api.app as unknown as { installPrdWriteGuard?: unknown }).installPrdWriteGuard
        const el = mountWithFailingPrdWriteGuard()
        await act(async () => {})

        const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        expect(() => {
          act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        }).not.toThrow()
        await act(async () => {})

        const toasts = useToast.getState().toasts
        expect(toasts.some((t) => t.kind === 'error' && t.message.includes('restart Session Manager'))).toBe(true)
        expect(btn.disabled).toBe(false)
      })

      it('shows an error toast naming the failure (not the restart toast) when install resolves { ok: false }', async () => {
        ;(window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>)
          .mockResolvedValue({ ok: false, action: 'error', error: 'settings.json is not valid JSON' })
        const el = mountWithFailingPrdWriteGuard()
        await act(async () => {})

        const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        await act(async () => {})

        const toasts = useToast.getState().toasts
        expect(toasts.some((t) => t.kind === 'error' && t.message.includes('settings.json is not valid JSON'))).toBe(true)
        expect(toasts.some((t) => t.message.includes('restart Session Manager'))).toBe(false)
        expect(btn.disabled).toBe(false)
      })

      it('shows an info toast and fires a re-probe on success', async () => {
        const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
        ;(window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>)
          .mockResolvedValue({ ok: true, action: 'installed', settingsPath: '/home/bilko/Projects/beta/.claude/settings.json' })
        const el = mountWithFailingPrdWriteGuard()
        await act(async () => {})

        readinessSpy.mockResolvedValue({ ok: true, checks: [] })
        const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        await act(async () => {})

        const toasts = useToast.getState().toasts
        expect(toasts.some((t) => t.kind === 'info' && t.message.includes('PRD-write guard installed'))).toBe(true)
        expect(readinessSpy).toHaveBeenCalledTimes(2)
        expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()
      })

      it('clears `fixing` in the finally branch on a rejected install, leaving the other guard button pressable', async () => {
        const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
        readinessSpy.mockResolvedValue({
          ok: false,
          checks: [
            { id: 'prd-write-guard', label: 'PRD-write guard hook installed', ok: false, detail: 'missing', fix: 'Add it', fixAction: 'install-prd-write-guard' },
            { id: 'destructive-git-guard', label: 'Destructive-git guard hook installed', ok: false, detail: 'missing', fix: 'Add it', fixAction: 'install-destructive-git-guard' },
          ],
        })
        ;(window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'))
        useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't1' })
        const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
        await act(async () => {})

        const prdBtn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        const gitBtn = el.querySelector('[data-testid="delegation-readiness-fix-destructive-git-guard"]') as HTMLButtonElement
        act(() => prdBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        // Mid-flight, both buttons are disabled by the shared `fixing` state.
        expect(gitBtn.disabled).toBe(true)
        await act(async () => {})

        // The `finally` clears `fixing` even though the install rejected.
        expect(prdBtn.disabled).toBe(false)
        expect(gitBtn.disabled).toBe(false)
      })

      it('does not stamp a stale install\'s re-probe result onto a project the user has since switched away from', async () => {
        const readinessSpy = window.api.app.delegationReadiness as ReturnType<typeof vi.fn>
        readinessSpy.mockImplementation(async (cwd: string) =>
          cwd === '/home/bilko/Projects/alpha'
            ? { ok: true, checks: [] }
            : {
                ok: false,
                checks: [{ id: 'prd-write-guard', label: 'PRD-write guard hook installed', ok: false, detail: 'missing', fix: 'Add it', fixAction: 'install-prd-write-guard' }],
              },
        )
        useSessions.setState({ tabs: [{ id: 't1', cwd: '/home/bilko/Projects/beta' } as never], activeTabId: 't1' })
        const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
        await act(async () => {})
        expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).not.toBeNull()

        let resolveInstall!: (v: { ok: boolean; action: string; settingsPath: string }) => void
        ;(window.api.app.installPrdWriteGuard as ReturnType<typeof vi.fn>).mockReturnValue(
          new Promise((resolve) => { resolveInstall = resolve }),
        )
        const btn = el.querySelector('[data-testid="delegation-readiness-fix-prd-write-guard"]') as HTMLButtonElement
        act(() => btn.dispatchEvent(new MouseEvent('click', { bubbles: true })))
        await act(async () => {})

        // The user switches to a DIFFERENT, healthy project while the install
        // against "beta" is still in flight.
        act(() => {
          useSessions.setState({ tabs: [{ id: 't2', cwd: '/home/bilko/Projects/alpha' } as never], activeTabId: 't2' })
        })
        await act(async () => {})
        expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()

        // The stale "beta" install now resolves and re-probes "beta" (still
        // failing) — that result must NOT overwrite the already-correct
        // "alpha" readiness now on screen.
        act(() => { resolveInstall({ ok: true, action: 'installed', settingsPath: '/home/bilko/Projects/beta/.claude/settings.json' }) })
        await act(async () => {})

        expect(el.querySelector('[data-testid="delegation-readiness-warning"]')).toBeNull()
      })
    })
  })

  it('front face shows no model/effort controls; they live in the grounding runtime panel', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const front = el.querySelector('[data-testid="new-epic-front"]') as HTMLElement
    expect(front.querySelector('[data-testid="new-epic-runtime-override"]')).toBeNull()
    expect(front.querySelector('[data-testid="new-epic-model-override"]')).toBeNull()
    expect(front.querySelector('[data-testid="new-epic-effort-override"]')).toBeNull()
    expect(el.querySelector('[data-testid="new-epic-runtime-panel"]')).not.toBeNull()
    expect(el.querySelector('[data-testid="new-epic-runtime-panel"] [data-testid="new-epic-runtime-override"]')).not.toBeNull()
  })

  it('shows the short subtitle with an info tip', async () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const front = el.querySelector('[data-testid="new-epic-front"]') as HTMLElement
    expect(front.textContent).toContain('One goal per Epic — sent as the first message when you start.')
    const info = front.querySelector('[data-testid="new-epic-subtitle-info"]') as HTMLButtonElement
    expect(info).not.toBeNull()
    expect(info.title).toContain('fixed for the life of its session')
  })
})

describe('NewEpicCard per-Epic model / effort override', () => {
  const persona = (name: string, model: string | null, effort: string | null): AgentPersona => ({
    name, description: `${name}.`, tools: [], model, effort, color: null, tags: ['feature'], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [],
  })
  const click = (b: Element) => act(() => { b.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const pick = (el: HTMLElement, group: 'model' | 'effort', label: string) => {
    const btn = Array.from(el.querySelectorAll(`[data-testid="new-epic-${group}-override"] button`)).find((b) => b.textContent === label)
    expect(btn, `${group} option ${label}`).toBeTruthy()
    click(btn!)
  }
  async function mountWithGoal() {
    listPersonasSpy.mockResolvedValue([persona('planner', 'opus', 'high'), persona('builder', 'sonnet', null)])
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'Do the thing'))
    return el
  }
  const submit = async (el: HTMLElement) => {
    click(el.querySelector('[data-testid="new-epic-create"]')!)
    await act(async () => {})
  }
  const createPayload = () => (window.api.promptSessions.create as ReturnType<typeof vi.fn>).mock.calls[0][0]

  it('a default (no override) creation carries no model/effort in the IPC payload', async () => {
    const el = await mountWithGoal()
    pickAgent(el, 'planner')
    expect(el.querySelector('[data-testid="new-epic-model-override"]')!.textContent).toContain('agent: opus')
    await submit(el)
    const payload = createPayload()
    expect('model' in payload).toBe(false)
    expect('effort' in payload).toBe(false)
  })

  it('puts a chosen model and effort into the create payload, using the static lists when the catalog is null', async () => {
    const el = await mountWithGoal()
    pick(el, 'model', 'haiku')
    pick(el, 'effort', 'max')
    await submit(el)
    expect(createPayload()).toMatchObject({ model: 'haiku', effort: 'max' })
  })

  it('re-seeds both controls from the new persona when the agent changes', async () => {
    const el = await mountWithGoal()
    pick(el, 'model', 'haiku')
    pick(el, 'effort', 'max')
    pickAgent(el, 'builder')
    await submit(el)
    const payload = createPayload()
    expect(payload.agentType).toBe('builder')
    expect('model' in payload).toBe(false)
    expect('effort' in payload).toBe(false)
  })

  it('offers the live catalog aliases and effort levels when the catalog resolves', async () => {
    ;(window.api as unknown as { models: unknown }).models = {
      catalog: vi.fn().mockResolvedValue({
        aliases: ['opus', 'sonnet'], models: ['claude-opus-5', 'claude-opus-4-7'], effortLevels: ['low', 'ultra'], settingsEffortLevels: ['low'], availableModels: null,
      }),
    }
    const el = await mountWithGoal()
    await act(async () => {})
    pick(el, 'model', 'opus')
    pick(el, 'model', 'claude-opus-5')
    pick(el, 'effort', 'ultra')
    await submit(el)
    expect(createPayload()).toMatchObject({ model: 'claude-opus-5', effort: 'ultra' })
  })
})

describe('NewEpicCard None agent / None mission / develop loop', () => {
  const persona = (name: string, tags: AgentPersona['tags']): AgentPersona => ({ name, description: `${name}.`, tools: [], model: null, effort: null, color: null, tags, projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] })
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement
  const click = (n: Element) => act(() => n.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  async function mountReady(personas: AgentPersona[]) {
    listPersonasSpy.mockResolvedValue(personas)
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    return el
  }
  async function start(el: HTMLElement, title = '', goal = 'Fix it') {
    if (title) act(() => setNativeValue(q(el, 'new-epic-title') as HTMLInputElement, title))
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, goal))
    click(q(el, 'new-epic-create'))
    await act(async () => {})
  }

  const sw = (el: HTMLElement) => q(el, 'new-epic-just-claude')
  const JC_NOTE = 'Just Claude — no agent, no mission, no develop loop. Your goal is sent as written.'

  it('just Claude: switch sits in the header right before the advanced toggle, on both faces, and the old checkbox is gone', async () => {
    const el = await mountReady([persona('architect', ['feature', 'bug', 'discussion'])])
    const switches = el.querySelectorAll('[data-testid="new-epic-just-claude"]')
    expect(switches.length).toBe(2)
    switches.forEach((s) => {
      expect(s.getAttribute('role')).toBe('switch')
      expect(s.getAttribute('aria-checked')).toBe('false')
      const label = s.nextElementSibling!
      expect(label.textContent).toBe('advanced')
      expect(label.nextElementSibling!.getAttribute('data-testid')).toBe('new-epic-advanced-toggle')
      expect(s.previousElementSibling!.textContent).toBe('just Claude')
    })
    expect(el.querySelector('[data-testid="new-epic-develop-loop"]')).toBeNull()
    expect(el.textContent).not.toContain('Develop loop')
    expect(el.textContent).not.toContain('Off = plain Claude')
  })

  it('just Claude ON hides the pickers, shows the note, and sends the plain payload', async () => {
    const el = await mountReady([persona('architect', ['feature', 'bug', 'discussion'])])
    click(sw(el))
    expect(sw(el).getAttribute('aria-checked')).toBe('true')
    expect(q(el, 'new-epic-agent-picker')).toBeNull()
    expect(el.querySelector('[data-testid^="new-epic-kind-"]')).toBeNull()
    expect(q(el, 'new-epic-mission-description')).toBeNull()
    expect(q(el, 'new-epic-just-claude-note').textContent).toBe(JC_NOTE)
    await start(el, 'My title', 'Do the thing')
    const args = createPromptSessionSpy.mock.calls[0]
    expect(args[2]).toBeUndefined()
    expect(args[4]).toBeUndefined()
    expect(args[7]).toMatchObject({ developLoop: false })
    expect('agentCli' in (args[7] as object)).toBe(false)
    expect(sendSpy.mock.calls[0][0].prompt).toBe('Goal: My title\n\nDo the thing')
  })

  it('just Claude OFF restores the Agent and Mission picked before it was turned on', async () => {
    const el = await mountReady([persona('architect', ['feature', 'bug', 'discussion']), persona('builder', ['build', 'discussion'])])
    pickAgent(el, 'builder')
    click(q(el, 'new-epic-kind-discussion'))
    click(sw(el))
    expect(q(el, 'new-epic-agent-picker')).toBeNull()
    click(sw(el))
    expect(sw(el).getAttribute('aria-checked')).toBe('false')
    expect(q(el, 'new-epic-just-claude-note')).toBeNull()
    expect((q(el, 'new-epic-agent-select') as HTMLSelectElement).value).toBe('builder')
    expect(q(el, 'new-epic-kind-discussion').getAttribute('aria-pressed')).toBe('true')
    await start(el)
    expect(createPromptSessionSpy.mock.calls[0][2]).toBe('discussion')
    expect(createPromptSessionSpy.mock.calls[0][4]).toBe('builder')
    expect('developLoop' in (createPromptSessionSpy.mock.calls[0][7] as object)).toBe(false)
  })

  it('just Claude OFF falls back to claude + feature when the personas loaded only while it was on', async () => {
    let resolve: (v: AgentPersona[]) => void = () => {}
    listPersonasSpy.mockReturnValue(new Promise<AgentPersona[]>((r) => { resolve = r }))
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    click(sw(el))
    await act(async () => { resolve([persona('builder', ['build']), persona('sm', ['feature', 'bug', 'discussion'])]) })
    // The async default must not re-pick a persona while the pickers are hidden.
    expect(q(el, 'new-epic-agent-picker')).toBeNull()
    click(sw(el))
    expect((q(el, 'new-epic-agent-select') as HTMLSelectElement).value).toBe('__none__')
    expect(q(el, 'new-epic-kind-feature').getAttribute('aria-pressed')).toBe('true')
    await start(el)
    expect(createPromptSessionSpy.mock.calls[0][4]).toBeUndefined()
    expect(createPromptSessionSpy.mock.calls[0][2]).toBe('feature')
  })

  it('just Claude manual Agent None + Mission None with the switch off keeps the develop loop on', async () => {
    const el = await mountReady([persona('architect', ['feature', 'bug', 'discussion'])])
    pickAgent(el, '__none__')
    click(q(el, 'new-epic-kind-none'))
    expect(sw(el).getAttribute('aria-checked')).toBe('false')
    await start(el)
    expect(createPromptSessionSpy.mock.calls[0][4]).toBeUndefined()
    expect('developLoop' in (createPromptSessionSpy.mock.calls[0][7] as object)).toBe(false)
  })

  it('default architect + Feature carries no developLoop key', async () => {
    const el = await mountReady([persona('architect', ['feature', 'bug', 'discussion'])])
    await start(el)
    expect('developLoop' in (createPromptSessionSpy.mock.calls[0][7] as object)).toBe(false)
    expect(createPromptSessionSpy.mock.calls[0][2]).toBe('feature')
  })

  describe('save draft / edit mode', () => {
    const architect = { name: 'architect', description: 'plans', tools: [], tags: ['feature'], path: '/a.md', body: '' } as unknown as AgentPersona
    const approveSpy = vi.fn()
    const updateSpy = vi.fn()
    const completedSpy = vi.fn(async () => {})

    function click(el: HTMLElement, id: string) {
      act(() => (el.querySelector(`[data-testid="${id}"]`) as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })))
    }

    async function makeDraft() {
      const { composeEpicIntake } = await import('../../../lib/epicIntake')
      const intake = composeEpicIntake({
        title: 'Draft title',
        goal: 'Draft goal',
        referencePaths: ['/refs/one.png'],
        tag: undefined,
        agentName: 'architect',
        contextInjections: { 'delegate-implementation': false } as never,
      })
      return {
        id: 'draft-1',
        cwd: '/home/bilko/Projects/alpha',
        goalText: intake.goalText,
        claudeSessionId: 'claude-sess-1',
        status: 'proposed',
        createdAt: new Date().toISOString(),
        completedAt: null,
        agentType: 'architect',
        model: 'opus',
        effort: 'high',
        developLoop: false,
        openingPrompt: intake.openingPrompt,
        sections: intake.sections,
        source: 'NewEpicCard',
      } as never
    }

    beforeEach(() => {
      approveSpy.mockClear()
      updateSpy.mockReset()
      updateSpy.mockImplementation(async () => ({}))
      completedSpy.mockClear()
      listPersonasSpy.mockResolvedValue([architect])
      usePromptSessions.setState({ approveProposed: approveSpy, updateProposedDraft: updateSpy, markCompleted: completedSpy } as never)
    })

    it('disables Save draft on empty content', () => {
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      const save = el.querySelector('[data-testid="new-epic-save-draft"]') as HTMLButtonElement
      expect(save.disabled).toBe(true)
      act(() => setNativeValue(el.querySelector('[data-testid="new-epic-title"]') as HTMLInputElement, 'x'))
      expect(save.disabled).toBe(false)
    })

    it('new-mode Save draft mints proposed without approve or send', async () => {
      const onDraftSaved = vi.fn()
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} onDraftSaved={onDraftSaved} />)
      act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'Half-written'))
      click(el, 'new-epic-save-draft')
      await act(async () => {})
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][3]).toBe('NewEpicCard save-draft')
      expect(approveSpy).not.toHaveBeenCalled()
      expect(sendSpy).not.toHaveBeenCalled()
      const created = Object.values(usePromptSessions.getState().sessions)[0]
      expect(created.status).toBe('proposed')
      expect(onDraftSaved).toHaveBeenCalledWith(created.id)
    })

    it('edit mode prefills every field', async () => {
      const draft = await makeDraft()
      const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})
      expect((el.querySelector('[data-testid="new-epic-title"]') as HTMLInputElement).value).toBe('Draft title')
      expect((el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement).value).toBe('Draft goal')
      expect(el.querySelector('[data-testid="new-epic-kind-none"]')?.getAttribute('aria-pressed')).toBe('true')
      // An agent + loop-off draft (old checkbox) reopens with the switch off and the Agent kept.
      expect(el.querySelector('[data-testid="new-epic-just-claude"]')?.getAttribute('aria-checked')).toBe('false')
      expect(el.querySelector('[data-testid="new-epic-agent-picker"]')).not.toBeNull()
      expect(el.querySelector('[data-testid="new-epic-saved-ref"]')?.textContent).toContain('/refs/one.png')
      expect(el.querySelector('[data-testid="new-epic-discard-draft"]')).not.toBeNull()
    })

    it('just Claude draft seeding: a no-agent, no-mission, loop-off draft reopens with the switch on and re-saves plain', async () => {
      const base = (await makeDraft()) as unknown as Record<string, unknown>
      const draft = { ...base, agentType: undefined, tag: undefined } as never
      const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})
      expect(el.querySelector('[data-testid="new-epic-just-claude"]')?.getAttribute('aria-checked')).toBe('true')
      expect(el.querySelector('[data-testid="new-epic-agent-picker"]')).toBeNull()
      expect(el.querySelector('[data-testid="new-epic-just-claude-note"]')).not.toBeNull()
      click(el, 'new-epic-save-draft')
      await act(async () => {})
      expect(updateSpy.mock.calls[0][1]).toMatchObject({ developLoop: false, agentType: null, tag: null, agentCli: null })
    })

    it('just Claude draft seeding: a no-agent draft with the loop on, or on a non-Claude CLI, reopens with the switch off', async () => {
      const base = (await makeDraft()) as unknown as Record<string, unknown>
      for (const over of [{ developLoop: undefined }, { agentCli: 'codex' }]) {
        const el = mount(<NewEpicCard draftEpic={{ ...base, agentType: undefined, tag: undefined, ...over } as never} onCreated={vi.fn()} onCancel={vi.fn()} />)
        await act(async () => {})
        expect(el.querySelector('[data-testid="new-epic-just-claude"]')?.getAttribute('aria-checked')).toBe('false')
        expect(el.querySelector('[data-testid="new-epic-agent-picker"]')).not.toBeNull()
        act(() => root!.unmount())
      }
    })

    it('edit-mode Save calls updateProposedDraft with the saved references and never mints', async () => {
      const draft = await makeDraft()
      const onDraftSaved = vi.fn()
      const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} onDraftSaved={onDraftSaved} />)
      await act(async () => {})
      act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'Draft goal v2'))
      click(el, 'new-epic-save-draft')
      await act(async () => {})
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(updateSpy).toHaveBeenCalledTimes(1)
      const [id, patch] = updateSpy.mock.calls[0] as unknown as [string, { goalText: string; model: string }]
      expect(id).toBe('draft-1')
      expect(patch.goalText).toContain('Draft goal v2')
      expect(patch.goalText).toContain('Reference: /refs/one.png')
      expect(patch.model).toBe('opus')
      expect(onDraftSaved).toHaveBeenCalledWith('draft-1')
    })

    it('Start from a draft approves the same id and sends once', async () => {
      const draft = await makeDraft()
      const onCreated = vi.fn()
      const el = mount(<NewEpicCard draftEpic={draft} onCreated={onCreated} onCancel={vi.fn()} />)
      await act(async () => {})
      click(el, 'new-epic-create')
      await act(async () => {})
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(updateSpy).toHaveBeenCalledTimes(1)
      expect(approveSpy).toHaveBeenCalledWith('draft-1', 'NewEpicCard', expect.objectContaining({ openingPrompt: expect.any(String) }))
      expect(sendSpy).toHaveBeenCalledTimes(1)
      expect(sendSpy.mock.calls[0][0]).toMatchObject({ tabId: 'draft-1', sessionId: 'claude-sess-1' })
      expect(onCreated).toHaveBeenCalledWith('draft-1')
    })

    it('Discard archives the draft', async () => {
      const draft = await makeDraft()
      const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} />)
      click(el, 'new-epic-discard-draft')
      await act(async () => {})
      expect(completedSpy).toHaveBeenCalledWith('draft-1', 'NewEpicCard discard draft')
    })

    it('a failed save toasts and keeps the typed fields', async () => {
      const draft = await makeDraft()
      updateSpy.mockRejectedValue(new Error('disk full'))
      const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => {})
      click(el, 'new-epic-save-draft')
      await act(async () => {})
      expect(useToast.getState().toasts.some((t) => t.kind === 'error' && /disk full/.test(t.message))).toBe(true)
      expect((el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement).value).toBe('Draft goal')
    })
  })

  describe('autosave on switch-out', () => {
    const approveSpy = vi.fn()
    const updateSpy = vi.fn()
    const makeEdit = async () => {
      const { composeEpicIntake } = await import('../../../lib/epicIntake')
      const intake = composeEpicIntake({ title: 'T', goal: 'G', referencePaths: [], tag: undefined, agentName: 'architect', contextInjections: { 'delegate-implementation': false } as never })
      return { id: 'draft-9', cwd: '/home/bilko/Projects/alpha', goalText: intake.goalText, claudeSessionId: 'c9', status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, agentType: 'architect', developLoop: false, openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard' } as never
    }
    const type = (el: HTMLElement, id: string, v: string) => act(() => setNativeValue(el.querySelector(`[data-testid="${id}"]`) as HTMLInputElement, v))
    const click = (el: HTMLElement, id: string) => act(() => (el.querySelector(`[data-testid="${id}"]`) as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })))
    const unmount = async () => { act(() => root!.unmount()); root = createRoot(document.createElement('div')); await act(async () => {}) }

    beforeEach(() => {
      approveSpy.mockClear(); updateSpy.mockReset(); updateSpy.mockImplementation(async () => ({}))
      usePromptSessions.setState({ approveProposed: approveSpy, updateProposedDraft: updateSpy } as never)
    })
    afterEach(() => { vi.useRealTimers() })

    it('unmounting a typed new card saves it once as a draft', async () => {
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      type(el, 'new-epic-title', 'My title'); type(el, 'new-epic-goal', 'My objective')
      await unmount()
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][1]).toContain('My objective')
      expect(createPromptSessionSpy.mock.calls[0][3]).toBe('NewEpicCard autosave')
      expect(approveSpy).not.toHaveBeenCalled()
    })

    it('an empty card mints nothing on unmount', async () => {
      mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      await unmount()
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
    })

    it('Cancel mints nothing', async () => {
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      type(el, 'new-epic-goal', 'discard me')
      click(el, 'new-epic-cancel')
      await unmount()
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
    })

    it('a cwd change saves into the old cwd', async () => {
      useSessions.setState({ tabs: [{ id: 't1', cwd: '/p/one' } as never, { id: 't2', cwd: '/p/two' } as never], activeTabId: 't1' })
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      type(el, 'new-epic-goal', 'typed in one')
      await act(async () => { useSessions.setState({ activeTabId: 't2' }) })
      await act(async () => {})
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][0]).toBe('/p/one')
    })

    it('edit mode: debounce coalesces edits into one update; no call when unchanged', async () => {
      vi.useFakeTimers()
      const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      expect(updateSpy).not.toHaveBeenCalled()
      type(el, 'new-epic-goal', 'a'); type(el, 'new-epic-goal', 'ab'); type(el, 'new-epic-goal', 'abc')
      await act(async () => { await vi.advanceTimersByTimeAsync(799) })
      expect(updateSpy).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(updateSpy).toHaveBeenCalledTimes(1)
      expect((updateSpy.mock.calls[0] as unknown as [string, { goalText: string }])[1].goalText).toContain('abc')
    })

    it('edit mode: unmount flushes a pending change immediately', async () => {
      vi.useFakeTimers()
      const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
      type(el, 'new-epic-goal', 'pending')
      expect(updateSpy).not.toHaveBeenCalled()
      await unmount()
      expect(updateSpy).toHaveBeenCalledTimes(1)
    })

    it('no save lands after Start', async () => {
      vi.useFakeTimers()
      const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
      type(el, 'new-epic-goal', 'edited')
      click(el, 'new-epic-create')
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const afterStart = updateSpy.mock.calls.length
      expect(approveSpy).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      await unmount()
      expect(updateSpy.mock.calls.length).toBe(afterStart)
    })

    describe('edit-mode explicit Save keeps the card live', () => {
      const attach = (el: HTMLElement, path: string) => {
        const fileInput = el.querySelector('[data-testid="new-epic-attach-input"]') as HTMLInputElement
        const file = new File(['x'], 'a.log', { type: 'text/plain' })
        Object.defineProperty(file, 'path', { value: path })
        Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
        act(() => fileInput.dispatchEvent(new Event('change', { bubbles: true })))
      }
      const val = (el: HTMLElement, id: string) => (el.querySelector(`[data-testid="${id}"]`) as HTMLInputElement).value
      const goalOf = (n: number) => (updateSpy.mock.calls[n] as unknown as [string, { goalText: string }])[1].goalText

      it('keeps every field on screen after Save', async () => {
        const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
        await act(async () => {})
        type(el, 'new-epic-title', 'Kept title'); type(el, 'new-epic-goal', 'Kept goal')
        click(el, 'new-epic-save-draft')
        await act(async () => {})
        expect(updateSpy).toHaveBeenCalledTimes(1)
        expect(val(el, 'new-epic-title')).toBe('Kept title')
        expect(val(el, 'new-epic-goal')).toBe('Kept goal')
        expect(el.querySelector('[data-testid="new-epic-just-claude"]')?.getAttribute('aria-checked')).toBe('false')
      })

      it('an edit after Save autosaves exactly once', async () => {
        vi.useFakeTimers()
        const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
        type(el, 'new-epic-goal', 'first')
        click(el, 'new-epic-save-draft')
        await act(async () => { await vi.advanceTimersByTimeAsync(10) })
        expect(updateSpy).toHaveBeenCalledTimes(1)
        type(el, 'new-epic-goal', 'second')
        await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
        expect(updateSpy).toHaveBeenCalledTimes(2)
        expect(goalOf(1)).toContain('second')
        await unmount()
        expect(updateSpy).toHaveBeenCalledTimes(2)
      })

      it('unmount flushes an edit made after Save', async () => {
        vi.useFakeTimers()
        const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
        type(el, 'new-epic-goal', 'first')
        click(el, 'new-epic-save-draft')
        await act(async () => { await vi.advanceTimersByTimeAsync(10) })
        type(el, 'new-epic-goal', 'late')
        await unmount()
        expect(updateSpy).toHaveBeenCalledTimes(2)
        expect(goalOf(1)).toContain('late')
      })

      it('an edit made during the in-flight save is saved afterwards', async () => {
        vi.useFakeTimers()
        let release: () => void = () => {}
        updateSpy.mockImplementationOnce(() => new Promise<object>((r) => { release = () => r({}) }))
        const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
        type(el, 'new-epic-goal', 'first')
        click(el, 'new-epic-save-draft')
        await act(async () => { await vi.advanceTimersByTimeAsync(10) })
        type(el, 'new-epic-goal', 'during')
        await act(async () => { release(); await vi.advanceTimersByTimeAsync(10) })
        await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
        expect(updateSpy).toHaveBeenCalledTimes(2)
        expect(goalOf(1)).toContain('during')
        expect(val(el, 'new-epic-goal')).toBe('during')
      })

      it('two saves with one attachment give one Reference', async () => {
        const el = mount(<NewEpicCard draftEpic={await makeEdit()} onCreated={vi.fn()} onCancel={vi.fn()} />)
        await act(async () => {})
        attach(el, '/dl/a.log')
        click(el, 'new-epic-save-draft')
        await act(async () => {})
        click(el, 'new-epic-save-draft')
        await act(async () => {})
        expect(updateSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
        for (let i = 0; i < updateSpy.mock.calls.length; i++) {
          expect(goalOf(i).split('/dl/a.log').length - 1).toBe(1)
        }
      })

      it('new-mode Save still resets and mints once', async () => {
        const onDraftSaved = vi.fn()
        const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} onDraftSaved={onDraftSaved} />)
        type(el, 'new-epic-goal', 'typed')
        click(el, 'new-epic-save-draft')
        await act(async () => {})
        expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
        expect(val(el, 'new-epic-goal')).toBe('')
        expect(onDraftSaved).toHaveBeenCalledTimes(1)
      })
    })

    it('an autosave failure toasts with the title and does not throw', async () => {
      createPromptSessionSpy.mockRejectedValueOnce(new Error('disk full'))
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
      type(el, 'new-epic-title', 'Keep me'); type(el, 'new-epic-goal', 'x')
      await unmount()
      expect(useToast.getState().toasts.some((t) => t.kind === 'error' && /Keep me/.test(t.message) && /disk full/.test(t.message))).toBe(true)
    })
  })
})

describe('NewEpicCard restore an earlier session', () => {
  const [RESTORE, LONG_PROMPT] = RESTORABLE_FIXTURE
  const ALPHA = '/home/bilko/Projects/alpha'
  const approveSpy = vi.fn()
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`)
  const click = (el: HTMLElement, id: string) => act(() => { (q(el, id) as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const pick = (el: HTMLElement, sessionId: string) => act(() => { (q(el, `restore-session-option-${sessionId}`) as HTMLInputElement).click() })
  const titleOf = (el: HTMLElement) => (q(el, 'new-epic-title') as HTMLInputElement).value
  const goalBox = (el: HTMLElement) => q(el, 'new-epic-goal') as HTMLTextAreaElement
  const createIpcPayload = () => (window.api.promptSessions.create as ReturnType<typeof vi.fn>).mock.calls[0][0]
  async function mountCard(props: Partial<React.ComponentProps<typeof NewEpicCard>> = {}) {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} {...props} />)
    await act(async () => {})
    return el
  }
  async function openAdvanced(el: HTMLElement) {
    click(el, 'new-epic-flip-to-grounding')
    await act(async () => {})
  }
  async function savedDraft(over: Record<string, unknown>) {
    const { composeEpicIntake } = await import('../../../lib/epicIntake')
    const intake = composeEpicIntake({ title: 'Saved', goal: 'Saved goal', referencePaths: [], tag: undefined, agentName: 'architect', contextInjections: { 'delegate-implementation': false } as never })
    return { id: 'draft-r', cwd: ALPHA, goalText: intake.goalText, claudeSessionId: 'claude-own-1', status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, agentType: 'architect', developLoop: false, openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard', ...over } as never
  }

  beforeEach(() => {
    approveSpy.mockClear()
    usePromptSessions.setState({ approveProposed: approveSpy } as never)
  })

  it('renders the panel only while advanced is open, immediately above the Context injections box', async () => {
    // A session already open as a tab is never offered (tab id = claude session id).
    useSessions.setState({ tabs: [{ id: LONG_PROMPT.sessionId, cwd: '/home/bilko/Projects/beta' } as never], activeTabId: null })
    const el = await mountCard()
    expect(q(el, 'new-epic-restore-panel')).toBeNull()
    expect(listRestorableSpy).not.toHaveBeenCalled()

    await openAdvanced(el)

    const panel = q(el, 'new-epic-restore-panel')!
    const heading = Array.from(el.querySelectorAll('div')).find((d) => d.textContent === 'Context injections')
    expect(heading).toBeTruthy()
    expect(panel.compareDocumentPosition(heading!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(panel.nextElementSibling?.firstElementChild).toBe(heading)
    expect(panel.previousElementSibling?.getAttribute('data-testid')).toBe('new-epic-runtime-panel')
    expect(listRestorableSpy).toHaveBeenCalledTimes(1)
    expect(listRestorableSpy).toHaveBeenCalledWith({ cwd: ALPHA })
    expect(q(el, `restore-session-option-${RESTORE.sessionId}`)).not.toBeNull()
    expect(q(el, `restore-session-option-${LONG_PROMPT.sessionId}`)).toBeNull()

    click(el, 'new-epic-flip-to-goal')
    expect(q(el, 'new-epic-restore-panel')).toBeNull()
  })

  it('Start on a picked session creates the Epic on that session and still sends the opening prompt as its next message', async () => {
    const onCreated = vi.fn()
    const el = await mountCard({ onCreated })
    await openAdvanced(el)
    expect((q(el, 'restore-session-option-none') as HTMLInputElement).checked).toBe(true)

    pick(el, RESTORE.sessionId)

    // An empty title takes the session's own; the front face names the pick and re-words the goal.
    expect(titleOf(el)).toBe('Fix the login redirect')
    expect(q(el, 'new-epic-restore-chip')?.textContent).toContain('Fix the login redirect')
    expect(goalBox(el).placeholder).toBe('What should this session do next? Sent as the next message after its history.')
    act(() => setNativeValue(goalBox(el), 'Now add the regression test'))
    click(el, 'new-epic-create')
    await act(async () => {})

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    expect(createPromptSessionSpy.mock.calls[0][3]).toBe('NewEpicCard')
    expect(createPromptSessionSpy.mock.calls[0][7]).toMatchObject({ restoreSessionId: RESTORE.sessionId })
    expect(createIpcPayload().restoreSessionId).toBe(RESTORE.sessionId)
    const created = Object.values(usePromptSessions.getState().sessions)[0]
    expect(created.claudeSessionId).toBe(RESTORE.sessionId)
    expect(approveSpy).toHaveBeenCalledWith(created.id, 'NewEpicCard', undefined)
    expect(sendSpy).toHaveBeenCalledTimes(1)
    const sent = sendSpy.mock.calls[0][0]
    expect(sent).toMatchObject({ tabId: created.id, sessionId: RESTORE.sessionId, cwd: ALPHA })
    expect(sent.prompt).toBe(created.openingPrompt)
    expect(sent.prompt).toContain('Now add the regression test')
    expect(onCreated).toHaveBeenCalledWith(created.id)
    // resetForm dropped the pick with everything else.
    expect(q(el, 'new-epic-restore-chip')).toBeNull()
  })

  it('Start with no pick leaves runtime without restoreSessionId', async () => {
    const el = await mountCard()
    await openAdvanced(el)
    act(() => setNativeValue(goalBox(el), 'A brand-new goal'))
    click(el, 'new-epic-create')
    await act(async () => {})

    const runtime = createPromptSessionSpy.mock.calls[0][7]
    expect(runtime).toBeDefined()
    expect(Object.keys(runtime!)).not.toContain('restoreSessionId')
    expect('restoreSessionId' in createIpcPayload()).toBe(false)
    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(sendSpy.mock.calls[0][0].sessionId).not.toBe(RESTORE.sessionId)
  })

  describe('pending restore pick (import flow)', () => {
    afterEach(() => { usePendingRestore.setState({ pick: null }) })

    it('a pending pick for the card\'s cwd is taken once: chip shown, title filled, restoreSessionId sent on create', async () => {
      usePendingRestore.getState().set({ cwd: ALPHA, session: RESTORE })
      const el = await mountCard()

      expect(usePendingRestore.getState().pick).toBeNull()
      expect(q(el, 'new-epic-restore-chip')?.textContent).toContain('Fix the login redirect')
      expect(titleOf(el)).toBe('Fix the login redirect')
      act(() => setNativeValue(goalBox(el), 'Carry on'))
      click(el, 'new-epic-create')
      await act(async () => {})

      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(createPromptSessionSpy.mock.calls[0][7]).toMatchObject({ restoreSessionId: RESTORE.sessionId })
      expect(createIpcPayload().restoreSessionId).toBe(RESTORE.sessionId)
    })

    it('a pending pick for another cwd is ignored and stays pending', async () => {
      const other = { cwd: '/home/bilko/Projects/beta', session: RESTORE }
      usePendingRestore.getState().set(other)
      const el = await mountCard()

      expect(q(el, 'new-epic-restore-chip')).toBeNull()
      expect(titleOf(el)).toBe('')
      expect(usePendingRestore.getState().pick).toEqual(other)
    })
  })

  it('Save draft carries the pick; the chip clear button goes back to a fresh session and keeps the title', async () => {
    const el = await mountCard({ onDraftSaved: vi.fn() })
    await openAdvanced(el)
    pick(el, LONG_PROMPT.sessionId)
    // No title on that session: its first prompt stands in, capped at 80 chars.
    const prefilled = titleOf(el)
    expect(prefilled.length).toBeLessThanOrEqual(80)
    expect(prefilled.length).toBeGreaterThan(40)
    expect(LONG_PROMPT.firstPrompt.startsWith(prefilled)).toBe(true)

    click(el, 'new-epic-restore-clear')
    expect(q(el, 'new-epic-restore-chip')).toBeNull()
    expect((q(el, 'restore-session-option-none') as HTMLInputElement).checked).toBe(true)
    expect(goalBox(el).placeholder).not.toContain('after its history')
    expect(titleOf(el)).toBe(prefilled)

    // A title that is already there is never overwritten by a later pick.
    pick(el, RESTORE.sessionId)
    expect(titleOf(el)).toBe(prefilled)
    click(el, 'new-epic-save-draft')
    await act(async () => {})

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    expect(createPromptSessionSpy.mock.calls[0][3]).toBe('NewEpicCard save-draft')
    expect(createPromptSessionSpy.mock.calls[0][7]).toMatchObject({ restoreSessionId: RESTORE.sessionId })
    expect(approveSpy).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('leaving the card autosaves the draft on the picked session too', async () => {
    const el = await mountCard()
    await openAdvanced(el)
    pick(el, RESTORE.sessionId)
    act(() => setNativeValue(goalBox(el), 'Keep going from here'))
    act(() => root!.unmount())
    root = createRoot(document.createElement('div'))
    await act(async () => {})

    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    expect(createPromptSessionSpy.mock.calls[0][3]).toBe('NewEpicCard autosave')
    expect(createPromptSessionSpy.mock.calls[0][7]).toMatchObject({ restoreSessionId: RESTORE.sessionId })
  })

  it('edit mode shows a restored draft its adopted session read-only and never lists', async () => {
    const el = await mountCard({ draftEpic: await savedDraft({ claudeSessionId: RESTORE.sessionId, restoredSession: true }) })
    await openAdvanced(el)
    expect(q(el, 'restore-session-readonly-id')?.textContent).toContain(RESTORE.sessionId)
    expect(el.querySelector('[data-testid^="restore-session-option-"]')).toBeNull()
    expect(listRestorableSpy).not.toHaveBeenCalled()
  })

  it('edit mode on a fresh-session draft notes that a saved draft keeps its own session', async () => {
    const el = await mountCard({ draftEpic: await savedDraft({}) })
    await openAdvanced(el)
    expect(q(el, 'restore-session-readonly-note')?.textContent).toMatch(/saved draft keeps its own session/i)
    expect(q(el, 'restore-session-readonly-id')).toBeNull()
    expect(el.querySelector('[data-testid^="restore-session-option-"]')).toBeNull()
    expect(listRestorableSpy).not.toHaveBeenCalled()
  })
})

describe('NewEpicCard agent CLI choice', () => {
  const ALPHA = '/home/bilko/Projects/alpha'
  const planner: AgentPersona = { name: 'planner', description: 'plans', tools: [], model: null, effort: null, color: null, tags: ['feature', 'bug', 'discussion'], projects: [], action: null, actionLabel: null, path: '/a.md', body: '', shadowedIn: [] }
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
  const click = (n: Element) => act(() => { n.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const detectSpy = vi.fn(async () => [
    { id: 'codex', label: 'Codex', installed: true, path: '/usr/bin/codex', version: '1', install: null, docs: 'https://x/codex', login: null },
    { id: 'gemini', label: 'Gemini CLI', installed: false, path: null, version: null, install: 'npm i -g gemini', docs: 'https://x/gemini', login: null },
  ])
  const approveSpy = vi.fn()

  beforeEach(() => {
    ;(window.api as unknown as { agentCli: unknown }).agentCli = { detect: detectSpy }
    detectSpy.mockClear()
    approveSpy.mockClear()
    usePromptSessions.setState({ approveProposed: approveSpy } as never)
    listPersonasSpy.mockResolvedValue([planner])
  })

  async function mountReady(props: Partial<React.ComponentProps<typeof NewEpicCard>> = {}) {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} {...props} />)
    await act(async () => {})
    return el
  }
  async function openAdvanced(el: HTMLElement) {
    click(q(el, 'new-epic-flip-to-grounding')!)
    await act(async () => {})
  }

  it('advanced off renders no CLI picker, no install rows, and never calls detect', async () => {
    const el = await mountReady()
    expect(el.querySelector('[data-testid^="new-epic-agent-cli"]')).toBeNull()
    expect(el.querySelector('[data-testid^="new-epic-agent-cli-install-"]')).toBeNull()
    expect(q(el, 'new-epic-cli-section')).not.toBeNull()
    expect(detectSpy).not.toHaveBeenCalled()
  })

  it('after advanced on the picker sits inside the Runtime panel', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    const panel = q(el, 'new-epic-runtime-panel')!
    const section = q(el, 'new-epic-cli-section')!
    expect(panel.contains(section)).toBe(true)
    expect(panel.firstElementChild!.nextElementSibling).toBe(section) // right after the 'Runtime' heading, before the readout
    expect(section.querySelector('[data-testid="new-epic-agent-cli-option-claude"]')).not.toBeNull()
    expect(q(q(el, 'new-epic-front')!, 'new-epic-agent-cli-option-claude')).toBeNull()
    expect(detectSpy).toHaveBeenCalled()
  })

  it('just Claude locks the CLI to Claude Code in advanced', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    click(q(el, 'new-epic-just-claude')!)
    await act(async () => {})
    const section = q(el, 'new-epic-cli-section')!
    expect(q(section, 'new-epic-agent-cli-source')).toBeNull()
    expect(q(section, 'new-epic-agent-cli-use-default')).toBeNull()
    expect(section.querySelector('[data-testid^="new-epic-agent-cli-option-"]')).toBeNull()
    expect(q(section, 'new-epic-agent-cli-model')).toBeNull()
    expect(q(section, 'new-epic-agent-cli-just-claude')!.textContent).toBe('Claude Code — just Claude is on')
  })

  it('turning just Claude off brings the CLI picker back', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    click(q(el, 'new-epic-just-claude')!)
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-option-codex')).toBeNull()
    click(q(el, 'new-epic-just-claude')!)
    await act(async () => {})
    const section = q(el, 'new-epic-cli-section')!
    expect(q(section, 'new-epic-agent-cli-just-claude')).toBeNull()
    expect(q(section, 'new-epic-agent-cli-source')!.textContent).toBe('Claude Code (default)')
    expect(q(section, 'new-epic-agent-cli-option-codex')).not.toBeNull()
    expect(q(section, 'new-epic-agent-cli-option-claude')!.getAttribute('aria-checked')).toBe('true')
  })

  it('codex shows the front summary line whose change button turns advanced on', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    act(() => setNativeValue(q(el, 'new-epic-agent-cli-model') as HTMLInputElement, 'o3'))
    click(q(el, 'new-epic-advanced-toggle')!)
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-option-codex')).toBeNull()
    const front = q(el, 'new-epic-front')!
    const summary = q(front, 'new-epic-agent-cli-summary')!
    expect(summary.textContent).toContain('Runs on Codex · o3')
    expect(q(front, 'new-epic-agent-cli-model')).toBeNull()
    click(q(summary, 'new-epic-agent-cli-change')!)
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-option-codex')).not.toBeNull()
  })

  it('codex shows the Runtime CLI line instead of the Claude model line', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    expect(q(el, 'new-epic-runtime-cli-line')).toBeNull()
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    expect(q(el, 'new-epic-runtime-cli-line')!.textContent).toBe('Codex · CLI default model')
    act(() => setNativeValue(q(el, 'new-epic-agent-cli-model') as HTMLInputElement, 'gpt-5'))
    expect(q(el, 'new-epic-runtime-cli-line')!.textContent).toBe('Codex · gpt-5')
  })

  it('Claude Code is the default and the create runtime carries neither agentCli key', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    expect(q(el, 'new-epic-agent-cli-option-claude')!.getAttribute('aria-checked')).toBe('true')
    expect(q(el, 'new-epic-agent-cli-model')).toBeNull()
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    click(q(el, 'new-epic-create')!)
    await act(async () => {})
    const runtime = createPromptSessionSpy.mock.calls[0][7] as Record<string, unknown>
    expect('agentCli' in runtime).toBe(false)
    expect('agentCliModel' in runtime).toBe(false)
  })

  it('codex forces the develop loop off, hides restore + runtime override, and sends agentCli + model', async () => {
    const el = await mountReady()
    click(q(el, 'new-epic-flip-to-grounding')!)
    await act(async () => {})
    act(() => { (q(el, `restore-session-option-${RESTORABLE_FIXTURE[0].sessionId}`) as HTMLInputElement).click() })
    expect(q(el, 'new-epic-restore-chip')).not.toBeNull()
    expect(q(el, 'new-epic-runtime-override')).not.toBeNull()

    click(q(el, 'new-epic-agent-cli-option-codex')!)

    // The loop is forced off by the CLI, not by the just Claude switch.
    expect(q(el, 'new-epic-just-claude')!.getAttribute('aria-checked')).toBe('false')
    expect((q(el, 'new-epic-kind-feature') as HTMLButtonElement).disabled).toBe(true)
    expect(q(el, 'new-epic-restore-chip')).toBeNull()
    expect(q(el, 'new-epic-restore-panel')).toBeNull()
    expect(q(el, 'new-epic-runtime-override')).toBeNull()
    const model = q(el, 'new-epic-agent-cli-model') as HTMLInputElement
    expect(model.maxLength).toBe(128)
    act(() => setNativeValue(model, '  gpt-5-codex  '))
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    click(q(el, 'new-epic-create')!)
    await act(async () => {})

    const runtime = createPromptSessionSpy.mock.calls[0][7] as Record<string, unknown>
    expect(runtime).toMatchObject({ agentCli: 'codex', agentCliModel: 'gpt-5-codex', developLoop: false })
    expect('restoreSessionId' in runtime).toBe(false)
  })

  it('codex (loop off) disables loop-requiring missions, snaps a selected one to None, disables delegation and warns', async () => {
    const el = await mountReady()
    pickAgent(el, 'planner')
    expect(q(el, 'new-epic-kind-feature')!.getAttribute('aria-pressed')).toBe('true')
    await openAdvanced(el)
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    const feature = q(el, 'new-epic-kind-feature') as HTMLButtonElement
    expect(feature.disabled).toBe(true)
    expect(feature.title).toBe('Needs the develop loop')
    expect(q(el, 'new-epic-kind-none')!.getAttribute('aria-pressed')).toBe('true')
    expect(q(el, 'new-epic-develop-loop-warning')!.textContent).toContain('planner plans through /develop')
    const deleg = q(el, 'context-injection-toggle-delegate-implementation') as HTMLInputElement
    expect(deleg.disabled).toBe(true)
    expect(deleg.checked).toBe(false)
  })

  it('just Claude ON clears a per-session codex CLI override', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    expect(q(el, 'new-epic-agent-cli-option-codex')!.getAttribute('aria-checked')).toBe('true')
    click(q(el, 'new-epic-just-claude')!)
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-just-claude')!.textContent).toBe('Claude Code — just Claude is on')
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    click(q(el, 'new-epic-create')!)
    await act(async () => {})
    const runtime = createPromptSessionSpy.mock.calls[0][7] as Record<string, unknown>
    expect(runtime).toMatchObject({ developLoop: false })
    expect('agentCli' in runtime).toBe(false)
    expect('agentCliModel' in runtime).toBe(false)
  })

  it('switching back to Claude Code re-enables the loop and drops the model', async () => {
    const el = await mountReady()
    await openAdvanced(el)
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    act(() => setNativeValue(q(el, 'new-epic-agent-cli-model') as HTMLInputElement, 'm'))
    click(q(el, 'new-epic-agent-cli-option-claude')!)
    expect(q(el, 'new-epic-just-claude')!.getAttribute('aria-checked')).toBe('false')
    expect((q(el, 'new-epic-kind-feature') as HTMLButtonElement).disabled).toBe(false)
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    click(q(el, 'new-epic-create')!)
    await act(async () => {})
    const runtime = createPromptSessionSpy.mock.calls[0][7] as Record<string, unknown>
    expect('agentCli' in runtime).toBe(false)
    expect('agentCliModel' in runtime).toBe(false)
  })

  it('edit-draft mode restores agentCli + model from the draft and re-saves them', async () => {
    const { composeEpicIntake } = await import('../../../lib/epicIntake')
    const intake = composeEpicIntake({ title: 'Saved', goal: 'Saved goal', referencePaths: [], tag: undefined, agentName: 'architect', contextInjections: { 'delegate-implementation': false } as never })
    const draft = { id: 'draft-cli', cwd: ALPHA, goalText: intake.goalText, claudeSessionId: 'c-1', status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, agentType: 'architect', developLoop: false, agentCli: 'codex', agentCliModel: 'o3', openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard' } as never
    const updateSpy = vi.fn(async () => {})
    usePromptSessions.setState({ updateProposedDraft: updateSpy } as never)
    const el = await mountReady({ draftEpic: draft, onDraftSaved: vi.fn() })
    expect(q(q(el, 'new-epic-front')!, 'new-epic-agent-cli-summary')!.textContent).toContain('Runs on Codex · o3')
    await openAdvanced(el)
    expect(q(el, 'new-epic-agent-cli-option-codex')!.getAttribute('aria-checked')).toBe('true')
    expect((q(el, 'new-epic-agent-cli-model') as HTMLInputElement).value).toBe('o3')
    click(q(el, 'new-epic-save-draft')!)
    await act(async () => {})
    expect(updateSpy).toHaveBeenCalled()
    expect((updateSpy.mock.calls[0] as unknown[])[1]).toMatchObject({ agentCli: 'codex', agentCliModel: 'o3', developLoop: false })
  })
})

describe('NewEpicCard CLI follows the Actor default', () => {
  const ALPHA = '/home/bilko/Projects/alpha'
  const base: AgentPersona = { name: 'planner', description: 'plans', tools: [], model: null, effort: null, color: null, tags: ['feature', 'bug', 'discussion'], projects: [], action: null, actionLabel: null, path: '/a.md', body: '', shadowedIn: [] }
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
  const click = (n: Element) => act(() => { n.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const detectSpy = vi.fn(async () => [
    { id: 'codex', label: 'Codex', installed: true, path: '/usr/bin/codex', version: '1', install: null, docs: 'https://x/codex', login: null },
    { id: 'gemini', label: 'Gemini CLI', installed: false, path: null, version: null, install: 'npm i -g gemini', docs: 'https://x/gemini', login: null },
  ])

  beforeEach(() => {
    cliDetectPending.on = false
    ;(window.api as unknown as { agentCli: unknown }).agentCli = { detect: detectSpy }
    detectSpy.mockClear()
    usePromptSessions.setState({ approveProposed: vi.fn() } as never)
  })
  afterEach(() => { cliDetectPending.on = false })

  async function mountReady(personas: AgentPersona[], props: Partial<React.ComponentProps<typeof NewEpicCard>> = {}) {
    listPersonasSpy.mockResolvedValue(personas)
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} {...props} />)
    await act(async () => {})
    if (personas.length > 0 && !props.draftEpic) pickAgent(el, personas[0].name)
    await act(async () => {})
    return el
  }
  async function create(el: HTMLElement) {
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    click(q(el, 'new-epic-create')!)
    await act(async () => {})
    return createPromptSessionSpy.mock.calls[0][7] as Record<string, unknown>
  }

  it("persona codex (installed) + o3 creates on codex without opening advanced", async () => {
    const el = await mountReady([{ ...base, agentCli: 'codex', agentCliModel: 'o3' }])
    expect(detectSpy).toHaveBeenCalled()
    expect(q(el, 'new-epic-agent-cli-option-codex')).toBeNull()
    const summary = q(q(el, 'new-epic-front')!, 'new-epic-agent-cli-summary')!
    expect(summary.textContent).toContain("Runs on Codex · o3 — from planner's config")
    expect(q(el, 'new-epic-agent-cli-missing')).toBeNull()
    const runtime = await create(el)
    expect(runtime).toMatchObject({ agentCli: 'codex', agentCliModel: 'o3', developLoop: false })
  })

  it('persona gemini not installed shows the missing warning and sends no agentCli', async () => {
    const el = await mountReady([{ ...base, agentCli: 'gemini', agentCliModel: 'g2' }])
    const warn = q(q(el, 'new-epic-front')!, 'new-epic-agent-cli-missing')!
    expect(warn.getAttribute('data-tone')).toBe('warn')
    expect(warn.textContent).toContain("planner is set to run on Gemini CLI, which isn't installed here — this session runs on Claude Code. Open advanced to install it or pick another CLI.")
    expect(q(el, 'new-epic-agent-cli-summary')).toBeNull()
    const runtime = await create(el)
    expect('agentCli' in runtime).toBe(false)
    expect('agentCliModel' in runtime).toBe(false)
  })

  it('detect pending keeps create + save draft disabled', async () => {
    cliDetectPending.on = true
    const el = await mountReady([{ ...base, agentCli: 'codex' }])
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    const createBtn = q(el, 'new-epic-create') as HTMLButtonElement
    const saveBtn = q(el, 'new-epic-save-draft') as HTMLButtonElement
    expect(createBtn.disabled).toBe(true)
    expect(createBtn.title).toBe('Checking agent CLIs…')
    expect(saveBtn.disabled).toBe(true)
    expect(saveBtn.title).toBe('Checking agent CLIs…')
    click(createBtn)
    await act(async () => {})
    expect(createPromptSessionSpy).not.toHaveBeenCalled()
  })

  it('no persona CLI and advanced off makes no detect call', async () => {
    const el = await mountReady([base])
    expect(detectSpy).not.toHaveBeenCalled()
    expect((q(el, 'new-epic-create') as HTMLButtonElement).title).toBe('Write a goal or attach a file first')
  })

  it('override to Claude Code, then use-default restores codex', async () => {
    const el = await mountReady([{ ...base, agentCli: 'codex', agentCliModel: 'o3' }])
    click(q(el, 'new-epic-flip-to-grounding')!)
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-source')!.textContent).toBe("From planner's config (Home → Agents)")
    expect(q(el, 'new-epic-agent-cli-option-codex')!.getAttribute('aria-checked')).toBe('true')
    expect(q(el, 'new-epic-agent-cli-use-default')).toBeNull()
    click(q(el, 'new-epic-agent-cli-option-claude')!)
    expect(q(el, 'new-epic-agent-cli-source')!.textContent).toBe('Set for this session')
    expect(q(el, 'new-epic-agent-cli-option-claude')!.getAttribute('aria-checked')).toBe('true')
    click(q(el, 'new-epic-agent-cli-use-default')!)
    expect(q(el, 'new-epic-agent-cli-option-codex')!.getAttribute('aria-checked')).toBe('true')
    expect((q(el, 'new-epic-agent-cli-model') as HTMLInputElement).value).toBe('o3')
    // re-picking the persona's CLI carries the persona's model
    click(q(el, 'new-epic-agent-cli-option-claude')!)
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    expect((q(el, 'new-epic-agent-cli-model') as HTMLInputElement).value).toBe('o3')
    const runtime = await create(el)
    expect(runtime).toMatchObject({ agentCli: 'codex', agentCliModel: 'o3' })
  })

  it('an agent change clears an override', async () => {
    const el = await mountReady([base, { ...base, name: 'builder' }])
    click(q(el, 'new-epic-flip-to-grounding')!)
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-source')!.textContent).toBe('Claude Code (default)')
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    expect(q(el, 'new-epic-agent-cli-source')!.textContent).toBe('Set for this session')
    pickAgent(el, 'builder')
    await act(async () => {})
    expect(q(el, 'new-epic-agent-cli-source')!.textContent).toBe('Claude Code (default)')
    expect(q(el, 'new-epic-agent-cli-option-claude')!.getAttribute('aria-checked')).toBe('true')
  })

  it("a draft saved with agentCli codex re-saves codex when the persona has no agentCli", async () => {
    const { composeEpicIntake } = await import('../../../lib/epicIntake')
    const intake = composeEpicIntake({ title: 'Saved', goal: 'Saved goal', referencePaths: [], tag: undefined, agentName: 'architect', contextInjections: { 'delegate-implementation': false } as never })
    const draft = { id: 'draft-cli2', cwd: ALPHA, goalText: intake.goalText, claudeSessionId: 'c-2', status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, agentType: 'architect', developLoop: false, agentCli: 'codex', openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard' } as never
    const updateSpy = vi.fn(async () => {})
    usePromptSessions.setState({ updateProposedDraft: updateSpy } as never)
    const el = await mountReady([base], { draftEpic: draft, onDraftSaved: vi.fn() })
    click(q(el, 'new-epic-save-draft')!)
    await act(async () => {})
    expect(updateSpy).toHaveBeenCalled()
    expect((updateSpy.mock.calls[0] as unknown[])[1]).toMatchObject({ agentCli: 'codex', agentCliModel: null })
  })
})

describe('NewEpicCard context packs', () => {
  const architect: AgentPersona = { name: 'architect', description: 'plans', tools: [], model: null, effort: null, color: null, tags: ['feature', 'bug', 'discussion'], projects: [], action: null, actionLabel: null, path: '/a.md', body: '', shadowedIn: [] }
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
  const click = (n: Element) => act(() => { n.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  const PACKS = [
    { id: 'apple-swift-core', label: 'Apple / Swift core', description: 'Swift + SwiftUI best practices', requires: {}, hasLaws: true },
    { id: 'a11y', label: 'Accessibility', description: 'WCAG checks', requires: {}, hasLaws: false },
  ]
  const packsListSpy = vi.fn(async () => ({ ok: true as const, packs: PACKS }))

  beforeEach(() => {
    packsListSpy.mockClear()
    packsListSpy.mockResolvedValue({ ok: true, packs: PACKS })
    ;(window.api as unknown as { packs: unknown }).packs = { list: packsListSpy }
    ;(window.api as unknown as { agentCli: unknown }).agentCli = {
      detect: vi.fn(async () => [
        { id: 'codex', label: 'Codex', installed: true, path: '/usr/bin/codex', version: '1', install: null, docs: 'https://x/codex', login: null },
      ]),
    }
    usePromptSessions.setState({ approveProposed: vi.fn() } as never)
    listPersonasSpy.mockResolvedValue([architect])
  })

  async function mountAdvanced() {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    click(q(el, 'new-epic-flip-to-grounding')!)
    await act(async () => {})
    return el
  }
  async function create(el: HTMLElement) {
    act(() => setNativeValue(q(el, 'new-epic-goal') as HTMLTextAreaElement, 'Do it'))
    click(q(el, 'new-epic-create')!)
    await act(async () => {})
    return createPromptSessionSpy.mock.calls[0]
  }

  it('lists packs (default off) after the injection toggles; a ticked pack is sent on create, never in the prompt', async () => {
    const el = await mountAdvanced()
    expect(packsListSpy).toHaveBeenCalledTimes(1)
    const box = q(el, 'new-epic-pack-apple-swift-core') as HTMLInputElement
    expect(box).not.toBeNull()
    expect(box.checked).toBe(false)
    expect(q(el, 'new-epic-packs')!.textContent).toContain('Swift + SwiftUI best practices')
    const lastInjection = q(el, 'context-injection-toggle-delegate-implementation')!
    expect(lastInjection.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    act(() => { box.click() })
    const call = await create(el)
    const runtime = call[7] as Record<string, unknown>
    expect(runtime.packs).toEqual(['apple-swift-core'])
    expect(String(call[5])).not.toContain('apple-swift-core')
    expect(JSON.stringify(call[6])).not.toContain('apple-swift-core')
  })

  it('sends no packs key when nothing is ticked', async () => {
    const el = await mountAdvanced()
    expect(q(el, 'new-epic-pack-apple-swift-core')).not.toBeNull()
    const runtime = (await create(el))[7] as Record<string, unknown>
    expect('packs' in runtime).toBe(false)
  })

  it('a non-Claude CLI shows no pack checkboxes and sends no packs', async () => {
    const el = await mountAdvanced()
    act(() => { (q(el, 'new-epic-pack-apple-swift-core') as HTMLInputElement).click() })
    click(q(el, 'new-epic-agent-cli-option-codex')!)
    await act(async () => {})
    expect(el.querySelector('[data-testid^="new-epic-pack-"]')).toBeNull()
    const runtime = (await create(el))[7] as Record<string, unknown>
    expect('packs' in runtime).toBe(false)
  })

  it('a reopened draft restores its packs and edit-mode Save re-sends them', async () => {
    const updateSpy = vi.fn(async () => ({}))
    usePromptSessions.setState({ updateProposedDraft: updateSpy } as never)
    const { composeEpicIntake } = await import('../../../lib/epicIntake')
    const intake = composeEpicIntake({ title: 'T', goal: 'G', referencePaths: [], tag: undefined, agentName: 'architect', contextInjections: {} as never })
    const draft = {
      id: 'draft-p', cwd: '/home/bilko/Projects/alpha', goalText: intake.goalText, claudeSessionId: 'c-p',
      status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, agentType: 'architect',
      openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard', packs: ['a11y'],
    } as never
    const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} onDraftSaved={vi.fn()} />)
    await act(async () => {})
    click(q(el, 'new-epic-flip-to-grounding')!)
    await act(async () => {})
    expect((q(el, 'new-epic-pack-a11y') as HTMLInputElement).checked).toBe(true)
    expect((q(el, 'new-epic-pack-apple-swift-core') as HTMLInputElement).checked).toBe(false)
    click(q(el, 'new-epic-save-draft')!)
    await act(async () => {})
    expect((updateSpy.mock.calls[0] as unknown as [string, { packs: unknown }])[1].packs).toEqual(['a11y'])
  })

  it('renders nothing when the catalog is empty or the call fails', async () => {
    packsListSpy.mockResolvedValue({ ok: true, packs: [] })
    let el = await mountAdvanced()
    expect(q(el, 'new-epic-packs')).toBeNull()
    act(() => root?.unmount()); container?.remove()
    packsListSpy.mockRejectedValue(new Error('boom'))
    el = await mountAdvanced()
    expect(q(el, 'new-epic-packs')).toBeNull()
  })
})

describe('NewEpicCard explicit project default Agent', () => {
  const CWD = '/home/bilko/Projects/alpha'
  const PREFS = `${CWD}/session-manager-operations/ui-prefs/prefs.json`
  const mk = (name: string): AgentPersona => ({ name, description: 'x', tools: [], model: null, effort: null, color: null, tags: [], projects: [], action: null, actionLabel: null, path: '', body: '', shadowedIn: [] })
  const lib = () => listPersonasSpy.mockResolvedValue([mk('sm'), mk('dev-lead'), mk('builder')])
  const cfg = () => (window as unknown as { api: { config: { readJson: ReturnType<typeof vi.fn>; writeJson: ReturnType<typeof vi.fn> } } }).api.config
  const prefsWith = (defaultEpicAgent: string) => cfg().readJson.mockResolvedValue({ exists: true, raw: '', data: { defaultEpicAgent }, parseError: null, mtimeMs: 0, error: null })
  const sel = (el: HTMLElement, n: string) => el.querySelector(`[data-testid="new-epic-agent-${n}"]`)?.getAttribute('data-selected')
  const wroteDefault = () => cfg().writeJson.mock.calls.some(([, data]) => data && 'defaultEpicAgent' in data)
  const start = async (el: HTMLElement) => {
    const goal = el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement
    act(() => setNativeValue(goal, 'Do the thing'))
    const create = el.querySelector('[data-testid="new-epic-create"]') as HTMLButtonElement
    act(() => create.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => {})
  }

  it('(a) opens with the project\'s last agent selected', async () => {
    lib(); prefsWith('dev-lead')
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(cfg().readJson).toHaveBeenCalledWith(PREFS)
    expect(sel(el, 'dev-lead')).toBe('true')
  })

  it('(b) a last agent missing from the library falls back to claude (none), not sm', async () => {
    lib(); prefsWith('ghost')
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(sel(el, 'none')).toBe('true')
    expect(sel(el, 'sm')).toBe('false')
  })

  it('(c) no pref -> claude (none); create sends agentType undefined', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(sel(el, 'none')).toBe('true')
    expect(sel(el, 'sm')).toBe('false')
    await start(el)
    expect(createPromptSessionSpy.mock.calls[0][4]).toBeUndefined()
  })

  it('(ac-1) creating with sm does not make sm the default: reopen -> plain claude', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'sm')
    await start(el)
    expect(createPromptSessionSpy.mock.calls[0][4]).toBe('sm')
    expect(wroteDefault()).toBe(false)
    act(() => root!.unmount())
    container!.remove()
    const reopened = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(sel(reopened, 'none')).toBe('true')
  })

  it('(ac-2) Make default saves the agent, a later open preselects it, clearing returns to claude', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')
    const box = () => el.querySelector('[data-testid="new-epic-agent-make-default"]') as HTMLInputElement
    expect(box().checked).toBe(false)
    act(() => box().click())
    await act(async () => {})
    expect(cfg().writeJson).toHaveBeenLastCalledWith(PREFS, expect.objectContaining({ defaultEpicAgent: 'builder' }), 'ui-prefs')
    expect(box().checked).toBe(true)
    act(() => root!.unmount())
    container!.remove()
    prefsWith('builder')
    const reopened = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(sel(reopened, 'builder')).toBe('true')
    const box2 = reopened.querySelector('[data-testid="new-epic-agent-make-default"]') as HTMLInputElement
    expect(box2.checked).toBe(true)
    act(() => box2.click())
    await act(async () => {})
    expect(cfg().writeJson).toHaveBeenLastCalledWith(PREFS, expect.objectContaining({ defaultEpicAgent: null }), 'ui-prefs')
    act(() => root!.unmount())
    container!.remove()
    cfg().readJson.mockResolvedValue({ exists: true, raw: '', data: { defaultEpicAgent: null }, parseError: null, mtimeMs: 0, error: null })
    const third = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(sel(third, 'none')).toBe('true')
  })

  it('old lastEpicAgent key is ignored', async () => {
    lib()
    cfg().readJson.mockResolvedValue({ exists: true, raw: '', data: { lastEpicAgent: 'dev-lead' }, parseError: null, mtimeMs: 0, error: null })
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    expect(sel(el, 'none')).toBe('true')
  })

  it('(d) a manual pick before readJson resolves is kept', async () => {
    lib()
    let resolve!: (v: unknown) => void
    cfg().readJson.mockReturnValue(new Promise((r) => { resolve = r }))
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')
    await act(async () => { resolve({ exists: true, raw: '', data: { defaultEpicAgent: 'dev-lead' }, parseError: null, mtimeMs: 0, error: null }) })
    expect(sel(el, 'builder')).toBe('true')
    expect(sel(el, 'dev-lead')).not.toBe('true')
  })

  it('(e) Start with a non-architect agent records nothing', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')
    await start(el)
    expect(wroteDefault()).toBe(false)
  })

  it('(g) a persona-list refresh does not re-read prefs.json', async () => {
    lib(); prefsWith('dev-lead')
    let fire: () => void = () => {}
    const w = window as unknown as { api: { agents: { onChanged?: (cb: () => void) => () => void } } }
    w.api.agents.onChanged = (cb) => { fire = cb; return () => {} }
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const reads = () => cfg().readJson.mock.calls.filter((c) => c[0] === PREFS).length
    expect(reads()).toBe(1)
    await act(async () => { fire() })
    await act(async () => {})
    expect(listPersonasSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(reads()).toBe(1)
    expect(sel(el, 'dev-lead')).toBe('true')
  })

  it('(h) personas resolving after readJson still select the remembered agent', async () => {
    prefsWith('dev-lead')
    let resolve!: (v: AgentPersona[]) => void
    listPersonasSpy.mockReturnValue(new Promise<AgentPersona[]>((r) => { resolve = r }))
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    await act(async () => { resolve([mk('sm'), mk('dev-lead'), mk('builder')]) })
    expect(sel(el, 'dev-lead')).toBe('true')
  })

  it('(i) just Claude turned ON before readJson resolves keeps Agent None', async () => {
    lib()
    let resolve!: (v: unknown) => void
    cfg().readJson.mockReturnValue(new Promise((r) => { resolve = r }))
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const sw = el.querySelector('[data-testid="new-epic-just-claude"]') as HTMLElement
    act(() => sw.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await act(async () => { resolve({ exists: true, raw: '', data: { defaultEpicAgent: 'dev-lead' }, parseError: null, mtimeMs: 0, error: null }) })
    expect(sel(el, 'dev-lead')).not.toBe('true')
    expect(sel(el, 'sm')).not.toBe('true')
  })

  const clickId = (el: HTMLElement, id: string) => act(() => (el.querySelector(`[data-testid="${id}"]`) as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })))

  it('(g2) new-mode Save draft with a non-architect Agent never records defaultEpicAgent', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')
    act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'Half-written'))
    clickId(el, 'new-epic-save-draft')
    await act(async () => {})
    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    expect(wroteDefault()).toBe(false)
  })

  it('(h2) autosave on switch-out with a non-architect Agent never records defaultEpicAgent', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')
    act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'typed then left'))
    act(() => root!.unmount())
    root = createRoot(document.createElement('div'))
    await act(async () => {})
    expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
    expect(createPromptSessionSpy.mock.calls[0][3]).toBe('NewEpicCard autosave')
    expect(wroteDefault()).toBe(false)
  })

  it('(i2) edit-mode Save draft never records defaultEpicAgent', async () => {
    lib()
    const { composeEpicIntake } = await import('../../../lib/epicIntake')
    const intake = composeEpicIntake({ title: 'T', goal: 'G', referencePaths: [], tag: undefined, agentName: 'builder', contextInjections: { 'delegate-implementation': false } as never })
    const draft = { id: 'draft-7', cwd: CWD, goalText: intake.goalText, claudeSessionId: 'c7', status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, agentType: 'builder', developLoop: false, openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard' } as never
    const updateSpy = vi.fn(async () => ({}))
    usePromptSessions.setState({ updateProposedDraft: updateSpy } as never)
    const el = mount(<NewEpicCard draftEpic={draft} onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    act(() => setNativeValue(el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement, 'G v2'))
    clickId(el, 'new-epic-save-draft')
    await act(async () => {})
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(wroteDefault()).toBe(false)
  })

  it('(j) after Start with builder the reset card returns to the saved default (none) without a new prefs read', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    pickAgent(el, 'builder')
    // A card re-read after Start would pick this different stored value (the write's own merge-read is harmless).
    prefsWith('dev-lead')
    await start(el)
    await act(async () => {})
    expect(wroteDefault()).toBe(false)
    expect((el.querySelector('[data-testid="new-epic-goal"]') as HTMLTextAreaElement).value).toBe('')
    expect(sel(el, 'none')).toBe('true')
    expect(sel(el, 'architect')).not.toBe('true')
    expect(sel(el, 'dev-lead')).not.toBe('true')
  })

  it('(f) Start under just Claude writes nothing', async () => {
    lib()
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    const sw = el.querySelector('[data-testid="new-epic-just-claude"]') as HTMLElement
    act(() => sw.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await start(el)
    expect(createPromptSessionSpy).toHaveBeenCalled()
    expect(cfg().writeJson).not.toHaveBeenCalled()
  })
})

describe('NewEpicCard own-copy note', () => {
  const ALPHA = '/home/bilko/Projects/alpha'
  const BETA = '/home/bilko/Projects/beta'
  const [RESTORE] = RESTORABLE_FIXTURE
  type Answer = { disabled: boolean; isolatable?: boolean }
  const ISOLATED: Answer = { disabled: false, isolatable: true }
  const noteText = (name: string) =>
    `This session works in its own copy of ${name}. Your folder changes only when the session's work is merged. To work in the folder itself, turn that off in Claude config, Settings, Epic isolation.`
  const note = (el: HTMLElement) => el.querySelector('[data-testid="new-epic-own-copy-note"]')
  const clickId = (el: HTMLElement, id: string) =>
    act(() => { el.querySelector(`[data-testid="${id}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })

  function stubLookup(impl: (payload: { cwd: string }) => Promise<Answer>) {
    const spy = vi.fn(impl)
    ;(window.api.promptSessions as unknown as { getWorktreeDisabled: unknown }).getWorktreeDisabled = spy
    return spy
  }
  /** One hand-settled answer per cwd. */
  function stubDeferred() {
    const settle: Record<string, (a: Answer) => void> = {}
    stubLookup(({ cwd }) => new Promise((resolve) => { settle[cwd] = resolve }))
    return settle
  }
  async function mountCard(props: Partial<React.ComponentProps<typeof NewEpicCard>> = {}) {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} {...props} />)
    await act(async () => {})
    return el
  }
  async function pickProject(el: HTMLElement, cwd: string) {
    const select = el.querySelector('[data-testid="new-prompt-cwd"]') as HTMLSelectElement
    act(() => {
      select.value = cwd
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => {})
  }

  afterEach(() => { usePendingRestore.setState({ pick: null }) })

  it('shows the line when the session will be isolated', async () => {
    const spy = stubLookup(async () => ISOLATED)
    const el = await mountCard()
    expect(spy).toHaveBeenCalledWith({ cwd: ALPHA })
    expect(note(el)?.textContent).toBe(noteText('alpha'))
  })

  it.each<[string, Answer]>([
    ['isolation is switched off', { disabled: true, isolatable: true }],
    ['the folder is not isolatable', { disabled: false, isolatable: false }],
    ['main does not answer isolatable', { disabled: false }],
  ])('is absent when %s', async (_name, answer) => {
    const spy = stubLookup(async () => answer)
    const el = await mountCard()
    expect(spy).toHaveBeenCalled()
    expect(note(el)).toBeNull()
  })

  it('is absent when the call fails or the API method is missing', async () => {
    const spy = stubLookup(async () => { throw new Error('boom') })
    const failed = await mountCard()
    expect(spy).toHaveBeenCalled()
    expect(note(failed)).toBeNull()
    act(() => root!.unmount())
    container!.remove()

    delete (window.api.promptSessions as unknown as { getWorktreeDisabled?: unknown }).getWorktreeDisabled
    expect(note(await mountCard())).toBeNull()
  })

  it('is absent while restoring an earlier session and back once the pick is cleared', async () => {
    stubLookup(async () => ISOLATED)
    usePendingRestore.getState().set({ cwd: ALPHA, session: RESTORE })
    const el = await mountCard()
    expect(el.querySelector('[data-testid="new-epic-restore-chip"]')).not.toBeNull()
    expect(note(el)).toBeNull()
    clickId(el, 'new-epic-restore-clear')
    expect(note(el)).not.toBeNull()
  })

  it('is absent for a saved draft that already adopted an earlier session', async () => {
    stubLookup(async () => ISOLATED)
    const draft = { id: 'draft-own', cwd: ALPHA, goalText: 'G', claudeSessionId: RESTORE.sessionId, status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, source: 'NewEpicCard' }
    const restored = await mountCard({ draftEpic: { ...draft, restoredSession: true } as never })
    expect(note(restored)).toBeNull()
    act(() => root!.unmount())
    container!.remove()

    expect(note(await mountCard({ draftEpic: draft as never }))).not.toBeNull()
  })

  it('stays when a restore pick is ignored by a non-Claude CLI', async () => {
    stubLookup(async () => ISOLATED)
    ;(window.api as unknown as { agentCli: unknown }).agentCli = {
      detect: vi.fn().mockResolvedValue([
        { id: 'codex', label: 'Codex', installed: true, path: '/usr/bin/codex', version: '1', install: null, docs: 'https://x/codex', login: null },
      ]),
    }
    usePendingRestore.getState().set({ cwd: ALPHA, session: RESTORE })
    const el = await mountCard()
    expect(note(el)).toBeNull()
    clickId(el, 'new-epic-flip-to-grounding')
    await act(async () => {})
    clickId(el, 'new-epic-agent-cli-option-codex')
    expect(note(el)?.textContent).toBe(noteText('alpha'))
  })

  it('re-evaluates on a project change', async () => {
    const spy = stubLookup(async ({ cwd }) => ({ disabled: false, isolatable: cwd === BETA }))
    const el = await mountCard()
    expect(note(el)).toBeNull()
    await pickProject(el, BETA)
    expect(spy).toHaveBeenLastCalledWith({ cwd: BETA })
    expect(note(el)?.textContent).toBe(noteText('beta'))
    await pickProject(el, ALPHA)
    expect(note(el)).toBeNull()
  })

  it('is hidden while the answer for the current project is pending, also on returning to an earlier one', async () => {
    const settle = stubDeferred()
    const el = await mountCard()
    expect(note(el)).toBeNull()
    await act(async () => settle[ALPHA](ISOLATED))
    expect(note(el)).not.toBeNull()

    await pickProject(el, BETA)
    expect(note(el)).toBeNull()
    await pickProject(el, ALPHA)
    expect(note(el)).toBeNull()
  })

  it('ignores a late answer for the previous project', async () => {
    const settle = stubDeferred()
    const el = await mountCard()
    await pickProject(el, BETA)
    await act(async () => settle[BETA]({ disabled: true, isolatable: false }))
    await act(async () => settle[ALPHA](ISOLATED))
    expect(note(el)).toBeNull()
  })
})

describe('NewEpicCard long text', () => {
  const updateSpy = vi.fn(async () => ({}))
  const OVER = 'x'.repeat(34_512)
  const OVER_MESSAGE = 'This prompt is 34,512 characters. A session can start with at most 20,000, so shorten it or attach the long part as a file.'
  const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement
  const goalBox = (el: HTMLElement) => q(el, 'new-epic-goal') as HTMLTextAreaElement
  const type = (el: HTMLElement, v: string) => act(() => setNativeValue(goalBox(el), v))
  const click = async (el: HTMLElement, id: string) => {
    act(() => { q(el, id).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await act(async () => {})
  }
  const errors = () => useToast.getState().history.filter((t) => t.kind === 'error').map((t) => t.message)
  const draft = () => {
    const intake = composeEpicIntake({ title: '', goal: 'G' })
    return { id: 'draft-long', cwd: '/home/bilko/Projects/alpha', goalText: intake.goalText, claudeSessionId: 'c-long', status: 'proposed', createdAt: new Date().toISOString(), completedAt: null, openingPrompt: intake.openingPrompt, sections: intake.sections, source: 'NewEpicCard' } as never
  }
  function paste(target: HTMLElement, text: string, files: File[] = []) {
    const e = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(e, 'clipboardData', { value: { files, getData: () => text } })
    act(() => { target.dispatchEvent(e) })
    return e
  }

  beforeEach(() => {
    updateSpy.mockClear()
    usePromptSessions.setState({ updateProposedDraft: updateSpy } as never)
  })
  afterEach(() => { vi.useRealTimers() })

  it('GOAL_TEXT_MAX_CHARS matches the goalText limit main enforces', async () => {
    // @ts-ignore -- CommonJS main module, no types
    const { schemas } = await import('../../../../main/ipcSchemas.cjs')
    const parse = (n: number) => schemas.promptSessionsCreateEpic.safeParse({ cwd: '/p', goalText: 'x'.repeat(n) }).success
    expect(parse(GOAL_TEXT_MAX_CHARS)).toBe(true)
    expect(parse(GOAL_TEXT_MAX_CHARS + 1)).toBe(false)
  })

  it('a long paste in the goal becomes a tray item and leaves the goal text unchanged', () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    type(el, 'Fix this crash')
    expect(paste(goalBox(el), OVER).defaultPrevented).toBe(true)
    expect(q(el, 'new-epic-attach-tray').textContent).toContain('pasted-text.txt')
    expect(goalBox(el).value).toBe('Fix this crash')
  })

  it('files win over text in the goal, and the title input never attaches text', () => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    expect(paste(q(el, 'new-epic-title'), OVER).defaultPrevented).toBe(false)
    expect(q(el, 'new-epic-attach-tray')).toBeNull()
    paste(goalBox(el), OVER, [new File(['x'], 'shot.log', { type: 'text/plain' })])
    expect(q(el, 'new-epic-attach-tray').textContent).toContain('shot.log')
    expect(q(el, 'new-epic-attach-tray').textContent).not.toContain('pasted-text.txt')
  })

  it.each(['new-epic-create', 'new-epic-save-draft'])('over the limit, %s shows one plain toast and keeps the text', async (button) => {
    const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} />)
    await act(async () => {})
    type(el, OVER)
    await click(el, button)
    expect(errors()).toEqual([OVER_MESSAGE])
    expect(goalBox(el).value).toBe(OVER)
    expect(createPromptSessionSpy).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('auto-save reports an over-limit draft once until it has been back under the limit', async () => {
    vi.useFakeTimers()
    const el = mount(<NewEpicCard draftEpic={draft()} onCreated={vi.fn()} onCancel={vi.fn()} />)
    const pause = () => act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    for (const extra of ['', 'a', 'ab', 'abc']) {
      type(el, OVER + extra)
      await pause()
    }
    expect(errors()).toHaveLength(1)
    expect(errors()[0]).toContain(OVER_MESSAGE)
    expect(updateSpy).not.toHaveBeenCalled()

    // One edit back under the limit must be saved, even right after a failed save.
    type(el, 'short again')
    await pause()
    expect(updateSpy).toHaveBeenCalledTimes(1)

    type(el, OVER)
    await pause()
    expect(errors()).toHaveLength(2)
  })

  it('leaving the card over the limit reports the lost edits once more', async () => {
    vi.useFakeTimers()
    const el = mount(<NewEpicCard draftEpic={draft()} onCreated={vi.fn()} onCancel={vi.fn()} />)
    for (const extra of ['', 'a']) {
      type(el, OVER + extra)
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    }
    expect(errors()).toHaveLength(1)
    act(() => root!.unmount())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(errors()).toHaveLength(2)
    expect(errors()[1]).toContain('Could not auto-save draft')
    expect(errors()[1]).toContain(OVER_MESSAGE)
  })

  describe('start from an attached file', () => {
    const LOG = 'crash line\n'.repeat(800).slice(0, 8000)
    const HINT = 'Write a goal or attach a file first'
    const ATTACHMENTS = '/home/bilko/Projects/alpha/session-manager-operations/prompt-sessions/attachments/'
    const saveBinary = vi.fn(async (_path: string, _base64: string, _writer: string): Promise<{ ok: boolean; error?: string }> => ({ ok: true }))
    const start = (el: HTMLElement) => q(el, 'new-epic-create') as HTMLButtonElement
    // Reading the pasted File takes real event-loop turns, not only microtasks.
    const clickAndSettle = async (el: HTMLElement, id: string) => {
      await click(el, id)
      await vi.waitFor(async () => {
        await act(async () => {})
        expect(start(el).textContent).toBe('Start Session')
      })
    }
    const openCard = async (props: Partial<React.ComponentProps<typeof NewEpicCard>> = {}) => {
      const el = mount(<NewEpicCard onCreated={vi.fn()} onCancel={vi.fn()} {...props} />)
      await act(async () => {})
      return el
    }

    beforeEach(() => {
      saveBinary.mockReset()
      saveBinary.mockResolvedValue({ ok: true })
      ;(window.api as unknown as { files: unknown }).files = { saveBinary }
    })

    it('a long paste into an empty card starts one session from the saved file', async () => {
      const el = await openCard()
      paste(goalBox(el), LOG)
      expect(start(el).disabled).toBe(false)
      await clickAndSettle(el, 'new-epic-create')

      expect(errors()).toEqual([])
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      expect(sendSpy).toHaveBeenCalledTimes(1)
      const [savedPath, base64] = saveBinary.mock.calls[0]
      expect(savedPath.startsWith(ATTACHMENTS)).toBe(true)
      expect(savedPath.endsWith('-pasted-text.txt')).toBe(true)
      expect(atob(base64)).toBe(LOG)
      expect(createPromptSessionSpy.mock.calls[0][1]).toBe(`Start with the attached file: pasted-text.txt.\n\nReference: ${savedPath}`)
    })

    it('names every attached file when there are several', async () => {
      const el = await openCard()
      paste(goalBox(el), LOG)
      paste(goalBox(el), '', [new File(['x'], 'shot.log', { type: 'text/plain' })])
      await clickAndSettle(el, 'new-epic-create')
      expect(createPromptSessionSpy.mock.calls[0][1]).toMatch(/^Start with the attached files: pasted-text\.txt, shot\.log\.\n\nReference: /)
    })

    it('a typed goal is sent without the added sentence', async () => {
      const el = await openCard()
      type(el, 'Fix this crash')
      paste(goalBox(el), LOG)
      await clickAndSettle(el, 'new-epic-create')
      expect(createPromptSessionSpy.mock.calls[0][1]).toBe(`Fix this crash\n\nReference: ${saveBinary.mock.calls[0][0]}`)
    })

    it('Save draft with only a file never adds the sentence', async () => {
      const el = await openCard()
      paste(goalBox(el), LOG)
      await clickAndSettle(el, 'new-epic-save-draft')
      expect(createPromptSessionSpy).toHaveBeenCalledTimes(1)
      const goalText = createPromptSessionSpy.mock.calls[0][1]
      expect(goalText).toContain(`Reference: ${saveBinary.mock.calls[0][0]}`)
      expect(goalText).not.toContain('Start with the attached')
    })

    it.each([
      ['new-epic-create', ''],
      ['new-epic-create', 'Fix this crash'],
      ['new-epic-save-draft', ''],
      ['new-epic-save-draft', 'Fix this crash'],
    ])('a failed file save stops %s with goal "%s" and keeps the card', async (button, text) => {
      saveBinary.mockResolvedValue({ ok: false, error: 'disk full' })
      const onCreated = vi.fn()
      const el = await openCard({ onCreated })
      type(el, text)
      paste(goalBox(el), LOG)
      await clickAndSettle(el, button)

      expect(errors()).toEqual(['Failed to save attachment "pasted-text.txt": disk full'])
      expect(createPromptSessionSpy).not.toHaveBeenCalled()
      expect(sendSpy).not.toHaveBeenCalled()
      expect(onCreated).not.toHaveBeenCalled()
      expect(goalBox(el).value).toBe(text)
      expect(q(el, 'new-epic-attach-tray').textContent).toContain('pasted-text.txt')
    })

    it.each(['new-epic-create', 'new-epic-save-draft'])('a failed file save leaves a reopened draft unchanged on %s', async (button) => {
      saveBinary.mockResolvedValue({ ok: false, error: 'disk full' })
      const el = await openCard({ draftEpic: draft() })
      paste(goalBox(el), LOG)
      await clickAndSettle(el, button)
      expect(errors()).toEqual(['Failed to save attachment "pasted-text.txt": disk full'])
      expect(updateSpy).not.toHaveBeenCalled()
      expect(sendSpy).not.toHaveBeenCalled()
    })

    it('auto-save still saves the text when the file cannot be saved', async () => {
      saveBinary.mockResolvedValue({ ok: false, error: 'disk full' })
      const el = await openCard()
      type(el, 'Fix this crash')
      paste(goalBox(el), LOG)
      act(() => root!.unmount())
      await vi.waitFor(() => expect(createPromptSessionSpy).toHaveBeenCalledTimes(1))
      expect(createPromptSessionSpy.mock.calls[0][1]).toBe('Fix this crash')
    })

    it('an empty card keeps Start disabled and says why', async () => {
      const el = await openCard()
      expect(start(el).disabled).toBe(true)
      expect(start(el).title).toBe(HINT)
      type(el, 'Fix this crash')
      expect(start(el).disabled).toBe(false)
      expect(start(el).title).toBe('')
    })

    it('a reopened draft with one saved reference and no text can start', async () => {
      const approveSpy = vi.fn()
      usePromptSessions.setState({ approveProposed: approveSpy } as never)
      const intake = composeEpicIntake({ title: '', goal: '', referencePaths: ['/refs/logs/crash.log'] })
      const draftEpic = { ...(draft() as object), goalText: intake.goalText, openingPrompt: intake.openingPrompt, sections: intake.sections } as never
      const el = await openCard({ draftEpic })
      expect(goalBox(el).value).toBe('')
      expect(start(el).disabled).toBe(false)
      await clickAndSettle(el, 'new-epic-create')
      expect(updateSpy).toHaveBeenCalledWith('draft-long', expect.objectContaining({
        goalText: 'Start with the attached file: crash.log.\n\nReference: /refs/logs/crash.log',
      }), 'NewEpicCard')
      expect(approveSpy).toHaveBeenCalledTimes(1)
      expect(sendSpy).toHaveBeenCalledTimes(1)
    })
  })
})
