// @vitest-environment jsdom
/**
 * Plans with nothing left to run are left out of the Plans view until asked for.
 * "Finished" is judged on the whole plan's rows (cancelled first), never on the
 * rows a text or status filter happens to leave.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { SchedulePanel } from '../SchedulePanel'
import { useScheduleState } from '../../state/scheduleState'
import type { ScheduleStateSnapshot, ScheduleJob } from '../../../preload/api'

const CWD = '/proj'
let container: HTMLDivElement
let root: Root
let toolsEl: HTMLDivElement
let writeJson: ReturnType<typeof vi.fn>

function job(slug: string, epicId: string, status: string, over: Partial<ScheduleJob> = {}): ScheduleJob {
  return { slug, title: `Title ${slug}`, status, cwd: CWD, epicId, dependsOn: [], ...over } as ScheduleJob
}

function setJobs(jobs: ScheduleJob[]) {
  useScheduleState.setState({
    snapshot: {
      config: { firePolicy: 'when-available', supervisor: { enabled: false } },
      jobs,
      lastTick: null,
      lastRunAt: null,
      nextReset: null,
      paused: null,
      utilization: null,
      effectiveConcurrency: { cap: 3, source: 'config' },
    } as unknown as ScheduleStateSnapshot,
    loaded: true,
  })
}

beforeEach(() => {
  writeJson = vi.fn(async () => ({ ok: true, mtimeMs: 1 }))
  ;(globalThis as any).window.api = {
    schedule: {
      listPrds: async () => [],
      health: () => new Promise(() => {}),
      onState: () => () => {},
    },
    config: { readJson: async () => ({ exists: false, data: null }), writeJson },
  }
  container = document.createElement('div')
  toolsEl = document.createElement('div')
  document.body.append(container, toolsEl)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  toolsEl.remove()
  useScheduleState.setState({ snapshot: null, loaded: false })
  delete (globalThis as any).window.api
  vi.restoreAllMocks()
})

async function render(jobs: ScheduleJob[], filterText?: string) {
  setJobs(jobs)
  await act(async () => {
    root.render(<SchedulePanel scopeCwd={CWD} planToolsEl={toolsEl} filterText={filterText} />)
  })
}

const bands = () => container.querySelectorAll('[data-testid="plan-band"]').length
const toggle = () => container.querySelector<HTMLButtonElement>('[data-testid="finished-plans-toggle"]')
const range = () => container.querySelector('[data-testid="plan-pager-range"]')?.textContent
const click = (el: HTMLElement) => act(async () => { el.click() })

/** `n` one-job plans, numbered from `from`. */
const many = (n: number, from: number, status: string) =>
  Array.from({ length: n }, (_, i) => job(`${from + i}-x`, `epic-${from + i}`, status))

describe('SchedulePanel finished plans', () => {
  it('hides completed, skipped and cancelled plans; the button shows and hides them, in memory only', async () => {
    await render([
      job('100-live', 'live', 'pending'),
      job('101-done', 'done', 'completed'),
      job('102-skip', 'done', 'skipped', { dependsOn: ['101-done'] }),
      job('103-cancel', 'c1', 'failed', { cancelled: true }),
      job('104-cancel', 'c2', 'needs_review', { cancelled: true }),
    ])
    expect(bands()).toBe(1)
    expect(toggle()?.textContent).toBe('Show 3 finished plans')

    await click(toggle()!)
    expect(bands()).toBe(4)
    expect(toggle()?.textContent).toBe('Hide finished plans')

    await click(toggle()!)
    expect(bands()).toBe(1)
    expect(writeJson).not.toHaveBeenCalled()
  })

  it.each(['failed', 'needs_review', 'quarantined', 'running'])('always shows a plan with a %s row', async (status) => {
    await render([
      job('100-done', 'e', 'completed'),
      job('101-cancel', 'e', 'failed', { cancelled: true, dependsOn: ['100-done'] }),
      job('102-other', 'e', status, { dependsOn: ['101-cancel'] }),
    ])
    expect(bands()).toBe(1)
    expect(toggle()).toBeNull()
  })

  it('shows the button, not the empty text, when every plan is hidden', async () => {
    await render([job('100-done', 'e', 'completed')])
    expect(bands()).toBe(0)
    expect(toggle()?.textContent).toBe('Show 1 finished plans')
    expect(container.textContent).not.toContain('no matching jobs')
  })

  it('page count and page reset follow the shown plans', async () => {
    await render([...many(14, 100, 'pending'), ...many(20, 200, 'completed')])
    expect(range()).toMatch(/ of 14$/)

    await click(container.querySelector<HTMLButtonElement>('[data-testid="plan-pager-next"]')!)
    expect(range()).not.toMatch(/^1–/)

    // A hidden plan arriving changes nothing on screen, so the page stays.
    const before = range()
    await act(async () => setJobs([...many(14, 100, 'pending'), ...many(21, 200, 'completed')]))
    expect(range()).toBe(before)

    await click(toggle()!)
    expect(range()).toMatch(/^1–\d+ of 35$/)
  })

  it('the Completed status filter shows finished plans without the button', async () => {
    await render([job('100-live', 'live', 'pending'), job('101-done', 'done', 'completed')])
    expect(bands()).toBe(1)

    const select = toolsEl.querySelector<HTMLSelectElement>('[data-testid="scheduler-status-filter"]')!
    await act(async () => {
      select.value = 'completed'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(bands()).toBe(1)
    expect(container.querySelector('[data-plan-status="done"]')).not.toBeNull()
    expect(toggle()).toBeNull()
  })

  it('a text search that matches only done rows of a live plan still shows that plan', async () => {
    await render([
      job('100-alpha', 'e', 'completed'),
      job('101-beta', 'e', 'failed', { dependsOn: ['100-alpha'] }),
    ], 'alpha')
    expect(bands()).toBe(1)
    expect(toggle()).toBeNull()
  })
})
