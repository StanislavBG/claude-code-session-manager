/**
 * Scheduler resilience e2e test.
 *
 * A sustained `meter_rate_limited` response from fetchUsage (launchApp's default
 * SM_MOCK_BILLING_KIND) must NOT put the queue into `paused: {reason: "network"}`.
 *
 * Seeds, inside the launchApp sandbox, in the CURRENT layout:
 *   - PRDs: <sandbox.project>/session-manager-operations/scheduler/epics/<epic-id>/prds/
 *   - Queue shard: .../scheduler/state/queue.json as `{ jobs: [] }` (queueStore.cjs writeSplit shape)
 * and reads `paused` from the machine-state file queueStore.cjs writeSplit writes:
 *   <sandbox.schedulerHome>/scheduler-machine.json (schedulerPaths.cjs machineStatePath).
 *
 * Do NOT queue this as a scheduler job — CI runs it.
 */
import { test, expect, type Page } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

const EPIC_ID = 'e2e-resilience-epic'
const TEST_SLUGS = ['e2e-test-resilience-a', 'e2e-test-resilience-b', 'e2e-test-resilience-c']

let sandbox: E2ESandbox

const prdBody = (slug: string, cwd: string) => `---
title: E2E resilience test job ${slug}
cwd: ${cwd}
estimateMinutes: 1
---

Print a single line and exit.

# Acceptance criteria
- [ ] Script exits 0.

# Implementation notes
\`\`\`bash
echo "e2e-test-ok-${slug}"
\`\`\`
`

function seed(s: E2ESandbox) {
  const sched = path.join(s.project, 'session-manager-operations', 'scheduler')
  const prdsDir = path.join(sched, 'epics', EPIC_ID, 'prds')
  const stateDir = path.join(sched, 'state')
  fs.mkdirSync(prdsDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  const seeded = TEST_SLUGS.map((slug) => path.join(prdsDir, `${slug}.md`))
  TEST_SLUGS.forEach((slug, i) => fs.writeFileSync(seeded[i], prdBody(slug, s.project)))
  const queuePath = path.join(stateDir, 'queue.json')
  fs.writeFileSync(queuePath, JSON.stringify({ jobs: [] }, null, 2))
  for (const p of [...seeded, queuePath]) expect(p.startsWith(s.root)).toBe(true)
}

function machineStatePath(s: E2ESandbox) {
  return path.join(s.schedulerHome, 'scheduler-machine.json')
}

function readMachineState(s: E2ESandbox): { paused?: { reason: string } | null } | null {
  try { return JSON.parse(fs.readFileSync(machineStatePath(s), 'utf8')) } catch { return null }
}

test.beforeEach(() => {
  sandbox = createSandbox()
  seed(sandbox)
})

test.afterEach(() => disposeSandbox(sandbox))

async function waitForStateBroadcast(win: Page) {
  await win.evaluate(() => new Promise<void>((resolve) => {
    const off = window.api.schedule.onState(() => { off(); resolve() })
  }))
}

// Queue subview hosts SchedulerTopBands, whose action row has "Fire next batch".
async function openQueue(win: Page) {
  await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'queue'))
  await navigateToTab(win, 'scheduler')
  await waitForStateBroadcast(win)
}

const fireButton = (win: Page) => win.locator('button', { hasText: /^fire next batch$/i }).first()

test('meter_rate_limited billing responses do not pause the queue', async () => {
  const { app, win } = await launchApp({ sandbox, openProject: true })
  try {
    await openQueue(win)
    const fireBtn = fireButton(win)
    if (await fireBtn.count() > 0 && !(await fireBtn.isDisabled())) {
      await fireBtn.click({ force: true })
    }
    await waitForStateBroadcast(win)
    expect(machineStatePath(sandbox).startsWith(sandbox.root)).toBe(true)
    expect(readMachineState(sandbox)?.paused?.reason).not.toBe('network')
  } finally {
    await app.close()
  }
})

test('"Fire next batch" button is visible on the Queue view', async () => {
  const { app, win } = await launchApp({ sandbox, openProject: true })
  try {
    await openQueue(win)
    await expect(fireButton(win)).toBeVisible({ timeout: 10_000 })
  } finally {
    await app.close()
  }
})
