/**
 * Supervisor e2e test: asserts on the supervisor's own boot log
 * (src/main/supervisor.cjs startSupervisor), not on env echo. No running jobs
 * are seeded, so no real claude probe spawns.
 */

import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp, createSandbox, disposeSandbox, MAIN_STDOUT_LOG, type E2ESandbox } from './_helpers/launchApp'

// Launches only via launchApp's sandbox (SM_SCHEDULER_HOME / HOME redirected), so the
// live scheduler queue is never written.

const STARTED = '[supervisor] started, interval='
const DISABLED = '[supervisor] disabled via SM_SUPERVISOR_DISABLE=1'
const LINUX_ONLY = 'supervisor is a no-op off Linux (supervisor.cjs startSupervisor), so its boot log differs'

let sandbox: E2ESandbox
test.beforeAll(() => { sandbox = createSandbox() })
test.afterAll(() => disposeSandbox(sandbox))

function readBootLog(): string {
  try { return fs.readFileSync(path.join(sandbox.root, MAIN_STDOUT_LOG), 'utf8') } catch { return '' }
}

/**
 * Boots the app and returns the main process's output captured FROM PROCESS START
 * (SM_E2E_BOOT_LOG, teed by src/main/index.cjs installBootLogTee). Polls up to 15 s for `expected` — never one
 * synchronous read — and on timeout fails with the captured text in the message.
 */
async function bootAndCapture(disable: string, expected: string): Promise<string> {
  const { app, win } = await launchApp({
    sandbox,
    openProject: true,
    env: { SM_SUPERVISOR_DISABLE: disable, SM_TELEMETRY: '0' },
  })
  try {
    const tickResult = await win.evaluate(() => window.api.supervisor.tickNow())
    expect(tickResult).toHaveProperty('ok', true)
    let out = ''
    try {
      await expect.poll(() => (out = readBootLog()).includes(expected), { timeout: 15_000 }).toBe(true)
    } catch {
      throw new Error(`boot log never contained ${JSON.stringify(expected)} within 15 s; captured:\n${out}`)
    }
    return out
  } finally {
    await app.close()
  }
}

test('SM_SUPERVISOR_DISABLE empty: supervisor starts', async () => {
  test.skip(process.platform !== 'linux', LINUX_ONLY)
  const out = await bootAndCapture('', STARTED)
  expect(out, out).not.toContain(DISABLED)
})

test('SM_SUPERVISOR_DISABLE=1: supervisor logs disabled and does not start', async () => {
  test.skip(process.platform !== 'linux', LINUX_ONLY)
  const out = await bootAndCapture('1', DISABLED)
  expect(out, out).not.toContain(STARTED)
})
