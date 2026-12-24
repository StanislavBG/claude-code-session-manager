// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { EpicsWorkspace } from '../EpicsWorkspace'
import { usePromptSessions, type PromptSession } from '../../../state/promptSessions'
import { useEpicsPrefs } from '../../../state/epicsPrefs'
import { useChat } from '../../../state/chat'
import { useScheduleState } from '../../../state/scheduleState'
import { useEpicUsage } from '../../../state/epicUsage'
import { useSessionSelection } from '../../../state/sessionSelection'
import { useSessions, type SessionTab } from '../../../state/sessions'
import { flushAsync } from '../../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'
import { composeEpicIntake } from '../../../lib/epicIntake'
import { useLayout } from '../../../state/layout'
import { useToast } from '../../../state/toast'
import { __resetIpcSkewForTests, RESTART_REQUIRED_MESSAGE } from '../../../lib/ipcSkew'

const CWD = '/home/bilko/Projects/alpha'
const TAB: SessionTab = {
  id: 'tab-alpha', sessionId: 'tab-alpha', label: 'alpha', cwd: CWD, pid: null,
  status: 'dormant', exitCode: null, startupCommand: null, presetId: null, generation: 0,
}

vi.mock('../../../lib/useKnownProjects', () => ({
  useKnownProjects: () => ({
    projects: [{ cwd: CWD, name: 'alpha', encoded: '-home-bilko-Projects-alpha', encodedIds: ['-home-bilko-Projects-alpha'], sessionCount: 0, sizeBytes: 0, lastSession: 0, details: {} }],
    rows: [], enriched: {}, loading: false, resolving: false,
  }),
}))

let focusErr: Error = new Error('boom')
function installApi() {
  const api = {
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    pty: { kill: vi.fn() },
    chat: {
      cancel: vi.fn().mockResolvedValue(undefined),
      run: vi.fn().mockResolvedValue(undefined),
      onQueued: vi.fn(() => () => {}),
      onRunStarted: vi.fn(() => () => {}),
      onOutput: vi.fn(() => () => {}),
      onToolUse: vi.fn(() => () => {}),
      onComplete: vi.fn(() => () => {}),
      onNeedsInput: vi.fn(() => () => {}),
      onError: vi.fn(() => () => {}),
      onNotice: vi.fn(() => () => {}),
      onExternalSend: vi.fn(() => () => {}),
    },
    transcripts: { pathFor: vi.fn().mockResolvedValue('/tmp/t.jsonl'), usageFor: vi.fn().mockResolvedValue({}) },
    epicDelegationStats: { get: vi.fn().mockResolvedValue({ prdsQueued: 0, inlineEdits: 0 }) },
    config: {
      readText: vi.fn().mockResolvedValue({ exists: true, text: '', mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true, mtimeMs: 0 }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: 'not found' }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    ambient: { reportFocus: vi.fn().mockRejectedValue(focusErr) },
    schedule: { listPrds: vi.fn().mockResolvedValue([]) },
    promptSessions: {
      create: fakePromptSessionsCreate(),
      onEventAppended: vi.fn(),
      writeArchive: vi.fn().mockResolvedValue({ ok: true }),
    },
  }
  ;(window as unknown as { api: typeof api }).api = api
}

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(el))
  return container
}

function epic(id: string, extra: Partial<PromptSession> = {}): PromptSession {
  const intake = composeEpicIntake({
    title: `Title ${id}`,
    goal: `Goal ${id}`,
    referencePaths: [],
    tag: undefined,
    agentName: undefined,
    contextInjections: {} as never,
  } as never)
  return {
    id, cwd: CWD, goalText: intake.goalText, claudeSessionId: `claude-${id}`, status: 'proposed',
    createdAt: new Date().toISOString(), completedAt: null, openingPrompt: intake.openingPrompt,
    sections: intake.sections, source: 'NewEpicCard', ...extra,
  } as never
}

const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null

beforeEach(() => {
  usePromptSessions.setState({ sessions: {}, events: {} })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  useEpicsPrefs.setState({ pins: {}, group: 'status', sort: 'recent', compact: false, hydrated: true, pinsCwd: null })
  useChat.setState({ chats: {}, hydratedTabs: {} })
  useScheduleState.setState({ snapshot: null })
  useEpicUsage.setState({ usage: {} })
  useSessions.setState({ tabs: [TAB], activeTabId: TAB.id })
  installApi()
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  container = null
  root = null
  delete (window as unknown as { api?: unknown }).api
})

function selectRow(el: HTMLElement, text: string) {
  const row = Array.from(el.querySelectorAll('[data-testid="epic-queue-row"]')).find((r) => r.textContent?.includes(text))
  expect(row).toBeTruthy()
  act(() => row!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
}

const restart = () => useToast.getState().toasts.filter((t) => t.message === RESTART_REQUIRED_MESSAGE).length

describe('EpicsWorkspace focus report IPC skew', () => {
  beforeEach(() => { __resetIpcSkewForTests(); useToast.setState({ toasts: [] } as never) })
  it('no-handler rejection raises one restart toast', async () => {
    focusErr = new Error('No handler registered for ambient:focus-report')
    installApi()
    usePromptSessions.setState({ sessions: { d1: epic('d1'), d2: epic('d2') } })
    const el = mount(<EpicsWorkspace />)
    selectRow(el, 'Title d1')
    await act(async () => { await flushAsync() })
    selectRow(el, 'Title d2')
    await act(async () => { await flushAsync() })
    expect((window as any).api.ambient.reportFocus).toHaveBeenCalled()
    expect(restart()).toBe(1)
  })
  it('other rejection stays silent', async () => {
    focusErr = new Error('boom')
    installApi()
    usePromptSessions.setState({ sessions: { d1: epic('d1') } })
    const el = mount(<EpicsWorkspace />)
    selectRow(el, 'Title d1')
    await act(async () => { await flushAsync() })
    expect((window as any).api.ambient.reportFocus).toHaveBeenCalled()
    expect(restart()).toBe(0)
  })
})
