'use strict';

import { test, expect, vi, beforeAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// HOME = a temp sandbox; the tab cwd lives outside it (CI: repo checkout).
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-roots-'));
const home = path.join(base, 'home');
const tabCwd = path.join(base, 'repo');
const evil = path.join(base, 'evil');
let config;
let store;

beforeAll(() => {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(tabCwd, '.git'), { recursive: true });
  fs.mkdirSync(evil, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  for (const k of Object.keys(require.cache)) {
    if (/src[\\/]main[\\/](config|sessionsStore)\.cjs$/.test(k)) delete require.cache[k];
  }
  config = require('../config.cjs');
  store = require('../sessionsStore.cjs');
});

const prefs = (d) => path.join(d, 'session-manager-operations', 'ui-prefs', 'prefs.json');

test('ui-prefs write for an unregistered tab cwd is refused (CI repro)', () => {
  expect(config.getAllowedRoots().map((r) => path.resolve(r))).toEqual([path.resolve(home)]);
  expect(() => config.validatePath(prefs(tabCwd))).toThrow(/outside allowed boundaries/);
});

test('saving the tab list registers its cwd; ui-prefs write then passes', async () => {
  await store.save({ tabs: [{ id: 't1', sessionId: 't1', cwd: tabCwd }], activeTabId: 't1' });
  const real = config.validatePath(prefs(tabCwd));
  expect(() => config.validateWrite(real)).not.toThrow();
});

test('loading tabs.json registers persisted tab cwds', async () => {
  const other = path.join(base, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(store.storePath(), JSON.stringify({ tabs: [{ id: 'x', cwd: other }], activeTabId: 'x' }));
  await store.load();
  expect(() => config.validatePath(prefs(other))).not.toThrow();
});

test('a write path alone never registers its own root', () => {
  expect(() => config.validatePath(prefs(evil))).toThrow(/outside allowed boundaries/);
  store.registerTabRoots([{ cwd: 'relative/evil' }, { cwd: 42 }, null]);
  expect(() => config.validatePath(prefs(evil))).toThrow(/outside allowed boundaries/);
});
