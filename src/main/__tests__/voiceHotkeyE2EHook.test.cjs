/**
 * voiceHotkeyE2EHook.test.cjs — the window key handler is reachable from tests
 * (SM_E2E=1 global) and runs the same matcher as before-input-event.
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const path = require('node:path');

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
stub(path.join(mainDir, 'lib/voice-hotkey-log.cjs'), { voiceHotkeyLog: () => {} });
stub(path.join(mainDir, 'voiceSettings.cjs'), {});
stub(path.join(mainDir, 'voiceWizard.cjs'), {});
stub(path.join(mainDir, 'lib/sendToRenderer.cjs'), {
  sendIfAlive: (_w, channel, payload) => sent.push({ channel, payload }),
});
stub(path.join(mainDir, 'ipcSchemas.cjs'), { schemas: {}, validated: (_s, fn) => fn });

const prevE2E = process.env.SM_E2E;
function loadFresh() {
  const p = path.join(mainDir, 'voiceHotkey.cjs');
  delete require.cache[p];
  delete globalThis.__smVoiceHotkeyE2E;
  return require(p);
}
function fakeWindow() {
  return { isDestroyed: () => false, webContents: { on: () => {}, removeListener: () => {} } };
}
const input = (type, extra = {}) => ({
  type, key: ' ', code: 'Space', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, ...extra,
});

beforeEach(() => { sent.length = 0; });
afterEach(() => {
  if (prevE2E === undefined) delete process.env.SM_E2E; else process.env.SM_E2E = prevE2E;
  delete globalThis.__smVoiceHotkeyE2E;
});

test('hook is absent without SM_E2E=1', () => {
  delete process.env.SM_E2E;
  loadFresh();
  expect(globalThis.__smVoiceHotkeyE2E).toBeUndefined();
});

test('SM_E2E=1 exposes the window handler; hold keyDown/keyUp emit down/up', () => {
  process.env.SM_E2E = '1';
  const m = loadFresh();
  m.__setWindowForTest(fakeWindow());
  m.__setConfigForTest({ accelerator: 'Ctrl+Shift+Space', mode: 'hold' });
  m.__attachBeforeInputForTest();
  const hook = globalThis.__smVoiceHotkeyE2E;
  expect(hook.fireInput(input('keyDown'))).toBe(true);
  expect(hook.fireInput(input('keyUp'))).toBe(true);
  expect(sent.map((s) => s.payload)).toEqual([
    { phase: 'down', source: 'window' },
    { phase: 'up', source: 'window' },
  ]);
  // Same matcher: wrong modifiers are not consumed.
  expect(hook.fireInput(input('keyDown', { shift: false }))).toBe(false);
});
