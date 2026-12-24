'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeDesktopControl } = require('../desktopCleanup.cjs');
const ds = require('../desktopSettings.cjs');
const { schemas } = require('../../../ipcSchemas.cjs');
const { registerDesktopIpc } = require('../desktopIpc.cjs');

const mkHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dclean-'));

function fakes(throwFor) {
  const log = [];
  return {
    log,
    opts: {
      stopAll: async () => { log.push(['stopAll']); },
      rm: async (p, o) => { log.push(['rm', p, o]); if (p === throwFor) throw new Error('EBUSY'); },
      execFile: async (cmd, args) => { log.push([cmd, ...args]); if (cmd === 'security') throw new Error('not found'); return ''; },
      sleep: async (ms) => { log.push(['sleep', ms]); },
      isRunning: async () => false,
    },
  };
}

const common = (h) => [path.join(h, '.claude/session-manager/freefall'), path.join(h, '.claude/session-manager/desktop'), path.join(h, '.freefall'), path.join(h, '.config/freefall')];

test('linux: stopAll then rm of the common common targets, force:true, no execFile', async () => {
  const home = mkHome();
  const f = fakes();
  const r = await removeDesktopControl({ platform: 'linux', home, ...f.opts });
  expect(r).toEqual({ ok: true, removed: [], failed: [] });
  expect(f.log).toEqual([['stopAll'], ...common(home).map((p) => ['rm', p, { recursive: true, force: true }])]);
});

test('win32: same common targets', async () => {
  const home = mkHome();
  const f = fakes();
  await removeDesktopControl({ platform: 'win32', home, ...f.opts });
  expect(f.log.filter((l) => l[0] === 'rm').map((l) => l[1])).toEqual(common(home));
  expect(f.log.some((l) => !['rm', 'stopAll'].includes(l[0]))).toBe(false);
});

test('darwin: exact argv order', async () => {
  const home = mkHome();
  const f = fakes();
  const r = await removeDesktopControl({ platform: 'darwin', home, ...f.opts });
  expect(r.ok).toBe(true);
  const o = { recursive: true, force: true };
  expect(f.log).toEqual([
    ['stopAll'],
    ['osascript', '-e', 'quit app "Freefall"'],
    ...[...common(home), path.join(home, 'Library/Application Support/Freefall'), path.join(home, 'Library/Logs/Freefall'), path.join(home, 'Library/Caches/ai.freefall.app')].map((p) => ['rm', p, o]),
    ['defaults', 'delete', 'ai.freefall.app'],
    ['tccutil', 'reset', 'All', 'ai.freefall.app'],
    ['security', 'delete-generic-password', '-s', 'ai.freefall.app'],
  ]);
});

test('darwin: waits up to 3 s for the process to exit', async () => {
  const home = mkHome();
  const f = fakes();
  const r = await removeDesktopControl({ platform: 'darwin', home, ...f.opts, isRunning: async () => true });
  const sleeps = f.log.filter((l) => l[0] === 'sleep').reduce((a, l) => a + l[1], 0);
  expect(sleeps).toBe(3000);
  expect(r.ok).toBe(true);
});

test('present targets are reported removed; real rm deletes them', async () => {
  const home = mkHome();
  fs.mkdirSync(path.join(home, '.freefall/x'), { recursive: true });
  const r = await removeDesktopControl({ platform: 'linux', home, stopAll: async () => {} });
  expect(r).toEqual({ ok: true, removed: [path.join(home, '.freefall')], failed: [] });
  expect(fs.existsSync(path.join(home, '.freefall'))).toBe(false);
});

test('rm failure lands in failed[], others still attempted, desktop.json set enabled:false', async () => {
  const home = mkHome();
  ds.writeDesktopSettings({ enabled: true, provider: 'ollama:m' }, home);
  const bad = path.join(home, '.freefall');
  const f = fakes(bad);
  const r = await removeDesktopControl({ platform: 'linux', home, ...f.opts });
  expect(r.ok).toBe(false);
  expect(r.failed).toEqual([{ path: bad, error: 'EBUSY' }]);
  expect(f.log.filter((l) => l[0] === 'rm').length).toBe(4);
  expect(ds.readDesktopSettings(home)).toMatchObject({ enabled: false, provider: 'ollama:m' });
});

test.each(['linux', 'win32', 'darwin'])('%s: ok, desktop.json ends enabled:false without the legacy macPrefsWrittenAt key', async (platform) => {
  const home = mkHome();
  ds.writeDesktopSettings({ enabled: true, provider: 'ollama:m' }, home);
  const file = ds.settingsPath(home);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), macPrefsWrittenAt: 5 }));
  expect((await removeDesktopControl({ platform, home, ...fakes().opts })).ok).toBe(true);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...ds.DEFAULTS, enabled: false, provider: 'ollama:m' });
});

test('works while disabled; stopAll throwing does not throw', async () => {
  const home = mkHome();
  const r = await removeDesktopControl({ platform: 'linux', home, stopAll: async () => { throw new Error('x'); }, rm: async () => {} });
  expect(r).toEqual({ ok: true, removed: [], failed: [] });
});

test('refuses an empty or relative home', async () => {
  for (const home of ['', 'rel/path']) {
    const f = fakes();
    const r = await removeDesktopControl({ platform: 'linux', home, ...f.opts });
    expect(r).toMatchObject({ ok: false, reason: 'invalid-input' });
    expect(f.log).toEqual([]);
  }
});

test('IPC desktop:set-settings: enabled:false calls stopAll once; others do not; still ok on reject', async () => {
  const home = mkHome();
  let n = 0;
  const handlers = {};
  registerDesktopIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, { schemas, applyOpts: { home, platform: 'linux', stopAll: async () => { n += 1; throw new Error('boom'); } } });
  expect(await handlers['desktop:set-settings']({}, { enabled: false })).toMatchObject({ ok: true });
  expect(n).toBe(1);
  await handlers['desktop:set-settings']({}, { enabled: true });
  await handlers['desktop:set-settings']({}, { defaultMode: 'guide' });
  expect(n).toBe(1);
});

test('IPC desktop:remove calls the cleanup', async () => {
  const handlers = {};
  registerDesktopIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, { schemas, remove: async () => ({ ok: true, removed: ['/x'], failed: [] }) });
  expect(await handlers['desktop:remove']({})).toMatchObject({ ok: true, removed: ['/x'] });
});
