/**
 * Scheduler Archive destructive-op test.
 *
 * Seeds one PRD in the CURRENT layout inside the launchApp sandbox:
 *   <sandbox.project>/session-manager-operations/scheduler/epics/<epic-id>/prds/<slug>.md
 * (session-manager-operations/scheduler/README.md; the flat scheduled-plans/prds layout is
 * RETIRED). launchApp({ sandbox, openProject: true }) opens a tab on sandbox.project, so the
 * Scheduler scopes to it. Archiving moves the file to the Epic's sibling
 * prds-archived/<ISO-ts>/ (queueOps.cjs archive dir resolution).
 *
 * The archive IPC (queueOps.cjs `schedule:archive-prd` → archiveMany(slugs) with NO cwd)
 * finds the PRD via findPrdDir → candidatePrdsDirs → prdLocations.resolvePrdsDirs, which
 * only knows projects that have a Claude transcript under $HOME/.claude/projects
 * (activeSessions.allProjectCwds). A fresh sandbox has none, so archiving reported
 * "not found in any PRDs dir" and the card never left. seedTranscript() makes
 * sandbox.project a known project, as every real one is.
 *
 * Do NOT queue this as a scheduler job — CI runs it.
 */
import { test, expect } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

const EPIC_ID = 'e2e-archive-epic'
const TEST_SLUG = 'test-archive-e2e'

let sandbox: E2ESandbox
let epicDir: string
let prdsDir: string
let archiveDir: string
let prdPath: string

test.beforeEach(() => {
  sandbox = createSandbox()
  epicDir = path.join(sandbox.project, 'session-manager-operations', 'scheduler', 'epics', EPIC_ID)
  prdsDir = path.join(epicDir, 'prds')
  archiveDir = path.join(epicDir, 'prds-archived')
  prdPath = path.join(prdsDir, `${TEST_SLUG}.md`)
  fs.mkdirSync(prdsDir, { recursive: true })
  fs.writeFileSync(prdPath, `---
title: E2E archive test
cwd: ${sandbox.project}
estimateMinutes: 1
---

E2E test fixture. Safe to delete.
`)
  // queueStore.cjs writeSplit/readSplit shape: per-project shard `{ jobs }`, rows
  // `{slug,title,cwd,epicId,status}` (template: scheduler-needs-review.spec.ts seed).
  const stateDir = path.join(sandbox.project, 'session-manager-operations', 'scheduler', 'state')
  const queuePath = path.join(stateDir, 'queue.json')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(queuePath, JSON.stringify({
    jobs: [{ slug: TEST_SLUG, title: 'E2E archive test', cwd: sandbox.project, epicId: EPIC_ID, status: 'pending' }],
  }, null, 2))
  // One transcript line whose `cwd` is the project (scanProjectsDir reads the newest *.jsonl).
  const transcriptDir = path.join(sandbox.home, '.claude', 'projects', sandbox.project.replace(/[^a-zA-Z0-9]/g, '-'))
  const transcriptPath = path.join(transcriptDir, 'e2e-archive.jsonl')
  fs.mkdirSync(transcriptDir, { recursive: true })
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user', cwd: sandbox.project, sessionId: 'e2e-archive' }) + '\n')
  for (const p of [prdsDir, prdPath, queuePath, transcriptPath]) expect(p.startsWith(sandbox.root)).toBe(true)
})

test.afterEach(() => disposeSandbox(sandbox))

test('Archive moves PRD from epics/<id>/prds/ to prds-archived/<ts>/', async () => {
  test.setTimeout(60_000)
  const { app, win } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok' } })
  try {
    // The Scheduler reads 'sm.schedulerTab.subView' in a mount-time useState initializer.
    await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'prds'))
    await navigateToTab(win, 'scheduler')
    // SchedulerPrdsView renders the slug as a monospace button under the title.
    const slugBtn = win.locator('button', { hasText: new RegExp(`^${TEST_SLUG}$`) }).first()
    await expect(slugBtn).toBeVisible({ timeout: 15_000 })

    // Each PRD card is a `div.flex.items-stretch` holding a bulk-select checkbox.
    const card = win.locator('div.flex.items-stretch', { has: slugBtn }).first()
    await card.locator('input[type="checkbox"]').first().check({ force: true, timeout: 10_000 })

    await win.locator('button', { hasText: /^archive…$/i }).first().click({ force: true, timeout: 10_000 })
    await win.locator('button', { hasText: /^archive 1$/i }).first().click({ force: true, timeout: 10_000 })

    await expect(win.locator('button', { hasText: new RegExp(`^${TEST_SLUG}$`) })).toHaveCount(0, { timeout: 10_000 })

    expect(fs.existsSync(prdPath)).toBe(false)
    const archives = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : []
    const archivedHere = archives.find((d) => fs.existsSync(path.join(archiveDir, d, `${TEST_SLUG}.md`)))
    expect(archivedHere, 'no archive dir contains the test slug').toBeTruthy()
    expect(archivedHere).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(archiveDir.startsWith(sandbox.root)).toBe(true)
  } finally {
    await app.close()
  }
})
