/**
 * globalShortcutsPortal.test.cjs — voiceHotkey registerGlobalIfWanted logs exactly one
 * warn for the XWayland skip and for a portal register that returns false.
 */

'use strict';

import { test, expect, beforeEach } from 'vitest';
const path = require('node:path');

let ozoneSwitch = '';
let registerResult = true;
let registerCalls = 0;
const logs = [];

function stub(modPath, exports) {
  require.cache[modPath] = { id: modPath, filename: modPath, loaded: true, exports };
}

const electronPath = require.resolve('electron');
stub(electronPath, {
  app: { commandLine: { getSwitchValue: (k) => (k === 'ozone-platform' ? ozoneSwitch : '') } },
  globalShortcut: {
    register: () => { registerCalls++; return registerResult; },
    unregister: () => {},
  },
  ipcMain: { handle: () => {}, on: () => {} },
});
const mainDir = path.join(__dirname, '..');
stub(path.join(mainDir, 'lib/voice-hotkey-log.cjs'), {
  voiceHotkeyLog: (level, event, meta) => logs.push({ level, event, meta }),
});
stub(path.join(mainDir, 'voiceSettings.cjs'), {});
stub(path.join(mainDir, 'voiceWizard.cjs'), {});
stub(path.join(mainDir, 'lib/sendToRenderer.cjs'), { sendIfAlive: () => {} });
stub(path.join(mainDir, 'ipcSchemas.cjs'), { schemas: {}, validated: (_s, fn) => fn });

const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
function loadFresh() {
  const p = path.join(mainDir, 'voiceHotkey.cjs');
  delete require.cache[p];
  const m = require(p);
  m.__setConfigForTest({ accelerator: 'CommandOrControl+Shift+Space', global: true, mode: 'toggle' });
  return m;
}

beforeEach(() => {
  logs.length = 0;
  registerCalls = 0;
  registerResult = true;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  process.env.XDG_SESSION_TYPE = 'wayland';
  process.env.DISPLAY = ':0';
});

const warns = (ev) => logs.filter((l) => l.level === 'warn' && l.event === ev);

test('XWayland skip warns once with hint and never registers', () => {
  ozoneSwitch = 'x11';
  const m = loadFresh();
  m.registerGlobalIfWanted();
  m.registerGlobalIfWanted();
  expect(registerCalls).toBe(0);
  expect(warns('global-disabled-wayland')).toHaveLength(1);
  expect(warns('global-disabled-wayland')[0].meta.hint).toBe('set SM_OZONE_PLATFORM=wayland or bind an OS shortcut to the voice toggle command');
});

test('native Wayland registers via portal; false result warns once', () => {
  ozoneSwitch = 'wayland';
  registerResult = false;
  const m = loadFresh();
  m.registerGlobalIfWanted();
  m.registerGlobalIfWanted();
  expect(registerCalls).toBe(2);
  expect(warns('global-portal-unavailable')).toHaveLength(1);
  expect(warns('global-disabled-wayland')).toHaveLength(0);
});

test('native Wayland register success logs no warn', () => {
  ozoneSwitch = 'wayland';
  const m = loadFresh();
  m.registerGlobalIfWanted();
  expect(registerCalls).toBe(1);
  expect(logs.filter((l) => l.level === 'warn')).toHaveLength(0);
});

test('empty ozone + DISPLAY unset = native Wayland: registers, portal flag on', () => {
  ozoneSwitch = '';
  delete process.env.DISPLAY;
  const m = loadFresh();
  m.registerGlobalIfWanted();
  expect(registerCalls).toBe(1);
  expect(warns('global-disabled-wayland')).toHaveLength(0);
  const { isNativeWayland } = require('../lib/process/ozonePlatform.cjs');
  expect(isNativeWayland({ platform: 'linux', sessionType: 'wayland', ozone: ozoneSwitch, display: undefined })).toBe(true);
});

test('restore platform', () => {
  Object.defineProperty(process, 'platform', origPlatform);
  expect(process.platform).toBeTruthy();
});
