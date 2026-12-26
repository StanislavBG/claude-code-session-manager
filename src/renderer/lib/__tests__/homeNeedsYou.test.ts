import { describe, it, expect } from 'vitest'
import { buildNeedsYouRows, QUARANTINE_ESCALATE_MS } from '../homeNeedsYou'

describe('buildNeedsYouRows', () => {
  it('surfaces a proposed Epic', () => {
    const sessions = { 'epic-1': { id: 'epic-1', cwd: '/home/bilko/Projects/sigma', goalText: 'Score signals', tag: 'feature' } }
    const rows = buildNeedsYouRows(sessions, {}, [])
    expect(rows).toEqual([
      {
        id: 'proposed:epic-1',
        kind: 'proposed-epic',
        label: 'Proposed Epic — awaiting approval',
        detail: 'Score signals',
        meta: 'tag: feature',
        project: 'sigma',
        cwd: '/home/bilko/Projects/sigma',
        epicId: 'epic-1',
        jobSlug: null,
      },
    ])
  })

  it('surfaces a chat whose last ticket needs input, ignores an earlier resolved one', () => {
    const chats = {
      'epic-2': {
        ticketHistory: [
          { id: 't1', tabId: 'epic-2', cwd: '/x', status: 'done', text: 'first' },
          { id: 't2', tabId: 'epic-2', cwd: '/x', status: 'needs-input', text: 'which port?' },
        ],
      },
    }
    const rows = buildNeedsYouRows({}, chats, [])
    expect(rows).toEqual([
      {
        id: 'needs-input:t2',
        kind: 'needs-input',
        label: 'Session is asking a question',
        detail: 'which port?',
        meta: 'Stopped mid-run, waiting on your reply.',
        project: 'x',
        cwd: '/x',
        epicId: 'epic-2',
        jobSlug: null,
      },
    ])
  })

  it('ignores a chat whose last ticket already resolved', () => {
    const chats = { 'epic-3': { ticketHistory: [{ id: 't1', tabId: 'epic-3', cwd: '/x', status: 'done', text: 'ok' }] } }
    expect(buildNeedsYouRows({}, chats, [])).toEqual([])
  })

  it('surfaces a failed scheduler job with its error', () => {
    const jobs = [{ slug: '828-foo', title: 'Foo PRD', cwd: '/home/bilko/Projects/session-manager', status: 'failed', error: 'exit 1' }]
    const rows = buildNeedsYouRows({}, {}, jobs)
    expect(rows).toEqual([
      {
        id: 'job:828-foo',
        kind: 'job-failed',
        label: 'Scheduler job failed',
        detail: 'Foo PRD',
        meta: 'exit 1',
        project: 'session-manager',
        epicId: null,
        jobSlug: '828-foo',
      },
    ])
  })

  it('adds no row for a needs_review job — the scheduler is fixing it, not asking the human', () => {
    const jobs = [{ slug: '829-bar', title: 'Bar PRD', cwd: '/home/bilko/Projects/session-manager', status: 'needs_review', error: 'gate red' }]
    expect(buildNeedsYouRows({}, {}, jobs)).toEqual([])
  })

  it('ignores jobs in other statuses', () => {
    const jobs = [{ slug: 'a', title: 't', cwd: null, status: 'pending', error: null }]
    expect(buildNeedsYouRows({}, {}, jobs)).toEqual([])
  })

  it('surfaces a quarantined job with an adopt action, never Retry, not escalated when fresh', () => {
    const now = Date.parse('2026-08-08T12:00:00.000Z')
    const jobs = [{
      slug: '821-ops-feedback-guard-silent-green',
      title: 'Ops feedback guard',
      cwd: '/home/bilko/Projects/burrow',
      status: 'quarantined',
      error: null,
      statusHistory: [{ to: 'quarantined', at: new Date(now - 60 * 60 * 1000).toISOString() }],
    }]
    const rows = buildNeedsYouRows({}, {}, jobs, now)
    expect(rows).toEqual([
      {
        id: 'job:821-ops-feedback-guard-silent-green',
        kind: 'job-quarantined',
        label: 'Scheduler PRD quarantined',
        detail: 'Ops feedback guard',
        meta: 'No createdVia provenance for 1h — adopt it to run, or archive from the Scheduler tab.',
        project: 'burrow',
        epicId: null,
        jobSlug: '821-ops-feedback-guard-silent-green',
        escalated: false,
      },
    ])
  })

  it('escalates a quarantined job once it has sat un-adopted past QUARANTINE_ESCALATE_MS, not before', () => {
    const now = Date.parse('2026-08-08T12:00:00.000Z')
    const justUnder = [{
      slug: 'fresh',
      title: 't',
      cwd: '/p',
      status: 'quarantined',
      error: null,
      statusHistory: [{ to: 'quarantined', at: new Date(now - (QUARANTINE_ESCALATE_MS - 1)).toISOString() }],
    }]
    expect(buildNeedsYouRows({}, {}, justUnder, now)[0].escalated).toBe(false)

    const atThreshold = [{
      slug: 'stale',
      title: 't',
      cwd: '/p',
      status: 'quarantined',
      error: null,
      statusHistory: [{ to: 'quarantined', at: new Date(now - QUARANTINE_ESCALATE_MS).toISOString() }],
    }]
    const row = buildNeedsYouRows({}, {}, atThreshold, now)[0]
    expect(row.escalated).toBe(true)
    expect(row.label).toBe('Quarantined PRD — stale, needs adoption')
  })

  it('surfaces a quarantined job with no recorded timestamp as non-escalated (never guessed)', () => {
    const jobs = [{ slug: 'no-history', title: 't', cwd: '/p', status: 'quarantined', error: null }]
    const row = buildNeedsYouRows({}, {}, jobs)[0]
    expect(row.escalated).toBe(false)
    expect(row.meta).toBe('No createdVia provenance. Adopt it to run, or archive from the Scheduler tab.')
  })

  it('surfaces a running job stamped with overrun', () => {
    const jobs = [{
      slug: '900-slow-thing',
      title: 'The slow thing',
      cwd: '/home/bilko/Projects/starry-night-ships',
      status: 'running',
      error: null,
      overrun: { ratio: 4.9, ranMs: 108 * 60_000, estimateMinutes: 22, at: '2026-09-11T00:00:00.000Z' },
    }]
    const rows = buildNeedsYouRows({}, {}, jobs)
    expect(rows).toEqual([
      {
        id: 'job:900-slow-thing',
        kind: 'job-overrunning',
        label: 'Scheduler job running over its own estimate',
        detail: 'The slow thing',
        meta: 'Ran 108m vs 22m estimate (4.9x). Check the run log, then let it finish or cancel it via scheduler_cancel_job.',
        project: 'starry-night-ships',
        epicId: null,
        jobSlug: '900-slow-thing',
      },
    ])
  })

  it('ignores an unstamped running job', () => {
    const jobs = [{ slug: '901-ok', title: 't', cwd: '/p', status: 'running', error: null }]
    expect(buildNeedsYouRows({}, {}, jobs)).toEqual([])
  })

  it('ignores a completed job with a stale overrun field', () => {
    const jobs = [{
      slug: '902-done',
      title: 't',
      cwd: '/p',
      status: 'completed',
      error: null,
      overrun: { ratio: 5, ranMs: 100_000, estimateMinutes: 10, at: '2026-09-11T00:00:00.000Z' },
    }]
    expect(buildNeedsYouRows({}, {}, jobs)).toEqual([])
  })

  describe('outside items', () => {
    const item = (over: Partial<Record<string, unknown>> = {}) => ({
      app: 'portfolio',
      id: 'i1',
      title: 'Approve the weekly plan',
      why: 'Three changes are waiting',
      link: 'https://example.test/plan',
      options: ['Yes', 'No'],
      externalRef: null,
      status: 'open' as const,
      answer: null,
      createdAt: '2026-11-20T10:00:00.000Z',
      updatedAt: '2026-11-20T10:00:00.000Z',
      ...over,
    })

    it('surfaces an open outside item as an outside-item row', () => {
      const rows = buildNeedsYouRows({}, {}, [], 0, [item()])
      expect(rows).toEqual([
        {
          id: 'outside:portfolio:i1',
          kind: 'outside-item',
          label: 'Approve the weekly plan',
          detail: 'Three changes are waiting',
          meta: 'portfolio',
          project: '',
          epicId: null,
          jobSlug: null,
          app: 'portfolio',
          itemId: 'i1',
          link: 'https://example.test/plan',
          options: ['Yes', 'No'],
        },
      ])
    })

    it('puts notes before proposals, newest first, open only', () => {
      const sessions = { e: { id: 'e', cwd: '/x', goalText: 'g' } }
      const items = [
        item({ id: 'undated', createdAt: 'not a date' }),
        item({ id: 'old', app: 'kiln', createdAt: '2026-11-19T00:00:00.000Z', link: null, options: null }),
        item({ id: 'gone', status: 'answered', createdAt: '2026-11-22T00:00:00.000Z' }),
        item({ id: 'new', createdAt: '2026-11-21T00:00:00.000Z' }),
      ]
      const rows = buildNeedsYouRows(sessions, {}, [], 0, items)
      expect(rows.map((r) => r.id)).toEqual([
        'outside:portfolio:new', 'outside:kiln:old', 'outside:portfolio:undated', 'proposed:e',
      ])
      expect(rows[1]).toMatchObject({ link: null, options: null, meta: 'kiln' })
      expect(rows[3]).not.toHaveProperty('app')
    })

    it('orders every kind of row by what holds up work', () => {
      const sessions = { e: { id: 'e', cwd: '/x', goalText: 'g' } }
      const chats = { q: { ticketHistory: [{ id: 't1', tabId: 'q', cwd: '/x', status: 'needs-input', text: 'which port?' }] } }
      const job = { title: 't', cwd: '/x', error: null }
      const jobs = [
        { ...job, slug: 'f', status: 'failed' },
        { ...job, slug: 'o', status: 'running', overrun: { ratio: 2, ranMs: 1, estimateMinutes: 1, at: '2026-11-20T00:00:00.000Z' } },
        { ...job, slug: 'q', status: 'quarantined' },
      ]
      const confirm = (id: string, createdAt: string) =>
        item({ app: 'tool-risk', id, createdAt, options: null, why: `A job tried \`Bash: ls\`. Args digest: ${'a'.repeat(64)}.` })
      const items = [
        item({ id: 'note-old', createdAt: '2026-11-19T00:00:00.000Z' }),
        confirm('c-new', '2026-11-18T00:00:00.000Z'),
        item({ id: 'note-new', createdAt: '2026-11-21T00:00:00.000Z' }),
        confirm('c-old', '2026-11-17T00:00:00.000Z'),
      ]
      expect(buildNeedsYouRows(sessions, chats, jobs, 0, items).map((r) => r.id)).toEqual([
        'needs-input:t1',
        'outside:tool-risk:c-old',
        'outside:tool-risk:c-new',
        'job:f',
        'job:o',
        'job:q',
        'outside:portfolio:note-new',
        'outside:portfolio:note-old',
        'proposed:e',
      ])
    })

    it('links a note to its session when it has both epicId and cwd', () => {
      const link = { epicId: 'epic-1', cwd: '/home/user/Projects/sigma' }
      const [own] = buildNeedsYouRows({}, {}, [], 0, [item({ app: 'session.sigma', ...link })])
      expect(own).toMatchObject({ ...link, project: 'sigma', meta: 'Left by a session in sigma', app: 'session.sigma' })
      const [other] = buildNeedsYouRows({}, {}, [], 0, [item(link)])
      expect(other).toMatchObject({ ...link, project: 'sigma', meta: 'portfolio' })
    })

    it.each([{}, { epicId: 'epic-1' }, { cwd: '/home/user/Projects/sigma' }])('leaves a note unlinked with only %o', (part) => {
      const [row] = buildNeedsYouRows({}, {}, [], 0, [item({ app: 'session.sigma', ...part })])
      expect(row).toMatchObject({ epicId: null, project: '', meta: 'session.sigma' })
      expect(row).not.toHaveProperty('cwd')
    })

    it('defaults to no outside rows', () => {
      expect(buildNeedsYouRows({}, {}, [])).toEqual([])
    })
  })
})

describe('buildNeedsYouRows — cancelled rows (main sets cancelled: true)', () => {
  const cwd = '/home/bilko/Projects/session-manager'
  it('emits no job-failed row for a cancelled failed job, but still one for a real failure next to it', () => {
    const jobs = [
      { slug: '900-cancelled', title: 'Cancelled', cwd, status: 'failed', error: 'cancelled by user', cancelled: true },
      { slug: '901-parked-cancelled', title: 'Parked cancelled', cwd, status: 'needs_review', error: 'cancelled', cancelled: true },
      { slug: '902-broke', title: 'Broke', cwd, status: 'failed', error: 'exit 1' },
    ]
    const rows = buildNeedsYouRows({}, {}, jobs)
    expect(rows.map((r) => [r.kind, r.jobSlug])).toEqual([['job-failed', '902-broke']])
  })
  it('a failed job with cancelled: false still surfaces', () => {
    const jobs = [{ slug: '903-x', title: 'X', cwd, status: 'failed', error: 'exit 1', cancelled: false }]
    expect(buildNeedsYouRows({}, {}, jobs).map((r) => r.kind)).toEqual(['job-failed'])
  })
})
