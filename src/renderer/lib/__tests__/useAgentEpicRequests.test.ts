import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { approveAndStart, toastError, toastInfo } = vi.hoisted(() => ({ approveAndStart: vi.fn(), toastError: vi.fn(), toastInfo: vi.fn() }))
vi.mock('../inboundAutoApprove', () => ({ approveAndStart }))
vi.mock('../../state/toast', () => ({ toast: { error: toastError, info: toastInfo } }))

import { usePromptSessions, type PromptSession } from '../../state/promptSessions'
import { useChat, type TabChat } from '../../state/chat'
import { createAgentEpicRequestHandler, AGENT_REQUEST_TTL_MS, type AgentEpicRequest } from '../useAgentEpicRequests'

const markCompleted = vi.fn(async () => {})
const hydrate = vi.fn(async (_cwd: string): Promise<void> => {})
const ACTIONS: AgentEpicRequest['action'][] = ['complete', 'approve', 'discard']

function seed(status: string): void {
  usePromptSessions.setState({
    sessions: { e1: { id: 'e1', cwd: '/p', status, title: 'T', claudeSessionId: 'e1' } as unknown as PromptSession },
    markCompleted,
    hydrate,
  } as never)
}
function setRunning(running: boolean): void {
  useChat.setState({ chats: { e1: { running, queuedPosition: 0 } as unknown as TabChat } })
}
const req = (action: AgentEpicRequest['action'], epicId = 'e1'): AgentEpicRequest => ({ action, cwd: '/p', epicId, claudeSessionId: epicId })
/** Let a pending hydrate and its follow-up settle. */
const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0) }

beforeEach(() => {
  vi.useFakeTimers()
  approveAndStart.mockReset(); toastError.mockReset(); toastInfo.mockReset(); markCompleted.mockClear()
  hydrate.mockReset(); hydrate.mockImplementation(async () => {})
  useChat.setState({ chats: {} })
})
afterEach(() => vi.useRealTimers())

describe.each(ACTIONS)('agent request %s', (action) => {
  const status = action === 'approve' ? 'proposed' : 'active'

  it('runs at once when idle', () => {
    seed(status)
    createAgentEpicRequestHandler().handle(req(action))
    expect(approveAndStart).toHaveBeenCalledTimes(action === 'approve' ? 1 : 0)
    expect(markCompleted.mock.calls).toEqual(action === 'approve' ? [] : [['e1', action === 'complete' ? 'agent' : 'agent discard']])
  })

  it('waits for a busy run, then runs once it ends', () => {
    seed(status); setRunning(true)
    createAgentEpicRequestHandler().handle(req(action))
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    setRunning(false)
    expect(approveAndStart.mock.calls.map((c) => c[1])).toEqual(action === 'approve' ? ['agent'] : [])
    expect(markCompleted.mock.calls).toEqual(action === 'approve' ? [] : [['e1', action === 'complete' ? 'agent' : 'agent discard']])
  })

  it('drops after 10 minutes with a toast', () => {
    seed(status); setRunning(true)
    createAgentEpicRequestHandler().handle(req(action))
    vi.advanceTimersByTime(AGENT_REQUEST_TTL_MS)
    expect(toastError).toHaveBeenCalledTimes(1)
    setRunning(false)
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
  })

  it('drops when the Epic status changes', () => {
    seed(status); setRunning(true)
    createAgentEpicRequestHandler().handle(req(action))
    seed('completed')
    expect(toastError).toHaveBeenCalledTimes(1)
    setRunning(false)
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
  })

  it('shows one info toast naming an unknown Epic and runs nothing', async () => {
    seed(status)
    const h = createAgentEpicRequestHandler()
    h.handle(req(action, 'nope')); await settle()
    h.handle(req(action, 'nope')); await settle()
    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo.mock.calls[0][0]).toContain('"nope"')
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
  })

  it('loads the project of an unknown session first, then runs once', async () => {
    seed(status)
    const loaded = usePromptSessions.getState().sessions
    usePromptSessions.setState({ sessions: {} } as never)
    let done = (): void => {}
    hydrate.mockImplementation(() => new Promise<void>((resolve) => {
      done = () => { usePromptSessions.setState({ sessions: loaded } as never); resolve() }
    }))
    const h = createAgentEpicRequestHandler()
    h.handle(req(action)); h.handle(req(action))
    expect(hydrate.mock.calls).toEqual([['/p']])
    await settle()
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    done()
    h.handle(req(action)) // in the store now, but the first request has not resumed yet
    await settle()
    expect(approveAndStart).toHaveBeenCalledTimes(action === 'approve' ? 1 : 0)
    expect(markCompleted).toHaveBeenCalledTimes(action === 'approve' ? 0 : 1)
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('still waits for a busy chat after loading', async () => {
    seed(status); setRunning(true)
    const loaded = usePromptSessions.getState().sessions
    usePromptSessions.setState({ sessions: {} } as never)
    hydrate.mockImplementation(async () => { usePromptSessions.setState({ sessions: loaded } as never) })
    createAgentEpicRequestHandler().handle(req(action))
    await settle()
    expect(approveAndStart.mock.calls.length + markCompleted.mock.calls.length).toBe(0)
    setRunning(false)
    expect(approveAndStart.mock.calls.length + markCompleted.mock.calls.length).toBe(1)
  })

  it('runs nothing when disposed while loading', async () => {
    seed(status)
    const loaded = usePromptSessions.getState().sessions
    usePromptSessions.setState({ sessions: {} } as never)
    hydrate.mockImplementation(async () => { usePromptSessions.setState({ sessions: loaded } as never) })
    const h = createAgentEpicRequestHandler()
    h.handle(req(action)); h.handle(req(action, 'nope'))
    h.dispose()
    await settle()
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('ignores a duplicate pending request', () => {
    seed(status); setRunning(true)
    const h = createAgentEpicRequestHandler()
    h.handle(req(action)); h.handle(req(action))
    setRunning(false)
    expect(approveAndStart).toHaveBeenCalledTimes(action === 'approve' ? 1 : 0)
    expect(markCompleted).toHaveBeenCalledTimes(action === 'approve' ? 0 : 1)
  })
})

describe('agent request complete-waiting', () => {
  const waiting = (note?: string): AgentEpicRequest => ({ ...req('complete-waiting'), ...(note ? { note } : {}) })

  it('completes an idle session with requireMerge and the note', () => {
    seed('active')
    createAgentEpicRequestHandler().handle(waiting('Only outside waits are left.'))
    expect(markCompleted.mock.calls).toEqual([['e1', 'auto-close', { requireMerge: true, note: 'Only outside waits are left.' }]])
  })

  it('is dropped silently on a busy chat and leaves nothing pending', () => {
    seed('active'); setRunning(true)
    const h = createAgentEpicRequestHandler()
    h.handle(waiting())
    vi.advanceTimersByTime(AGENT_REQUEST_TTL_MS)
    setRunning(false)
    expect(markCompleted).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
    expect(toastInfo).not.toHaveBeenCalled()
    h.handle(waiting())
    expect(markCompleted).toHaveBeenCalledTimes(1)
  })

  it.each(['proposed', 'completed'])('does nothing for a %s session', (status) => {
    seed(status)
    createAgentEpicRequestHandler().handle(waiting())
    expect(markCompleted).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })
})

describe('unknown-Epic toast re-arm', () => {
  it('toasts once per unknown id; a known Y does not re-arm X; X loaded then removed re-arms', async () => {
    seed('active')
    const h = createAgentEpicRequestHandler()
    h.handle(req('complete', 'X')); await settle()
    h.handle(req('complete', 'X')); await settle()
    expect(toastInfo).toHaveBeenCalledTimes(1)
    h.handle(req('complete', 'e1'))
    h.handle(req('complete', 'X')); await settle()
    expect(toastInfo).toHaveBeenCalledTimes(1)
    usePromptSessions.setState({ sessions: { X: { id: 'X', cwd: '/p', status: 'active', title: 'T', claudeSessionId: 'X' } as unknown as PromptSession } } as never)
    h.handle(req('complete', 'X'))
    usePromptSessions.setState({ sessions: {} } as never)
    h.handle(req('complete', 'X')); await settle()
    expect(toastInfo).toHaveBeenCalledTimes(2)
  })
})
