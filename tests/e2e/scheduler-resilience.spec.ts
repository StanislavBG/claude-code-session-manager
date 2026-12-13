/**
 * Scheduler resilience e2e test.
 *
 * A sustained `meter_rate_limited` response from fetchUsage (launchApp's default
 * SM_MOCK_BILLING_KIND) must NOT put the queue into `paused: {reason: "network"}`.
 *
 * Seeds, inside the launchApp sandbox, in the CURRENT layout:
 *   - PRDs: <sandbox.project>/session-manager-operations/scheduler/epics/<epic-id>/prds/
 *   - Queue shard: .../scheduler/state/queue.json as `{ jobs: [one pending row] }` (queueStore.cjs writeSplit shape)
 * and reads `paused` from the machine-state file queueStore.cjs writeSplit writes:
 *   <sandbox.schedulerHome>/scheduler-machine.json (schedulerPaths.cjs machineStatePath).
 *
 * Do NOT queue this as a scheduler job — CI runs it.
 */
import { test, expect, type Page } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox, CLAUDE_LAUNCH_LOG, CLAUDE_STUB_LINE_PREFIX, type E2ESandbox } from './_helpers/launchApp'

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
  // queueStore.cjs writeSplit shape: per-project shard `{ jobs }`, rows `{slug,title,cwd,epicId,status}`.
  // One pending row so "Fire next batch" is enabled and the click is a real dispatch.
  fs.writeFileSync(queuePath, JSON.stringify({
    jobs: [{ slug: TEST_SLUGS[0], title: `E2E resilience test job ${TEST_SLUGS[0]}`, cwd: s.project, epicId: EPIC_ID, status: 'pending' }],
  }, null, 2))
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

const fireButton = (win: Page) => win.locator('button', { hasText: /^fire next batch$/i }).first()

// Queue subview hosts SchedulerTopBands, whose action row has "Fire next batch".
async function openQueue(win: Page) {
  await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'queue'))
  await navigateToTab(win, 'scheduler')
  // schedule:state is pushed only on mutation, so wait on rendered UI instead of a broadcast.
  await expect(fireButton(win)).toBeVisible({ timeout: 15_000 })
}

test('meter_rate_limited billing responses do not pause the queue', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox, openProject: true })
  try {
    await openQueue(win)
    await expect(fireButton(win)).toBeEnabled({ timeout: 10_000 })
    // Fire → ipc 'schedule:force-tick' (scheduler.cjs): clearPause('run-now') then
    // runDueJobs({ bypassLoadGate, human }) — in the sandbox it tries to dispatch the seeded
    // pending row against the mocked meter_rate_limited billing. launchApp points
    // SM_CLAUDE_BIN at a sandbox stub, so any dispatch runs the stub, never a real claude.
    await fireButton(win).click({ timeout: 10_000 })
    // clearPause → mutate() → writeQueue() → queueStore.writeSplit, which writes
    // scheduler-machine.json (boot reconcile also writes it via the same writeQueue path).
    await expect.poll(() => readMachineState(sandbox), { timeout: 15_000 }).not.toBeNull()
    expect(machineStatePath(sandbox).startsWith(sandbox.root)).toBe(true)
    expect(readMachineState(sandbox)?.paused?.reason).not.toBe('network')
    // Guards against a REAL claude starting: every launch line must be stub-written.
    // The stub logs EVERY claude spawn, not just dispatches: boot probes (claudeCliCaps
    // `--help`, probeClaudeVersion, builtinTools' init probe) plus, after the one job,
    // its post-run auto-fix investigation. Only headless sessions (`-p` with
    // `--session-id`/`--resume`, scheduler.cjs buildJobArgs + spawnInvestigation) are
    // dispatches. Bound: the one seeded pending row × (1 + TRANSIENT_RETRY_CAP = 2,
    // scheduler.cjs) attempts, + MAX_CONCURRENT_INVESTIGATIONS (1) investigation.
    // It does not prove a dispatch happened (0 lines is fine).
    const logPath = path.join(sandbox.root, CLAUDE_LAUNCH_LOG)
    const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : []
    for (const l of lines) expect(l.startsWith(CLAUDE_STUB_LINE_PREFIX)).toBe(true)
    const argvs = lines.map((l) => JSON.parse(l.slice(CLAUDE_STUB_LINE_PREFIX.length)) as string[])
    const headless = argvs.filter((a) => a.includes('-p') && (a.includes('--session-id') || a.includes('--resume')))
    const SEEDED_PENDING_ROWS = 1
    const TRANSIENT_RETRY_CAP = 2
    const MAX_CONCURRENT_INVESTIGATIONS = 1
    expect(headless.length, lines.join('\n')).toBeLessThanOrEqual(SEEDED_PENDING_ROWS * (1 + TRANSIENT_RETRY_CAP) + MAX_CONCURRENT_INVESTIGATIONS)
  } finally {
    await app.close()
  }
})

test('"Fire next batch" button is visible on the Queue view', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox, openProject: true })
  try {
    await openQueue(win)
    await expect(fireButton(win)).toBeVisible({ timeout: 10_000 })
  } finally {
    await app.close()
  }
})
