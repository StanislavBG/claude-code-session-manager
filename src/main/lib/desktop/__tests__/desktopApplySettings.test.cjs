'use strict';

import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { schemas } = require('../../../ipcSchemas.cjs');
const ds = require('../desktopSettings.cjs');
const { registerDesktopIpc } = require('../desktopIpc.cjs');

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsapply-')); });

function fakes() {
  const calls = [];
  return { calls, opts: { home, platform: 'darwin', execFile: async (cmd, args) => { calls.push([cmd, ...args]); return ''; } } };
}

test('darwin: IPC desktop:set-settings only writes desktop.json — no defaults, no restart', async () => {
  const f = fakes();
  const handlers = {};
  registerDesktopIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, { schemas, applyOpts: f.opts });
  const r = await handlers['desktop:set-settings']({}, { provider: 'ollama:qwen3-vl:4b' });
  expect(r).toEqual({ ok: true, restartNeeded: false, settings: expect.objectContaining({ provider: 'ollama:qwen3-vl:4b' }) });
  for (const p of [{ provider: 'anthropic:claude-x' }, { hostedConsent: true }, { enabled: true }, { provider: 'lmstudio:x' }]) {
    expect(await ds.applyDesktopSettings(p, f.opts)).toMatchObject({ ok: true, restartNeeded: false });
  }
  expect(f.calls).toEqual([]);
  expect(ds.readDesktopSettings(home)).toMatchObject({ provider: 'lmstudio:x', hostedConsent: true, enabled: true });
});

test('non-darwin never runs defaults', async () => {
  const f = fakes();
  const r = await ds.applyDesktopSettings({ provider: 'ollama:m' }, { ...f.opts, platform: 'linux' });
  expect(r).toEqual({ ok: true, settings: expect.any(Object), restartNeeded: false });
  expect(f.calls).toEqual([]);
});

test('darwin: enabled:false stops every kernel process once and still answers ok when that throws', async () => {
  let n = 0;
  const opts = { home, platform: 'darwin', stopAll: async () => { n += 1; throw new Error('x'); } };
  await ds.applyDesktopSettings({ enabled: true }, opts);
  expect(n).toBe(0);
  expect(await ds.applyDesktopSettings({ enabled: false }, opts)).toMatchObject({ ok: true, restartNeeded: false, settings: { enabled: false } });
  expect(n).toBe(1);
  expect(ds.readDesktopSettings(home).enabled).toBe(false);
});
