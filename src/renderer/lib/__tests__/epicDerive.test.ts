import { describe, it, expect } from 'vitest'
import { epicContextUse, epicDisplayStatus, epicPrds, epicQueuedDetail, epicStats, openRefutations, type EpicSnapshots } from '../epicDerive'
import type { PromptSession, PromptSessionEvent } from '../../state/promptSessions'
import type { TabChat } from '../../state/chat'
import type { ScheduleJob, PrdListItem } from '../../../preload/api'

function makeSession(overrides: Partial<PromptSession> = {}): PromptSession {
  return {
    id: 'epic-1',
    cwd: '/proj',
    goalText: 'Ship it',
    claudeSessionId: 'sess-1',
    status: 'active',
    createdAt: '2026-07-31T00:00:00.000Z',
    completedAt: null,
    ...overrides,
  }
}

function makeChat(overrides: Partial<TabChat> = {}): TabChat {
  return {
    turns: [],
    running: false,
    queuedPosition: 0,
    started: false,
    stream: '',
    liveToolUses: [],
    queue: [],
    activeTicket: null,
    ticketHistory: [],
    ...overrides,
  }
}

function makeJob(overrides: Partial<ScheduleJob> = {}): ScheduleJob {
  return {
    slug: '100-widget',
    title: 'Widget',
    cwd: '/proj',
    parallelGroup: 1,
    estimateMinutes: 10,
    bodyPreview: '',
    status: 'pending',
    runId: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    error: null,
    sourcePromptId: 'epic-1',
    ...overrides,
  }
}

function makeSnapshots(overrides: Partial<EpicSnapshots> = {}): EpicSnapshots {
  return {
    sessions: {},
    chats: {},
    jobs: [],
    prds: [],
    ...overrides,
  }
}

function makeResponseEvent(overrides: Partial<PromptSessionEvent> = {}): PromptSessionEvent {
  return {
    id: 'evt-1',
    promptSessionId: 'epic-1',
    kind: 'response',
    causedByEventId: null,
    at: '2026-07-31T00:00:00.000Z',
    ...overrides,
  }
}

describe('epicDerive.openRefutations', () => {
  const ev = (prdSlug: string | undefined, validation: PromptSessionEvent['validation']) =>
    makeResponseEvent({ prdSlug, validation })

  it('returns the bare slugs whose newest verdict is refuted, minus repaired ones', () => {
    const events = [ev('1-a', 'refuted'), ev('2-b', 'refuted'), ev('3-c', 'verified'), ev('b', 'verified'), ev('c', 'refuted')]
    expect(openRefutations(events)).toEqual(['a', 'c'])
    expect(openRefutations(events, ['c'])).toEqual(['a'])
    expect(openRefutations([])).toEqual([])
  })

  it('ignores an unvalidated check-in after a verdict and non-response events', () => {
    expect(openRefutations([ev('1-a', 'refuted'), ev('1-a', 'unvalidated')])).toEqual(['a'])
    expect(openRefutations([{ ...ev('1-a', 'refuted'), kind: 'prompt' }])).toEqual([])
  })

  it('a refuted event with no slug stays open, whatever comes later', () => {
    expect(openRefutations([ev(undefined, 'refuted'), ev(undefined, 'verified')], [''])).toEqual([''])
  })
})

describe('epicDerive.epicDisplayStatus', () => {
  it('returns completed when the session is archived, even if a stray job/chat says otherwise', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession({ status: 'completed' }) },
      chats: { 'epic-1': makeChat({ running: true }) },
      jobs: [makeJob({ status: 'running' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('completed')
  })

  it('returns needs when there is a pending needs-input ticket in chat history', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      chats: {
        'epic-1': makeChat({
          ticketHistory: [
            { id: 't1', tabId: 'epic-1', sessionId: 's', cwd: '/proj', text: 'q', status: 'needs-input', createdAt: 0 },
          ],
        }),
      },
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('needs')
  })

  it('returns running when chat.running is true with no queue position', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      chats: { 'epic-1': makeChat({ running: true, queuedPosition: 0 }) },
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('running')
  })

  it('returns running when a scheduler job for this epic is running', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ status: 'running' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('running')
  })

  it('returns queued when chat.running is true with a nonzero queue position', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      chats: { 'epic-1': makeChat({ running: true, queuedPosition: 2 }) },
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('queued')
  })

  it('returns queued when a scheduler job for this epic is pending', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ status: 'pending' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('queued')
  })

  it('returns failed when a job has status failed', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ status: 'failed' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('failed')
  })

  it('returns attention when a job has status needs_review', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ status: 'needs_review' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('attention')
  })

  it('a needs_review job never yields status needs — only an open chat question does', () => {
    const parkedOnly = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ status: 'needs_review', error: 'no_verdict' } as any)],
    })
    expect(epicDisplayStatus('epic-1', parkedOnly)).not.toBe('needs')
    const otherEpicQuestion = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      chats: { 'epic-2': makeChat({ ticketHistory: [{ status: 'needs-input' }] } as any) },
      jobs: [makeJob({ status: 'needs_review' })],
    })
    expect(epicDisplayStatus('epic-1', otherEpicQuestion)).toBe('attention')
  })

  it('CORE (PRD 987): returns refuted when a response event validation is refuted, ranked above failed', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ slug: '100-broke', status: 'failed' })],
      events: { 'epic-1': [makeResponseEvent({ prdSlug: '972-claimed', outcome: 'completed', validation: 'refuted' })] },
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('refuted')
  })

  it('refuted outranks a concurrently running job too', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ slug: '101-inflight', status: 'running' })],
      events: { 'epic-1': [makeResponseEvent({ prdSlug: '972-claimed', outcome: 'completed', validation: 'refuted' })] },
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('refuted')
  })

  it('an unvalidated (claimed) response event does not trigger refuted', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [],
      events: { 'epic-1': [makeResponseEvent({ prdSlug: '972-claimed', outcome: 'completed', validation: 'unvalidated' })] },
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('active')
  })

  it('refuted then verified is no longer refuted; a later refuted opens it again', () => {
    const refuted = makeResponseEvent({ prdSlug: '972-claimed', validation: 'refuted' })
    const verified = makeResponseEvent({ prdSlug: 'claimed', validation: 'verified' })
    const status = (events: PromptSessionEvent[]) =>
      epicDisplayStatus('epic-1', makeSnapshots({ sessions: { 'epic-1': makeSession() }, events: { 'epic-1': events } }))
    expect(status([refuted])).toBe('refuted')
    expect(status([refuted, verified])).toBe('active')
    expect(status([refuted, verified, refuted])).toBe('refuted')
  })

  it('refuted and repaired is no longer refuted, for this Epic and this PRD only', () => {
    const status = (repaired: Record<string, string[]>) =>
      epicDisplayStatus('epic-1', makeSnapshots({
        sessions: { 'epic-1': makeSession() },
        events: { 'epic-1': [makeResponseEvent({ prdSlug: '972-claimed', validation: 'refuted' })] },
        repaired,
      }))
    expect(status({ 'epic-1': ['claimed'] })).toBe('active')
    expect(status({ 'epic-1': ['other'] })).toBe('refuted')
    expect(status({ 'epic-2': ['claimed'] })).toBe('refuted')
  })

  it('prefers failed over a concurrently running job (a broken PRD outranks an in-flight one)', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      jobs: [makeJob({ slug: '100-broke', status: 'failed' }), makeJob({ slug: '101-inflight', status: 'running' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('failed')
  })

  it('prefers needs (chat needs-input) over a failed job', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      chats: {
        'epic-1': makeChat({
          ticketHistory: [
            { id: 't1', tabId: 'epic-1', sessionId: 's', cwd: '/proj', text: 'q', status: 'needs-input', createdAt: 0 },
          ],
        }),
      },
      jobs: [makeJob({ status: 'failed' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('needs')
  })

  it('prefers completed (archived session) over a failed job', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession({ status: 'completed' }) },
      jobs: [makeJob({ status: 'failed' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('completed')
  })
})

describe('epicDerive outside waits', () => {
  const wait = (slug: string, waitsFor: string) =>
    makeJob({ slug, outsideWait: { waitsFor, since: null, lastDate: null, rootSlug: slug } })
  const withJobs = (jobs: ScheduleJob[]) => makeSnapshots({ sessions: { 'epic-1': makeSession() }, jobs })

  it('a session with only waiting jobs is not queued; the detail says what they wait for', () => {
    const snapshots = withJobs([wait('100-a', 'the 0.166.0 release'), wait('101-b', 'the 0.166.0 release')])
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('active')
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('waiting for: the 0.166.0 release')
  })

  it('names each different outside event once', () => {
    const snapshots = withJobs([wait('100-a', 'the release'), wait('101-b', 'a reply'), wait('102-c', 'the release')])
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('waiting for: the release, a reply')
  })

  it('one waiting and one runnable job is still queued', () => {
    const snapshots = withJobs([wait('100-a', 'the release'), makeJob({ slug: '101-b' })])
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('queued')
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('queued — waiting for the scheduler')
  })
})

describe('epicDerive.epicQueuedDetail', () => {
  it('names the session-slot pool when the chat run is queued behind it, with position', () => {
    const snapshots = makeSnapshots({
      chats: { 'epic-1': makeChat({ running: true, queuedPosition: 2 }) },
    })
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('queued — waiting on a session slot (position 2)')
  })

  it('names the scheduler when a PRD job is pending with no chat queue position', () => {
    const snapshots = makeSnapshots({
      jobs: [makeJob({ status: 'pending' })],
    })
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('queued — waiting for the scheduler')
  })

  it('names the failed PRD slug', () => {
    const snapshots = makeSnapshots({
      jobs: [makeJob({ slug: '964-epic-detail-agent-readout', status: 'failed' })],
    })
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('failed — PRD 964-epic-detail-agent-readout did not complete')
  })

  it('names the needs_review PRD slug', () => {
    const snapshots = makeSnapshots({
      jobs: [makeJob({ slug: '964-epic-detail-agent-readout', status: 'needs_review' })],
    })
    expect(epicQueuedDetail('epic-1', snapshots)).toBe(
      'PRD 964-epic-detail-agent-readout is parked and the scheduler is fixing it — nothing is needed from you.',
    )
  })

  it('adds the park cause from the needs_review job error', () => {
    const snapshots = makeSnapshots({
      jobs: [makeJob({ slug: '964-x', status: 'needs_review', error: 'sentinel_fail: gate red' } as any)],
    })
    expect(epicQueuedDetail('epic-1', snapshots)).toBe(
      'PRD 964-x is parked and the scheduler is fixing it — nothing is needed from you. Its checks did not pass.',
    )
  })

  it('returns undefined when nothing is queued', () => {
    const snapshots = makeSnapshots({
      chats: { 'epic-1': makeChat({ running: true, queuedPosition: 0 }) },
    })
    expect(epicQueuedDetail('epic-1', snapshots)).toBeUndefined()
  })

  // An idle active Epic reports its REAL state. It used to report 'draft',
  // a label for an Epic state that does not exist.
  it('returns active when active with no runs/PRDs/needs-input', () => {
    const snapshots = makeSnapshots({ sessions: { 'epic-1': makeSession() } })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('active')
  })

  it('ignores jobs/chats belonging to a different epic', () => {
    const snapshots = makeSnapshots({
      sessions: { 'epic-1': makeSession() },
      chats: { 'epic-2': makeChat({ running: true }) },
      jobs: [makeJob({ sourcePromptId: 'epic-2', status: 'running' })],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('active')
  })
})

describe('epicDerive.epicPrds', () => {
  it('joins listPrds entries with schedule jobs on sourcePromptId, defaulting to draft with no job row', () => {
    const prdWithJob: PrdListItem = {
      slug: '100-widget',
      parallelGroup: 1,
      title: 'Widget',
      cwd: '/proj',
      estimateMinutes: 10,
      mtimeMs: 123,
      sourcePromptId: 'epic-1',
    }
    const prdWithoutJob: PrdListItem = {
      slug: '101-gadget',
      parallelGroup: 1,
      title: 'Gadget',
      cwd: '/proj',
      estimateMinutes: 5,
      mtimeMs: 456,
      sourcePromptId: 'epic-1',
    }
    const otherEpicPrd: PrdListItem = {
      slug: '102-other',
      parallelGroup: 1,
      title: 'Other',
      cwd: '/proj',
      estimateMinutes: 5,
      mtimeMs: 789,
      sourcePromptId: 'epic-2',
    }
    const snapshots = makeSnapshots({
      prds: [prdWithJob, prdWithoutJob, otherEpicPrd],
      jobs: [makeJob({ slug: '100-widget', status: 'completed' })],
    })
    const result = epicPrds('epic-1', snapshots)
    expect(result).toHaveLength(2)
    expect(result.find((p) => p.slug === '100-widget')?.status).toBe('completed')
    expect(result.find((p) => p.slug === '101-gadget')?.status).toBe('draft')
    expect(result.find((p) => p.slug === '101-gadget')?.job).toBeNull()
  })

  it('reports an archived PRD\'s resolved status instead of draft when its job row is gone', () => {
    const archivedCompleted: PrdListItem = {
      slug: '200-shipped',
      parallelGroup: 1,
      title: 'Shipped',
      cwd: '/proj',
      estimateMinutes: 10,
      mtimeMs: 123,
      sourcePromptId: 'epic-1',
      archived: true,
      archivedStatus: 'completed',
    }
    const archivedFailed: PrdListItem = {
      slug: '201-broke',
      parallelGroup: 1,
      title: 'Broke',
      cwd: '/proj',
      estimateMinutes: 10,
      mtimeMs: 124,
      sourcePromptId: 'epic-1',
      archived: true,
      archivedStatus: 'failed',
    }
    // No job rows for either slug — the whole point: an archived PRD's job
    // row can have already aged out of queue.json into history.jsonl.
    const snapshots = makeSnapshots({ prds: [archivedCompleted, archivedFailed], jobs: [] })
    const result = epicPrds('epic-1', snapshots)
    expect(result).toHaveLength(2)
    const shipped = result.find((p) => p.slug === '200-shipped')
    expect(shipped?.status).toBe('completed')
    expect(shipped?.archived).toBe(true)
    const broke = result.find((p) => p.slug === '201-broke')
    expect(broke?.status).toBe('failed')
    expect(broke?.archived).toBe(true)
  })
})

describe('epicDerive.epicStats', () => {
  it('returns null when the chat key has not been hydrated', () => {
    const snapshots = makeSnapshots()
    expect(epicStats('epic-1', snapshots)).toBeNull()
  })

  it('counts turns and summed tool uses when hydrated', () => {
    const snapshots = makeSnapshots({
      chats: {
        'epic-1': makeChat({
          turns: [
            { id: 't1', role: 'user', text: 'hi', at: 0 },
            { id: 't2', role: 'assistant', text: 'ok', at: 1, toolUses: [{ id: 'u1', kind: 'tool', label: 'Read' }, { id: 'u2', kind: 'tool', label: 'Edit' }] },
            { id: 't3', role: 'assistant', text: 'done', at: 2, toolUses: [{ id: 'u3', kind: 'tool', label: 'Bash' }] },
          ],
        }),
      },
    })
    expect(epicStats('epic-1', snapshots)).toEqual({ turns: 3, toolCalls: 3, tokens: null, context: null, contextUse: null })
  })

  it('formats tokens as k/M and omits them when no usage is recorded', () => {
    const withUsage = makeSnapshots({
      chats: { 'epic-1': makeChat({ turns: [{ id: 't1', role: 'user', text: 'hi', at: 0 }] }) },
      usage: { 'epic-1': { inputTokens: 900_000, outputTokens: 300_000 } },
    })
    expect(epicStats('epic-1', withUsage)?.tokens).toBe('1.2M')

    const withoutUsage = makeSnapshots({
      chats: { 'epic-1': makeChat({ turns: [{ id: 't1', role: 'user', text: 'hi', at: 0 }] }) },
    })
    expect(epicStats('epic-1', withoutUsage)?.tokens).toBeNull()
  })

  it('formats lastContext as a compact context size, null when unknown', () => {
    const chats = { 'epic-1': makeChat({ turns: [{ id: 't1', role: 'user' as const, text: 'hi', at: 0 }] }) }
    const known = makeSnapshots({ chats, usage: { 'epic-1': { inputTokens: 1, outputTokens: 1, lastContext: 412_000, calls: 3 } } })
    expect(epicStats('epic-1', known)?.context).toBe('412K')

    const nullCtx = makeSnapshots({ chats, usage: { 'epic-1': { inputTokens: 1, outputTokens: 1, lastContext: null, calls: 0 } } })
    expect(epicStats('epic-1', nullCtx)?.context).toBeNull()
    expect(epicStats('epic-1', nullCtx)?.contextUse).toBeNull()

    const noField = makeSnapshots({ chats, usage: { 'epic-1': { inputTokens: 1, outputTokens: 1 } } })
    expect(epicStats('epic-1', noField)?.context).toBeNull()
    expect(epicStats('epic-1', makeSnapshots({ chats }))?.context).toBeNull()
  })

  it('carries contextUse when the window is known, and keeps context alone when it is not', () => {
    const chats = { 'epic-1': makeChat() }
    const stats = (contextWindow?: number | null) =>
      epicStats('epic-1', makeSnapshots({ chats, usage: { 'epic-1': { inputTokens: 1, outputTokens: 1, lastContext: 168_000, contextWindow } } }))
    expect(stats(400_000)?.contextUse).toEqual({ pct: 42, level: 'caution', used: '168K', window: '400K' })
    expect(stats()).toMatchObject({ context: '168K', contextUse: null })
  })
})

describe('epicDerive.epicContextUse', () => {
  const use = (lastContext?: number | null, contextWindow?: number | null) =>
    epicContextUse({ inputTokens: 1, outputTokens: 1, lastContext, contextWindow })

  it.each([
    [32_000, 32, 'good'],
    // The level follows the rounded pct the person sees.
    [32_499, 32, 'good'],
    [32_500, 33, 'caution'],
    [33_000, 33, 'caution'],
    [69_000, 69, 'caution'],
    [69_500, 70, 'high'],
    [70_000, 70, 'high'],
    [130_000, 100, 'high'],
  ])('%i of 100K tokens: pct %i, level %s', (lastContext, pct, level) => {
    expect(use(lastContext, 100_000)).toMatchObject({ pct, level })
  })

  it('is null when either number is missing, null or not above 0', () => {
    expect(epicContextUse(undefined)).toBeNull()
    expect(use(168_000)).toBeNull()
    expect(use(168_000, null)).toBeNull()
    expect(use(168_000, 0)).toBeNull()
    expect(use(undefined, 400_000)).toBeNull()
    expect(use(null, 400_000)).toBeNull()
    expect(use(0, 400_000)).toBeNull()
  })
})

describe('epicDerive — cancelled jobs (main sets cancelled: true)', () => {
  const session = { 'epic-1': makeSession() }
  it('a cancelled failed or needs_review job never makes the Epic failed/attention', () => {
    const snapshots = makeSnapshots({
      sessions: session,
      jobs: [
        makeJob({ slug: '100-cancelled', status: 'failed', cancelled: true }),
        makeJob({ slug: '101-parked-cancelled', status: 'needs_review', cancelled: true }),
      ],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('active')
    expect(epicQueuedDetail('epic-1', snapshots)).toBeUndefined()
  })
  it('a real failure next to cancelled rows still paints failed and names the real slug', () => {
    const snapshots = makeSnapshots({
      sessions: session,
      jobs: [
        makeJob({ slug: '100-cancelled', status: 'failed', cancelled: true }),
        makeJob({ slug: '101-parked-cancelled', status: 'needs_review', cancelled: true }),
        makeJob({ slug: '102-broke', status: 'failed' }),
      ],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('failed')
    expect(epicQueuedDetail('epic-1', snapshots)).toBe('failed — PRD 102-broke did not complete')
  })
  it('a real park next to a cancelled failure paints attention, not failed', () => {
    const snapshots = makeSnapshots({
      sessions: session,
      jobs: [
        makeJob({ slug: '100-cancelled', status: 'failed', cancelled: true }),
        makeJob({ slug: '103-parked', status: 'needs_review' }),
      ],
    })
    expect(epicDisplayStatus('epic-1', snapshots)).toBe('attention')
    expect(epicQueuedDetail('epic-1', snapshots)).not.toMatch(/100-cancelled/)
  })
  it('epicPrds carries cancelled: true only when its job does', () => {
    const prd = (slug: string): PrdListItem => ({
      slug, parallelGroup: 1, title: slug, cwd: '/proj', estimateMinutes: 1, mtimeMs: 1, sourcePromptId: 'epic-1',
    })
    const snapshots = makeSnapshots({
      prds: [prd('100-cancelled'), prd('101-parked-cancelled'), prd('102-broke')],
      jobs: [
        makeJob({ slug: '100-cancelled', status: 'failed', cancelled: true }),
        makeJob({ slug: '101-parked-cancelled', status: 'needs_review', cancelled: true }),
        makeJob({ slug: '102-broke', status: 'failed' }),
      ],
    })
    const bySlug = new Map(epicPrds('epic-1', snapshots).map((p) => [p.slug, p]))
    expect(bySlug.get('100-cancelled')?.cancelled).toBe(true)
    expect(bySlug.get('101-parked-cancelled')?.cancelled).toBe(true)
    expect(bySlug.get('102-broke')?.cancelled).toBeUndefined()
    expect(bySlug.get('102-broke')?.status).toBe('failed')
  })
})
