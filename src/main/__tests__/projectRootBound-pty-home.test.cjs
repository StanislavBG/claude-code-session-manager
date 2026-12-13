/**
 * PRD 5627 — warn-once set is capped; a pty spawned at HOME still spawns but
 * never registers HOME as an allowed root.
 * Run: timeout 120 npx vitest run src/main/__tests__/projectRootBound-pty-home.test.cjs
 */
'use strict';

import { test, expect, afterAll, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prb-home-'));
afterAll(() => { vi.restoreAllMocks(); fs.rmSync(tmpHome, { recursive: true, force: true }); });

test('warn-once set is capped: filling past the cap never throws or grows unbounded', () => {
  const prb = require('../lib/projectRootBound.cjs');
  prb.__resetWarnedForTests();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Each distinct spelling of HOME is a refused root -> a distinct warn key.
  for (let i = 0; i < prb.WARNED_CAP + 50; i++) {
    expect(() => prb.isProjectRoot(tmpHome + '/'.repeat(i + 1), { home: tmpHome }).ok).not.toThrow();
  }
  expect(warn.mock.calls.length).toBe(prb.WARNED_CAP + 50);
  expect(prb.__warnedSizeForTests()).toBeLessThanOrEqual(prb.WARNED_CAP);
  warn.mockRestore();
});

test('pty spawn at cwd = HOME succeeds and does not addAllowedRoot(HOME)', () => {
  const realHome = fs.realpathSync(tmpHome);
  vi.spyOn(os, 'homedir').mockReturnValue(realHome);
  const origEnvHome = process.env.HOME;
  process.env.HOME = realHome;
  const config = require('../config.cjs');
  const addSpy = vi.spyOn(config, 'addAllowedRoot').mockImplementation(() => {});
  delete require.cache[require.resolve('../pty.cjs')];
  const { manager } = require('../pty.cjs');
  const nodePty = require('node-pty');
  const origSpawn = nodePty.spawn;
  nodePty.spawn = () => ({ pid: 4243, exitCode: null, onData: () => {}, onExit: () => {}, resize: () => {}, kill: () => {}, write: () => {} });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const res = manager.spawn({ tabId: 'home-tab', cwd: realHome, cols: 80, rows: 24 });
    expect(res.pid).toBe(4243);
    expect(addSpy.mock.calls.some(([p]) => p === realHome || p === tmpHome)).toBe(false);
    manager.kill('home-tab');
  } finally {
    nodePty.spawn = origSpawn;
    process.env.HOME = origEnvHome;
    warn.mockRestore();
  }
});
