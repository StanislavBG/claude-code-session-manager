/**
 * Supervisor e2e test: asserts on the supervisor's own boot log
 * (src/main/supervisor.cjs startSupervisor), not on env echo. No running jobs
 * are seeded, so no real claude probe spawns.
 */

import { test, expect } from '@playwright/test'
import { launchApp, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

// Launches only via launchApp's sandbox (SM_SCHEDULER_HOME / HOME redirected), so the
// live scheduler queue is never written.

const STARTED = '[supervisor] started, interval='
const DISABLED = '[supervisor] disabled via SM_SUPERVISOR_DISABLE=1'
const LINUX_ONLY = 'supervisor is a no-op off Linux (supervisor.cjs startSupervisor), so its boot log differs'

let sandbox: E2ESandbox
test.beforeAll(() => { sandbox = createSandbox() })
test.afterAll(() => disposeSandbox(sandbox))

async function bootAndCapture(disable: string): Promise<string> {
  const mainStdout: string[] = []
  const { app, win } = await launchApp({
    sandbox,
    openProject: true,
    mainStdout,
    env: { SM_SUPERVISOR_DISABLE: disable, SM_TELEMETRY: '0' },
  })
  try {
    const tickResult = await win.evaluate(() => window.api.supervisor.tickNow())
    expect(tickResult).toHaveProperty('ok', true)
    return mainStdout.join('')
  } finally {
    await app.close()
  }
}

test('SM_SUPERVISOR_DISABLE empty: supervisor starts', async () => {
  test.skip(process.platform !== 'linux', LINUX_ONLY)
  const out = await bootAndCapture('')
  expect(out).toContain(STARTED)
  expect(out).not.toContain(DISABLED)
})

test('SM_SUPERVISOR_DISABLE=1: supervisor logs disabled and does not start', async () => {
  test.skip(process.platform !== 'linux', LINUX_ONLY)
  const out = await bootAndCapture('1')
  expect(out).toContain(DISABLED)
  expect(out).not.toContain(STARTED)
})
