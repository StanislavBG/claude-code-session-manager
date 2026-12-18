/**
 * inputsForAccelerator must produce Inputs the app's own keyMatches/modsMatch accept,
 * so tests/e2e-release/voice-cold-start.spec.ts can't drift from the app.
 */

'use strict';

import { test, expect } from 'vitest';
const { parseAccelerator, keyMatches, modsMatch, inputsForAccelerator } = require('../voiceHotkey.cjs');

for (const accel of ['CommandOrControl+Shift+Space', 'Alt+F1', 'Ctrl+Shift+K', 'Super+Shift+V']) {
  test(`${accel}: down/up inputs match the parsed chord`, () => {
    const parsed = parseAccelerator(accel);
    const { down, up } = inputsForAccelerator(accel);
    expect(down.type).toBe('keyDown');
    expect(up.type).toBe('keyUp');
    expect(keyMatches(down, parsed.key)).toBe(true);
    expect(modsMatch(down, parsed.mods)).toBe(true);
    expect(keyMatches(up, parsed.key)).toBe(true);
  });
}

test('throws on an accelerator parseAccelerator rejects', () => {
  expect(() => inputsForAccelerator('F1')).toThrow(/rejected/);
});
