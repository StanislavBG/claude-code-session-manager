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
  fs.mkdirSync(path.join(other, '.git'), { recursive: true });
  fs.writeFileSync(store.storePath(), JSON.stringify({ tabs: [{ id: 'x', cwd: other }], activeTabId: 'x' }));
  await store.load();
  expect(() => config.validatePath(prefs(other))).not.toThrow();
});

test('a write path alone never registers its own root', () => {
  expect(() => config.validatePath(prefs(evil))).toThrow(/outside allowed boundaries/);
  store.registerTabRoots([{ cwd: 'relative/evil' }, { cwd: 42 }, null]);
  expect(() => config.validatePath(prefs(evil))).toThrow(/outside allowed boundaries/);
});

const isRoot = (d) => config.getAllowedRoots().map((r) => path.resolve(r)).includes(fs.realpathSync(d));

test("'/', HOME and a HOME ancestor are refused", () => {
  store.registerTabRoots([{ cwd: '/' }, { cwd: home }, { cwd: base }]);
  expect(isRoot('/')).toBe(false);
  expect(isRoot(base)).toBe(false);
  expect(() => config.validatePath(path.join(base, 'x.json'))).toThrow(/outside allowed boundaries/);
});

test('a plain dir outside HOME with no marker is refused', () => {
  const plain = path.join(base, 'plain');
  fs.mkdirSync(plain);
  store.registerTabRoots([{ cwd: plain }]);
  expect(isRoot(plain)).toBe(false);
  expect(() => config.validatePath(prefs(plain))).toThrow(/outside allowed boundaries/);
});

test('a marker-less folder inside HOME registers', () => {
  const inner = path.join(home, 'proj');
  fs.mkdirSync(inner);
  store.registerTabRoots([{ cwd: inner }]);
  expect(isRoot(inner)).toBe(true);
});

test('an ops-root dir outside HOME registers; config:write-json to ui-prefs succeeds', async () => {
  const ops = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ops-'));
  fs.mkdirSync(path.join(ops, 'session-manager-operations'));
  store.registerTabRoots([{ cwd: ops }]);
  expect(isRoot(ops)).toBe(true);
  await config.writeJson(prefs(ops), { a: 1 }, { writer: 'ui-prefs' });
  expect(JSON.parse(fs.readFileSync(prefs(ops), 'utf8'))).toEqual({ a: 1 });
});

test('a write under /tmp/evil for a non-tab dir is refused', async () => {
  await expect(config.writeJson('/tmp/evil/session-manager-operations/ui-prefs/prefs.json', { a: 1 }, { writer: 'ui-prefs' })).rejects.toThrow();
});

test('the same refused cwd warns exactly once', async () => {
  const refused = path.join(base, 'refused-once');
  fs.mkdirSync(refused);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await store.save({ tabs: [{ id: 'r', cwd: refused }], activeTabId: 'r' });
  await store.save({ tabs: [{ id: 'r', cwd: refused }], activeTabId: 'r' });
  const hits = warn.mock.calls.filter((c) => String(c[0]).includes(refused));
  expect(hits).toHaveLength(1);
  warn.mockRestore();
});

test("a repo subfolder outside HOME also registers the repo's git root", () => {
  const repo = path.join(base, 'mono');
  const sub = path.join(repo, 'packages', 'app');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  store.registerTabRoots([{ cwd: sub }]);
  expect(isRoot(repo)).toBe(true);
});

test('a HOME that is itself a git repo is never registered through a subfolder', () => {
  const sub = path.join(home, 'in-home-repo');
  fs.mkdirSync(path.join(home, '.git'));
  fs.mkdirSync(sub);
  const add = vi.spyOn(config, 'addAllowedRoot');
  store.registerTabRoots([{ cwd: sub }]);
  expect(add.mock.calls.map((c) => c[0])).toEqual([fs.realpathSync(sub)]);
  add.mockRestore();
  fs.rmdirSync(path.join(home, '.git'));
});
