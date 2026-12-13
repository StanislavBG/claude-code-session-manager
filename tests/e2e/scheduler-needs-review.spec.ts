/**
 * Scheduler needs_review e2e test.
 *
 * Seeds, inside the launchApp sandbox, in the CURRENT layout:
 *   - PRD: <sandbox.project>/session-manager-operations/scheduler/epics/<epic-id>/prds/<slug>.md
 *   - Queue shard: <sandbox.project>/session-manager-operations/scheduler/state/queue.json as
 *     `{ jobs: [...] }` — the exact per-project shape queueStore.cjs writeSplit persists and
 *     readSplit merges (machine fields live in sandbox.schedulerHome/scheduler-machine.json).
 * Then asserts the PRDs view's needs_review card: raw status, verifier verdict label, Re-fire.
 *
 * Launched with SM_AUTOFIX_DISABLE=1: otherwise boot's reverifyNeedsReview (scheduler.cjs, the
 * `SM_AUTOFIX_DISABLE !== '1'` block) picks this row via reviewLadder.selectAutoFixTargets and
 * spawnInvestigation flips it needs_review → 'investigating' (scheduler.cjs transitionJob
 * 'spawning investigation probe'), so the card's status (SchedulerPrdsView.tsx `j.status`) is no
 * longer needs_review and the verdict block is hidden. That is the self-heal ladder working, not a
 * dropped status; this spec checks the parked card a human sees.
 *
 * Root cause of CI run 49175355656 (both tests red): scheduler.cjs reconcilePass dropped any row
 * whose PRD it could not see unless its status was pending/running/quarantined, and the tab-only
 * sandbox project is not in prdPaths.candidatePrdsDirs() — so the first schedule:state fetch
 * (getPayload → reconcile) silently deleted this needs_review row. Fixed there; pinned by
 * src/main/__tests__/scheduler-reconcile-keeps-parked-row.test.cjs. On failure, withDiagnostics
 * appends the main process's row (schedule:state) and the SM_E2E_BOOT_LOG tail.
 *
 * Do NOT queue this as a scheduler job — CI runs it.
 */
import { test, expect, type Page } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox, MAIN_STDOUT_LOG, type E2ESandbox } from './_helpers/launchApp'

const EPIC_ID = 'e2e-needs-review-epic'
const TEST_SLUG = 'e2e-needs-review-test'

let sandbox: E2ESandbox

function seed(s: E2ESandbox) {
  const sched = path.join(s.project, 'session-manager-operations', 'scheduler')
  const prdsDir = path.join(sched, 'epics', EPIC_ID, 'prds')
  const stateDir = path.join(sched, 'state')
  const prdPath = path.join(prdsDir, `${TEST_SLUG}.md`)
  const queuePath = path.join(stateDir, 'queue.json')
  fs.mkdirSync(prdsDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(prdPath, `---
title: E2E needs-review test
cwd: ${s.project}
estimateMinutes: 1
---

E2E test fixture for the post-run verifier. Safe to delete.
`)
  // queueStore.cjs writeSplit: each project shard is `{ jobs }`, jobs grouped by job.cwd.
  fs.writeFileSync(queuePath, JSON.stringify({
    jobs: [{
      slug: TEST_SLUG,
      title: 'E2E needs-review test',
      cwd: s.project,
      epicId: EPIC_ID,
      parallelGroup: 99,
      estimateMinutes: 1,
      bodyPreview: 'E2E test fixture for the post-run verifier.',
      status: 'needs_review',
      runId: '2026-05-24T00-00-00-000Z',
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      finishedAt: new Date().toISOString(),
      exitCode: 0,
      error: 'Traceback + Error within 10 lines at event 2 (no self-recovery)',
      verifierVerdict: 'transcript_errors',
    }],
  }, null, 2))
  for (const p of [prdPath, queuePath]) expect(p.startsWith(s.root)).toBe(true)
}

test.beforeEach(() => {
  sandbox = createSandbox()
  seed(sandbox)
})

test.afterEach(() => disposeSandbox(sandbox))

/** Main-process view of TEST_SLUG's row + boot-log tail, for assertion messages. */
async function diagnostics(win: Page): Promise<string> {
  let row: string
  try {
    row = await win.evaluate(async (slug) => {
      const snap = await window.api.schedule.state()
      const j = snap?.jobs?.find((x: { slug: string }) => x.slug === slug)
      return JSON.stringify(j ?? { missing: true, slugs: snap?.jobs?.map((x: { slug: string }) => x.slug) ?? null })
    }, TEST_SLUG)
  } catch (e) {
    row = `schedule:state read failed: ${(e as Error).message}`
  }
  let tail: string
  try {
    tail = fs.readFileSync(path.join(sandbox.root, MAIN_STDOUT_LOG), 'utf8').split('\n').slice(-60).join('\n')
  } catch (e) {
    tail = `boot log unreadable: ${(e as Error).message}`
  }
  return `\n--- schedule:state row for ${TEST_SLUG} ---\n${row}\n--- ${MAIN_STDOUT_LOG} tail ---\n${tail}`
}

async function withDiagnostics(win: Page, body: () => Promise<void>): Promise<void> {
  try {
    await body()
  } catch (e) {
    const err = e as Error
    err.message = `${err.message}${await diagnostics(win)}`
    throw err
  }
}

async function openPrds(win: Page) {
  await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'prds'))
  await navigateToTab(win, 'scheduler')
  // schedule:state is pushed only on mutation; wait on the rendered card, not a broadcast.
  await expect(card(win)).toBeVisible({ timeout: 15_000 })
}

function card(win: Page) {
  const slugBtn = win.locator('button', { hasText: new RegExp(`^${TEST_SLUG}$`) }).first()
  return win.locator('div.flex.items-stretch', { has: slugBtn }).first()
}

test('needs_review status is on the seeded PRD card', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok', SM_AUTOFIX_DISABLE: '1' } })
  try {
    await withDiagnostics(win, async () => {
      await openPrds(win)
      const c = card(win)
      await expect(c).toBeVisible({ timeout: 15_000 })
      // SchedulerPrdsView keeps the raw status in an sr-only span next to the status pill.
      await expect(c.locator('span.sr-only', { hasText: /^needs_review$/ })).toHaveCount(1, { timeout: 5_000 })
    })
  } finally {
    await app.close()
  }
})

test('needs_review card shows verifier verdict and Re-fire button', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok', SM_AUTOFIX_DISABLE: '1' } })
  try {
    await withDiagnostics(win, async () => {
      await openPrds(win)
      const c = card(win)
      await expect(c).toBeVisible({ timeout: 15_000 })
      // verdictLabel('transcript_errors') in scheduler/sched-primitives.tsx VERDICT_LABELS.
      await expect(c.getByText('transcript had errors')).toBeVisible({ timeout: 5_000 })
      await expect(c.locator('button', { hasText: /^re-fire$/i })).toBeVisible({ timeout: 5_000 })
    })
  } finally {
    await app.close()
  }
})
