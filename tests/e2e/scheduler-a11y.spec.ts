/**
 * Scheduler accessibility tests.
 *
 * Verifies:
 *   1. StatusBadge elements have role="status" and aria-label
 *   2. Job list container has role="list"
 *   3. Job row buttons have aria-expanded + aria-label with status context
 *   4. Keyboard navigation (ArrowDown / ArrowUp) moves focus within the job list
 *   5. Screen-reader live region exists for status-change announcements
 *   6. Scheduler footer health/lint toggle has aria-expanded
 *
 * Fixtures are seeded into a launchApp sandbox project (current layout).
 */

import { test, expect } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

// Current per-project layout (src/main/lib/scheduler/queueStore.cjs header):
//   job rows: <cwd>/session-manager-operations/scheduler/state/queue.json
//   PRDs:     <cwd>/session-manager-operations/scheduler/epics/<epic-id>/prds/<slug>.md
// The retired flat ~/.claude/session-manager/scheduled-plans tree is never touched.
const EPIC_ID = 'e2e-a11y-epic'
const TEST_SLUG_A = 'test-a11y-pending-a'
const TEST_SLUG_B = 'test-a11y-pending-b'

let sandbox: E2ESandbox

function prdBody(title: string, cwd: string) {
  return `---
title: ${title}
cwd: ${cwd}
epicId: ${EPIC_ID}
estimateMinutes: 1
---

A11y test fixture. Safe to delete.
`
}

function job(slug: string, title: string, cwd: string) {
  return { slug, title, cwd, epicId: EPIC_ID, parallelGroup: 99, estimateMinutes: 1, bodyPreview: 'A11y test fixture.', status: 'pending', runId: null, startedAt: null, finishedAt: null, exitCode: null, error: null }
}

function seed() {
  sandbox = createSandbox()
  const cwd = sandbox.project
  const ops = path.join(cwd, 'session-manager-operations', 'scheduler')
  const prdsDir = path.join(ops, 'epics', EPIC_ID, 'prds')
  const stateDir = path.join(ops, 'state')
  fs.mkdirSync(prdsDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(prdsDir, `${TEST_SLUG_A}.md`), prdBody('A11y test job A', cwd))
  fs.writeFileSync(path.join(prdsDir, `${TEST_SLUG_B}.md`), prdBody('A11y test job B', cwd))
  fs.writeFileSync(path.join(stateDir, 'queue.json'), JSON.stringify({
    jobs: [job(TEST_SLUG_A, 'A11y test job A', cwd), job(TEST_SLUG_B, 'A11y test job B', cwd)],
  }, null, 2))
}

test.beforeAll(seed)
test.afterAll(() => disposeSandbox(sandbox))

test.describe('Scheduler a11y — ARIA structure', () => {
  test('job list has role=list and job rows have role=listitem with aria-expanded', async () => {
    test.setTimeout(60_000)
    const { app, win } = await launchApp({ sandbox, openProject: true })

    try {
      // Ensure Queue subview (not PRDs) is active regardless of localStorage state from other tests.
      await win.evaluate(() => localStorage.removeItem('sm.schedulerTab.subView'))
      await navigateToTab(win, 'scheduler')

      // SchedulePanel.tsx:504 (graph) / :567-570 (list) role="list" aria-label="Job queue".
      // NOTE: SchedulePanel.tsx:356 returns null until a schedule snapshot arrives.
      await win.waitForSelector('[role="list"][aria-label="Job queue"]', { timeout: 10_000 })

      // Each job row button should have aria-expanded
      const rows = win.locator('[data-job-row]')
      const count = await rows.count()
      // At least the two seeded PRDs should appear
      expect(count).toBeGreaterThanOrEqual(2)

      // The scheduler reconciles and re-sorts jobs alphabetically on startup,
      // so the seeded pending jobs ("test-a11y-*") sort after numbered completed
      // jobs and are never `rows.first()`. Find a seeded pending row by its
      // known aria-label instead of by index.
      const pendingRow = win.locator('[data-job-row][aria-label*="A11y test job A, pending"]').first()
      await expect(pendingRow).toBeVisible({ timeout: 10_000 })
      await expect(pendingRow).toHaveAttribute('aria-expanded', 'false')
      await expect(pendingRow).toHaveAttribute('aria-label')

      // aria-label should mention the job title and status
      const label = await pendingRow.getAttribute('aria-label')
      expect(label).toBeTruthy()
      expect(label).toMatch(/pending/i)
    } finally {
      await app.close()
    }
  })

  test('StatusBadge has role=status and aria-label', async () => {
    test.setTimeout(60_000)
    const { app, win } = await launchApp({ sandbox, openProject: true })

    try {
      await win.evaluate(() => localStorage.removeItem('sm.schedulerTab.subView'))
      await navigateToTab(win, 'scheduler')
      await win.waitForSelector('[role="list"][aria-label="Job queue"]', { timeout: 10_000 })

      // Graph mode (default, tabs/Scheduler.tsx:57) renders PrdRow (tabs/scheduler/PrdRow.tsx:72-90),
      // which has no badge; List mode renders JobRow → SchBadge role="status"
      // (tabs/scheduler/JobRow.tsx:179, sched-primitives.tsx:71-72). Toggle: SchedulerTopBands.tsx:522.
      await win.locator('[data-testid="plan-mode-list"]').click({ timeout: 5_000 })
      await win.waitForSelector('[role="list"][aria-label="Job queue"] [role="status"]', { timeout: 10_000 })
      // StatusBadge elements in the job list
      const badges = win.locator('[role="list"][aria-label="Job queue"] [role="status"]')
      const count = await badges.count()
      expect(count).toBeGreaterThanOrEqual(1)

      const firstBadge = badges.first()
      await expect(firstBadge).toHaveAttribute('aria-label')
      const label = await firstBadge.getAttribute('aria-label')
      expect(label).toMatch(/status:/i)
    } finally {
      await app.close()
    }
  })

  test('screen-reader live region is present', async () => {
    test.setTimeout(60_000)
    const { app, win } = await launchApp({ sandbox, openProject: true })

    try {
      await win.evaluate(() => localStorage.removeItem('sm.schedulerTab.subView'))
      await navigateToTab(win, 'scheduler')
      // The aria-live polite region should exist even before any status changes
      // SchedulePanel.tsx:426 — scoped so RecordingStatus/LiveTranscript/Toast regions can't collide (strict mode).
      const liveRegion = win.locator('.sr-only[aria-live="polite"][aria-atomic="true"]')
      await expect(liveRegion).toBeAttached({ timeout: 10_000 })
    } finally {
      await app.close()
    }
  })

  test('queue health toggle has aria-expanded', async () => {
    test.setTimeout(60_000)
    const { app, win } = await launchApp({ sandbox, openProject: true })

    try {
      await win.evaluate(() => localStorage.removeItem('sm.schedulerTab.subView'))
      await navigateToTab(win, 'scheduler')
      await win.waitForSelector('[role="list"][aria-label="Job queue"]', { timeout: 10_000 })

      // The queue health disclosure button
      const healthToggle = win.locator('[data-testid="footer-info"][aria-expanded]')
      // tabs/scheduler/SchedulerFooter.tsx:69, mounted at SchedulePanel.tsx:672
      await expect(healthToggle).toBeAttached({ timeout: 5_000 })
    } finally {
      await app.close()
    }
  })
})

test.describe('Scheduler a11y — keyboard navigation', () => {
  test('ArrowDown / ArrowUp move focus between job rows', async () => {
    test.setTimeout(60_000)
    const { app, win } = await launchApp({ sandbox, openProject: true })

    try {
      await win.evaluate(() => localStorage.removeItem('sm.schedulerTab.subView'))
      await navigateToTab(win, 'scheduler')
      await win.waitForSelector('[role="list"][aria-label="Job queue"]', { timeout: 10_000 })

      const rows = win.locator('[data-job-row]')
      const count = await rows.count()
      // Two rows are seeded in beforeAll; no skip (PRD ac-3).
      expect(count).toBeGreaterThanOrEqual(2)

      // Focus the first row and navigate down
      await rows.first().focus()
      const listContainer = win.locator('[role="list"][aria-label="Job queue"]')
      await listContainer.press('ArrowDown')

      // After ArrowDown the second row should be focused
      const focused = win.locator('[data-job-row]:focus')
      const focusedIndex = await focused.getAttribute('data-job-index')
      expect(Number(focusedIndex)).toBe(1)

      // Navigate back up
      await listContainer.press('ArrowUp')
      const focusedAfterUp = win.locator('[data-job-row]:focus')
      const indexAfterUp = await focusedAfterUp.getAttribute('data-job-index')
      expect(Number(indexAfterUp)).toBe(0)
    } finally {
      await app.close()
    }
  })

  test('Enter on a job row expands the details panel', async () => {
    test.setTimeout(60_000)
    const { app, win } = await launchApp({ sandbox, openProject: true })

    try {
      await win.evaluate(() => localStorage.removeItem('sm.schedulerTab.subView'))
      await navigateToTab(win, 'scheduler')
      await win.waitForSelector('[role="list"][aria-label="Job queue"]', { timeout: 10_000 })

      // data-job-row + aria-expanded: tabs/scheduler/PrdRow.tsx:75-80 (graph) / JobRow.tsx:166-175 (list).
      // Target a seeded pending row by label — reconcile may sort other rows first.
      const firstRow = win.locator('[data-job-row][aria-label*="A11y test job A, pending"]').first()
      await expect(firstRow).toBeVisible({ timeout: 10_000 })
      await firstRow.focus()
      await expect(firstRow).toHaveAttribute('aria-expanded', 'false')

      // Enter key triggers click on a focused button
      await firstRow.press('Enter')
      await expect(firstRow).toHaveAttribute('aria-expanded', 'true', { timeout: 5_000 })
    } finally {
      await app.close()
    }
  })
})
