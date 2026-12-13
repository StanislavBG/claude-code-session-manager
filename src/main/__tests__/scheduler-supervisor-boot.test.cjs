// The boot path must always call startSupervisor so its own kill-switch log
// line ('[supervisor] disabled via SM_SUPERVISOR_DISABLE=1') is emitted
// (tests/e2e/supervisor.spec.ts asserts it in the boot log).
import { test, expect, vi, afterEach } from 'vitest';
const scheduler = require('../scheduler.cjs');
const supervisor = require('../supervisor.cjs');

const prevEnv = process.env.SM_SUPERVISOR_DISABLE;
afterEach(() => {
  if (prevEnv === undefined) delete process.env.SM_SUPERVISOR_DISABLE;
  else process.env.SM_SUPERVISOR_DISABLE = prevEnv;
  vi.restoreAllMocks();
});

test('startSupervisorAtBoot calls startSupervisor even when SM_SUPERVISOR_DISABLE=1', () => {
  process.env.SM_SUPERVISOR_DISABLE = '1';
  const sup = { startSupervisor: vi.fn() };
  scheduler.startSupervisorAtBoot(sup);
  expect(sup.startSupervisor).toHaveBeenCalledTimes(1);
  expect(typeof sup.startSupervisor.mock.calls[0][0].readQueue).toBe('function');
});

test.runIf(process.platform === 'linux')('with SM_SUPERVISOR_DISABLE=1 the real supervisor logs the disabled line and never reads the queue', () => {
  process.env.SM_SUPERVISOR_DISABLE = '1';
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const readQueue = vi.fn();
  supervisor.startSupervisor({ readQueue });
  expect(log).toHaveBeenCalledWith('[supervisor] disabled via SM_SUPERVISOR_DISABLE=1');
  expect(readQueue).not.toHaveBeenCalled();
  supervisor.stopSupervisor();
});
