// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { WaitingList } from '../WaitingList'
import { SchedulePanel } from '../../../SchedulePanel'
import { useScheduleState } from '../../../../state/scheduleState'
import { usePromptSessions } from '../../../../state/promptSessions'
import { takePendingPromptSessionId } from '../../../../lib/promptSessionDeepLink'
import { formatTurnTimeFull } from '../../../../lib/formatTime'
import { __resetScheduledPrdsForTests, LIST_PRDS_COALESCE_MS } from '../../../../lib/useScheduledPrds'
import type { PrdListItem, ScheduleJob, ScheduleStateSnapshot } from '../../../../../preload/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CWD = '/home/u/proj'
const NOW = Date.parse('2026-12-26T20:00:00Z')
const LAST = '2027-01-05T18:30:00.000Z'

let container: HTMLDivElement
let root: Root
let archived: PrdListItem[]

const job = (over: Partial<ScheduleJob>): ScheduleJob =>
  ({ slug: '1-a', title: 'A', status: 'pending', cwd: CWD, epicId: 'ep-wait', ...over }) as ScheduleJob
const waitOn = (rootSlug: string) =>
  ({ waitsFor: 'the 0.165.0 release', since: '2026-12-23T20:00:00.000Z', lastDate: LAST, rootSlug })

const ROOT = job({ slug: '10-live-check', title: 'Live check', outsideWait: waitOn('10-live-check') })
const BEHIND = job({ slug: '11-reply', title: 'Send the reply', epicId: 'ep-other', outsideWait: waitOn('10-live-check') })
const MOVING = job({ slug: '20-build', title: 'Build it', epicId: 'ep-moving' })

const snapshot = (jobs: ScheduleJob[]) => ({
  config: { firePolicy: 'when-available', supervisor: { enabled: false } },
  jobs, lastTick: null, lastRunAt: null, nextReset: null, paused: null, utilization: null,
  effectiveConcurrency: { cap: 3, source: 'config' },
}) as unknown as ScheduleStateSnapshot

const q = (id: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)]

async function renderPanel(jobs: ScheduleJob[], planMode: 'graph' | 'list') {
  useScheduleState.setState({ snapshot: snapshot(jobs), loaded: true })
  // Two steps: effects (the PRD fetch) only start once the first act() ends.
  act(() => root.render(<SchedulePanel scopeCwd={CWD} planMode={planMode} />))
  await act(async () => {
    await new Promise((r) => setTimeout(r, LIST_PRDS_COALESCE_MS + 50))
  })
}

beforeEach(() => {
  archived = []
  __resetScheduledPrdsForTests()
  takePendingPromptSessionId()
  ;(window as unknown as { api: unknown }).api = {
    schedule: { listPrds: async () => archived, health: () => new Promise(() => {}), onState: () => () => {} },
  }
  usePromptSessions.setState({
    sessions: {
      'ep-wait': { id: 'ep-wait', status: 'completed', goalText: 'Closed session\n\nlong goal text' },
      'ep-other': { id: 'ep-other', status: 'active', goalText: 'Other session' },
    },
  } as never)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  usePromptSessions.setState({ sessions: {} })
  useScheduleState.setState({ snapshot: null, loaded: false })
})

describe('WaitingList', () => {
  it('shows title, session title, reason, time waited and the last date in local time', () => {
    act(() => root.render(<WaitingList jobs={[ROOT]} now={NOW} />))
    const text = q('waiting-row')[0].textContent!
    expect(text).toContain('Live check')
    expect(text).toContain('Closed session')
    expect(text).not.toContain('long goal text')
    expect(text).toContain('the 0.165.0 release')
    expect(text).toContain('waiting 3d')
    expect(text).toContain(formatTurnTimeFull(Date.parse(LAST)))
  })

  it('leaves out a missing or unreadable time instead of printing it wrong', () => {
    const j = job({ outsideWait: { waitsFor: 'x', since: 'junk', lastDate: null, rootSlug: '1-a' } })
    act(() => root.render(<WaitingList jobs={[j]} now={NOW} />))
    expect(container.textContent).toContain('no last date')
    expect(container.textContent).not.toMatch(/NaN|Invalid/)
  })

  it('renders nothing when no job waits', () => {
    act(() => root.render(<WaitingList jobs={[]} now={NOW} />))
    expect(container.innerHTML).toBe('')
    act(() => root.render(<WaitingList jobs={[MOVING]} now={NOW} />))
    expect(container.innerHTML).toBe('')
  })

  it('puts a job behind another one under it and counts one wait, in any input order', () => {
    act(() => root.render(<WaitingList jobs={[BEHIND, ROOT]} now={NOW} />))
    expect(q('waiting-count')[0].textContent).toBe('1')
    const group = q('waiting-group')
    expect(group).toHaveLength(1)
    expect([...group[0].querySelectorAll<HTMLElement>('[data-slug]')].map((e) => e.dataset.slug)).toEqual([ROOT.slug, BEHIND.slug])
    expect(q('waiting-behind')[0].textContent).toContain('Send the reply')
  })

  it('opens its session from each row: closed, open, and not loaded yet', () => {
    const nav = vi.fn()
    const onNav = (e: Event) => nav((e as CustomEvent).detail)
    window.addEventListener('sm:navigate', onNav)
    const unloaded = job({ slug: '12-x', epicId: 'ep-unloaded', outsideWait: waitOn('12-x') })
    act(() => root.render(<WaitingList jobs={[ROOT, BEHIND, unloaded]} now={NOW} />))
    const opened = q('waiting-row').map((r) => { act(() => r.click()); return takePendingPromptSessionId() })
    window.removeEventListener('sm:navigate', onNav)
    expect(opened).toEqual(['ep-wait', 'ep-other', 'ep-unloaded'])
    expect(nav.mock.calls).toEqual([['terminal'], ['terminal'], ['terminal']])
  })

  it('uses design tokens only, so it reads in light and dark', () => {
    act(() => root.render(<WaitingList jobs={[ROOT, BEHIND]} now={NOW} />))
    const nodes = [...container.querySelectorAll('*')]
    const colours = nodes.flatMap((n) => [...n.classList]).map((c) => c.replace(/^.*:/, ''))
      .filter((c) => /^(?:text|bg|border|ring)-/.test(c) && !/^(?:text-(?:left|right|\[[\d.]+px\])|border-[btlr])$/.test(c))
    expect(colours.length).toBeGreaterThan(0)
    for (const c of colours) expect(c).toMatch(/^(?:text|bg|border|ring)-(?:fg|fg-dim|fg-faint|bg|accent|rule-inner|rule-structural|transparent|inset|1)(?:\/\d+)?$/)
    expect(nodes.filter((n) => n.hasAttribute('style'))).toEqual([])
    expect(container.innerHTML).not.toContain('dark:')
  })
})

describe.each(['graph', 'list'] as const)('SchedulePanel %s mode', (mode) => {
  const area = () => container.querySelector('[aria-label="Job queue"]')!

  it('lists waiting jobs above the plans and leaves them out of the plans', async () => {
    await renderPanel([ROOT, BEHIND, MOVING], mode)
    expect(q('waiting-row')).toHaveLength(2)
    expect(area().textContent).toContain('Build it')
    expect(area().textContent).not.toContain('Live check')
    expect(area().textContent).not.toContain('Send the reply')
    expect(q('waiting-list')[0].compareDocumentPosition(area()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the list, not the first-run guide, when every job waits, and drops the finished plans', async () => {
    archived = [{ slug: '9-old', title: 'Old finished step', cwd: CWD, epicId: 'ep-wait', archived: true, archivedStatus: 'completed' } as PrdListItem]
    await renderPanel([ROOT], mode)
    expect(q('waiting-list')).toHaveLength(1)
    expect(q('plan-band')).toHaveLength(0)
    expect(area().textContent).toBe('')
    expect(container.textContent).not.toContain('Old finished step')
    expect(container.textContent).not.toContain('no matching jobs')
  })
})

it('still brings back finished steps of a session that has a moving job', async () => {
  archived = [{ slug: '19-old', title: 'Old finished step', cwd: CWD, epicId: 'ep-moving', archived: true, archivedStatus: 'completed' } as PrdListItem]
  await renderPanel([ROOT, { ...MOVING, dependsOn: ['19-old'] }], 'graph')
  expect(q('plan-progress-label')[0].textContent).toContain('1/2')
})
