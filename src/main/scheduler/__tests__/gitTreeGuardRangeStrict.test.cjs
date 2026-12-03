/**
 * gitTreeGuardRangeStrict.test.cjs — `gitRangeCommitsStrict` rejects on git
 * errors / missing args, while `gitRangeCommits` stays lenient.
 * Run: timeout 120 npx vitest run src/main/scheduler/__tests__/gitTreeGuardRangeStrict.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const gitTreeGuard = require('../gitTreeGuard.cjs');

let tmpRoot;
let repo;
const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function commit(f, msg) {
  fs.writeFileSync(path.join(repo, f), msg, 'utf8');
  git(['add', '-A']);
  git(['commit', '-q', '-m', msg]);
  return git(['rev-parse', 'HEAD']).trim();
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sm-range-strict-'));
  repo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  git(['config', 'commit.gpgsign', 'false']);
});
afterEach(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

test('two commits -> both shas, same as lenient', async () => {
  const base = commit('a.txt', 'base');
  const c1 = commit('b.txt', 'one');
  const c2 = commit('c.txt', 'two');
  const strict = await gitTreeGuard.gitRangeCommitsStrict(repo, base, c2);
  expect(strict).toEqual([c2, c1]);
  expect(await gitTreeGuard.gitRangeCommits(repo, base, c2)).toEqual(strict);
});

test('unknown sha rejects; lenient resolves []', async () => {
  const base = commit('a.txt', 'base');
  const bad = 'deadbeef'.repeat(5);
  await expect(gitTreeGuard.gitRangeCommitsStrict(repo, base, bad)).rejects.toBeInstanceOf(Error);
  expect(await gitTreeGuard.gitRangeCommits(repo, base, bad)).toEqual([]);
});

test('missing before rejects; lenient resolves []', async () => {
  const head = commit('a.txt', 'base');
  await expect(gitTreeGuard.gitRangeCommitsStrict(repo, '', head)).rejects.toBeInstanceOf(Error);
  await expect(gitTreeGuard.gitRangeCommitsStrict('', head, head)).rejects.toBeInstanceOf(Error);
  expect(await gitTreeGuard.gitRangeCommits(repo, '', head)).toEqual([]);
});

test('before === after resolves []', async () => {
  const head = commit('a.txt', 'base');
  expect(await gitTreeGuard.gitRangeCommitsStrict(repo, head, head)).toEqual([]);
});

test('non-git cwd rejects with an Error', async () => {
  const plain = path.join(tmpRoot, 'plain');
  fs.mkdirSync(plain);
  await expect(gitTreeGuard.gitRangeCommitsStrict(plain, 'a'.repeat(40), 'b'.repeat(40))).rejects.toBeInstanceOf(Error);
  expect(await gitTreeGuard.gitRangeCommits(plain, 'a'.repeat(40), 'b'.repeat(40))).toEqual([]);
});

test('gitRangeCommitsStrict rejects with the execFile timeout-kill error', async () => {
  const cp = require('node:child_process');
  const modPath = require.resolve('../gitTreeGuard.cjs');
  const origExecFile = cp.execFile;
  const origCache = require.cache[modPath];
  const err = Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' });
  const calls = [];
  cp.execFile = (file, args, options, cb) => { calls.push({ file, args, options }); cb(err, '', ''); };
  try {
    delete require.cache[modPath];
    const fresh = require('../gitTreeGuard.cjs');
    await expect(fresh.gitRangeCommitsStrict('/some/cwd', 'aaa', 'bbb')).rejects.toBe(err);
    expect(calls.length).toBe(1);
    expect(calls[0].options.timeout).toBe(10000);
  } finally {
    cp.execFile = origExecFile;
    if (origCache) require.cache[modPath] = origCache; else delete require.cache[modPath];
  }
});
