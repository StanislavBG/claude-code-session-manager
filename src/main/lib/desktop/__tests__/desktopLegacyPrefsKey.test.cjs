'use strict';
import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ds = require('../desktopSettings.cjs');

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function homeWith(json) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsk-'));
  dirs.push(home);
  fs.mkdirSync(path.dirname(ds.settingsPath(home)), { recursive: true });
  fs.writeFileSync(ds.settingsPath(home), JSON.stringify(json));
  return home;
}

const STORED = { enabled: true, provider: 'ollama:m', defaultMode: 'guide', hostedConsent: true };

test.each([[5], [null], ['garbage'], [{ a: 1 }]])('legacy macPrefsWrittenAt %j: settings read unchanged, next write drops the key', (legacy) => {
  const home = homeWith({ ...STORED, macPrefsWrittenAt: legacy });
  expect(ds.readDesktopSettings(home)).toEqual(STORED);
  expect(ds.writeDesktopSettings({ defaultMode: 'dry-run' }, home).ok).toBe(true);
  expect(JSON.parse(fs.readFileSync(ds.settingsPath(home), 'utf8'))).toEqual({ ...STORED, defaultMode: 'dry-run' });
});

test('any other unknown key still reads as defaults (strict)', () => {
  expect(ds.readDesktopSettings(homeWith({ enabled: true, bogus: 1 }))).toEqual({ ...ds.DEFAULTS });
});
