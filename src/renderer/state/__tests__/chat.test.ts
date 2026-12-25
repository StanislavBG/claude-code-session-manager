import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * chat.ts's create-vs-resume decision must be driven by the on-disk
 * transcript (mirroring sessions.ts's resolveStartupCommand), not the
 * ephemeral `started` flag — that ephemeral flag is what produced the
 * "Session ID <uuid> is already in use" bug after a reload. window.api is
 * mocked here since vitest runs this suite in a node environment.
 *
 * chat.ts wires its chatRunner event handlers (onComplete/onNeedsInput/...)
 * exactly once, at module load, guarded by `typeof window !== 'undefined'`.
 * To import the store module once for the whole file (instead of
 * vi.resetModules() + a fresh dynamic import per test) that one-time wiring
 * has to see window.api BEFORE the static import below runs — vi.hoisted
 * guarantees its callback executes ahead of every import statement.
 */
const sharedWindowApi = vi.hoisted(() => {
  type NeedsInputHandler = (e: { tabId: string; sessionId: string; questions: string[]; answerBody: string; raw: string }) => void
  type CompleteHandler = (e: { tabId: string; sessionId: string; finalMessage: string }) => void
  type ErrorHandler = (e: { tabId: string; sessionId: string; message: string }) => void
  type ExternalSendHandler = (e: { tabId: string; prompt: string; sessionId?: string; cwd?: string; requestId?: string }) => void
  type InboundAutoApproveHandler = (e: { cwd: string; epicId: string }) => void

  const handlers: {
    needsInput: NeedsInputHandler | null
    complete: CompleteHandler | null
    error: ErrorHandler | null
    externalSend: ExternalSendHandler | null
    inboundAutoApprove: InboundAutoApproveHandler | null
  } = { needsInput: null, complete: null, error: null, externalSend: null, inboundAutoApprove: null }

  const api = {
    chat: {
      run: vi.fn().mockResolvedValue(undefined),
      noteQueuedHumanPrompt: vi.fn().mockResolvedValue(undefined),
      noteQueuedHumanPromptRemoved: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn(),
      onQueued: vi.fn(),
      onRunStarted: vi.fn(),
      onOutput: vi.fn(),
      onToolUse: vi.fn(),
      onComplete: vi.fn((handler: CompleteHandler) => {
        handlers.complete = handler
        return () => { handlers.complete = null }
      }),
      onNeedsInput: vi.fn((handler: NeedsInputHandler) => {
        handlers.needsInput = handler
        return () => { handlers.needsInput = null }
      }),
      onError: vi.fn((handler: ErrorHandler) => {
        handlers.error = handler
        return () => { handlers.error = null }
      }),
      onNotice: vi.fn(),
      onExternalSend: vi.fn((handler: ExternalSendHandler) => {
        handlers.externalSend = handler
        return () => { handlers.externalSend = null }
      }),
      classifyTicket: vi.fn(async (_payload: { text: string; cwd?: string }): Promise<'inline' | 'develop'> => 'inline'),
      createPrd: vi.fn(
        async (
          _payload: unknown,
        ): Promise<{ ok: true; nn: number; filename: string } | { ok: false; status: number; error: string }> => ({
          ok: true,
          nn: 42,
          filename: '42-fake-prd.md',
        }),
      ),
    },
    transcripts: {
      pathFor: vi.fn().mockResolvedValue('/tmp/fake/transcript.jsonl'),
      exists: vi.fn().mockResolvedValue(false),
    },
    config: {
      exists: vi.fn().mockResolvedValue(false),
      readJson: vi.fn().mockResolvedValue({ exists: false, data: null }),
    },
    promptSessions: {
      onEventAppended: vi.fn(),
      // hydrate() reads through the read-tier channel; delegate to the
      // config.readJson mock these tests stage disk state on.
      loadActiveIndex: vi.fn(async ({ cwd }: { cwd: string }) =>
        (api as any).config.readJson(`${cwd}/session-manager-operations/prompt-sessions/active-index.json`)),
      onInboundAutoApprove: vi.fn((handler: InboundAutoApproveHandler) => {
        handlers.inboundAutoApprove = handler
        return () => { handlers.inboundAutoApprove = null }
      }),
    },
    logs: { write: vi.fn() },
    promptSessionTranscript: {
      append: vi.fn().mockResolvedValue({ ok: true }),
      read: vi.fn().mockResolvedValue({ turns: [] }),
    },
  }
  vi.stubGlobal('window', { api })
  return { api, handlers }
})

vi.mock('../../lib/inboundAutoApprove', () => ({
  autoApproveInbound: vi.fn().mockResolvedValue(undefined),
  approveAndStart: vi.fn(),
}))

import { useChat, isChainResolved } from '../chat'
import { autoApproveInbound } from '../../lib/inboundAutoApprove'
import { useSessions } from '../sessions'
import { usePromptSessions } from '../promptSessions'
import { useToast } from '../toast'
import { useEpicTerminal } from '../epicTerminal'

// Snapshot each store once, right after import, so beforeEach can restore
// pristine state without paying a fresh module-graph load (vi.resetModules)
// per test — the prior ~73 dynamic imports across this file's 50 tests were
// the dominant cost.
const initialChatState = useChat.getState()
const initialSessionsState = useSessions.getState()
const initialPromptSessionsState = usePromptSessions.getState()
const initialToastState = useToast.getState()
const initialEpicTerminalState = useEpicTerminal.getState()

beforeEach(() => {
  useChat.setState(initialChatState, true)
  useSessions.setState(initialSessionsState, true)
  usePromptSessions.setState(initialPromptSessionsState, true)
  useToast.setState(initialToastState, true)
  useEpicTerminal.setState(initialEpicTerminalState, true)
})

function installWindowApiMock(opts: {
  transcriptExists: boolean
  classifyTicket?: (payload: { text: string; cwd?: string }) => Promise<'inline' | 'develop'>
  createPrd?: (payload: unknown) => Promise<{ ok: true; nn: number; filename: string } | { ok: false; status: number; error: string }>
  // Fixture for hydrate()'s disk read of active-index.json — resolveDispatchPromptSessionId
  // falls back to this when a tab's PromptSession hasn't hydrated into memory yet.
  activeIndexOnDisk?: { sessions: Record<string, unknown>; events: Record<string, unknown> }
}) {
  const { api, handlers } = sharedWindowApi
  const { chat, transcripts, config, logs, promptSessionTranscript } = api

  // Reset call history (not the onComplete/onNeedsInput/onError/onExternalSend
  // registrations themselves — those were wired once at chat.ts module load
  // and must keep pointing at the same handlers for the rest of the suite).
  chat.run.mockClear().mockResolvedValue(undefined)
  chat.cancel.mockClear()
  chat.noteQueuedHumanPrompt.mockClear()
  chat.noteQueuedHumanPromptRemoved?.mockClear()
  chat.onQueued.mockClear()
  chat.onRunStarted.mockClear()
  chat.onOutput.mockClear()
  chat.onToolUse.mockClear()
  chat.onNotice.mockClear()
  chat.classifyTicket.mockClear().mockImplementation(opts.classifyTicket ?? (async () => 'inline' as const))
  chat.createPrd.mockClear().mockImplementation(opts.createPrd ?? (async () => ({ ok: true as const, nn: 42, filename: '42-fake-prd.md' })))
  transcripts.pathFor.mockClear()
  transcripts.exists.mockClear().mockResolvedValue(opts.transcriptExists)
  config.readJson.mockClear().mockResolvedValue(
    opts.activeIndexOnDisk ? { exists: true, data: opts.activeIndexOnDisk } : { exists: false, data: null },
  )
  logs.write.mockClear()
  promptSessionTranscript.append.mockClear()
  promptSessionTranscript.read.mockClear()

  return {
    api,
    run: chat.run,
    classifyTicket: chat.classifyTicket,
    createPrd: chat.createPrd,
    readJson: config.readJson,
    getNeedsInputHandler: () => handlers.needsInput,
    getCompleteHandler: () => handlers.complete,
    getErrorHandler: () => handlers.error,
    getExternalSendHandler: () => handlers.externalSend,
  }
}

describe('chat.ts send() resume decision', () => {
  it('resumes when a transcript file already exists on disk', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 'tab-1', sessionId: 'sess-1', cwd: '/proj', prompt: 'hello' })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())

    expect(api.transcripts.exists).toHaveBeenCalledWith('/proj', 'sess-1')
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-1', sessionId: 'sess-1', resume: true }),
    )
  })

  it('creates fresh when no transcript file exists on disk', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: false })

    useChat.getState().send({ tabId: 'tab-2', sessionId: 'sess-2', cwd: '/proj', prompt: 'hello' })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())

    expect(api.transcripts.exists).toHaveBeenCalledWith('/proj', 'sess-2')
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-2', sessionId: 'sess-2', resume: false }),
    )
  })
})

describe('chat.ts send() questionReply', () => {
  const reply = { questions: ['Ship?'], answers: [{ kind: 'answer' as const, text: 'yes' }] }

  it('forwards origin + questionReply to chat.run on an immediate send', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })
    useChat.getState().send({ tabId: 'qr-1', sessionId: 's1', cwd: '/proj', prompt: 'answer', origin: 'question-reply', questionReply: reply })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ origin: 'question-reply', questionReply: reply }))
  })

  it('keeps questionReply on a queued ticket and forwards it when dequeued', async () => {
    const { run, getCompleteHandler } = installWindowApiMock({ transcriptExists: true, classifyTicket: async () => 'inline' })
    useChat.getState().send({ tabId: 'qr-2', sessionId: 's2', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(run.mock.calls[0][0].questionReply).toBeUndefined()
    useChat.getState().send({ tabId: 'qr-2', sessionId: 's2', cwd: '/proj', prompt: 'answer', origin: 'question-reply', questionReply: reply })
    expect(useChat.getState().get('qr-2').queue[0]).toMatchObject({ origin: 'question-reply', questionReply: reply })
    getCompleteHandler()!({ tabId: 'qr-2', sessionId: 's2', finalMessage: 'done' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: 'answer', origin: 'question-reply', questionReply: reply }))
  })
})

describe('chat.ts resetThread()', () => {
  it('clears turns and run state for the tab', async () => {
    installWindowApiMock({ transcriptExists: true })

    useChat.setState({
      chats: {
        't1': {
          turns: [{ id: 'a', role: 'user', text: 'hi', at: 1 }],
          running: false,
          queuedPosition: 0,
          started: true,
          stream: 'partial',
          liveToolUses: [{ id: 'u1', kind: 'tool', label: 'Bash' }],
          queue: [],
        },
      },
    })

    useChat.getState().resetThread('t1')

    const cleared = useChat.getState().get('t1')
    expect(cleared.turns).toEqual([])
    expect(cleared.started).toBe(false)
    expect(cleared.stream).toBe('')
    expect(cleared.liveToolUses).toEqual([])
    expect(cleared.running).toBe(false)
  })
})

describe('chat.ts pushNotice()', () => {
  it('appends a notice turn without touching running/stream/liveToolUses', async () => {
    installWindowApiMock({ transcriptExists: true })

    useChat.setState({
      chats: {
        't1': {
          turns: [],
          running: true,
          queuedPosition: 2,
          started: true,
          stream: 'partial',
          liveToolUses: [{ id: 'u1', kind: 'tool', label: 'Bash' }],
          queue: [],
        },
      },
    })

    useChat.getState().pushNotice('t1', '→ opened Skills — showing the live list')

    const after = useChat.getState().get('t1')
    expect(after.turns).toHaveLength(1)
    expect(after.turns[0]).toMatchObject({
      role: 'notice',
      text: '→ opened Skills — showing the live list',
    })
    // Ephemeral notice: must not clobber an in-flight run's live state.
    expect(after.running).toBe(true)
    expect(after.queuedPosition).toBe(2)
    expect(after.stream).toBe('partial')
    expect(after.liveToolUses).toEqual([{ id: 'u1', kind: 'tool', label: 'Bash' }])
  })
})

describe('chat.ts onInboundAutoApprove listener', () => {
  it('registers at boot and approves the broadcast cwd/epicId', () => {
    expect(sharedWindowApi.api.promptSessions.onInboundAutoApprove).toHaveBeenCalledTimes(1)
    sharedWindowApi.handlers.inboundAutoApprove?.({ cwd: '/proj/in', epicId: 'epic-in' })
    expect(autoApproveInbound).toHaveBeenCalledWith('/proj/in', 'epic-in')
  })
})

describe('chat.ts onExternalSend listener (PRD 753)', () => {
  it('resolves the tab from useSessions and hands off to send() when the tab is open', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({
      tabs: [
        {
          id: 'tab-ext',
          sessionId: 'sess-ext',
          label: 'ext',
          cwd: '/proj/ext',
          pid: null,
          status: 'dormant',
          exitCode: null,
          startupCommand: null,
          presetId: null,
          generation: 0,
        },
      ],
    })

    const handler = api.chat.onExternalSend.mock.calls[0][0]
    handler({ tabId: 'tab-ext', prompt: 'hello from outside' })

    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-ext', sessionId: 'sess-ext', prompt: 'hello from outside' }),
    )

    const chat = useChat.getState().get('tab-ext')
    expect(chat.turns.some((t) => t.role === 'user' && t.text === 'hello from outside')).toBe(true)
  })

  it('no-ops and logs a warning naming both lookups when neither a tab nor an Epic matches', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({ sessions: {}, events: {} })

    const handler = api.chat.onExternalSend.mock.calls[0][0]
    handler({ tabId: 'unknown-tab', prompt: 'hello' })

    expect(run).not.toHaveBeenCalled()
    expect(api.logs.write).toHaveBeenCalledWith(
      'chat',
      'warn',
      expect.stringMatching(/unknown-tab.*open tab.*Epic/),
    )
  })

  it('delivers to an unknown Epic when the payload carries sessionId and cwd', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({ sessions: {}, events: {} })

    const handler = api.chat.onExternalSend.mock.calls[0][0]
    handler({ tabId: 'epic-x', prompt: 'from phone', sessionId: 'sess-x', cwd: '/other/proj' })

    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'epic-x', sessionId: 'sess-x', cwd: '/other/proj', prompt: 'from phone' }),
    )
  })

  it('does not send to an unknown Epic when sessionId/cwd are missing or empty', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({ sessions: {}, events: {} })

    const handler = api.chat.onExternalSend.mock.calls[0][0]
    handler({ tabId: 'epic-x', prompt: 'p' })
    handler({ tabId: 'epic-x', prompt: 'p', sessionId: '', cwd: '/x' })

    expect(run).not.toHaveBeenCalled()
  })

  it('resolves the target from usePromptSessions and hands off to send() when it is an active Epic', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({
      sessions: {
        'epic-1': {
          id: 'epic-1',
          cwd: '/proj/epic',
          goalText: 'ship the thing',
          claudeSessionId: 'epic-sess-1',
          status: 'active',
          createdAt: '2026-07-31T00:00:00.000Z',
          completedAt: null,
        },
      },
      events: {},
    })

    const handler = api.chat.onExternalSend.mock.calls[0][0]
    handler({ tabId: 'epic-1', prompt: 'status update from scheduler' })

    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 'epic-1',
        sessionId: 'epic-sess-1',
        cwd: '/proj/epic',
        prompt: 'status update from scheduler',
      }),
    )

    const chat = useChat.getState().get('epic-1')
    expect(chat.turns.some((t) => t.role === 'user' && t.text === 'status update from scheduler')).toBe(true)
  })

  it('durably captures the user prompt and the assistant reply for a chat tab that is a known Epic', async () => {
    const { api, getCompleteHandler } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({
      sessions: {
        'epic-1': {
          id: 'epic-1',
          cwd: '/proj/epic',
          goalText: 'ship the thing',
          claudeSessionId: 'epic-sess-1',
          status: 'active',
          createdAt: '2026-07-31T00:00:00.000Z',
          completedAt: null,
        },
      },
      events: {
        'epic-1': [
          {
            id: 'pevt-1',
            promptSessionId: 'epic-1',
            kind: 'prompt',
            causedByEventId: null,
            at: '2026-07-31T00:00:00.000Z',
            text: 'ship the thing',
          },
        ],
      },
    })

    useChat.getState().send({ tabId: 'epic-1', sessionId: 'epic-sess-1', cwd: '/proj/epic', prompt: 'do the thing' })

    await vi.waitFor(() =>
      expect(api.promptSessionTranscript.append).toHaveBeenCalledWith(
        '/proj/epic',
        'epic-1',
        expect.objectContaining({ role: 'user', text: 'do the thing' }),
      ),
    )

    getCompleteHandler()!({ tabId: 'epic-1', sessionId: 'epic-sess-1', finalMessage: 'done — here is the result' })

    expect(api.promptSessionTranscript.append).toHaveBeenCalledWith(
      '/proj/epic',
      'epic-1',
      expect.objectContaining({ role: 'assistant', text: 'done — here is the result' }),
    )
    const events = usePromptSessions.getState().events['epic-1']
    expect(events[events.length - 1]).toMatchObject({ kind: 'response', text: 'done — here is the result' })
  })

  it('does not attempt a durable capture for a chat tab that is not a known Epic', async () => {
    const { api, run, getCompleteHandler } = installWindowApiMock({ transcriptExists: true })

    usePromptSessions.setState({ sessions: {}, events: {} })

    useChat.getState().send({ tabId: 'plain-tab', sessionId: 'sess-1', cwd: '/proj', prompt: 'hello' })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    getCompleteHandler()!({ tabId: 'plain-tab', sessionId: 'sess-1', finalMessage: 'hi' })

    expect(api.promptSessionTranscript.append).not.toHaveBeenCalled()
  })

  it('refuses a completed/archived Epic instead of resuming its dead claudeSessionId', async () => {
    const { api, run } = installWindowApiMock({ transcriptExists: true })

    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({
      sessions: {
        'epic-done': {
          id: 'epic-done',
          cwd: '/proj/epic',
          goalText: 'already shipped',
          claudeSessionId: 'epic-sess-done',
          status: 'completed',
          createdAt: '2026-07-30T00:00:00.000Z',
          completedAt: '2026-07-31T00:00:00.000Z',
        },
      },
      events: {},
    })

    const handler = api.chat.onExternalSend.mock.calls[0][0]
    handler({ tabId: 'epic-done', prompt: 'status update from scheduler' })

    expect(run).not.toHaveBeenCalled()
    expect(api.logs.write).toHaveBeenCalledWith(
      'chat',
      'warn',
      expect.stringMatching(/epic-done.*(completed|archived)/),
    )
  })
})

describe('chat.ts onNeedsInput()', () => {
  it('pushes an answer turn then a question turn when answerBody is non-empty', async () => {
    const { getNeedsInputHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.setState({
      chats: {
        't1': {
          turns: [],
          running: true,
          queuedPosition: 0,
          started: true,
          stream: '',
          liveToolUses: [{ id: 'u1', kind: 'tool', label: 'Bash' }],
          queue: [],
        },
      },
    })

    getNeedsInputHandler()!({
      tabId: 't1',
      sessionId: 's1',
      questions: ['Which env?'],
      answerBody: '1. one\n2. two',
      raw: 'raw text',
    })

    const after = useChat.getState().get('t1')
    expect(after.turns).toHaveLength(2)
    expect(after.turns[0]).toMatchObject({ role: 'assistant', text: '1. one\n2. two' })
    expect(after.turns[0].toolUses).toEqual([{ id: 'u1', kind: 'tool', label: 'Bash' }])
    expect(after.turns[1]).toMatchObject({ role: 'question', text: 'Which env?', questions: ['Which env?'] })
    expect(after.turns[1].toolUses).toEqual([])
    expect(after.running).toBe(false)
  })

  it('pushes only a question turn when answerBody is empty', async () => {
    const { getNeedsInputHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.setState({
      chats: {
        't1': { turns: [], running: true, queuedPosition: 0, started: true, stream: '', liveToolUses: [], queue: [] },
      },
    })

    getNeedsInputHandler()!({
      tabId: 't1',
      sessionId: 's1',
      questions: ['What next?'],
      answerBody: '',
      raw: 'raw text',
    })

    const after = useChat.getState().get('t1')
    expect(after.turns).toHaveLength(1)
    expect(after.turns[0]).toMatchObject({ role: 'question', text: 'What next?' })
  })

  it('finalizes the run\'s ticket as "needs-input" (not "done") and clears it on the next send()', async () => {
    const { run, getNeedsInputHandler } = installWindowApiMock({ transcriptExists: true })

    // A fresh send establishes an activeTicket for the run that will stall.
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'do the risky thing' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(useChat.getState().get('t1').activeTicket).toBeTruthy()

    getNeedsInputHandler()!({
      tabId: 't1',
      sessionId: 's1',
      questions: ['Which env?'],
      answerBody: '',
      raw: 'raw text',
    })

    const stalled = useChat.getState().get('t1')
    expect(stalled.activeTicket).toBeNull()
    expect(stalled.running).toBe(false)
    const history = stalled.ticketHistory ?? []
    expect(history.some((t) => t.text === 'do the risky thing' && t.status === 'needs-input')).toBe(true)
    expect(history.find((t) => t.status === 'needs-input')?.questionTurnId).toBe(stalled.turns[1].id)

    // The next successful send() for the tab clears the needs-input marker.
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'use staging' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))

    const cleared = useChat.getState().get('t1')
    const clearedHistory = cleared.ticketHistory ?? []
    expect(clearedHistory.some((t) => t.status === 'needs-input')).toBe(false)
    expect(clearedHistory.find((t) => t.text === 'do the risky thing')?.status).toBe('done')
  })
})

describe('chat.ts assistant turn outcome label', () => {
  it('sets outcome "Landed" on the assistant turn from a normal successful completion', async () => {
    const { run, getCompleteHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'do the thing' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'all done' })

    const after = useChat.getState().get('t1')
    const assistantTurn = after.turns.find((t) => t.role === 'assistant')
    expect(assistantTurn?.outcome).toBe('Landed')
  })

  it('does not set outcome on an errored run', async () => {
    const { run, getErrorHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'do the thing' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    getErrorHandler()!({ tabId: 't1', sessionId: 's1', message: 'boom' })

    const after = useChat.getState().get('t1')
    expect(after.turns.every((t) => t.outcome === undefined)).toBe(true)
    expect(after.turns.some((t) => t.role === 'error')).toBe(true)
  })

  it('does not set outcome on the intermediate answerBody turn of a needs-input round', async () => {
    const { getNeedsInputHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.setState({
      chats: {
        't1': {
          turns: [],
          running: true,
          queuedPosition: 0,
          started: true,
          stream: '',
          liveToolUses: [],
          queue: [],
        },
      },
    })

    getNeedsInputHandler()!({
      tabId: 't1',
      sessionId: 's1',
      questions: ['Which env?'],
      answerBody: '1. one\n2. two',
      raw: 'raw text',
    })

    const after = useChat.getState().get('t1')
    expect(after.turns.every((t) => t.outcome === undefined)).toBe(true)
  })
})

describe('chat.ts prompt queue', () => {
  it('queues a second prompt sent while running instead of dropping it', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(useChat.getState().get('t1').running).toBe(true)

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'second' })

    // Not dropped: it lands in the queue instead of firing a second chat.run.
    expect(run).toHaveBeenCalledTimes(1)
    const queued = useChat.getState().get('t1').queue
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ tabId: 't1', sessionId: 's1', cwd: '/proj', text: 'second', status: 'queued' })
    expect(typeof queued[0].id).toBe('string')
    expect(queued[0].id.length).toBeGreaterThan(0)

    // The queued prompt has not yet appeared as a user turn.
    expect(useChat.getState().get('t1').turns.some((t) => t.text === 'second')).toBe(false)
  })

  it('dequeues and dispatches the next queued ticket, FIFO, once the running turn completes', async () => {
    const { run, getCompleteHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'second' })
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'third' })
    expect(useChat.getState().get('t1').queue.map((t) => t.text)).toEqual(['second', 'third'])

    // Simulate the in-flight run completing.
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ tabId: 't1', sessionId: 's1', prompt: 'second' }))

    const afterFirstDequeue = useChat.getState().get('t1')
    expect(afterFirstDequeue.queue.map((t) => t.text)).toEqual(['third'])
    expect(afterFirstDequeue.running).toBe(true)
    expect(afterFirstDequeue.turns.some((t) => t.text === 'second' && t.role === 'user')).toBe(true)

    // Completing the second (dequeued) run dispatches the third, still FIFO.
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with second' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3))
    expect(run).toHaveBeenNthCalledWith(3, expect.objectContaining({ tabId: 't1', sessionId: 's1', prompt: 'third' }))
    expect(useChat.getState().get('t1').queue).toHaveLength(0)
  })

  it('dispatches a dequeued ticket inline with its ticket id as promptId when classified "inline"', async () => {
    const { run, classifyTicket, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'inline',
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'quick one' })
    const queuedId = useChat.getState().get('t1').queue[0].id

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'quick one', cwd: '/proj' }))
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: 'quick one', promptId: queuedId }))
    expect(useChat.getState().get('t1').running).toBe(true)
  })

  it('never classifies or dispatches to PRD a ticket tagged "discussion" — it stays an inline conversation', async () => {
    // The classifier is stubbed to 'develop', the verdict that WOULD author a
    // PRD. A 'discussion' ticket must not even reach it: the tag is the user
    // declaring the goal is research, not work to decompose.
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({
      tabId: 't1', sessionId: 's1', cwd: '/proj',
      prompt: 'how should we model epics vs sessions?', tag: 'discussion',
    })
    const queuedId = useChat.getState().get('t1').queue[0].id

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: 'how should we model epics vs sessions?', promptId: queuedId,
    }))
    expect(classifyTicket).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
    expect(useChat.getState().get('t1').activeTicket?.status).toBe('running')
  })

  it('never classifies a question-reply ticket — the answer always reaches the agent inline with origin + questionReply', async () => {
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })
    const questionReply = {
      questions: ['Turn the switch on?'],
      answers: [{ kind: 'answer' as const, text: 'yes, build the whole feature' }],
    }

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({
      tabId: 't1', sessionId: 's1', cwd: '/proj',
      prompt: 'yes, build the whole feature', origin: 'question-reply', questionReply,
    })
    const queuedId = useChat.getState().get('t1').queue[0].id

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: 'yes, build the whole feature', promptId: queuedId,
      origin: 'question-reply', questionReply,
    }))
    expect(classifyTicket).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
  })

  it('still classifies an ordinary human ticket under the same "develop" classifier', async () => {
    const { run, classifyTicket, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build a feature' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'build a feature', cwd: '/proj' }))
  })

  it('never classifies or dispatches to PRD a ticket queued on an Epic tab — Epic follow-ups stay in-session', async () => {
    // Regression: a follow-up sent into a BUSY Epic ("the full Orange should
    // follow the active tab", 2026-08-01) was queued, then classified
    // 'develop' on dequeue — dispatchToPrd minted a brand-new active Epic
    // from the raw ticket text, forking the message out of its session.
    // An Epic tab (a PromptSession exists at tabId) must bypass the
    // classifier entirely: the agent drafts PRDs itself, linked to THIS
    // Epic, and sessions never create Epics without explicit user approval.
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })
    usePromptSessions.setState({
      sessions: {
        t1: {
          id: 't1', cwd: '/proj', goalText: 'General Enhancements',
          claudeSessionId: 's1', status: 'active',
          createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
        },
      },
      events: {},
    })
    const sessionsBefore = Object.keys(usePromptSessions.getState().sessions)

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({
      tabId: 't1', sessionId: 's1', cwd: '/proj',
      prompt: 'the full Orange should follow the active tab',
    })
    const queuedId = useChat.getState().get('t1').queue[0].id

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: 'the full Orange should follow the active tab', promptId: queuedId,
    }))
    expect(classifyTicket).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
    // No rogue Epic minted out of the follow-up.
    expect(Object.keys(usePromptSessions.getState().sessions)).toEqual(sessionsBefore)
  })

  it('transitions a dequeued ticket to dispatched-to-prd, calls createPrd with the mapped payload, and populates prdSlugs when classified "develop" (Epic tab resolved from disk, never minted)', async () => {
    // Sessions must NEVER mint a new Epic (2026-08-02 incident). This ticket's
    // tab IS a real Epic on disk, just not yet hydrated into the in-memory
    // sessions map at classification time — resolveDispatchPromptSessionId's
    // disk fallback must join it, not refuse or mint.
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 7, filename: '7-build-a-whole-feature.md' }),
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: {} },
    })
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build a whole feature' })

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'build a whole feature', cwd: '/proj' }))
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))

    // The Epic's own id (the tab's id) is the sourcePromptId — resolved by
    // joining the on-disk Epic, never by minting a fresh one.
    expect(createSpy).not.toHaveBeenCalled()
    expect(createPrd).toHaveBeenCalledWith({
      title: 'build a whole feature',
      cwd: '/proj',
      estimateMinutes: 15,
      goal: 'build a whole feature',
      acceptanceCriteria: ['Implement the request described in Goal.', 'timeout 300 npm run typecheck passes'],
      implementationNotes: 'Target project: /proj',
      sourcePromptId: 't1',
      sourceTabId: 't1',
    })

    // Never dispatched inline: chat.run only ever called once (for "first").
    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      expect(after.running).toBe(false)
      expect(after.queue).toHaveLength(0)
    })
    expect(run).toHaveBeenCalledTimes(1)

    // A notice turn records the dispatch-to-prd transition, and prdSlugs is populated.
    const after = useChat.getState().get('t1')
    expect(after.turns.some((t) => t.role === 'notice' && t.text.includes('7-build-a-whole-feature.md'))).toBe(true)
    const dispatchedTicket = after.ticketHistory?.find((t) => t.status === 'dispatched-to-prd')
    expect(dispatchedTicket?.prdSlugs).toEqual(['7-build-a-whole-feature'])
    // The human-queued ticket's ledger mark is cleared (never delivered).
    expect(window.api.chat.noteQueuedHumanPromptRemoved).toHaveBeenCalledWith({ sessionId: 's1', prompt: 'build a whole feature' })
  })

  it('marks a dequeued ticket "failed" with a notice when createPrd rejects', async () => {
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => { throw new Error('write failed') },
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: {} },
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build a whole feature' })

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalled())
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))

    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      const failedTicket = after.ticketHistory?.find((t) => t.status === 'failed')
      expect(failedTicket).toBeDefined()
    })

    const after = useChat.getState().get('t1')
    expect(after.turns.some((t) => t.role === 'notice' && t.text.includes('PRD authoring failed') && t.text.includes('write failed'))).toBe(true)
  })

  it('marks a dequeued ticket "failed" with a notice when createPrd resolves not-ok', async () => {
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: false, status: 400, error: 'cwd rejected' }),
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: {} },
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build a whole feature' })

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalled())
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))

    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      const failedTicket = after.ticketHistory?.find((t) => t.status === 'failed')
      expect(failedTicket).toBeDefined()
    })

    const after = useChat.getState().get('t1')
    expect(after.turns.some((t) => t.role === 'notice' && t.text.includes('PRD authoring failed') && t.text.includes('cwd rejected'))).toBe(true)
  })

  it('a throwing appendPromptSessionEvent does not mislabel a successful PRD creation as failed (PRD 813)', async () => {
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const tailEvent = { id: 'evt-1', promptSessionId: 't1', kind: 'prompt', causedByEventId: null, at: new Date().toISOString() }
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 22, filename: '22-real-prd.md' }),
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: { t1: [tailEvent] } },
    })
    // Force the PromptSession's own event-chain append to throw (e.g. a
    // stale tail) — the PRD file was still written successfully by this
    // point, so this must never surface as a 'failed' ticket.
    vi.spyOn(usePromptSessions.getState(), 'appendPromptSessionEvent').mockImplementation(() => {
      throw new Error('boom: stale tail')
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build a whole feature' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalled())
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))

    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      const dispatched = after.ticketHistory?.find((t) => t.text === 'build a whole feature')
      expect(dispatched?.status).toBe('dispatched-to-prd')
      expect(dispatched?.prdSlugs).toEqual(['22-real-prd'])
    })
    const after = useChat.getState().get('t1')
    expect(after.ticketHistory?.some((t) => t.status === 'failed')).toBe(false)
    expect(after.turns.some((t) => t.role === 'notice' && t.text.includes('PRD authoring failed'))).toBe(false)
  })

  it('threads the composer-selected tag from send() through the queued ticket and into the createPrd payload (PRD 774)', async () => {
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 9, filename: '9-fix-a-bug.md' }),
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: {} },
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'fix a bug', tag: 'bug' })
    const queuedTicket = useChat.getState().get('t1').queue[0]
    expect(queuedTicket.tag).toBe('bug')

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'fix a bug', cwd: '/proj' }))
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))
    expect(createPrd).toHaveBeenCalledWith(expect.objectContaining({ tag: 'bug' }))

    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      const dispatchedTicket = after.ticketHistory?.find((t) => t.status === 'dispatched-to-prd')
      expect(dispatchedTicket?.tag).toBe('bug')
    })
  })

  it('carries the composer-selected tag into the fresh-send activeTicket (not just the queued path)', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first', tag: 'feature' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    expect(useChat.getState().get('t1').activeTicket?.tag).toBe('feature')
  })

  it('stays "running" during the classification round-trip so a send() during that window queues instead of racing a second dispatch', async () => {
    let resolveClassify!: (v: 'inline' | 'develop') => void
    const classifyGate = new Promise<'inline' | 'develop'>((resolve) => { resolveClassify = resolve })
    const { run, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: () => classifyGate,
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'second' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    // Classification is now pending (classifyGate unresolved) — the store
    // must still report running:true, not drop back to false.
    await vi.waitFor(() => expect(useChat.getState().get('t1').queue).toHaveLength(0))
    expect(useChat.getState().get('t1').running).toBe(true)

    // A send() arriving during this window must queue, not fire a second
    // concurrent chat.run for the same tab.
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'third' })
    expect(run).toHaveBeenCalledTimes(1)
    expect(useChat.getState().get('t1').queue.map((t) => t.text)).toEqual(['third'])

    resolveClassify('inline')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: 'second' }))
  })

  it('dispatches an external-origin ticket queued while busy inline, without ever classifying or creating a PRD', async () => {
    const { run, classifyTicket, createPrd, getExternalSendHandler, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
    })
    useSessions.setState({
      tabs: [{ id: 't1', sessionId: 's1', cwd: '/proj' } as any],
    } as any)

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    // Simulate a scheduler completion notification arriving via onExternalSend
    // while the tab is busy — this is the exact path that previously got
    // misclassified as 'develop' and created a garbage PRD.
    getExternalSendHandler()!({ tabId: 't1', prompt: 'PRD 793 finished: completed. Check Scheduler for details.' })

    const queued = useChat.getState().get('t1').queue
    expect(queued).toHaveLength(1)
    expect(queued[0].external).toBe(true)

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ tabId: 't1', sessionId: 's1', prompt: 'PRD 793 finished: completed. Check Scheduler for details.' }),
    )

    expect(classifyTicket).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
    expect(useChat.getState().get('t1').running).toBe(true)
  })
})

describe('chat.ts resolveDispatchPromptSessionId is join-only, never mints (2026-08-02 incident regression)', () => {
  it('(a) non-Epic tab + "develop" verdict + no chainRootId: refuses instead of minting — createPromptSession/createPrd never called, ticket fails, toast fires', async () => {
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build me a whole feature' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'build me a whole feature', cwd: '/proj' }))

    await vi.waitFor(() => {
      const failed = useChat.getState().get('t1').ticketHistory?.find((t) => t.text === 'build me a whole feature')
      expect(failed?.status).toBe('failed')
    })

    expect(createSpy).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
    expect(Object.keys(usePromptSessions.getState().sessions)).toHaveLength(0)
    expect(
      useToast.getState().toasts.some((t) => t.kind === 'error' && /no epic/i.test(t.message) && /new epic/i.test(t.message)),
    ).toBe(true)
  })

  it('(b) continuation ticket with an unresolvable chainRootId: refuses instead of minting', async () => {
    const { run, classifyTicket, createPrd, getCompleteHandler, readJson } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    // ticketHistory has NO entry for 'missing-root' — the chain root is gone
    // (e.g. cleared history, cross-tab id) so it can never be resolved.
    useChat.setState({
      chats: {
        t1: {
          turns: [], running: false, queuedPosition: 0, started: true, stream: '', liveToolUses: [],
          queue: [], activeTicket: null, ticketHistory: [],
        },
      },
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'kick off' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({
      tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'continue the initiative', chainRootId: 'missing-root',
    })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'continue the initiative', cwd: '/proj' }))

    await vi.waitFor(() => {
      const failed = useChat.getState().get('t1').ticketHistory?.find((t) => t.text === 'continue the initiative')
      expect(failed?.status).toBe('failed')
    })

    expect(createSpy).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
    // Confirms the disk fallback genuinely ran (and came up empty) before
    // refusing, rather than short-circuiting straight to refusal.
    expect(readJson).toHaveBeenCalled()
    expect(useToast.getState().toasts.some((t) => t.kind === 'error')).toBe(true)
  })

  it('(c) Epic tab whose session exists on disk but not yet in the in-memory map: dispatch joins that Epic — no mint, no refusal', async () => {
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const { run, classifyTicket, createPrd, getCompleteHandler, readJson } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 99, filename: '99-joined-epic-prd.md' }),
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: {} },
    })
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    // Confirm this Epic is genuinely absent from the in-memory store up front.
    expect(usePromptSessions.getState().sessions.t1).toBeUndefined()

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'build me a whole feature' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'build me a whole feature', cwd: '/proj' }))
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))

    // Resolved via the disk fallback (hydrate), not by minting.
    expect(readJson).toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
    expect(createPrd.mock.calls[0][0]).toMatchObject({ sourcePromptId: 't1' })

    await vi.waitFor(() => {
      const dispatched = useChat.getState().get('t1').ticketHistory?.find((t) => t.text === 'build me a whole feature')
      expect(dispatched?.status).toBe('dispatched-to-prd')
    })
    expect(usePromptSessions.getState().sessions.t1).toBeDefined()
  })

  it('(d) a ticket sent via chat:external-send never reaches the classifier or dispatchToPrd, even with "develop"-looking text — pinning the :507 external short-circuit', async () => {
    // The 2026-08-02 incident's actual trigger: a scheduler completion/failure
    // notification (PRD-authoring-failed style text, which reads exactly like
    // a dev-work request) routed in via onExternalSend on a build predating
    // the :507 external guard, got classified 'develop', and dispatchToPrd
    // minted psess-msbv6w4d-10 out of it. This pins that the guard still
    // intercepts before classification, on text engineered to look dev-shaped.
    const { run, classifyTicket, createPrd, getExternalSendHandler, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
    })
    useSessions.setState({
      tabs: [{ id: 't1', sessionId: 's1', cwd: '/proj' } as any],
    } as any)
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    const notificationText =
      'PRD authoring failed for 933-fix-the-thing: build me a whole new feature to replace it. Check Scheduler for details.'
    getExternalSendHandler()!({ tabId: 't1', prompt: notificationText })

    const queued = useChat.getState().get('t1').queue
    expect(queued).toHaveLength(1)
    expect(queued[0].external).toBe(true)

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ tabId: 't1', sessionId: 's1', prompt: notificationText }))

    expect(classifyTicket).not.toHaveBeenCalled()
    expect(createPrd).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
    expect(Object.keys(usePromptSessions.getState().sessions)).toHaveLength(0)
  })
})

describe('chat.ts isChainResolved() (PRD 775)', () => {
  it('is unresolved when the ticket has no prdSlugs', async () => {
    expect(isChainResolved({ prdSlugs: [] } as any, [])).toBe(false)
    expect(isChainResolved({} as any, [])).toBe(false)
  })

  it('is unresolved when at least one slug lacks a completed job', async () => {
    const ticket = { prdSlugs: ['a', 'b'] } as any
    expect(isChainResolved(ticket, [{ slug: 'a', status: 'completed' }])).toBe(false)
    expect(
      isChainResolved(ticket, [
        { slug: 'a', status: 'completed' },
        { slug: 'b', status: 'running' },
      ]),
    ).toBe(false)
  })

  it('is resolved once every slug in prdSlugs has scheduler job status "completed"', async () => {
    const ticket = { prdSlugs: ['a', 'b'] } as any
    expect(
      isChainResolved(ticket, [
        { slug: 'a', status: 'completed' },
        { slug: 'b', status: 'completed' },
      ]),
    ).toBe(true)
  })
})

describe('chat.ts open-chain selection for the composer picker (PRD 775)', () => {
  // Mirrors the filter TerminalChat.tsx applies to build its picker list:
  // dispatched-to-prd ROOT tickets (no chainRootId) that are NOT resolved.
  function openChains(history: any[], jobs: { slug: string; status: string }[]) {
    return history.filter((t) => t.status === 'dispatched-to-prd' && !t.chainRootId && !isChainResolved(t, jobs))
  }

  it('yields no open chains (defaults to "New item") when ticketHistory has no dispatched-to-prd tickets', () => {
    expect(openChains([{ id: 't1', status: 'done' }], [])).toEqual([])
  })

  it('offers one open item for a single unresolved dispatched-to-prd root ticket', () => {
    const root = { id: 'root-1', status: 'dispatched-to-prd', prdSlugs: ['1-a'] }
    expect(openChains([root], [{ slug: '1-a', status: 'running' }])).toEqual([root])
  })

  it('stops offering a chain once every one of its prdSlugs has scheduler job status "completed"', () => {
    const root = { id: 'root-1', status: 'dispatched-to-prd', prdSlugs: ['1-a'] }
    expect(openChains([root], [{ slug: '1-a', status: 'completed' }])).toEqual([])
  })

  it('excludes a follow-up ticket itself (chainRootId set) even if dispatched-to-prd', () => {
    const followUp = { id: 'follow-1', status: 'dispatched-to-prd', chainRootId: 'root-1' }
    expect(openChains([followUp], [])).toEqual([])
  })
})

describe('chat.ts chain continuation (PRD 775)', () => {
  it('continuing an open chain: sourcePromptId is the ROOT ticket id, and the new slug is appended to the ROOT ticket\'s prdSlugs (not the follow-up ticket\'s)', async () => {
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 10, filename: '10-second-prd.md' }),
    })

    // Seed ticketHistory with an already-dispatched, unresolved root chain.
    useChat.setState({
      chats: {
        t1: {
          turns: [],
          running: false,
          queuedPosition: 0,
          started: true,
          stream: '',
          liveToolUses: [],
          queue: [],
          activeTicket: null,
          ticketHistory: [
            {
              id: 'root-1',
              tabId: 't1',
              sessionId: 's1',
              cwd: '/proj',
              text: 'first initiative',
              status: 'dispatched-to-prd',
              createdAt: 1,
              completedAt: 2,
              prdSlugs: ['9-first-prd'],
              promptSessionId: 'psess-root-1',
            },
          ],
        },
      },
    })

    // Kick off a running turn so the follow-up prompt queues (only queued
    // tickets go through classification/dispatch-to-prd).
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'kick off running' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({
      tabId: 't1',
      sessionId: 's1',
      cwd: '/proj',
      prompt: 'continue the initiative',
      chainRootId: 'root-1',
    })
    const queuedTicket = useChat.getState().get('t1').queue[0]
    expect(queuedTicket.chainRootId).toBe('root-1')

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with kickoff' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'continue the initiative', cwd: '/proj' }))
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))
    // A continuation reuses the ROOT ticket's already-minted PromptSession
    // id — never mints a second one for the same chain.
    expect(createPrd).toHaveBeenCalledWith(expect.objectContaining({ sourcePromptId: 'psess-root-1' }))

    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      const root = after.ticketHistory?.find((t) => t.id === 'root-1')
      expect(root?.prdSlugs).toEqual(['9-first-prd', '10-second-prd'])
    })

    const after = useChat.getState().get('t1')
    const followUp = after.ticketHistory?.find((t) => t.text === 'continue the initiative')
    expect(followUp?.status).toBe('dispatched-to-prd')
    expect(followUp?.prdSlugs).toBeUndefined()
  })

  it('choosing "New item" (no chainRootId) on a non-Epic tab refuses the dispatch instead of minting an independent PromptSession', async () => {
    // Rewritten from a test that pinned the rogue mint (2026-08-02 incident):
    // this tab is a plain dormant Terminal tab, not a hydrated or on-disk
    // Epic, so resolveDispatchPromptSessionId has nothing to join and must
    // refuse rather than mint a brand-new Epic from the raw ticket text.
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 11, filename: '11-independent-prd.md' }),
    })
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    useChat.setState({
      chats: {
        t1: {
          turns: [],
          running: false,
          queuedPosition: 0,
          started: true,
          stream: '',
          liveToolUses: [],
          queue: [],
          activeTicket: null,
          ticketHistory: [
            {
              id: 'root-1',
              tabId: 't1',
              sessionId: 's1',
              cwd: '/proj',
              text: 'first initiative',
              status: 'dispatched-to-prd',
              createdAt: 1,
              completedAt: 2,
              prdSlugs: ['9-first-prd'],
            },
          ],
        },
      },
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'kick off running' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    // Explicit "New item" — no chainRootId passed, even though root-1 is open.
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'a totally new thing' })
    const queuedTicket = useChat.getState().get('t1').queue[0]
    expect(queuedTicket.chainRootId).toBeUndefined()

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with kickoff' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'a totally new thing', cwd: '/proj' }))

    await vi.waitFor(() => {
      const after = useChat.getState().get('t1')
      const failed = after.ticketHistory?.find((t) => t.text === 'a totally new thing')
      expect(failed?.status).toBe('failed')
    })

    expect(createPrd).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()

    // The root chain's own prdSlugs are untouched.
    const after = useChat.getState().get('t1')
    const root = after.ticketHistory?.find((t) => t.id === 'root-1')
    expect(root?.prdSlugs).toEqual(['9-first-prd'])
    expect(after.turns.some((t) => t.role === 'notice' && /no epic/i.test(t.text))).toBe(true)
  })

  it('never mints a PromptSession — a fresh dev-work ticket joins its Epic tab, resolved from disk (PRD 813)', async () => {
    // Once resolveDispatchPromptSessionId joins t1's on-disk Epic, t1 becomes
    // a known in-memory Epic — so any LATER ticket on t1 hits dequeueNext's
    // own Epic-tab guard (chat.ts:521) and never reaches the classifier at
    // all (see 'never classifies or dispatches to PRD a ticket queued on an
    // Epic tab' above). Continuation-reuse-without-minting is covered
    // separately by 'continuing an open chain' below, on a tab that is not
    // itself a known Epic.
    const epicOnDisk = {
      id: 't1', cwd: '/proj', goalText: 'General Enhancements',
      claudeSessionId: 's1', status: 'active',
      createdAt: new Date().toISOString(), completedAt: null, tag: 'feature',
    }
    const { run, classifyTicket, createPrd, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'develop',
      createPrd: async () => ({ ok: true, nn: 20, filename: '20-first-prd.md' }),
      activeIndexOnDisk: { sessions: { t1: epicOnDisk }, events: {} },
    })
    const createSpy = vi.spyOn(usePromptSessions.getState(), 'createPromptSession')

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'kick off 1' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'new dev work' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with kickoff 1' })

    await vi.waitFor(() => expect(classifyTicket).toHaveBeenCalledWith({ text: 'new dev work', cwd: '/proj' }))
    await vi.waitFor(() => expect(createPrd).toHaveBeenCalledTimes(1))
    expect(createSpy).not.toHaveBeenCalled()

    const root = useChat.getState().get('t1').ticketHistory?.find((t) => t.text === 'new dev work')
    expect(root?.promptSessionId).toBe('t1')
    expect(createPrd.mock.calls[0][0]).toMatchObject({ sourcePromptId: 't1' })
  })
})

describe('chat.ts dispatchSend() activeTicket (immediate send)', () => {
  it('sets an activeTicket for the very first/immediate send, not only for a dequeued one', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    const state = useChat.getState().get('t1')
    expect(state.running).toBe(true)
    expect(state.activeTicket).toBeTruthy()
    expect(state.activeTicket).toMatchObject({
      tabId: 't1',
      sessionId: 's1',
      cwd: '/proj',
      text: 'first',
      status: 'running',
    })
    expect(typeof state.activeTicket!.id).toBe('string')
    expect(state.activeTicket!.id.length).toBeGreaterThan(0)
  })

  it('folds the immediate-send activeTicket into ticketHistory as "done" on completion', async () => {
    const { run, getCompleteHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(useChat.getState().get('t1').activeTicket).toBeTruthy()

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done' })

    const after = useChat.getState().get('t1')
    expect(after.activeTicket).toBeNull()
    const history = after.ticketHistory ?? []
    expect(history.some((t) => t.text === 'first' && t.status === 'done')).toBe(true)
  })
})

describe('chat.ts queue-panel ticket lifecycle (PRD 750)', () => {
  it('keeps a queued ticket visible in queue (status queued) while another turn is running', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'second' })

    const state = useChat.getState().get('t1')
    expect(state.running).toBe(true)
    expect(state.queue).toHaveLength(1)
    expect(state.queue[0]).toMatchObject({ text: 'second', status: 'queued' })
  })

  it("promotes a dequeued ticket's status queued -> running -> done as the store transitions it, and keeps it visible in ticketHistory afterward", async () => {
    const { run, getCompleteHandler } = installWindowApiMock({
      transcriptExists: true,
      classifyTicket: async () => 'inline',
    })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'second' })
    expect(useChat.getState().get('t1').queue[0].status).toBe('queued')

    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    // Dequeued: now the in-flight ticket, status updated to 'running'.
    await vi.waitFor(() => expect(useChat.getState().get('t1').activeTicket?.status).toBe('running'))
    expect(useChat.getState().get('t1').activeTicket?.text).toBe('second')
    expect(useChat.getState().get('t1').queue).toHaveLength(0)

    // Completing its run finalizes it as 'done' — folded into ticketHistory,
    // not dropped, so it stays visible in the queue panel post-completion.
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with second' })
    await vi.waitFor(() => expect(useChat.getState().get('t1').activeTicket).toBeNull())
    const history = useChat.getState().get('t1').ticketHistory ?? []
    expect(history.some((t) => t.text === 'second' && t.status === 'done')).toBe(true)
  })

  it('finalizes the in-flight ticket as "failed" (not "done") when the run errors', async () => {
    const { run, getCompleteHandler, getErrorHandler } = installWindowApiMock({ transcriptExists: true })

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))

    useChat.getState().send({ tabId: 't1', sessionId: 's1', cwd: '/proj', prompt: 'second' })
    getCompleteHandler()!({ tabId: 't1', sessionId: 's1', finalMessage: 'done with first' })

    await vi.waitFor(() => expect(useChat.getState().get('t1').activeTicket?.status).toBe('running'))

    getErrorHandler()!({ tabId: 't1', sessionId: 's1', message: 'boom' })

    await vi.waitFor(() => expect(useChat.getState().get('t1').activeTicket).toBeNull())
    const history = useChat.getState().get('t1').ticketHistory ?? []
    expect(history.some((t) => t.text === 'second' && t.status === 'failed')).toBe(true)
  })
})

describe('chat.ts send() refuses while an Epic Terminal-mode PTY is attached (PRD 831)', () => {
  it('blocks send and toasts an error when useEpicTerminal reports the tab attached', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })

    useEpicTerminal.getState().setAttached('epic-1', true)

    useChat.getState().send({ tabId: 'epic-1', sessionId: 'sess-1', cwd: '/proj', prompt: 'hello' })

    expect(run).not.toHaveBeenCalled()
    expect(useChat.getState().get('epic-1').running).toBe(false)
    expect(
      useToast.getState().toasts.some((t) => t.kind === 'error' && t.message.includes('Terminal mode is active')),
    ).toBe(true)
  })

  it('sends normally once the Epic is detached again', async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })

    useEpicTerminal.getState().setAttached('epic-1', true)
    useEpicTerminal.getState().setAttached('epic-1', false)

    useChat.getState().send({ tabId: 'epic-1', sessionId: 'sess-1', cwd: '/proj', prompt: 'hello' })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
  })
})

describe('chat.ts prompt origin threading', () => {
  it("passes origin 'human' for a plain send", async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })
    useChat.getState().send({ tabId: 'o1', sessionId: 's', cwd: '/proj', prompt: 'hi' })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ origin: 'human' }))
  })

  it("passes origin 'external' for an idle external send", async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })
    useChat.getState().send({ tabId: 'o2', sessionId: 's', cwd: '/proj', prompt: 'hi', external: true })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ origin: 'external' }))
  })

  it("passes origin 'external' for a queued external send", async () => {
    const { run, getCompleteHandler } = installWindowApiMock({ transcriptExists: true })
    useChat.getState().send({ tabId: 'o3', sessionId: 's', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    useChat.getState().send({ tabId: 'o3', sessionId: 's', cwd: '/proj', prompt: 'second', external: true })
    getCompleteHandler()!({ tabId: 'o3', sessionId: 's', finalMessage: 'done' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(run).toHaveBeenNthCalledWith(1, expect.objectContaining({ origin: 'human' }))
    expect(run).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: 'second', origin: 'external' }))
  })

  it('records a human prompt queued behind a busy turn at enqueue time; never an external one', async () => {
    const { run, api } = installWindowApiMock({ transcriptExists: true }) as any
    useChat.getState().send({ tabId: 'oq', sessionId: 's', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    expect(api.chat.noteQueuedHumanPrompt).not.toHaveBeenCalled()
    useChat.getState().send({ tabId: 'oq', sessionId: 's', cwd: '/proj', prompt: ' and setup all ' })
    expect(api.chat.noteQueuedHumanPrompt).toHaveBeenCalledWith({ sessionId: 's', prompt: 'and setup all' })
    useChat.getState().send({ tabId: 'oq', sessionId: 's', cwd: '/proj', prompt: 'ext', external: true })
    useChat.getState().send({ tabId: 'oq', sessionId: 's', cwd: '/proj', prompt: 'qr', origin: 'question-reply', questionReply: { questions: ['q'], answers: [{ kind: 'answer', text: 'qr' }] } })
    expect(api.chat.noteQueuedHumanPrompt).toHaveBeenCalledTimes(1)
  })

  it('tells main to forget a removed human-queued prompt; never on delivery', async () => {
    const { run, api, getCompleteHandler } = installWindowApiMock({ transcriptExists: true }) as any
    useChat.getState().send({ tabId: 'rq', sessionId: 's', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    useChat.getState().send({ tabId: 'rq', sessionId: 's', cwd: '/proj', prompt: 'drop me please' })
    useChat.getState().send({ tabId: 'rq', sessionId: 's', cwd: '/proj', prompt: 'deliver me', tag: 'discussion' as any })
    const dropId = useChat.getState().chats.rq.queue[0].id
    useChat.getState().removeQueued('rq', dropId)
    expect(api.chat.noteQueuedHumanPromptRemoved).toHaveBeenCalledWith({ sessionId: 's', prompt: 'drop me please' })
    expect(useChat.getState().chats.rq.queue.map((t: any) => t.text)).toEqual(['deliver me'])
    getCompleteHandler()!({ tabId: 'rq', sessionId: 's', finalMessage: 'done' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    expect(api.chat.noteQueuedHumanPromptRemoved).toHaveBeenCalledTimes(1)
  })

  it('reset/drop of a tab with human-queued prompts tells main to forget them', async () => {
    const { run, api } = installWindowApiMock({ transcriptExists: true }) as any
    useChat.getState().send({ tabId: 'cq', sessionId: 's', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    useChat.getState().send({ tabId: 'cq', sessionId: 's', cwd: '/proj', prompt: 'queued one' })
    useChat.getState().send({ tabId: 'cq', sessionId: 's', cwd: '/proj', prompt: 'ext one', external: true })
    useChat.getState().resetThread('cq')
    expect(api.chat.noteQueuedHumanPromptRemoved.mock.calls).toEqual([
      [{ sessionId: 's', prompt: 'queued one' }],
      [{ sessionId: 's', prompt: 'ext one', externalTabId: 'cq' }],
    ])
  })

  it.each(['removeQueued', 'dropTab'])('tells main about an external ticket gone by %s', async (how) => {
    const { run, api } = installWindowApiMock({ transcriptExists: true }) as any
    useChat.getState().send({ tabId: 'xq', sessionId: 's', cwd: '/proj', prompt: 'first' })
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    useChat.getState().send({ tabId: 'xq', sessionId: 's', cwd: '/proj', prompt: ' PLAN SETTLED ', external: true })
    if (how === 'dropTab') useChat.getState().dropTab('xq')
    else useChat.getState().removeQueued('xq', useChat.getState().chats.xq.queue[0].id)
    expect(api.chat.noteQueuedHumanPromptRemoved.mock.calls).toEqual([
      [{ sessionId: 's', prompt: 'PLAN SETTLED', externalTabId: 'xq' }],
    ])
  })

  it("passes an explicit 'inbound-proposal' origin", async () => {
    const { run } = installWindowApiMock({ transcriptExists: true })
    useChat.getState().send({ tabId: 'o4', sessionId: 's', cwd: '/proj', prompt: 'hi', origin: 'inbound-proposal' })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ origin: 'inbound-proposal' }))
  })
})

describe('chat.ts send() result + external-send reporting', () => {
  const epic = (status: 'active' | 'completed') => ({
    id: 'epic-r',
    cwd: '/proj/r',
    goalText: 'g',
    claudeSessionId: 'sess-r',
    status,
    createdAt: '2026-07-31T00:00:00.000Z',
    completedAt: null,
  })
  const base = { tabId: 'tab-r', sessionId: 'sess-r', cwd: '/proj/r' }

  function setup() {
    const ctx = installWindowApiMock({ transcriptExists: true })
    const report = vi.fn().mockResolvedValue(undefined)
    ;(ctx.api.chat as Record<string, unknown>).reportExternalSendResult = report
    useSessions.setState({ tabs: [] })
    usePromptSessions.setState({ sessions: {}, events: {} })
    return { ...ctx, report, handler: ctx.api.chat.onExternalSend.mock.calls[0][0] }
  }

  it('send returns refused/empty-prompt for a blank prompt', () => {
    setup()
    expect(useChat.getState().send({ ...base, prompt: '   ' })).toEqual({ disposition: 'refused', reason: 'empty-prompt' })
  })

  it('send returns refused/terminal-attached when the Epic Terminal is attached', () => {
    setup()
    vi.spyOn(useEpicTerminal.getState(), 'isAttached').mockReturnValue(true)
    expect(useChat.getState().send({ ...base, prompt: 'hi' })).toEqual({
      disposition: 'refused',
      reason: 'terminal-attached',
    })
    vi.restoreAllMocks()
  })

  it('send returns queued when a turn is running, else sent', () => {
    setup()
    expect(useChat.getState().send({ ...base, prompt: 'first' })).toEqual({ disposition: 'sent' })
    expect(useChat.getState().get('tab-r').running).toBe(true)
    expect(useChat.getState().send({ ...base, prompt: 'second' })).toEqual({ disposition: 'queued' })
  })

  it('reports sent for an active Epic target with the requestId', () => {
    const { handler, report } = setup()
    usePromptSessions.setState({ sessions: { 'epic-r': epic('active') }, events: {} })
    handler({ tabId: 'epic-r', prompt: 'hi', requestId: 'req-1' })
    expect(report).toHaveBeenCalledWith({ requestId: 'req-1', disposition: 'sent' })
  })

  it('reports sent for an open-tab target and queued on a second send', () => {
    const { handler, report } = setup()
    useSessions.setState({
      tabs: [
        {
          id: 'tab-o', sessionId: 'sess-o', label: 'o', cwd: '/proj/o', pid: null, status: 'dormant',
          exitCode: null, startupCommand: null, presetId: null, generation: 0,
        },
      ],
    })
    handler({ tabId: 'tab-o', prompt: 'a', requestId: 'r1' })
    handler({ tabId: 'tab-o', prompt: 'b', requestId: 'r2' })
    expect(report).toHaveBeenNthCalledWith(1, { requestId: 'r1', disposition: 'sent' })
    expect(report).toHaveBeenNthCalledWith(2, { requestId: 'r2', disposition: 'queued' })
  })

  it('reports the send result for the payload fallback, including a refusal', () => {
    const { handler, report } = setup()
    handler({ tabId: 'epic-p', prompt: 'x', sessionId: 's-p', cwd: '/p', requestId: 'r1' })
    handler({ tabId: 'epic-p2', prompt: '  ', sessionId: 's-p2', cwd: '/p', requestId: 'r2' })
    expect(report).toHaveBeenNthCalledWith(1, { requestId: 'r1', disposition: 'sent' })
    expect(report).toHaveBeenNthCalledWith(2, { requestId: 'r2', disposition: 'refused', reason: 'empty-prompt' })
  })

  it('reports refused/completed for a completed Epic', () => {
    const { handler, report, api } = setup()
    usePromptSessions.setState({ sessions: { 'epic-r': epic('completed') }, events: {} })
    handler({ tabId: 'epic-r', prompt: 'hi', requestId: 'r1' })
    expect(report).toHaveBeenCalledWith({ requestId: 'r1', disposition: 'refused', reason: 'completed' })
    expect(api.chat.run).not.toHaveBeenCalled()
  })

  it('reports refused/unknown-target when nothing matches', () => {
    const { handler, report } = setup()
    handler({ tabId: 'nope', prompt: 'hi', requestId: 'r1' })
    expect(report).toHaveBeenCalledWith({ requestId: 'r1', disposition: 'refused', reason: 'unknown-target' })
  })

  it('does not report without a string requestId', () => {
    const { handler, report } = setup()
    handler({ tabId: 'nope', prompt: 'hi' })
    expect(report).not.toHaveBeenCalled()
  })

  it('swallows a rejected report and never throws when the API is absent', async () => {
    const { handler, report, api } = setup()
    report.mockRejectedValue(new Error('boom'))
    expect(() => handler({ tabId: 'nope', prompt: 'hi', requestId: 'r1' })).not.toThrow()
    await Promise.resolve()
    delete (api.chat as Record<string, unknown>).reportExternalSendResult
    expect(() => handler({ tabId: 'nope', prompt: 'hi', requestId: 'r2' })).not.toThrow()
  })
})
