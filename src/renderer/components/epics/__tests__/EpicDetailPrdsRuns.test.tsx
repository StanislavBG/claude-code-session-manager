// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { flushAsync } from '../../../testUtils/domFlush'
import { fakePromptSessionsCreate } from '../../../testUtils/fakePromptSessionsCreate'
import { SESSION_COLUMN_CLASS } from '../feedColumn'

/**
 * EpicDetail PRDs/Runs tabs (PRD 828-epic-detail-prds-runs) — the PRD file ×
 * scheduler job join (lib/epicDerive.ts's epicPrds) and the Runs list
 * (schedule jobs filtered by sourcePromptId), plus their empty states and
 * live tab counts. Discussion-tab behavior is covered by EpicDetail.test.tsx.
 */

function installWindowApiMock(prds: unknown[] = []) {
  const listPrds = vi.fn().mockResolvedValue(prds)
  const readLog = vi.fn().mockResolvedValue({ ok: true, text: 'log line 1\nlog line 2' })
  const api = {
    app: { homeDir: vi.fn().mockResolvedValue('/home/bilko') },
    chat: {
      run: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      onQueued: vi.fn(),
      onRunStarted: vi.fn(),
      onOutput: vi.fn(),
      onToolUse: vi.fn(),
      onComplete: vi.fn(() => () => {}),
      onNeedsInput: vi.fn(),
      onError: vi.fn(),
      onNotice: vi.fn(),
      onExternalSend: vi.fn(),
      classifyTicket: vi.fn(async () => 'inline' as const),
      createPrd: vi.fn(async () => ({ ok: true as const, nn: 1, filename: '1-fake.md' })),
    },
    pty: { kill: vi.fn() },
    transcripts: { pathFor: vi.fn().mockResolvedValue('/tmp/fake/transcript.jsonl'), exists: vi.fn().mockResolvedValue(true) },
    epicDelegationStats: { get: vi.fn().mockResolvedValue({ prdsQueued: 0, inlineEdits: 0 }) },
    config: {
      exists: vi.fn().mockResolvedValue(true),
      readText: vi.fn().mockResolvedValue({ exists: false, text: '' }),
      readJson: vi.fn().mockResolvedValue({ exists: false, raw: '', data: null, parseError: null, mtimeMs: 0, error: null }),
      writeJson: vi.fn().mockResolvedValue({ ok: true }),
      watch: vi.fn(),
      unwatch: vi.fn(),
    },
    clipboard: { writeText: vi.fn().mockResolvedValue({ ok: true }) },
    logs: { write: vi.fn() },
    schedule: { listPrds, readLog },
    promptSessions: { create: fakePromptSessionsCreate(), onEventAppended: vi.fn() },
  }
  ;(window as unknown as { api: typeof api }).api = api
  return { api, listPrds, readLog }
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

// useScheduledPrds coalesces listPrds calls in a trailing window
// (LIST_PRDS_COALESCE_MS = 250 ms), so let that window close first.
const flush = async () => {
  await act(() => new Promise<void>((r) => setTimeout(r, 260)))
  await flushAsync(2)
}

function expectSessionColumn(el: HTMLElement, testid: string) {
  const wrap = el.querySelector(`[data-testid="${testid}"]`)
  expect(wrap).not.toBeNull()
  for (const c of SESSION_COLUMN_CLASS.split(' ')) expect(wrap!.classList.contains(c), c).toBe(true)
}

function clickTab(el: HTMLElement, label: string) {
  const btn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('EpicDetail PRDs/Runs tabs (PRD 828)', () => {
  beforeEach(() => {
    vi.resetModules()
    delete (window as unknown as { api?: unknown }).api
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    container = null
    root = null
  })

  it('shows the dashed empty state when the Epic has no PRD files', async () => {
    installWindowApiMock([])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { EpicDetail } = await import('../EpicDetail')

    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()

    clickTab(el, 'PRDs')

    expectSessionColumn(el, 'epic-prds-placeholder')
    expect(el.querySelector('[data-testid="epic-prd-card"]')).toBeNull()
    expect(el.textContent).toContain('No PRD yet for this session')
  })

  it('joins a PRD file with no job row as status draft', async () => {
    installWindowApiMock([
      { slug: '5-widget', title: 'Widget', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1, sourcePromptId: 'EPIC' },
    ])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')

    useScheduleState.setState({ snapshot: { jobs: [] } as any, loaded: true })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    // Force the mint id so the mocked PRD's sourcePromptId matches it.
    usePromptSessions.setState({
      sessions: {
        ...usePromptSessions.getState().sessions,
        [session.id]: session,
      },
    })

    // Re-mock listPrds with the real epic id now that we know it.
    ;(window.api.schedule.listPrds as any).mockResolvedValue([
      { slug: '5-widget', title: 'Widget', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1, sourcePromptId: session.id },
    ])

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()

    clickTab(el, 'PRDs')
    await flush()

    const card = el.querySelector('[data-testid="epic-prd-card"]')
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('5-widget')
    expect(card!.textContent).toContain('draft')
  })

  it('shows a lazily-fetched, cached line count on the PRD card when readPrd resolves', async () => {
    installWindowApiMock([
      { slug: '5-widget', title: 'Widget', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1, sourcePromptId: 'EPIC' },
    ])
    const readPrd = vi.fn().mockResolvedValue({ ok: true, text: 'line one\nline two\nline three' })
    window.api.schedule.readPrd = readPrd
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')

    useScheduleState.setState({ snapshot: { jobs: [] } as any, loaded: true })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    usePromptSessions.setState({
      sessions: { ...usePromptSessions.getState().sessions, [session.id]: session },
    })
    ;(window.api.schedule.listPrds as any).mockResolvedValue([
      { slug: '5-widget', title: 'Widget', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1, sourcePromptId: session.id },
    ])

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()
    clickTab(el, 'PRDs')
    await flush()
    await flush()

    const card = el.querySelector('[data-testid="epic-prd-card"]')
    expect(card).not.toBeNull()
    expect(card!.querySelector('[data-testid="epic-prd-line-count"]')?.textContent).toBe('3 lines')
    expect(readPrd).toHaveBeenCalledWith('5-widget')
  })

  it('joins a PRD file with a matching job row as the job status, and shows a live PRDs count', async () => {
    installWindowApiMock([])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    ;(window.api.schedule.listPrds as any).mockResolvedValue([
      { slug: '5-widget', title: 'Widget', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1, sourcePromptId: session.id },
    ])
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')

    useScheduleState.setState({
      snapshot: {
        jobs: [
          {
            slug: '5-widget',
            title: 'Widget',
            cwd: '/tmp/proj',
            parallelGroup: 1,
            estimateMinutes: 30,
            bodyPreview: '',
            status: 'completed',
            runId: 'run-1',
            startedAt: new Date(1000).toISOString(),
            finishedAt: new Date(5000).toISOString(),
            exitCode: 0,
            error: null,
            sourcePromptId: session.id,
          },
        ],
      } as any,
      loaded: true,
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()

    const prdsTabLabel = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.startsWith('PRDs'))
    expect(prdsTabLabel?.textContent).toBe('PRDs 1')

    clickTab(el, 'PRDs')
    await flush()

    const card = el.querySelector('[data-testid="epic-prd-card"]')
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('completed')
    expect(card!.textContent).not.toContain('draft')
    expectSessionColumn(el, 'epic-prds-placeholder')
  })

  it('shows a cancelled PRD as the neutral cancelled pill next to a real failure', async () => {
    installWindowApiMock([])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    ;(window.api.schedule.listPrds as any).mockResolvedValue([
      { slug: '5-cancelled', title: 'Cancelled', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1, sourcePromptId: session.id },
      { slug: '6-broken', title: 'Broken', cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 2, parallelGroup: 1, sourcePromptId: session.id },
    ])
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')

    const base = {
      cwd: '/tmp/proj', parallelGroup: 1, estimateMinutes: 30, bodyPreview: '', runId: null,
      startedAt: null, finishedAt: null, sourcePromptId: session.id,
    }
    useScheduleState.setState({
      snapshot: {
        jobs: [
          { ...base, slug: '5-cancelled', title: 'Cancelled', status: 'failed', exitCode: null, error: 'cancelled', cancelled: true },
          { ...base, slug: '6-broken', title: 'Broken', status: 'failed', exitCode: 1, error: 'boom' },
        ],
      } as any,
      loaded: true,
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()
    clickTab(el, 'PRDs')
    await flush()

    const cards = Array.from(el.querySelectorAll('[data-testid="epic-prd-card"]'))
    const pillOf = (slug: string) =>
      cards.find((c) => c.textContent?.includes(slug))?.querySelector('[role="status"]')?.textContent
    expect(cards).toHaveLength(2)
    expect(pillOf('5-cancelled')).toBe('cancelled')
    expect(pillOf('6-broken')).toBe('failed')
  })

  it('Runs tab filters schedule jobs by sourcePromptId and shows a job whose PRD file was archived', async () => {
    // No PRD file for '5-widget' — simulates an archived PRD file; the job
    // row alone must still surface it.
    installWindowApiMock([])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const otherSession = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Other Epic', 'feature')
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')

    useScheduleState.setState({
      snapshot: {
        jobs: [
          {
            slug: '5-widget',
            title: 'Widget',
            cwd: '/tmp/proj',
            parallelGroup: 1,
            estimateMinutes: 30,
            bodyPreview: '',
            status: 'running',
            runId: 'run-1',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: null,
            exitCode: null,
            error: null,
            sourcePromptId: session.id,
          },
          {
            slug: '9-other',
            title: 'Other',
            cwd: '/tmp/proj',
            parallelGroup: 1,
            estimateMinutes: 10,
            bodyPreview: '',
            status: 'completed',
            runId: 'run-2',
            startedAt: new Date(1000).toISOString(),
            finishedAt: new Date(2000).toISOString(),
            exitCode: 0,
            error: null,
            sourcePromptId: otherSession.id,
          },
        ],
      } as any,
      loaded: true,
    })

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()

    const runsTabLabel = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Runs'))
    expect(runsTabLabel?.textContent).toBe('Runs 1')

    clickTab(el, 'Runs')
    await flush()

    const cards = el.querySelectorAll('[data-testid="epic-run-card"]')
    expect(cards.length).toBe(1)
    expect(cards[0].textContent).toContain('5-widget')
    expect(cards[0].textContent).not.toContain('9-other')
  })

  // PRD 3118 — a finished job leaves queue.json, so Runs must also list the
  // Epic's archived PRDs (else a 53-minute build reads "Runs 0").
  async function setupArchived(archived: unknown[] | ((id: string) => unknown[]), jobs: (id: string) => unknown[] = () => []) {
    installWindowApiMock([])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')
    const rows = typeof archived === 'function' ? archived(session.id) : archived
    ;(window.api.schedule.listPrds as any).mockResolvedValue(rows)
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')
    useScheduleState.setState({ snapshot: { jobs: jobs(session.id) } as any, loaded: true })
    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()
    return el
  }

  const archivedPrd = (id: string, slug: string, title: string, archivedStatus: 'completed' | 'failed') => ({
    slug, title, cwd: '/tmp/proj', estimateMinutes: 30, mtimeMs: 1, parallelGroup: 1,
    sourcePromptId: id, archived: true, archivedStatus,
  })

  it('Runs lists and counts an archived-only PRD as a finished run', async () => {
    const el = await setupArchived((id) => [
      archivedPrd(id, '7-demo-video', 'Demo Video', 'completed'),
      { slug: '8-draft', title: 'Draft', cwd: '/tmp/proj', estimateMinutes: 5, mtimeMs: 1, parallelGroup: 1, sourcePromptId: id },
    ])

    const runsTabLabel = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Runs'))
    expect(runsTabLabel?.textContent).toBe('Runs 1')

    clickTab(el, 'Runs')
    await flush()

    const cards = el.querySelectorAll('[data-testid="epic-run-card"]')
    expect(cards.length).toBe(1)
    expect(cards[0].getAttribute('data-finished')).toBe('true')
    expectSessionColumn(el, 'epic-runs-placeholder')
    expect(cards[0].textContent).toContain('7-demo-video')
    expect(cards[0].textContent).toContain('Demo Video')
    expect(cards[0].textContent).toContain('completed')
    expect(el.textContent).not.toContain('No agent runs in this session yet')
  })

  it('Runs shows a slug present both live and archived once, the live row winning', async () => {
    const el = await setupArchived(
      (id) => [archivedPrd(id, '5-widget', 'Widget', 'failed')],
      (id) => [
        {
          slug: '5-widget', title: 'Widget', cwd: '/tmp/proj', parallelGroup: 1, estimateMinutes: 30, bodyPreview: '',
          status: 'running', runId: 'run-1', startedAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: null,
          exitCode: null, error: null, sourcePromptId: id,
        },
      ],
    )

    const runsTabLabel = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Runs'))
    expect(runsTabLabel?.textContent).toBe('Runs 1')

    clickTab(el, 'Runs')
    await flush()

    const cards = el.querySelectorAll('[data-testid="epic-run-card"]')
    expect(cards.length).toBe(1)
    expect(cards[0].getAttribute('data-finished')).toBeNull()
    expect(cards[0].textContent).toContain('5-widget')
    expect(cards[0].textContent).not.toContain('failed')
  })

  it('Runs shows a failed archived run as failed', async () => {
    const el = await setupArchived((id) => [archivedPrd(id, '6-broken', 'Broken build', 'failed')])

    clickTab(el, 'Runs')
    await flush()

    const cards = el.querySelectorAll('[data-testid="epic-run-card"]')
    expect(cards.length).toBe(1)
    expect(cards[0].textContent).toContain('6-broken')
    expect(cards[0].querySelector('[role="status"]')?.textContent).toBe('failed')
  })

  it('Runs tab shows the dashed empty state when no jobs match', async () => {
    installWindowApiMock([])
    const { usePromptSessions } = await import('../../../state/promptSessions')
    const { useScheduleState } = await import('../../../state/scheduleState')
    const { EpicDetail } = await import('../EpicDetail')

    useScheduleState.setState({ snapshot: { jobs: [] } as any, loaded: true })
    const session = await usePromptSessions.getState().createPromptSession('/tmp/proj', 'Ship it', 'feature')

    const el = mount(createElement(EpicDetail, { promptSession: session }))
    await flush()

    clickTab(el, 'Runs')

    expectSessionColumn(el, 'epic-runs-placeholder')
    expect(el.querySelector('[data-testid="epic-run-card"]')).toBeNull()
    expect(el.textContent).toContain('No agent runs in this session yet')
  })
})
