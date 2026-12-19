/** voice:set-hotkey + voice:ensure-mic on darwin (electron stubbed). */
'use strict';
import { test, expect, beforeEach, afterAll, vi } from 'vitest';
const path = require('node:path');

function stub(modPath, exports) {
  require.cache[modPath] = { id: modPath, filename: modPath, loaded: true, exports };
}
const mainDir = path.join(__dirname, '..');
const realSettings = require('../voiceSettings.cjs');

const handlers = {};
const register = vi.fn(() => true);
stub(require.resolve('electron'), {
  app: { commandLine: { getSwitchValue: () => '' } },
  BrowserWindow: { fromWebContents: () => null },
  globalShortcut: { register, unregister: () => {} },
  ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: () => {} },
  systemPreferences: {},
});
let saved = null;
stub(path.join(mainDir, 'voiceSettings.cjs'), {
  validateConfig: realSettings.validateConfig,
  save: async (c) => { saved = c; },
  load: async () => ({ ...saved, schemaVersion: 1 }),
});
stub(path.join(mainDir, 'voiceWizard.cjs'), {});
stub(path.join(mainDir, 'lib/voice-hotkey-log.cjs'), { voiceHotkeyLog: () => {} });
stub(path.join(mainDir, 'lib/sendToRenderer.cjs'), { sendIfAlive: () => {} });

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
Object.defineProperty(process, 'platform', { value: 'darwin' });
afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

const hk = require('../voiceHotkey.cjs');
hk.registerHotkeyHandlers();
const setHotkey = (cfg) => handlers['voice:set-hotkey']({}, cfg);

beforeEach(() => { register.mockClear(); saved = null; });

test('darwin global toggle registers the saved accelerator', async () => {
  await setHotkey({ accelerator: 'Cmd+Option+V', mode: 'toggle', global: true });
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0][0]).toBe('Cmd+Option+V');
});

test('darwin Ctrl+Space is refused and nothing registers', async () => {
  await expect(setHotkey({ accelerator: 'Control+Option+Space', mode: 'toggle', global: true }))
    .rejects.toThrow(realSettings.MAC_CTRL_SPACE_REASON);
  expect(register).not.toHaveBeenCalled();
  expect(saved).toBe(null);
});

test('darwin global hold is refused with the toggle hint', async () => {
  await expect(setHotkey({ accelerator: 'Cmd+Option+V', mode: 'hold', global: true }))
    .rejects.toThrow('Global key works in toggle mode - switch the mode to toggle');
  expect(register).not.toHaveBeenCalled();
});

test('ensureMic: non-darwin is granted without asking', async () => {
  const ask = vi.fn();
  expect(await hk.ensureMic({ platform: 'linux', prefs: { askForMediaAccess: ask } })).toEqual({ status: 'granted' });
  expect(ask).not.toHaveBeenCalled();
});

test('ensureMic: darwin granted skips the ask', async () => {
  const ask = vi.fn();
  const r = await hk.ensureMic({ platform: 'darwin', prefs: { getMediaAccessStatus: () => 'granted', askForMediaAccess: ask } });
  expect(r.status).toBe('granted');
  expect(ask).not.toHaveBeenCalled();
});

test.each([
  ['not-determined', async () => true, 'granted'],
  ['denied', async () => false, 'denied'],
  ['not-determined', async () => { throw new Error('x'); }, 'denied'],
  ['restricted', async () => true, 'denied'],
])('ensureMic: darwin %s -> %s', async (status, ask, want) => {
  const r = await hk.ensureMic({ platform: 'darwin', prefs: { getMediaAccessStatus: () => status, askForMediaAccess: ask } });
  expect(r.status).toBe(want);
});

test('voice:ensure-mic handler is registered', async () => {
  expect(typeof handlers['voice:ensure-mic']).toBe('function');
});
