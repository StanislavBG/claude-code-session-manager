import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { approveAndStart, toastError } = vi.hoisted(() => ({ approveAndStart: vi.fn(), toastError: vi.fn() }))
vi.mock('../inboundAutoApprove', () => ({ approveAndStart }))
vi.mock('../../state/toast', () => ({ toast: { error: toastError } }))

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
function expectRan(action: AgentEpicRequest['action'], times = 1): void {
  if (action === 'approve') {
    expect(approveAndStart).toHaveBeenCalledTimes(times)
    if (times) expect(approveAndStart.mock.calls[0][1]).toBe('agent')
  } else {
    expect(markCompleted).toHaveBeenCalledTimes(times)
    if (times) expect(markCompleted).toHaveBeenCalledWith('e1', action === 'complete' ? 'agent' : 'agent discard')
  }
}
const req = (action: AgentEpicRequest['action'], epicId = 'e1'): AgentEpicRequest => ({ action, cwd: '/p', epicId, claudeSessionId: epicId })

beforeEach(() => {
  vi.useFakeTimers()
  approveAndStart.mockReset(); toastError.mockReset(); markCompleted.mockClear()
  useChat.setState({ chats: {} })
})
afterEach(() => vi.useRealTimers())

describe.each(ACTIONS)('agent request %s', (action) => {
  const status = action === 'approve' ? 'proposed' : 'active'

  it('runs at once when idle', () => {
    seed(status)
    createAgentEpicRequestHandler().handle(req(action))
    expectRan(action)
  })

  it('waits for a busy run, then runs once it ends', () => {
    seed(status); setRunning(true)
    createAgentEpicRequestHandler().handle(req(action))
    expectRan(action, 0)
    setRunning(false)
    expectRan(action)
  })

  it('drops after 10 minutes with a toast', () => {
    seed(status); setRunning(true)
    createAgentEpicRequestHandler().handle(req(action))
    vi.advanceTimersByTime(AGENT_REQUEST_TTL_MS)
    expect(toastError).toHaveBeenCalledTimes(1)
    setRunning(false)
    expectRan(action, 0)
  })

  it('drops when the Epic status changes', () => {
    seed(status); setRunning(true)
    createAgentEpicRequestHandler().handle(req(action))
    seed('completed')
    expect(toastError).toHaveBeenCalledTimes(1)
    setRunning(false)
    expectRan(action, 0)
  })

  it('ignores an unknown Epic', () => {
    seed(status)
    createAgentEpicRequestHandler().handle(req(action, 'nope'))
    expect(approveAndStart).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
  })

  it('ignores a duplicate pending request', () => {
    seed(status); setRunning(true)
    const h = createAgentEpicRequestHandler()
    h.handle(req(action)); h.handle(req(action))
    setRunning(false)
    expectRan(action, 1)
  })
})
