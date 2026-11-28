import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { PromptSession } from '../../state/promptSessions'
import { composeInboundOpening, composeApprovalOpening } from '../inboundOpeningPrompt'

function epic(over: Partial<PromptSession> = {}): PromptSession {
  return {
    id: 'e1',
    cwd: '/tmp/proj',
    goalText: 'Goal: t',
    claudeSessionId: 's1',
    status: 'proposed',
    createdAt: '',
    completedAt: null,
    tag: 'feature',
    agentType: 'architect',
    sections: [
      { kind: 'input', label: 'Input', text: 'INBOUND FEEDBACK' },
      { kind: 'goal', label: 'Goal', text: 'Goal: t\n\ndetails' },
      { kind: 'reference', label: 'Reference', text: 'Reference: /a/b', source: '/a/b' },
    ],
    ...over,
  } as PromptSession
}

describe('composeInboundOpening', () => {
  let listPersonas: ReturnType<typeof vi.fn>
  let getPersonaBody: ReturnType<typeof vi.fn>
  beforeEach(() => {
    listPersonas = vi.fn().mockResolvedValue([{ name: 'architect', description: 'plans work' }])
    getPersonaBody = vi.fn().mockResolvedValue({ path: '/p/architect.md', text: '---\nname: x\n---\nPERSONA RULES' })
    vi.stubGlobal('window', { api: { agents: { listPersonas, getPersonaBody } } })
  })

  it('emits the Actor, Input then Mission slots in order, with their parts', async () => {
    const out = await composeInboundOpening(epic())
    expect(out).not.toBeNull()
    const kinds = out!.sections.map((s) => s.kind)
    const order = ['actor', 'input', 'mission']
    const idx = kinds.map((k) => order.indexOf(k))
    expect(idx).toEqual([...idx].sort((a, b) => a - b))
    expect(kinds[0]).toBe('actor')
    expect(kinds).toContain('input')
    expect(kinds).toContain('mission')
    const parts = out!.sections.map((s) => s.part)
    expect(parts).toContain('persona')
    expect(parts).toContain('job-type')
    expect(parts[parts.length - 1]).toBe('goal')
    expect(out!.openingPrompt).toContain('PERSONA RULES')
    expect(out!.openingPrompt).toContain('Goal: t\n\ndetails')
    expect(out!.openingPrompt).not.toContain('Goal: Goal:')
  })

  it('AIM-shaped stored sections compose the same result as the legacy fixture', async () => {
    const legacy = await composeInboundOpening(epic())
    const aim = await composeInboundOpening(
      epic({
        sections: [
          { kind: 'input', part: 'grounding', label: 'Input', text: 'INBOUND FEEDBACK' },
          { kind: 'input', part: 'reference', label: 'Reference', text: 'Reference: /a/b', source: '/a/b' },
          { kind: 'mission', part: 'goal', label: 'Goal', text: 'Goal: t\n\ndetails' },
        ],
      } as Partial<PromptSession>),
    )
    expect(aim).not.toBeNull()
    expect(aim!.openingPrompt).toBe(legacy!.openingPrompt)
    expect(aim!.sections).toEqual(legacy!.sections)
  })

  it('returns null with no stored sections', async () => {
    expect(await composeInboundOpening(epic({ sections: undefined }))).toBeNull()
    expect(await composeInboundOpening(epic({ sections: [] }))).toBeNull()
  })

  it('returns null (never throws) on lookup failure', async () => {
    listPersonas.mockRejectedValue(new Error('boom'))
    expect(await composeInboundOpening(epic())).toBeNull()
  })
})

describe('composeApprovalOpening', () => {
  let listPersonas: ReturnType<typeof vi.fn>
  let getPersonaBody: ReturnType<typeof vi.fn>
  beforeEach(() => {
    listPersonas = vi.fn().mockResolvedValue([{ name: 'architect', description: 'plans work' }])
    getPersonaBody = vi.fn().mockResolvedValue({ path: '/p/architect.md', text: '---\nname: x\n---\nPERSONA RULES' })
    vi.stubGlobal('window', { api: { agents: { listPersonas, getPersonaBody } } })
  })

  it('with sections: the stored composition plus an owner-correction section', async () => {
    const out = await composeApprovalOpening(epic(), '  use the v2 API  ')
    expect(out.openingPrompt).toContain('PERSONA RULES')
    expect(out.openingPrompt).toContain('Goal: t\n\ndetails')
    expect(out.openingPrompt).toContain('use the v2 API')
    expect(out.sections.some((s) => s.part === 'owner-correction')).toBe(true)
    expect(listPersonas).toHaveBeenCalled()
    expect(getPersonaBody).toHaveBeenCalled()
  })

  it('without sections: falls back to the goal and still carries the comment', async () => {
    const out = await composeApprovalOpening(
      epic({ sections: undefined, openingPrompt: 'ORIGINAL GOAL TEXT' } as Partial<PromptSession>),
      'do X first',
    )
    expect(out.openingPrompt).toContain('ORIGINAL GOAL TEXT')
    expect(out.openingPrompt).toContain('do X first')
    expect(out.sections.some((s) => s.part === 'owner-correction')).toBe(true)
  })

  it('persona lookup rejecting: falls back, never throws', async () => {
    listPersonas.mockRejectedValue(new Error('boom'))
    const out = await composeApprovalOpening(epic(), 'keep it small')
    expect(out.openingPrompt).toContain('Goal: t')
    expect(out.openingPrompt).toContain('keep it small')
  })

  it('keeps a multi-line comment verbatim', async () => {
    const comment = 'line one\n  - bullet two\n\nline four'
    const out = await composeApprovalOpening(epic(), comment)
    expect(out.openingPrompt).toContain(comment.trim())
    const fb = await composeApprovalOpening(epic({ sections: [] }), comment)
    expect(fb.openingPrompt).toContain(comment.trim())
  })
})
