'use strict';

import { test, expect, vi, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prb-')));
const home = path.join(base, 'home');
const dotdot = path.join(home, '..foo');
const outsideBare = path.join(base, 'bare');
const outsideMarked = path.join(base, 'marked');
fs.mkdirSync(dotdot, { recursive: true });
fs.mkdirSync(outsideBare, { recursive: true });
fs.mkdirSync(path.join(outsideMarked, '.git'), { recursive: true });

const bound = require('../lib/projectRootBound.cjs');
let warn;
beforeEach(() => { bound.__resetWarnedForTests(); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const deps = { home };

test("'/' is refused", () => { expect(bound.isProjectRoot('/', deps).ok).toBe(false); });
test('HOME itself is refused', () => { expect(bound.isProjectRoot(home, deps)).toMatchObject({ ok: false, reason: 'home' }); });
test('a HOME ancestor is refused', () => { expect(bound.isProjectRoot(base, deps)).toMatchObject({ ok: false, reason: 'home ancestor' }); });
test("a '..foo' child of HOME is accepted", () => { expect(bound.isProjectRoot(dotdot, deps)).toEqual({ ok: true, realPath: dotdot }); });
test('marker-less dir outside HOME is refused', () => { expect(bound.isProjectRoot(outsideBare, deps).ok).toBe(false); });
test('marked dir outside HOME is accepted', () => { expect(bound.isProjectRoot(outsideMarked, deps)).toEqual({ ok: true, realPath: outsideMarked }); });
test('unresolvable paths return unresolvable without a warning', () => {
  for (const p of [path.join(base, 'nope'), 'rel/x', 42, '']) {
    expect(bound.isProjectRoot(p, deps)).toEqual({ ok: false, reason: 'unresolvable' });
  }
  expect(warn).not.toHaveBeenCalled();
});
test('reads os.homedir per call when no deps.home', () => {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  expect(bound.isProjectRoot(home).ok).toBe(false);
  expect(bound.isProjectRoot(dotdot).ok).toBe(true);
});
test('one warning per path across two calls', () => {
  bound.isProjectRoot(outsideBare, deps);
  bound.isProjectRoot(outsideBare, deps);
  expect(warn).toHaveBeenCalledTimes(1);
});
test('hasProjectMarker checks the dir only', () => {
  expect(bound.hasProjectMarker(outsideMarked)).toBe(true);
  expect(bound.hasProjectMarker(path.join(outsideMarked, '.git'))).toBe(false);
});

test('sessionsStore and projectBrief never call addAllowedRoot on refusal', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const config = require('../config.cjs');
  const add = vi.spyOn(config, 'addAllowedRoot');
  const store = require('../sessionsStore.cjs');
  store.registerTabRoots([{ cwd: '/' }, { cwd: home }, { cwd: outsideBare }]);
  expect(add).not.toHaveBeenCalled();
  vi.spyOn(config, 'validatePath').mockReturnValue(home);
  const runClaudeP = vi.fn();
  const brief = require('../projectBrief.cjs');
  const res = await brief.refresh({ cwd: home }, { runClaudeP, sessionSlots: { acquire: vi.fn(), release: vi.fn() } });
  expect(res.ok).toBe(false);
  expect(runClaudeP).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
});
