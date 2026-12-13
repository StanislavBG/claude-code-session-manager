/**
 * Projects workspace compact launcher.
 *
 * Verifies the launcher trigger renders in the left pane, opens a dropdown
 * when clicked, and lists the project seeded into the sandbox.
 */
import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { createSandbox, disposeSandbox, launchApp, navigateToTab, type E2ESandbox } from './_helpers/launchApp'

let sandbox: E2ESandbox | undefined
test.afterAll(() => disposeSandbox(sandbox))

test('projects launcher trigger opens list with at least one project', async () => {
  sandbox = createSandbox()
  // Seed one known project. The launcher (ProjectsWorkspace.tsx → useKnownProjects)
  // scans <HOME>/.claude/projects/<encoded>/*.jsonl and resolves each folder's
  // project from the first `"cwd"` field (lib/useKnownProjects.ts resolveCwdFromJsonl).
  const encoded = sandbox.project.replace(/[^A-Za-z0-9]/g, '-')
  const folder = path.join(sandbox.home, '.claude', 'projects', encoded)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, '00000000-0000-4000-8000-000000000001.jsonl'),
    JSON.stringify({ type: 'user', cwd: sandbox.project, sessionId: '00000000-0000-4000-8000-000000000001' }) + '\n',
  )

  const { app, win } = await launchApp({ sandbox })
  try {
    // NavKey 'projects' (src/renderer/lib/navKey.ts) = File Explorer.
    await navigateToTab(win, 'projects')

    // ProjectsWorkspace.tsx: projects-workspace / projects-launcher-{trigger,list,row}.
    const workspace = win.locator('[data-testid="projects-workspace"]')
    await workspace.waitFor({ state: 'visible', timeout: 10_000 })

    const trigger = win.locator('[data-testid="projects-launcher-trigger"]')
    await expect(trigger).toBeVisible()

    await trigger.click()

    const list = win.locator('[data-testid="projects-launcher-list"]')
    await expect(list).toBeVisible({ timeout: 3_000 })

    // The transcript scan is async, so allow generous time for the seeded row.
    const rows = list.locator('[data-testid="projects-launcher-row"]')
    await expect(rows.first()).toBeVisible({ timeout: 25_000 })

    // Regression: the dropdown must paint an opaque panel background so it
    // occludes the file tree / cwd label behind it (undefined `bg-surface`
    // token once rendered it transparent).
    const bg = await list.evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(bg).not.toBe('rgba(0, 0, 0, 0)')
    expect(bg).not.toBe('transparent')
  } finally {
    await app.close()
  }
})
