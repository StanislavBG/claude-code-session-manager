'use strict';
import { test, expect, beforeEach } from 'vitest';
const { syncStopHotkey, unavailableMessage, _reset } = require('../ambientHotkey.cjs');

function fakes({ plan = 'register', taken = [], throwOn = [] } = {}) {
  const reg = new Map();
  const globalShortcut = {
    register(a, cb) { if (throwOn.includes(a)) throw new Error('bad'); if (taken.includes(a)) return false; reg.set(a, cb); return true; },
    unregister(a) { reg.delete(a); },
  };
  return { reg, deps: { globalShortcut, plan: () => plan } };
}
beforeEach(() => _reset());

test('registers and fires onStop', () => {
  const { reg, deps } = fakes(); let n = 0;
  expect(syncStopHotkey({ enabled: true, accelerator: 'CmdOrCtrl+Alt+Escape', onStop: () => n++, deps })).toEqual({ registered: true });
  reg.get('CmdOrCtrl+Alt+Escape')(); expect(n).toBe(1);
});

test('unregisters when disabled', () => {
  const { reg, deps } = fakes();
  syncStopHotkey({ enabled: true, accelerator: 'A+B', deps });
  expect(syncStopHotkey({ enabled: false, deps }).registered).toBe(false);
  expect(reg.size).toBe(0);
});

test('refusing plan', () => {
  const { reg, deps } = fakes({ plan: 'skip-xwayland' });
  expect(syncStopHotkey({ enabled: true, accelerator: 'A+B', deps })).toEqual({ registered: false, reason: 'skip-xwayland' });
  expect(reg.size).toBe(0);
});

test('taken accelerator', () => {
  const { deps } = fakes({ taken: ['A+B'] });
  expect(syncStopHotkey({ enabled: true, accelerator: 'A+B', deps })).toEqual({ registered: false, reason: 'taken' });
});

test('throwing register', () => {
  const { deps } = fakes({ throwOn: ['junk'] });
  expect(syncStopHotkey({ enabled: true, accelerator: 'junk', deps })).toEqual({ registered: false, reason: 'invalid-accelerator' });
});

test('changed accelerator unregisters the old one first', () => {
  const { reg, deps } = fakes();
  syncStopHotkey({ enabled: true, accelerator: 'A+B', deps });
  expect(syncStopHotkey({ enabled: true, accelerator: 'C+D', deps }).registered).toBe(true);
  expect([...reg.keys()]).toEqual(['C+D']);
});

test('message text', () => {
  expect(unavailableMessage('taken')).toBe('Stop hotkey unavailable: taken. Say stop or press Stop.');
});
