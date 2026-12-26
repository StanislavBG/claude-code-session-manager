// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest'
import { usePromptSessions, type PromptSession } from '../../../state/promptSessions'
import { useChat } from '../../../state/chat'
import { useToast } from '../../../state/toast'
import { SESSION_COLUMN_CLASS, SESSION_GUTTER_CLASS } from '../feedColumn'

vi.mock('../../../lib/inboundOpeningPrompt', async (orig) => ({
  ...(await orig<object>()),
  composeApprovalOpening: vi.fn(async (_e: unknown, comment: string) => ({
    openingPrompt: `OPENING\nOwner correction: ${comment}`,
    sections: [],
  })),
}))

let container: HTMLDivElement | null = null
let root: Root | null = null
let ownerComment: ReturnType<typeof vi.fn>
let sendBack: ReturnType<typeof vi.fn>
let approveProposed: ReturnType<typeof vi.fn>
let markCompleted: ReturnType<typeof vi.fn>
let send: ReturnType<typeof vi.fn>
let show: ReturnType<typeof vi.fn>

function epic(over: Record<string, unknown> = {}): PromptSession {
  return {
    id: 'e1',
    cwd: '/p/recv',
    claudeSessionId: 'e1',
    status: 'proposed',
    goalText: 'Do the thing',
    tag: 'feature',
    ...over,
  } as unknown as PromptSession
}

const inboundEpic = (ask?: string) =>
  epic({
    source: {
      producer: 'cross-project-feedback',
      fromCwd: '/home/u/Projects/sender',
      ...(ask === undefined ? {} : { proposal: { ask } }),
      replyTo: { cwd: '/home/u/Projects/sender', epicId: 's1', claudeSessionId: 's1' },
    },
  })

beforeEach(() => {
  ownerComment = vi.fn(async () => ({ ok: true }))
  sendBack = vi.fn(async () => ({ ok: true }))
  ;(window as unknown as { api: unknown }).api = { promptSessions: { ownerComment, sendBack } }
  approveProposed = vi.fn((id: string, _s: string, intake?: { openingPrompt: string }) => ({
    ...usePromptSessions.getState().sessions[id],
    status: 'active',
    openingPrompt: intake?.openingPrompt,
  }))
  markCompleted = vi.fn(async () => {})
  send = vi.fn()
  show = vi.fn(() => 'id')
  usePromptSessions.setState({ approveProposed, markCompleted } as never)
  useChat.setState({ send } as never)
  useToast.setState({ show } as never)
})

afterEach(() => {
  if (root && container) {
    act(() => root!.unmount())
    container.remove()
  }
  container = null
  root = null
})

async function mount(e: PromptSession) {
  usePromptSessions.setState({ sessions: { [e.id]: e } } as never)
  const { EpicApprovalBar } = await import('../EpicApprovalBar')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(createElement(EpicApprovalBar, { epic: e })))
  return container
}

const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null

function type(el: HTMLElement, text: string) {
  const ta = q(el, 'epic-approval-comment') as unknown as HTMLTextAreaElement
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  act(() => {
    setter.call(ta, text)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function click(btn: HTMLButtonElement | null) {
  await act(async () => {
    btn!.click()
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe("EpicApprovalBar records the press as the owner's answer", () => {
  it('Approve & start answers the Ask of a request from another project', async () => {
    const el = await mount(inboundEpic('Publish the episode page.'))
    type(el, 'typed but not sent')
    await click(q(el, 'epic-approve'))
    expect(send.mock.calls[0][0].origin).toBe('inbound-proposal')
    expect(send.mock.calls[0][0].questionReply).toEqual({
      questions: ['Publish the episode page.'],
      answers: [{ kind: 'approve' }],
    })
  })

  it('Approve with comment adds the trimmed comment as the note', async () => {
    const el = await mount(inboundEpic('Publish the episode page.'))
    type(el, '  Use the second cover.  ')
    await click(q(el, 'epic-approve-with-comment'))
    expect(send.mock.calls[0][0].origin).toBe('inbound-proposal')
    expect(send.mock.calls[0][0].questionReply).toEqual({
      questions: ['Publish the episode page.'],
      answers: [{ kind: 'approve', note: 'Use the second cover.' }],
    })
  })

  it('falls back to the title only, and cuts a long ask to 4000 characters', async () => {
    const el = await mount({ ...inboundEpic(), goalText: 'Do the thing\n\nSecret plan details' })
    await click(q(el, 'epic-approve'))
    expect(send.mock.calls[0][0].questionReply.questions).toEqual(['Do the thing'])
    act(() => root!.unmount())
    container!.remove()
    const el2 = await mount(inboundEpic('a'.repeat(5000)))
    await click(q(el2, 'epic-approve'))
    expect(send.mock.calls[1][0].questionReply.questions).toEqual(['a'.repeat(4000)])
  })

  it('a session of this project keeps origin human and sends no questionReply', async () => {
    const el = await mount(epic())
    await click(q(el, 'epic-approve'))
    type(el, 'a comment')
    await click(q(el, 'epic-approve-with-comment'))
    expect(send).toHaveBeenCalledTimes(2)
    for (const [args] of send.mock.calls) {
      expect(args.origin).toBe('human')
      expect(args).not.toHaveProperty('questionReply')
    }
  })
})

describe('EpicApprovalBar comment actions', () => {
  it('disables both comment buttons while the comment is empty', async () => {
    const el = await mount(inboundEpic())
    expect((q(el, 'epic-approval-comment') as unknown as HTMLTextAreaElement).maxLength).toBe(4000)
    expect(q(el, 'epic-approve-with-comment')!.disabled).toBe(true)
    expect(q(el, 'epic-send-back')!.disabled).toBe(true)
    type(el, '   ')
    expect(q(el, 'epic-approve-with-comment')!.disabled).toBe(true)
    type(el, 'fix it')
    expect(q(el, 'epic-approve-with-comment')!.disabled).toBe(false)
    expect(q(el, 'epic-send-back')!.disabled).toBe(false)
    expect(q(el, 'epic-approve')!.disabled).toBe(false)
  })

  it('approve with comment records first, then sends a prompt containing the comment', async () => {
    const el = await mount(epic())
    type(el, 'Use the v2 route instead.')
    await click(q(el, 'epic-approve-with-comment'))
    expect(ownerComment).toHaveBeenCalledWith({ cwd: '/p/recv', epicId: 'e1', comment: 'Use the v2 route instead.', mode: 'approve' })
    expect(ownerComment.mock.invocationCallOrder[0]).toBeLessThan(approveProposed.mock.invocationCallOrder[0])
    expect(approveProposed).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].prompt).toContain('Use the v2 route instead.')
    expect(send.mock.calls[0][0].origin).toBe('human')
  })

  it('does not approve when ownerComment fails', async () => {
    ownerComment.mockResolvedValueOnce({ ok: false, error: 'boom' })
    const el = await mount(epic())
    type(el, 'x')
    await click(q(el, 'epic-approve-with-comment'))
    expect(approveProposed).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalledWith('error', expect.stringContaining('boom'))

    ownerComment.mockRejectedValueOnce(new Error('ipc down'))
    await click(q(el, 'epic-approve-with-comment'))
    expect(approveProposed).not.toHaveBeenCalled()
    expect(show).toHaveBeenCalledWith('error', expect.stringContaining('ipc down'))
  })

  it('hides send-back for a non-inbound proposal', async () => {
    const el = await mount(epic())
    expect(q(el, 'epic-send-back')).toBeNull()
    expect(q(el, 'epic-approve-with-comment')).not.toBeNull()
  })

  it('send-back success keeps the session proposed and never approves or discards', async () => {
    const el = await mount(inboundEpic())
    type(el, 'Please narrow the plan.')
    await click(q(el, 'epic-send-back'))
    expect(sendBack).toHaveBeenCalledWith({ cwd: '/p/recv', epicId: 'e1', comment: 'Please narrow the plan.' })
    expect(approveProposed).not.toHaveBeenCalled()
    expect(markCompleted).not.toHaveBeenCalled()
    expect(usePromptSessions.getState().sessions.e1.status).toBe('proposed')
    expect(show).toHaveBeenCalledWith('info', expect.stringContaining('sender'))
    expect((q(el, 'epic-approval-comment') as unknown as HTMLTextAreaElement).value).toBe('')
  })

  it('send-back failure toasts the error and keeps the comment', async () => {
    sendBack.mockResolvedValueOnce({ ok: false, error: 'no replies left' })
    const el = await mount(inboundEpic())
    type(el, 'keep me')
    await click(q(el, 'epic-send-back'))
    expect(show).toHaveBeenCalledWith('error', 'no replies left')
    expect((q(el, 'epic-approval-comment') as unknown as HTMLTextAreaElement).value).toBe('keep me')
  })

  it('retry after a failed approve does not re-record the same comment; edited text records again', async () => {
    approveProposed.mockImplementationOnce(() => null)
    const el = await mount(epic())
    type(el, 'same text')
    await click(q(el, 'epic-approve-with-comment'))
    expect(ownerComment).toHaveBeenCalledTimes(1)
    approveProposed.mockImplementationOnce(() => null)
    await click(q(el, 'epic-approve-with-comment'))
    expect(ownerComment).toHaveBeenCalledTimes(1)
    expect(approveProposed).toHaveBeenCalledTimes(2)
    type(el, 'edited text')
    await click(q(el, 'epic-approve-with-comment'))
    expect(ownerComment).toHaveBeenCalledTimes(2)
  })

  it('send-back whose Discussion record failed shows an error toast and still the success toast', async () => {
    sendBack.mockResolvedValueOnce({ ok: true, recorded: { ok: false, error: 'disk full' } })
    const el = await mount(inboundEpic())
    type(el, 'note')
    await click(q(el, 'epic-send-back'))
    expect(show).toHaveBeenCalledWith('info', expect.stringContaining('sender'))
    expect(show).toHaveBeenCalledWith('error', expect.stringMatching(/not saved to Discussion.*disk full/))
  })
  it('inbound note uses readable honey-dark, not pale amber', async () => {
    const el = await mount(inboundEpic())
    const note = el.querySelector('[data-testid="epic-approval-inbound-note"]')!
    expect(note.className).toContain('text-honey-dark')
    expect(note.className).not.toContain('text-amber-300')
  })
})

describe('EpicApprovalBar layout', () => {
  it('puts all content in the shared session column under a full-width bar', async () => {
    const el = await mount(inboundEpic())
    const bar = el.querySelector('[data-testid="epic-approval-bar"]')!
    const column = el.querySelector('[data-testid="epic-approval-column"]')!
    expect([...bar.children]).toEqual([column])
    for (const c of SESSION_COLUMN_CLASS.split(' ')) expect(column.classList.contains(c), c).toBe(true)
    for (const c of [SESSION_GUTTER_CLASS, 'border-t', 'bg-butter/10']) expect(bar.classList.contains(c), c).toBe(true)
    expect(bar.className).not.toContain('max-w-')
    expect(el.innerHTML).not.toContain('max-w-[760px]')
    expect(el.innerHTML).not.toContain('px-[22px]')
  })

  it('wraps the button row', async () => {
    const el = await mount(inboundEpic())
    const row = q(el, 'epic-approve')!.parentElement!
    expect(row.querySelectorAll('button').length).toBe(4)
    expect(row.classList.contains('flex-wrap')).toBe(true)
  })
})
