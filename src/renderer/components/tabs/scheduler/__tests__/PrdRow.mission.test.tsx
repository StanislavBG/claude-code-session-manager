// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { PrdRow } from '../PrdRow'
import { buildPlans, type PlanRow } from '../../../../lib/schedulerStages'
import type { ScheduleJob, ScheduleMissionBrief, ScheduleMissionProgress } from '../../../../../preload/api'

const BRIEF: ScheduleMissionBrief = {
  outcome: 'A clear page',
  qualities: [
    { id: 'clear', name: 'Clear', guide: 'g', pass: 8 },
    { id: 'calm', name: 'Calm look', guide: 'g', pass: 7 },
  ],
}
const R1 = { n: 1, total: 13, passed: false, scores: { clear: 6, calm: 7 } }
const R2 = { n: 2, total: 15.5, passed: false, scores: { clear: 7.5, calm: 8 } }

const progress = (over: Partial<ScheduleMissionProgress>): ScheduleMissionProgress => ({
  status: 'running', round: 2, maxRounds: 4, bestRound: 2, stopReason: null, rounds: [R1, R2], ...over,
})

function rowOf(over: Partial<ScheduleJob>): PlanRow {
  const job = {
    slug: '1-page', title: 'Page', cwd: '/p', parallelGroup: 1, estimateMinutes: null, bodyPreview: '', status: 'pending',
    runId: null, startedAt: null, finishedAt: null, exitCode: null, error: null, epicId: 'e', ...over,
  } as ScheduleJob
  return buildPlans([job], { sessions: {}, now: 0 })[0].stages[0].rows[0]
}

let container: HTMLDivElement | null = null
let root: Root | null = null

function render(row: PlanRow): HTMLElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root!.render(createElement(PrdRow, { row, elapsedMs: null, listIndex: 0, onFocused: vi.fn() })))
  return container
}

const button = (el: HTMLElement) => el.querySelector('button[data-job-row]') as HTMLButtonElement
const line = (el: HTMLElement) => el.querySelector('[data-testid="prd-row-mission"]')

describe('PrdRow mission progress', () => {
  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    container = null
    root = null
  })

  it.each<[string, ScheduleMissionProgress | undefined, string]>([
    ['waiting', undefined, 'Mission loop: Waiting for round 1'],
    ['running, nothing scored', progress({ round: 1, bestRound: null, rounds: [{ n: 1 }] }), 'Mission loop: Round 1 of 4'],
    ['running, scored', progress({}), 'Mission loop: Round 2 of 4, best 15.5 of 20'],
    ['passed', progress({ status: 'passed', round: 3, bestRound: 3 }), 'Mission loop: Passed in round 3'],
    ['stopped', progress({ status: 'stopped', round: 4 }), 'Mission loop: Stopped after round 4, kept round 2'],
    ['failed', progress({ status: 'failed', bestRound: null, rounds: [{ n: 1 }, { n: 2 }] }),
      'Mission loop failed after round 2, no scored round'],
  ])('%s: shows the labelled line, also to a screen reader', (_name, missionProgress, expected) => {
    const el = render(rowOf({ mission: BRIEF, missionProgress }))
    expect(line(el)?.textContent).toBe(expected)
    expect(button(el).getAttribute('aria-label')).toContain(expected)
    act(() => button(el).click())
    expect(el.textContent).not.toMatch(/Mission(?! loop)/)
  })

  it('expanded: lists every scored round with scores and pass marks, and says which was kept', () => {
    const el = render(rowOf({ mission: BRIEF, missionProgress: progress({ status: 'stopped', round: 3, rounds: [R1, R2, { n: 3 }] }) }))
    expect(el.querySelector('[data-testid="mission-round"]')).toBeNull()
    act(() => button(el).click())
    const rounds = [...el.querySelectorAll('[data-testid="mission-round"]')]
    expect(rounds.map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ['Round 1, 13 of 20', 'Clear: score 6, needs 8', 'Calm look: score 7, needs 7'],
      ['Round 2, 15.5 of 20, kept', 'Clear: score 7.5, needs 8', 'Calm look: score 8, needs 7'],
    ])
    expect(rounds[0].children[0].className).not.toContain('font-semibold')
    expect(rounds[1].children[0].className).toContain('font-semibold')
  })

  it('passes the queue row fields through by reference', () => {
    const missionProgress = progress({})
    const row = rowOf({ mission: BRIEF, missionProgress })
    expect(row.mission).toBe(BRIEF)
    expect(row.missionProgress).toBe(missionProgress)
  })

  it('an ordinary row has no mission line and keeps its fixed height', () => {
    const row = rowOf({ mission: null })
    expect(row).not.toHaveProperty('mission')
    expect(row).not.toHaveProperty('missionProgress')
    const el = render(row)
    expect(line(el)).toBeNull()
    expect(button(el).className).toBe('w-full h-[31px] py-1 px-2 text-left flex items-center gap-1.5 hover:bg-bg/40 focus:outline-none focus:ring-1 focus:ring-accent focus:ring-inset ')
    expect(button(el).getAttribute('aria-label')).toBe('PRD 1, Page, pending, next')
    act(() => button(el).click())
    expect(el.textContent).not.toContain('Mission')
  })
})
