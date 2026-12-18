'use strict';
import { test, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ds = require('../desktopSettings.cjs');

test('malformed macPrefsWrittenAt is dropped, rest of desktop.json kept', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsk-'));
  const dir = path.join(home, '.claude', 'session-manager');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'desktop.json'), JSON.stringify({ enabled: true, macPrefsWrittenAt: 'garbage' }));
  expect(ds.readDesktopSettings(home).enabled).toBe(true);
  expect(ds.getMacPrefsWrittenAt(home)).toBeNull();
});

test('other malformed keys still read as defaults (strict)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsk-'));
  const dir = path.join(home, '.claude', 'session-manager');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'desktop.json'), JSON.stringify({ enabled: true, bogus: 1 }));
  expect(ds.readDesktopSettings(home).enabled).toBe(false);
});
