/** voiceSettings.validateConfig — platform-injected macOS Ctrl+Space + hold/global refusals. */
'use strict';
import { test, expect } from 'vitest';
const vs = require('../voiceSettings.cjs');

const cfg = (accelerator, extra = {}) => ({ accelerator, mode: 'toggle', global: true, ...extra });
const mac = { platform: 'darwin' };

test.each([
  'Ctrl+Space', 'Control+Space', 'Ctrl+Alt+Space', 'Control+Option+Space', 'Alt+Ctrl+Space', 'Option+Control+Space',
])('darwin refuses %s', (accel) => {
  const r = vs.validateConfig(cfg(accel), mac);
  expect(r.ok).toBe(false);
  expect(r.reason).toBe(vs.MAC_CTRL_SPACE_REASON);
});

test('darwin accepts CmdOrCtrl+Space and Ctrl+Shift+Space', () => {
  expect(vs.validateConfig(cfg('CmdOrCtrl+Space'), mac)).toEqual({ ok: true, reason: null });
  expect(vs.validateConfig(cfg('Ctrl+Shift+Space'), mac).ok).toBe(true);
});

test('linux accepts Ctrl+Space', () => {
  expect(vs.validateConfig(cfg('Ctrl+Space'), { platform: 'linux' }).ok).toBe(true);
});

test('darwin refuses global hold with the toggle hint', () => {
  const r = vs.validateConfig(cfg('Cmd+Option+V', { mode: 'hold' }), mac);
  expect(r).toEqual({ ok: false, reason: 'Global key works in toggle mode - switch the mode to toggle' });
});

test('defaultsForPlatform takes an injected platform', () => {
  expect(vs.defaultsForPlatform('darwin').accelerator).toBe('Cmd+Option+V');
  expect(vs.defaultsForPlatform('linux').accelerator).toBe('Ctrl+Shift+Space');
});
