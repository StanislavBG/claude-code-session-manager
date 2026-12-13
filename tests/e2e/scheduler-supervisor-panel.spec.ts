/**
 * Regression test for a Rules-of-Hooks violation in SchedulePanel.tsx: the
 * `handleJobListKeyDown` useCallback was declared AFTER two early returns
 * (`if (!snap) return null` and `if (panelView === 'supervisor') return
 * <SupervisorPanel/>`), so switching to the supervisor sub-panel changed the
 * hook count between renders and crashed with React error #300/#310
 * ("Rendered fewer hooks than during the previous render"), caught by the
 * app's ErrorBoundary. Fixed by hoisting the useCallback above both early
 * returns so every render of SchedulePanel executes the same hooks in the
 * same order regardless of panelView.
 */
import { test, expect } from '@playwright/test'
import path from 'node:path'
import fs from 'node:fs'
import { launchApp, navigateToTab, createSandbox, disposeSandbox } from './_helpers/launchApp'

// The footer (with its supervisor link) only renders once the project queue has
// a job, so seed one row in the current layout (queueStore.cjs):
// <project>/session-manager-operations/scheduler/{state/queue.json, epics/<id>/prds/<slug>.md}.
const EPIC_ID = 'e2e-supervisor-panel-epic'
const SLUG = 'test-supervisor-panel-pending'

test('Scheduler Queue → supervisor sub-panel does not crash', async () => {
  test.setTimeout(60_000)
  const sandbox = createSandbox()
  const cwd = sandbox.project
  const ops = path.join(cwd, 'session-manager-operations', 'scheduler')
  fs.mkdirSync(path.join(ops, 'epics', EPIC_ID, 'prds'), { recursive: true })
  fs.mkdirSync(path.join(ops, 'state'), { recursive: true })
  fs.writeFileSync(path.join(ops, 'epics', EPIC_ID, 'prds', `${SLUG}.md`), `---\ntitle: Supervisor panel fixture\ncwd: ${cwd}\nepicId: ${EPIC_ID}\n---\n\nFixture.\n`)
  fs.writeFileSync(path.join(ops, 'state', 'queue.json'), JSON.stringify({ jobs: [{ slug: SLUG, title: 'Supervisor panel fixture', cwd, epicId: EPIC_ID, status: 'pending' }] }))
  const { app, win, errors } = await launchApp({ sandbox, openProject: true, env: { SM_MOCK_BILLING_KIND: 'ok' } })
  try {
    await win.evaluate(() => localStorage.setItem('sm.schedulerTab.subView', 'queue'))
    await navigateToTab(win, 'scheduler')
    await win.waitForTimeout(500)

    const supervisorLink = win.locator('[data-testid="footer-supervisor"]')
    await expect(supervisorLink).toBeVisible({ timeout: 10_000 })
    await supervisorLink.click({ force: true })
    await win.waitForTimeout(500)

    // The panel header should render normally, not the ErrorBoundary fallback.
    await expect(win.locator('text=Supervisor').first()).toBeVisible({ timeout: 5_000 })
    expect(errors.filter((e) => /Minified React error #(300|310)|ErrorBoundary/.test(e))).toEqual([])

    // Navigate back to queue and confirm the queue table still renders.
    const backLink = win.locator('button[title="Back to queue"]')
    await backLink.click({ force: true })
    await expect(win.locator('[data-testid="footer-supervisor"]')).toBeVisible({ timeout: 5_000 })
    expect(errors.filter((e) => /Minified React error #(300|310)|ErrorBoundary/.test(e))).toEqual([])
  } finally {
    await app.close()
    disposeSandbox(sandbox)
  }
})
