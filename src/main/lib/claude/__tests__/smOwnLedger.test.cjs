'use strict';
import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const own = require('../smOwnLedger.cjs');
const activeSessions = require('../../activeSessions.cjs');

const saved = { env: process.env.SM_OWN_LEDGER_CWD };
beforeEach(() => { delete process.env.SM_OWN_LEDGER_CWD; own._resetForTests(); });
afterEach(() => {
  if (saved.env === undefined) delete process.env.SM_OWN_LEDGER_CWD; else process.env.SM_OWN_LEDGER_CWD = saved.env;
  own._resetForTests();
});

function smRepo(withOps = true) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'smown-')));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'claude-code-session-manager' }));
  if (withOps) fs.mkdirSync(path.join(d, 'session-manager-operations'));
  return d;
}

const id = (c) => c;

test('env override wins when absolute, before pkg root or scan; relative ignored', () => {
  let calls = 0;
  const pkg = smRepo(true);
  const deps = { pkgRoot: pkg, rootOf: id, allProjectCwds: () => { calls++; return []; } };
  process.env.SM_OWN_LEDGER_CWD = '/abs/own';
  expect(own.smOwnLedgerCwd(deps)).toBe('/abs/own');
  expect(calls).toBe(0);
  process.env.SM_OWN_LEDGER_CWD = 'rel/own';
  expect(own.smOwnLedgerCwd(deps)).toBe(pkg);
});

test('package root wins when it is the SM repo with ops dir; no scan', () => {
  const pkg = smRepo(true);
  const other = smRepo(true);
  let calls = 0;
  const r = own.smOwnLedgerCwd({ pkgRoot: pkg, rootOf: id, allProjectCwds: () => { calls++; return [other]; } });
  expect(r).toBe(pkg);
  expect(calls).toBe(0);
});

test('pkg root not SM: first matching allProjectCwds entry, scanned once; never creates ops', () => {
  const pkgNoOps = smRepo(false);
  const noOps = smRepo(false);
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'smown-other-')));
  fs.mkdirSync(path.join(other, 'session-manager-operations'));
  const good = smRepo(true);
  const good2 = smRepo(true);
  let calls = 0;
  const r = own.smOwnLedgerCwd({ pkgRoot: pkgNoOps, rootOf: id, allProjectCwds: () => { calls++; return [noOps, other, good, good2]; } });
  expect(r).toBe(good);
  expect(calls).toBe(1);
  expect(fs.existsSync(path.join(noOps, 'session-manager-operations'))).toBe(false);
  expect(fs.existsSync(path.join(pkgNoOps, 'session-manager-operations'))).toBe(false);
});

test('null when nothing matches (not cached)', () => {
  let calls = 0;
  const deps = { pkgRoot: null, rootOf: id, allProjectCwds: () => { calls++; return [smRepo(false), '/nonexistent/x']; } };
  expect(own.smOwnLedgerCwd(deps)).toBeNull();
  expect(own.smOwnLedgerCwd(deps)).toBeNull();
  expect(calls).toBe(2);
});

test('cache returns first non-null result without re-calling', () => {
  const good = smRepo(true);
  let calls = 0;
  const first = own.smOwnLedgerCwd({ pkgRoot: null, rootOf: id, allProjectCwds: () => { calls++; return [good]; } });
  expect(first).toBe(good);
  const second = own.smOwnLedgerCwd({ pkgRoot: smRepo(true), rootOf: id, allProjectCwds: () => { calls++; return []; } });
  expect(second).toBe(good);
  expect(calls).toBe(1);
});

test('step 3 runs the real projectRootOf: a listed subdirectory maps to its SM root', () => {
  const root = smRepo(true);
  fs.mkdirSync(path.join(root, '.git'));
  const sub = path.join(root, 'session-manager-operations', 'scheduler');
  fs.mkdirSync(sub);
  const r = own.smOwnLedgerCwd({ pkgRoot: null, allProjectCwds: () => [sub] });
  expect(r).toBe(root);
  expect(r).not.toBe(sub);
});

test('isSmRoot seam is honoured: rejects the SM package root, accepts a listed plain cwd', () => {
  const pkg = smRepo(true);
  const listed = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'smown-listed-')));
  const seen = [];
  const isSmRoot = (r) => { seen.push(r); return r === listed; };
  const r = own.smOwnLedgerCwd({ pkgRoot: pkg, rootOf: id, isSmRoot, allProjectCwds: () => [listed] });
  expect(r).toBe(listed);
  expect(seen).toEqual([pkg, listed]);
});

test('isSmRoot: SM package + ops dir only', () => {
  expect(own.isSmRoot(smRepo(true))).toBe(true);
  expect(own.isSmRoot(smRepo(false))).toBe(false);
  expect(own.isSmRoot('rel/x')).toBe(false);
  expect(own.isSmRoot(null)).toBe(false);
});

test('servedRunId', () => {
  expect(own.servedRunId(null)).toBe('global');
  expect(own.servedRunId(42)).toBe('global');
  expect(own.servedRunId('rel/x')).toBe('global');
  const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'smown-bare-')));
  expect(own.servedRunId(bare)).toBe(activeSessions.projectRootOf(bare));
  expect(own.servedRunId('/' + 'a'.repeat(300)).length).toBeLessThanOrEqual(200);
});
