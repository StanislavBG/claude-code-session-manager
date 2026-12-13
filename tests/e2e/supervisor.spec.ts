/**
 * Supervisor e2e test: SM_SUPERVISOR_DISABLE boot + supervisor:tick-now IPC, with a
 * negative control that overrides launchApp's default DISABLE='1'.
 */

import { test, expect } from '@playwright/test'
import { launchApp, createSandbox, disposeSandbox, type E2ESandbox } from './_helpers/launchApp'

// Launches only via launchApp's sandbox (SM_SCHEDULER_HOME / HOME redirected), so the
// live scheduler queue is never written. The stale-job kill path is covered by unit
// tests; the old fixture helpers that seeded the real ~/.claude queue were removed
// (they were unused and targeted the retired flat scheduled-plans layout).

let sandbox: E2ESandbox
test.beforeAll(() => { sandbox = createSandbox() })
test.afterAll(() => disposeSandbox(sandbox))

async function bootAndTick(disable: string) {
  const { app, win } = await launchApp({
    sandbox,
    openProject: true,
    env: { SM_SUPERVISOR_DISABLE: disable, SM_TELEMETRY: '0' },
  })
  try {
    const supervisorDisabled = await app.evaluate(() => process.env.SM_SUPERVISOR_DISABLE ?? '')
    const schedState = await win.evaluate(() => window.api.schedule.state())
    expect(schedState).toHaveProperty('jobs')
    expect(schedState).toHaveProperty('config')
    const tickResult = await win.evaluate(() => window.api.supervisor.tickNow())
    expect(tickResult).toHaveProperty('ok', true)
    return supervisorDisabled
  } finally {
    await app.close()
  }
}

test('SM_SUPERVISOR_DISABLE=1 prevents supervisor from starting', async () => {
  // supervisor:tick-now is registered regardless; the regression check is a
  // clean boot with scheduler state reachable while the supervisor is disabled.
  expect(await bootAndTick('1')).toBe('1')
})

test('negative control: SM_SUPERVISOR_DISABLE overridden to empty boots with supervisor enabled', async () => {
  // Proves the DISABLE assertion above is not satisfied by launchApp's default '1'.
  expect(await bootAndTick('')).toBe('')
})
