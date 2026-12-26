// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { NeedsYouSection } from '../Home'
import { EpicsWorkspace } from '../../epics/EpicsWorkspace'
import { buildNeedsYouRows, type NeedsYouRow } from '../../../lib/homeNeedsYou'
import type { NavKey } from '../../../lib/navKey'
import { takePendingPromptSessionId } from '../../../lib/promptSessionDeepLink'
import { usePromptSessions, type PromptSession } from '../../../state/promptSessions'
import { useSessionSelection } from '../../../state/sessionSelection'
import { useSessions, type SessionTab } from '../../../state/sessions'

// The real workspace owns the deep-link listener under test; its panes do not matter here.
vi.mock('../../layout/SidebarSessions', () => ({ SidebarSessions: () => null }))
vi.mock('../../epics/EpicDetail', () => ({ EpicDetail: () => null, liveWorktreeDir: () => undefined }))
vi.mock('../../epics/EpicComposer', () => ({ EpicComposer: () => null, canCompose: () => false }))
vi.mock('../../epics/EpicApprovalBar', () => ({ EpicApprovalBar: () => null }))
vi.mock('../../epics/NewEpicCard', () => ({ NewEpicCard: () => null }))
vi.mock('../../../lib/useEpicList', () => ({
  useEpicSync: () => {},
  useEpicListData: () => ({ epics: [], snapshots: {}, events: {} }),
}))

const ALPHA = '/home/user/Projects/alpha'
const BETA = '/home/user/Projects/beta'
const EPIC = 'epic-beta'

const tab = (id: string, cwd: string): SessionTab => ({
  id, sessionId: id, label: id, cwd, pid: null,
  status: 'dormant', exitCode: null, startupCommand: null, presetId: null, generation: 0,
})

const proposedRow = () =>
  buildNeedsYouRows({ [EPIC]: { id: EPIC, cwd: BETA, goalText: 'Score signals' } }, {}, [])[0]
const needsInputRow = () =>
  buildNeedsYouRows({}, {
    [EPIC]: { ticketHistory: [{ id: 't1', tabId: EPIC, cwd: BETA, status: 'needs-input', text: 'which port?' }] },
  }, [])[0]

/** Mounts a dormant active tab's workspace the way TerminalStage does while Home is on top. */
function Stage() {
  const active = useSessions((s) => s.tabs.find((t) => t.id === s.activeTabId))
  return active ? <EpicsWorkspace key={active.id} cwd={active.cwd} /> : null
}

let container: HTMLDivElement
let root: Root
let onNavigate: ReturnType<typeof vi.fn<(k: NavKey) => void>>
/** Active project folder at the moment Home navigated. */
let cwdAtNavigate: string | undefined

const activeCwd = () => {
  const { tabs, activeTabId } = useSessions.getState()
  return tabs.find((t) => t.id === activeTabId)?.cwd
}

async function openSession(row: NeedsYouRow, withStage = false) {
  await act(async () => {
    root.render(
      <>
        <NeedsYouSection rows={[row]} onNavigate={onNavigate} />
        {withStage && <Stage />}
      </>,
    )
  })
  await act(async () => { container.querySelector('button')!.click() })
  const open = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Open session')
  await act(async () => { open!.click() })
}

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = {}
  takePendingPromptSessionId()
  cwdAtNavigate = undefined
  onNavigate = vi.fn(() => { cwdAtNavigate = activeCwd() })
  useSessionSelection.setState({ selectedByCwd: {}, newOpenByCwd: {} })
  usePromptSessions.setState({
    sessions: { [EPIC]: { id: EPIC, cwd: BETA, goalText: 'Score signals', status: 'proposed' } as PromptSession },
    events: {},
  })
  useSessions.setState({ tabs: [tab('tab-alpha', ALPHA)], activeTabId: 'tab-alpha' })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  takePendingPromptSessionId()
  usePromptSessions.setState({ sessions: {}, events: {} })
  useSessions.setState({ tabs: [], activeTabId: null })
  delete (window as unknown as { api?: unknown }).api
})

describe.each([
  ['proposed-epic', proposedRow],
  ['needs-input', needsInputRow],
] as const)('Needs you > Open session on a %s row', (kind, makeRow) => {
  it('adds one tab for a project with no open tab, activates it, then goes to Sessions', async () => {
    const row = makeRow()
    expect(row.kind).toBe(kind)
    await openSession(row)
    expect(useSessions.getState().tabs.map((t) => t.cwd)).toEqual([ALPHA, BETA])
    expect(activeCwd()).toBe(BETA)
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(onNavigate).toHaveBeenCalledWith('terminal')
    expect(cwdAtNavigate).toBe(BETA)
    expect(takePendingPromptSessionId()).toBe(EPIC)
  })

  it('activates the existing tab and adds none', async () => {
    useSessions.setState({ tabs: [tab('tab-alpha', ALPHA), tab('tab-beta', BETA)], activeTabId: 'tab-alpha' })
    await openSession(makeRow())
    expect(useSessions.getState().tabs.map((t) => t.id)).toEqual(['tab-alpha', 'tab-beta'])
    expect(useSessions.getState().activeTabId).toBe('tab-beta')
    expect(onNavigate).toHaveBeenCalledWith('terminal')
    expect(cwdAtNavigate).toBe(BETA)
  })

  it("selects the session under its own project while another project's workspace is mounted", async () => {
    await openSession(makeRow(), true)
    expect(useSessionSelection.getState().selectedByCwd[BETA]).toBe(EPIC)
    expect(useSessionSelection.getState().selectedByCwd[ALPHA] ?? null).toBeNull()
  })
})

it('a row with no project folder leaves the tabs alone and still opens the session', async () => {
  await openSession({ ...proposedRow(), cwd: undefined })
  expect(useSessions.getState().tabs.map((t) => t.id)).toEqual(['tab-alpha'])
  expect(useSessions.getState().activeTabId).toBe('tab-alpha')
  expect(takePendingPromptSessionId()).toBe(EPIC)
  expect(onNavigate).toHaveBeenCalledWith('terminal')
})
