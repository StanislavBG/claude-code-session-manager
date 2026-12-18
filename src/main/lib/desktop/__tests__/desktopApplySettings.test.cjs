'use strict';

import { test, expect, beforeEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { schemas } = require('../../../ipcSchemas.cjs');
const ds = require('../desktopSettings.cjs');
const { registerDesktopIpc } = require('../desktopIpc.cjs');

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsapply-')); ds.clearMacPrefsWrittenAt(); });

function fakes(running = false) {
  const calls = [];
  return {
    calls,
    opts: { home, platform: 'darwin', now: () => 777, execFile: async (cmd, args) => { calls.push([cmd, ...args]); return ''; }, macReadiness: async () => ({ running }) },
  };
}

test('LOCAL_MAC_PROVIDERS is only Local', () => {
  expect(ds.LOCAL_MAC_PROVIDERS).toEqual(['Local']);
  expect(ds.MAC_PROVIDERS).toEqual(['OpenRouter', 'OpenAI', 'Anthropic', 'Gemini', 'DeepSeek', 'Local', 'ChatGPT plan', 'Demo']);
});

test('IPC desktop:set-settings writes the exact defaults argv (ollama -> Local + model)', async () => {
  const f = fakes(false);
  const handlers = {};
  registerDesktopIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, { schemas, applyOpts: f.opts });
  const r = await handlers['desktop:set-settings']({}, { provider: 'ollama:qwen3-vl:4b' });
  expect(r).toMatchObject({ ok: true, restartNeeded: false, settings: { provider: 'ollama:qwen3-vl:4b' } });
  expect(f.calls).toEqual([
    ['defaults', 'write', 'ai.freefall.app', 'provider', '-string', 'Local'],
    ['defaults', 'write', 'ai.freefall.app', 'model', '-string', 'qwen3-vl:4b'],
  ]);
  expect(ds.getMacPrefsWrittenAt()).toBe(null);
});

test('lmstudio/vllm skipped; hosted only with consent; bad model rejected', async () => {
  const f = fakes(false);
  expect((await ds.applyDesktopSettings({ provider: 'lmstudio:x' }, f.opts)).macPrefs).toEqual({ written: false, reason: 'provider-unsupported-on-mac' });
  expect((await ds.applyDesktopSettings({ provider: 'vllm:x' }, f.opts)).macPrefs.reason).toBe('provider-unsupported-on-mac');
  expect((await ds.applyDesktopSettings({ provider: 'anthropic:claude-x' }, f.opts)).macPrefs.written).toBe(false);
  expect(f.calls).toEqual([]);
  await ds.applyDesktopSettings({ hostedConsent: true }, f.opts);
  expect(f.calls[0]).toEqual(['defaults', 'write', 'ai.freefall.app', 'provider', '-string', 'Anthropic']);
  expect(f.calls[1]).toEqual(['defaults', 'write', 'ai.freefall.app', 'model', '-string', 'claude-x']);
  const n = f.calls.length;
  expect(await ds.applyDesktopSettings({ provider: 'ollama:-rf' }, f.opts)).toMatchObject({ ok: false, reason: 'invalid-model' });
  expect(await ds.applyDesktopSettings({ provider: 'ollama:a\nb' }, f.opts)).toMatchObject({ ok: false, reason: 'invalid-model' });
  expect(f.calls.length).toBe(n);
  expect(ds.readDesktopSettings(home).provider).toBe('anthropic:claude-x');
});

test('write while running records restartNeeded and the write time', async () => {
  const f = fakes(true);
  const r = await ds.applyDesktopSettings({ provider: 'ollama:m' }, f.opts);
  expect(r).toMatchObject({ ok: true, restartNeeded: true });
  expect(ds.getMacPrefsWrittenAt()).toBe(777);
});

test('non-darwin never runs defaults', async () => {
  const f = fakes(true);
  const r = await ds.applyDesktopSettings({ provider: 'ollama:m' }, { ...f.opts, platform: 'linux' });
  expect(r).toEqual({ ok: true, settings: expect.any(Object), restartNeeded: false });
  expect(f.calls).toEqual([]);
});
