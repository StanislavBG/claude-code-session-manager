/**
 * secondInstance.test.cjs — what a second launch does: stop flag, then voice flag, else show the window.
 */

'use strict';

import { test, expect, vi } from 'vitest';
const { handleSecondInstance } = require('../secondInstance.cjs');
const { wantsDesktopStop } = require('../../desktop/desktopStopCommand.cjs');

const BASE = ['/usr/bin/electron', '/app'];

function fakeWindow({ minimized = false, destroyed = false } = {}) {
  const calls = [];
  const record = (name, value) => () => { calls.push(name); return value; };
  return {
    calls,
    isDestroyed: record('isDestroyed', destroyed),
    isMinimized: record('isMinimized', minimized),
    restore: record('restore'),
    show: record('show'),
    focus: record('focus'),
  };
}

function run(flags, win) {
  const stopFromCommand = vi.fn(() => Promise.resolve());
  const toggleFromCommand = vi.fn(() => true);
  const getMainWindow = vi.fn(() => win);
  const result = handleSecondInstance([...BASE, ...flags], {
    desktopStop: { wantsDesktopStop, stopFromCommand },
    voice: { wantsVoiceToggle: (argv) => argv.includes('--voice-toggle'), toggleFromCommand },
    getMainWindow,
  });
  expect(result).toBeUndefined();
  return { stops: stopFromCommand.mock.calls.length, toggles: toggleFromCommand.mock.calls.length, getMainWindow };
}

for (const [name, flags, stops, toggles] of [
  ['stop flag only: stops', ['--desktop-stop'], 1, 0],
  ['both flags: stop wins, no toggle', ['--voice-toggle', '--desktop-stop'], 1, 0],
  ['voice flag only: toggles', ['--voice-toggle'], 0, 1],
]) {
  test(`${name}, window never touched`, () => {
    const win = fakeWindow({ minimized: true });
    const r = run(flags, win);
    expect(r).toMatchObject({ stops, toggles });
    expect(r.getMainWindow).not.toHaveBeenCalled();
    expect(win.calls).toEqual([]);
  });
}

for (const [name, state, expected] of [
  ['visible: shown and focused, not restored', {}, ['isDestroyed', 'isMinimized', 'show', 'focus']],
  ['minimized: restored, then shown and focused', { minimized: true }, ['isDestroyed', 'isMinimized', 'restore', 'show', 'focus']],
  ['destroyed: left alone', { destroyed: true }, ['isDestroyed']],
]) {
  test(`no flag, window ${name}`, () => {
    const win = fakeWindow(state);
    expect(run([], win)).toMatchObject({ stops: 0, toggles: 0 });
    expect(win.calls).toEqual(expected);
  });
}

test('no flag, no window: a quiet no-op', () => {
  for (const missing of [null, undefined]) {
    expect(run([], missing)).toMatchObject({ stops: 0, toggles: 0 });
  }
});
