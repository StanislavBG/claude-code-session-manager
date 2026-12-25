// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { JobRow } from '../JobRow'
import { PrdRow } from '../PrdRow'
import { buildPlans } from '../../../../lib/schedulerStages'
import type { ScheduleJob, ScheduleMissionBrief, ScheduleMissionProgress } from '../../../../../preload/api'

const BRIEF: ScheduleMissionBrief = {
  outcome: 'A clear page',
  qualities: [
    { id: 'clear', name: 'Clear', guide: 'g', pass: 8 },
    { id: 'calm', name: 'Calm look', guide: 'g', pass: 7 },
  ],
}
const R1 = { n: 1, total: 13, passed: false, scores: { clear: 6, calm: 7 } }
const R2 = { n: 2, total: 15, passed: false, scores: { clear: 7, calm: 8 } }
const R3 = { n: 3, total: 17, passed: true, scores: { clear: 9, calm: 8 } }

const progress = (over: Partial<ScheduleMissionProgress>): ScheduleMissionProgress => ({
  status: 'running', round: 2, maxRounds: 4, bestRound: 2, stopReason: null, rounds: [R1, R2], ...over,
})

const jobOf = (over: Partial<ScheduleJob>) => ({
  slug: '1-page', title: 'Page', cwd: '/p', parallelGroup: 1, estimateMinutes: null, bodyPreview: '', status: 'pending',
  runId: null, startedAt: null, finishedAt: null, exitCode: null, error: null, epicId: 'e', ...over,
}) as ScheduleJob

let cleanups: (() => void)[] = []

function mount(node: React.ReactElement): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => root.render(node))
  cleanups.push(() => { act(() => root.unmount()); container.remove() })
  return container
}

const listRow = (job: ScheduleJob) =>
  mount(<JobRow job={job} eta={null} elapsedMs={null} avgDurationMs={60_000} listIndex={0} onFocused={vi.fn()} />)
const planRow = (job: ScheduleJob) =>
  mount(<PrdRow row={buildPlans([job], { sessions: {}, now: 0 })[0].stages[0].rows[0]} elapsedMs={null} listIndex={0} onFocused={vi.fn()} />)

const button = (el: HTMLElement) => el.querySelector('button[data-job-row]') as HTMLButtonElement
const roundsText = (el: HTMLElement) =>
  [...el.querySelectorAll('[data-testid="mission-round"]')].map((r) => [...r.children].map((c) => c.textContent))

describe('JobRow mission progress', () => {
  afterEach(() => {
    cleanups.forEach((fn) => fn())
    cleanups = []
  })

  const ROUND_1 = ['Round 1, 13 of 20', 'Clear: score 6, needs 8', 'Calm look: score 7, needs 7']
  const round2 = (word: string) => [`Round 2, 15 of 20${word}`, 'Clear: score 7, needs 8', 'Calm look: score 8, needs 7']

  it.each<[string, Partial<ScheduleJob>, string, string[][]]>([
    ['running', { status: 'running', missionProgress: progress({}) },
      'Mission loop: Round 2 of 4, best 15 of 20', [ROUND_1, round2(', best so far')]],
    ['passed', { status: 'completed', missionProgress: progress({ status: 'passed', round: 3, bestRound: 3, rounds: [R1, R2, R3] }) },
      'Mission loop: Passed in round 3',
      [ROUND_1, round2(''), ['Round 3, 17 of 20, kept', 'Clear: score 9, needs 8', 'Calm look: score 8, needs 7']]],
    ['stopped', { status: 'completed', missionProgress: progress({ status: 'stopped', round: 4 }) },
      'Mission loop: Stopped after round 4, kept round 2', [ROUND_1, round2(', kept')]],
  ])('%s: shows the same line and rounds as the plan card', (_name, over, expected, rounds) => {
    const job = jobOf({ mission: BRIEF, ...over })
    const el = listRow(job)
    const card = planRow(job)
    expect(el.querySelector('[data-testid="job-row-mission"]')?.textContent).toBe(expected)
    expect(card.querySelector('[data-testid="prd-row-mission"]')?.textContent).toBe(expected)
    expect(button(el).getAttribute('aria-label')).toContain(`, ${expected}`)
    expect(roundsText(el)).toEqual([])
    act(() => button(el).click())
    act(() => button(card).click())
    expect(roundsText(el)).toEqual(rounds)
    expect(roundsText(card)).toEqual(rounds)
  })

  it('an ordinary job has no mission line, rounds or label', () => {
    const el = listRow(jobOf({ mission: null }))
    expect(el.querySelector('[data-testid="job-row-mission"]')).toBeNull()
    expect(button(el).getAttribute('aria-label')).toBe('PRD 1, Page, pending')
    act(() => button(el).click())
    expect(roundsText(el)).toEqual([])
    expect(el.textContent).not.toContain('Mission')
  })
})
