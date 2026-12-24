/**
 * configUiPrefsSubfolder.test.cjs — a project opened at a subfolder of a git
 * repo (or at a linked worktree) reads and writes ui-prefs at the repo's one
 * ops root, through the real config:read-json / config:write-json handlers.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/configUiPrefsSubfolder.test.cjs
 */
'use strict';

import { test, expect, vi, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const OPS = 'session-manager-operations';
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ui-prefs-sub-')));
const home = path.join(base, 'home');
const repo = path.join(home, 'repo');
const app = path.join(repo, 'packages', 'app');
const linked = path.join(home, 'linked');
const prefs = (d) => path.join(d, OPS, 'ui-prefs', 'prefs.json');
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'pipe' });

const handlers = new Map();
const read = (p) => handlers.get('config:read-json')({}, { path: p });
const write = async (p, data, writer) => handlers.get('config:write-json')({}, { path: p, data, writer });
let config;
let store;

beforeAll(() => {
  fs.mkdirSync(app, { recursive: true });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '-q', '-b', 'linked', linked);
  vi.spyOn(os, 'homedir').mockReturnValue(home);

  const electronPath = require.resolve('electron');
  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: { ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on() {} } },
  };
  for (const k of Object.keys(require.cache)) {
    if (/src[\\/]main[\\/](config|sessionsStore)\.cjs$/.test(k)) delete require.cache[k];
  }
  config = require('../config.cjs');
  store = require('../sessionsStore.cjs');
  config.registerConfigHandlers();
  store.registerTabRoots([{ cwd: app }, { cwd: linked }]);
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

test('a subfolder project saves ui-prefs at the git root and reads it back', async () => {
  await write(prefs(app), { chatDetail: 'full' }, 'ui-prefs');
  expect(JSON.parse(fs.readFileSync(prefs(repo), 'utf8'))).toEqual({ chatDetail: 'full' });
  expect(await read(prefs(app))).toEqual(await read(prefs(repo)));
  expect((await read(prefs(app))).data).toEqual({ chatDetail: 'full' });
  expect(fs.existsSync(path.join(app, OPS))).toBe(false);
});

test('a linked worktree saves ui-prefs at the main tree', async () => {
  await write(prefs(linked), { from: 'linked' }, 'ui-prefs');
  expect(JSON.parse(fs.readFileSync(prefs(repo), 'utf8'))).toEqual({ from: 'linked' });
  expect(fs.existsSync(path.join(linked, OPS))).toBe(false);
});

test('a wrong writer id is still refused', async () => {
  const before = fs.readFileSync(prefs(repo), 'utf8');
  await expect(write(prefs(app), { a: 1 }, 'epics')).rejects.toThrow(/ui-prefs/);
  await expect(write(prefs(app), { a: 1 })).rejects.toThrow(/ui-prefs/);
  expect(fs.readFileSync(prefs(repo), 'utf8')).toBe(before);
});

test('another namespace is not remapped', async () => {
  const p = path.join(app, OPS, 'prompt-sessions', 'x.json');
  expect(config.resolveUiPrefsPath(p)).toBe(p);
  await expect(write(p, { a: 1 }, 'epics')).rejects.toThrow(/outside allowed write boundaries/);
  expect(fs.existsSync(path.join(app, OPS))).toBe(false);
  expect(fs.existsSync(path.join(repo, OPS, 'prompt-sessions', 'x.json'))).toBe(false);
});

test('the helper maps only the innermost ui-prefs segment', () => {
  const f = config.resolveUiPrefsPath;
  expect(f(prefs(app))).toBe(prefs(repo));
  expect(f(prefs(repo))).toBe(prefs(repo));
  expect(f(`~/repo/packages/app/${OPS}/ui-prefs/prefs.json`)).toBe(prefs(repo));
  // `..` out of the namespace is resolved before matching.
  const escape = `${app}/${OPS}/ui-prefs/../logs/x.json`;
  for (const same of [escape, path.join(app, 'ui-prefs', 'prefs.json'), path.join(app, OPS), prefs(os.tmpdir()), '~/x.json', 'x.json']) {
    expect(f(same)).toBe(same);
  }
});

test('the main-process writer does not remap', async () => {
  await expect(config.writeJson(prefs(app), { a: 1 }, { writer: 'ui-prefs' })).rejects.toThrow(/outside allowed write boundaries/);
});
