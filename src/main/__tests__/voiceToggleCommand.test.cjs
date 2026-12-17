/**
 * voiceToggleCommand.test.cjs — `--voice-toggle` argv detection and the 300 ms
 * debounce on voiceHotkey.toggleFromCommand.
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const path = require('node:path');

const logs = [];
const sent = [];

function stub(modPath, exports) {
  require.cache[modPath] = { id: modPath, filename: modPath, loaded: true, exports };
}

stub(require.resolve('electron'), {
  app: { commandLine: { getSwitchValue: () => '' } },
  globalShortcut: { register: () => true, unregister: () => {} },
  ipcMain: { handle: () => {}, on: () => {} },
});
const mainDir = path.join(__dirname, '..');
stub(path.join(mainDir, 'lib/voice-hotkey-log.cjs'), {
  voiceHotkeyLog: (level, event, meta) => logs.push({ level, event, meta }),
});
stub(path.join(mainDir, 'voiceSettings.cjs'), {});
stub(path.join(mainDir, 'voiceWizard.cjs'), {});
stub(path.join(mainDir, 'lib/sendToRenderer.cjs'), {
  sendIfAlive: (_w, channel, payload) => sent.push({ channel, payload }),
});
stub(path.join(mainDir, 'ipcSchemas.cjs'), { schemas: {}, validated: (_s, fn) => fn });

function loadFresh() {
  const p = path.join(mainDir, 'voiceHotkey.cjs');
  delete require.cache[p];
  return require(p);
}

beforeEach(() => {
  logs.length = 0;
  sent.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T12:00:00Z'));
});
afterEach(() => { vi.useRealTimers(); });

test('wantsVoiceToggle detects the flag only', () => {
  const { wantsVoiceToggle } = loadFresh();
  expect(wantsVoiceToggle(['/usr/bin/electron', '/app', '--voice-toggle'])).toBe(true);
  expect(wantsVoiceToggle(['/usr/bin/electron', '/app'])).toBe(false);
  expect(wantsVoiceToggle(['--voice-toggle=1', '--voice-toggler'])).toBe(false);
  expect(wantsVoiceToggle(undefined)).toBe(false);
  expect(wantsVoiceToggle(null)).toBe(false);
});

test('toggleFromCommand emits a global down and debounces 300 ms', () => {
  const vh = loadFresh();
  vh.__setWindowForTest({ isDestroyed: () => false, webContents: {} });
  expect(vh.toggleFromCommand()).toBe(true);
  expect(sent).toEqual([{ channel: 'voice:hotkey', payload: { phase: 'down', source: 'global' } }]);
  expect(logs.some((l) => l.level === 'info' && l.event === 'command-toggle')).toBe(true);

  vi.advanceTimersByTime(299);
  expect(vh.toggleFromCommand()).toBe(false);
  expect(sent).toHaveLength(1);

  vi.advanceTimersByTime(300);
  expect(vh.toggleFromCommand()).toBe(true);
  expect(sent).toHaveLength(2);
  expect(logs.filter((l) => l.event === 'command-toggle')).toHaveLength(2);
});
