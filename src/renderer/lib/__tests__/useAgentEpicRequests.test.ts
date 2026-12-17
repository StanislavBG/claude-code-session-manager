import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { approveAndStart, toastError, toastInfo } = vi.hoisted(() => ({ approveAndStart: vi.fn(), toastError: vi.fn(), toastInfo: vi.fn() }))
vi.mock('../inboundAutoApprove', () => ({ approveAndStart }))
vi.mock('../../state/toast', () => ({ toast: { error: toastError, info: toastInfo } }))

import { usePromptSessions, type PromptSession } from '../../state/promptSessions'
import { useChat, type TabChat } from '../../state/chat'
import { createAgentEpicRequestHandler, AGENT_REQUEST_TTL_MS, type AgentEpicRequest } from '../useAgentEpicRequests'

const markCompleted = vi.fn(async () => {})
const ACTIONS: AgentEpicRequest['action'][] = ['complete', 'approve', 'discard']

function seed(status: string): void {
  usePromptSessions.setState({
    sessions: { e1: { id: 'e1', cwd: '/p', status, title: 'T', claudeSessionId: 'e1' } as unknown as PromptSession },
    markCompleted,
  } as never)
}
function setRunning(running: boolean): void {
  useChat.setState({ chats: { e1: { running, queuedPosition: 0 } as unknown as TabChat } })
}
const req = (action: AgentEpicRequest['action'], epicId = 'e1'): AgentEpicRequest => ({ action, cwd: '/p', epicId, claudeSessionId: epicId })

beforeEach(() => {
  vi.useFakeTimers()
  approveAndStart.mockReset(); toastError.mockReset(); toastInfo.mockReset(); markCompleted.mockClear()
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

  it('shows one info toast naming an unknown Epic and runs nothing', () => {
    seed(status)
    const h = createAgentEpicRequestHandler()
    h.handle(req(action, 'nope')); h.handle(req(action, 'nope'))
    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo.mock.calls[0][0]).toContain('"nope"')
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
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

describe('unknown-Epic toast re-arm', () => {
  it('toasts once per unknown id; a known Y does not re-arm X; X loaded then removed re-arms', () => {
    seed('active')
    const h = createAgentEpicRequestHandler()
    h.handle(req('complete', 'X'))
    h.handle(req('complete', 'X'))
    expect(toastInfo).toHaveBeenCalledTimes(1)
    h.handle(req('complete', 'e1'))
    h.handle(req('complete', 'X'))
    expect(toastInfo).toHaveBeenCalledTimes(1)
    usePromptSessions.setState({ sessions: { X: { id: 'X', cwd: '/p', status: 'active', title: 'T', claudeSessionId: 'X' } as unknown as PromptSession } } as never)
    h.handle(req('complete', 'X'))
    usePromptSessions.setState({ sessions: {} } as never)
    h.handle(req('complete', 'X'))
    expect(toastInfo).toHaveBeenCalledTimes(2)
  })
})
