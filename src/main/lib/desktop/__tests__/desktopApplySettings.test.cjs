'use strict';

import { test, expect, beforeEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { schemas } = require('../../../ipcSchemas.cjs');
const ds = require('../desktopSettings.cjs');
const { registerDesktopIpc } = require('../desktopIpc.cjs');

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsapply-')); });

function fakes(running = false) {
  const calls = [];
  return {
    calls,
    opts: { home, platform: 'darwin', now: () => 777, execFile: async (cmd, args) => { calls.push([cmd, ...args]); return ''; }, macReadiness: vi.fn(async () => ({ running })) },
  };
}

test('LOCAL_MAC_PROVIDERS is only Local', () => {
  expect(ds.LOCAL_MAC_PROVIDERS).toEqual(['Local']);
  expect(ds.MAC_PROVIDERS).toEqual(['OpenRouter', 'OpenAI', 'Anthropic', 'Gemini', 'DeepSeek', 'Local', 'ChatGPT plan', 'Demo']);
});

test('darwin: IPC desktop:set-settings only writes desktop.json — no defaults, no readiness, no restart', async () => {
  const f = fakes(true);
  const handlers = {};
  registerDesktopIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, { schemas, applyOpts: f.opts });
  const r = await handlers['desktop:set-settings']({}, { provider: 'ollama:qwen3-vl:4b' });
  expect(r).toEqual({ ok: true, restartNeeded: false, settings: expect.objectContaining({ provider: 'ollama:qwen3-vl:4b' }) });
  for (const p of [{ provider: 'anthropic:claude-x' }, { hostedConsent: true }, { enabled: true }, { provider: 'lmstudio:x' }]) {
    expect(await ds.applyDesktopSettings(p, f.opts)).toMatchObject({ ok: true, restartNeeded: false });
  }
  expect(f.calls).toEqual([]);
  expect(f.opts.macReadiness).not.toHaveBeenCalled();
  expect(ds.getMacPrefsWrittenAt(home)).toBe(null);
  expect(ds.readDesktopSettings(home)).toMatchObject({ provider: 'lmstudio:x', hostedConsent: true, enabled: true });
});

test('non-darwin never runs defaults', async () => {
  const f = fakes(true);
  const r = await ds.applyDesktopSettings({ provider: 'ollama:m' }, { ...f.opts, platform: 'linux' });
  expect(r).toEqual({ ok: true, settings: expect.any(Object), restartNeeded: false });
  expect(f.calls).toEqual([]);
});
