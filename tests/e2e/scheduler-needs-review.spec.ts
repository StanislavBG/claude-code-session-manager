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
 * Do NOT queue this as a scheduler job — CI runs it.
 */
import { test, expect, type Page } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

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

/** Resolve on the first `schedule:state` broadcast that carries the seeded row. */
async function waitForStateBroadcast(win: Page) {
  await win.evaluate((slug) => new Promise<void>((resolve) => {
    const off = window.api.schedule.onState((s: { jobs?: { slug: string }[] }) => {
      if (s?.jobs?.some((j) => j.slug === slug)) { off(); resolve() }
    })
  }), TEST_SLUG)
}

async function openPrds(win: Page) {
  await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'prds'))
  await navigateToTab(win, 'scheduler')
  await waitForStateBroadcast(win)
}

function card(win: Page) {
  const slugBtn = win.locator('button', { hasText: new RegExp(`^${TEST_SLUG}$`) }).first()
  return win.locator('div.flex.items-stretch', { has: slugBtn }).first()
}

test('needs_review status is on the seeded PRD card', async () => {
  const { app, win } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok' } })
  try {
    await openPrds(win)
    const c = card(win)
    await expect(c).toBeVisible({ timeout: 15_000 })
    // SchedulerPrdsView keeps the raw status in an sr-only span next to the status pill.
    await expect(c.locator('span.sr-only', { hasText: /^needs_review$/ })).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('needs_review card shows verifier verdict and Re-fire button', async () => {
  const { app, win } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok' } })
  try {
    await openPrds(win)
    const c = card(win)
    await expect(c).toBeVisible({ timeout: 15_000 })
    // verdictLabel('transcript_errors') in scheduler/sched-primitives.tsx VERDICT_LABELS.
    await expect(c.getByText('transcript had errors')).toBeVisible({ timeout: 5_000 })
    await expect(c.locator('button', { hasText: /^re-fire$/i })).toBeVisible({ timeout: 5_000 })
  } finally {
    await app.close()
  }
})
