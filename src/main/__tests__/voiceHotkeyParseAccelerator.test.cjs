/**
 * voiceHotkeyParseAccelerator.test.cjs — pins the parseAccelerator shape that
 * tests/e2e-release/voice-cold-start.spec.ts builds its key Inputs from.
 */

'use strict';

import { test, expect } from 'vitest';
const { parseAccelerator } = require('../voiceHotkey.cjs');

test('CommandOrControl+Shift+Space → control+shift+space (meta on darwin)', () => {
  const mac = process.platform === 'darwin';
  expect(parseAccelerator('CommandOrControl+Shift+Space')).toEqual({
    mods: { ctrl: !mac, meta: mac, alt: false, shift: true },
    key: 'Space',
  });
});

test('rejects a bare key', () => {
  expect(parseAccelerator('F1')).toBeNull();
});
