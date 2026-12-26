/**
 * desktopStopCommand.test.cjs — `--desktop-stop` argv detection, the three stops it runs,
 * and its place in the second-instance handler of src/main/index.cjs.
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { DESKTOP_STOP_FLAG, wantsDesktopStop, stopFromCommand } = require('../desktopStopCommand.cjs');
const routes = require('../desktopAdminRoutes.cjs');
const ambientBoot = require('../../ambient/ambientBoot.cjs');

let warn;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => {
  vi.restoreAllMocks();
  ambientBoot.setAmbientRuntime(null);
});

const NAMES = { abandonConfirms: 'confirms', stopTask: 'desktop task', stopAmbient: 'Ambient turn' };
function fakes(over = {}) {
  const calls = [];
  const deps = {};
  for (const k of Object.keys(NAMES)) {
    deps[k] = () => { calls.push(k); return over[k] ? over[k]() : undefined; };
  }
  return { calls, deps };
}

test('wantsDesktopStop matches the exact flag only', () => {
  expect(DESKTOP_STOP_FLAG).toBe('--desktop-stop');
  expect(wantsDesktopStop(['/usr/bin/electron', '/app', '--desktop-stop'])).toBe(true);
  expect(wantsDesktopStop(['/usr/bin/electron', '/app'])).toBe(false);
  expect(wantsDesktopStop(['--desktop-stop=1', '--desktop-stopper'])).toBe(false);
  for (const v of [undefined, null, '--desktop-stop', {}]) expect(wantsDesktopStop(v)).toBe(false);
});

test('all three stops run before stopFromCommand returns, confirms first', async () => {
  const { calls, deps } = fakes();
  const done = stopFromCommand(deps);
  expect(calls).toEqual(['abandonConfirms', 'stopTask', 'stopAmbient']);
  await done;
  expect(warn).not.toHaveBeenCalled();
});

for (const [key, name] of Object.entries(NAMES)) {
  for (const [how, fail] of [
    ['throws', () => { throw new Error('boom'); }],
    ['rejects', () => Promise.reject(new Error('boom'))],
  ]) {
    test(`${key} ${how}: the others still run and the failure is logged by name`, async () => {
      const { calls, deps } = fakes({ [key]: fail });
      await expect(stopFromCommand(deps)).resolves.toBeUndefined();
      expect(calls).toEqual(['abandonConfirms', 'stopTask', 'stopAmbient']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0].join(' ')).toContain(name);
      expect(warn.mock.calls[0].join(' ')).toContain('boom');
    });
  }
}

test('defaults reach the confirm broker, the desktop runtime and the Ambient service', async () => {
  const abandonAll = vi.fn();
  const stopTask = vi.fn(() => ({ ok: true, stopped: true }));
  const stop = vi.fn();
  vi.spyOn(routes, 'getConfirmBroker').mockReturnValue({ abandonAll });
  vi.spyOn(routes, 'getDesktopRuntime').mockReturnValue({ stopTask });
  ambientBoot.setAmbientRuntime({ service: { stop } });
  await stopFromCommand();
  for (const f of [abandonAll, stopTask, stop]) expect(f).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});

test('nothing running: the real defaults are a quiet no-op', async () => {
  ambientBoot.setAmbientRuntime(null);
  await expect(stopFromCommand()).resolves.toBeUndefined();
  expect(warn).not.toHaveBeenCalled();
});

test('index.cjs: second-instance tests the stop flag before voice toggle and returns before showing', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../../index.cjs'), 'utf8');
  const start = src.indexOf("app.on('second-instance'");
  expect(start).toBeGreaterThan(-1);
  const handler = src.slice(start, src.indexOf('\n    });', start));
  const stopAt = handler.indexOf('wantsDesktopStop(argv)');
  const voiceAt = handler.indexOf('wantsVoiceToggle(argv)');
  const showAt = handler.indexOf('mainWindow.show()');
  expect(stopAt).toBeGreaterThan(-1);
  expect(voiceAt).toBeGreaterThan(stopAt);
  expect(showAt).toBeGreaterThan(voiceAt);
  const branch = handler.slice(stopAt, voiceAt);
  expect(branch).toMatch(/stopFromCommand\(\);\s*return;\s*\}/);
  expect(branch).not.toMatch(/mainWindow/);
});
