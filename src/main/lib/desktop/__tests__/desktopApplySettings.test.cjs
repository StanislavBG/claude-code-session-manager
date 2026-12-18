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
  expect(ds.getMacPrefsWrittenAt(home)).toBe(null);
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
  expect(ds.getMacPrefsWrittenAt(home)).toBe(777);
});

test('non-darwin never runs defaults', async () => {
  const f = fakes(true);
  const r = await ds.applyDesktopSettings({ provider: 'ollama:m' }, { ...f.opts, platform: 'linux' });
  expect(r).toEqual({ ok: true, settings: expect.any(Object), restartNeeded: false });
  expect(f.calls).toEqual([]);
});

const { createFreefallRuntime } = require('../freefallRuntime.cjs');

function prefsFake(prefs, running = true) {
  const calls = [];
  return {
    calls,
    opts: {
      home, platform: 'darwin', now: () => 1000,
      execFile: async (cmd, args) => { calls.push([cmd, ...args]); return ''; },
      macReadiness: async () => ({ running, provider: prefs.provider, model: prefs.model ?? null, launchedAt: 500, problems: [] }),
    },
  };
}

function guardRuntime(rd) {
  return createFreefallRuntime({
    platform: 'darwin', home,
    settings: () => ds.readDesktopSettings(home),
    macReadiness: async () => rd(),
    controlCall: async (op) => (op === 'tasks' ? { tasks: [] } : { task_id: 't1' }),
    isInstalled: () => ({ installed: true, tag: 'v' }),
  });
}

for (const patch of [{ enabled: true }, { hostedConsent: true }, { defaultMode: 'guide' }]) {
  test(`toggling ${Object.keys(patch)[0]} with unchanged provider/model writes no prefs and needs no restart`, async () => {
    ds.writeDesktopSettings({ provider: 'ollama:m' }, home);
    const f = prefsFake({ provider: 'Local', model: 'm' });
    const r = await ds.applyDesktopSettings(patch, f.opts);
    expect(r).toMatchObject({ ok: true, restartNeeded: false, macPrefs: { written: false, unchanged: true } });
    expect(f.calls).toEqual([]);
    expect(ds.getMacPrefsWrittenAt(home)).toBe(null);
    const rt = guardRuntime(() => ({ running: true, provider: 'Local', model: 'm', launchedAt: 500, problems: [] }));
    const run = await rt.runTask({ text: 'hi', mode: 'dry-run' });
    expect(run.reason).not.toBe('restart-needed');
  });
}

test('prefs write time persists: a fresh runtime refuses restart-needed until Freefall relaunches', async () => {
  const f = prefsFake({ provider: 'Local', model: 'old' });
  expect(await ds.applyDesktopSettings({ provider: 'ollama:new' }, f.opts)).toMatchObject({ ok: true, restartNeeded: true });
  expect(JSON.parse(fs.readFileSync(ds.settingsPath(home), 'utf8')).macPrefsWrittenAt).toBe(1000);
  expect(ds.readDesktopSettings(home)).not.toHaveProperty('macPrefsWrittenAt');
  let launchedAt = 500;
  const rt = guardRuntime(() => ({ running: true, provider: 'Local', model: 'new', launchedAt, problems: [] }));
  expect(await rt.runTask({ text: 'hi', mode: 'dry-run' })).toMatchObject({ ok: false, reason: 'restart-needed' });
  launchedAt = 2000;
  const rt2 = guardRuntime(() => ({ running: true, provider: 'Local', model: 'new', launchedAt, problems: [] }));
  expect((await rt2.runTask({ text: 'hi', mode: 'dry-run' })).reason).not.toBe('restart-needed');
  expect(ds.getMacPrefsWrittenAt(home)).toBe(null);
});

test('hosted provider with no model deletes the stale model key', async () => {
  const f = prefsFake({ provider: 'Local', model: 'qwen' }, false);
  await ds.applyDesktopSettings({ provider: 'openai', hostedConsent: true }, f.opts);
  expect(f.calls).toEqual([
    ['defaults', 'write', 'ai.freefall.app', 'provider', '-string', 'OpenAI'],
    ['defaults', 'delete', 'ai.freefall.app', 'model'],
  ]);
});

test('readiness is cached 2 s per runtime; a settings write invalidates it', async () => {
  let t = 0; let n = 0;
  const execFile = async (cmd, args) => {
    n += 1;
    if (cmd === 'pgrep') return '42';
    if (cmd === 'ps') return 'Mon Jan  1 00:00:00 2024';
    if (args[2] === 'onboarded') return '1';
    if (args[2] === 'provider') return 'Local';
    return 'm';
  };
  const rt = createFreefallRuntime({
    platform: 'darwin', home, now: () => t, execFile,
    settings: () => ds.readDesktopSettings(home),
    controlCall: async (op) => (op === 'tasks' ? { tasks: [] } : { task_id: 't1' }),
    isInstalled: () => ({ installed: true, tag: 'v' }),
  });
  await rt.status();
  await rt.runTask({ text: 'hi', mode: 'dry-run' });
  expect(n).toBe(5);
  t = 1500; await rt.status(); expect(n).toBe(5);
  ds.writeDesktopSettings({ enabled: true }, home);
  await rt.status(); expect(n).toBe(10);
  t = 4000; await rt.status(); expect(n).toBe(15);
});
