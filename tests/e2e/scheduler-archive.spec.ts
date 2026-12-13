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
 * Do NOT queue this as a scheduler job — CI runs it.
 */
import { test, expect, type Page } from '@playwright/test'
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
  for (const p of [prdsDir, prdPath]) expect(p.startsWith(sandbox.root)).toBe(true)
})

test.afterEach(() => disposeSandbox(sandbox))

/** Resolve once the main process broadcasts a `schedule:state` snapshot to the renderer. */
async function waitForStateBroadcast(win: Page) {
  await win.evaluate(() => new Promise<void>((resolve) => {
    const off = window.api.schedule.onState(() => { off(); resolve() })
  }))
}

test('Archive moves PRD from epics/<id>/prds/ to prds-archived/<ts>/', async () => {
  const { app, win } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok' } })
  try {
    // The Scheduler reads 'sm.schedulerTab.subView' in a mount-time useState initializer.
    await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'prds'))
    await navigateToTab(win, 'scheduler')
    await waitForStateBroadcast(win)

    // SchedulerPrdsView renders the slug as a monospace button under the title.
    const slugBtn = win.locator('button', { hasText: new RegExp(`^${TEST_SLUG}$`) }).first()
    await expect(slugBtn).toBeVisible({ timeout: 15_000 })

    // Each PRD card is a `div.flex.items-stretch` holding a bulk-select checkbox.
    const card = win.locator('div.flex.items-stretch', { has: slugBtn }).first()
    await card.locator('input[type="checkbox"]').first().check({ force: true })

    await win.locator('button', { hasText: /^archive…$/i }).first().click({ force: true })
    await win.locator('button', { hasText: /^archive 1$/i }).first().click({ force: true })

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
