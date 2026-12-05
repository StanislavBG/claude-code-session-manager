/**
 * ownerCheck.test.cjs — checkOwnership verdicts on real temp git repos.
 *
 * Run: timeout 300 npx vitest run src/main/lib/feedback-remote/__tests__/ownerCheck.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkOwnership } = require('../ownerCheck.cjs');

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

function mkdir(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `sm-owner-${prefix}-`)));
  tmpDirs.push(d);
  return d;
}
function git(dir, ...args) {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
}
function mkRepo(prefix) {
  const d = mkdir(prefix);
  git(d, 'init', '-q');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x');
  return d;
}
const noEpics = { listEpics: () => [] };

test('all entries in target -> ok with facts', async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  fs.mkdirSync(path.join(to, 'src'));
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['src', path.join(to, 'a.txt')] }, noEpics);
  expect(r.ok).toBe(true);
  expect(r.facts.where).toHaveLength(2);
  expect(r.facts.where[0].exists).toBe(true);
  expect(r.facts.where[0].ownerRepo).toBe(to);
  expect(r.facts.errors).toEqual([]);
});

test('empty where -> ok with empty facts', async () => {
  const r = await checkOwnership({ toCwd: mkRepo('to'), fromCwd: mkRepo('from'), where: [] }, noEpics);
  expect(r).toEqual({ ok: true, facts: { where: [], unowned: [], errors: [] } });
});

test("sender's own repo -> fix-at-home", async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'a.txt')] }, noEpics);
  expect(r).toMatchObject({ ok: false, verdict: 'fix-at-home' });
});

test('other repo -> reroute with suggestedCwd', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const other = mkRepo('other');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(other, 'a.txt')] }, noEpics);
  expect(r).toMatchObject({ ok: false, verdict: 'reroute', suggestedCwd: other });
});

test('fix-at-home beats reroute', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const other = mkRepo('other');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(other, 'a.txt'), path.join(from, 'a.txt')] }, noEpics);
  expect(r.verdict).toBe('fix-at-home');
});

test('worktree path normalizes to its main checkout', async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  git(to, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', 'a.txt');
  git(to, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const wtParent = mkdir('wt');
  const wt = path.join(wtParent, 'wt1');
  git(to, 'worktree', 'add', '-q', wt);
  const r1 = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(wt, 'a.txt')] }, noEpics);
  expect(r1.ok).toBe(true);
  expect(r1.facts.where[0].ownerRepo).toBe(to);
  // A worktree of the SENDER counts as the sender.
  const r2 = await checkOwnership({ toCwd: from, fromCwd: to, where: [path.join(wt, 'a.txt')] }, noEpics);
  expect(r2.verdict).toBe('fix-at-home');
});

test('project nested in a parent repo -> ok', async () => {
  const parent = mkRepo('parent'); const from = mkRepo('from');
  const to = path.join(parent, 'sub');
  fs.mkdirSync(to); fs.writeFileSync(path.join(to, 'b.txt'), 'y');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['b.txt'] }, noEpics);
  expect(r.ok).toBe(true);
});

test('non-git target -> ok', async () => {
  const to = mkdir('plain'); const from = mkRepo('from');
  fs.writeFileSync(path.join(to, 'c.txt'), 'z');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['c.txt'] }, noEpics);
  expect(r.ok).toBe(true);
});

test("non-git sender's own file -> fix-at-home", async () => {
  const to = mkRepo('to'); const from = mkdir('plainfrom');
  fs.writeFileSync(path.join(from, 'd.txt'), 'z');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'd.txt')] }, noEpics);
  expect(r.verdict).toBe('fix-at-home');
});

test('~ and :line:col normalization', async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['a.txt:12:4'] }, noEpics);
  expect(r.ok).toBe(true);
  expect(r.facts.where[0]).toMatchObject({ resolved: path.join(to, 'a.txt'), exists: true });
  const { normalizeEntry } = require('../ownerCheck.cjs');
  expect(normalizeEntry('~/x/y.js:3')).toBe(path.join(os.homedir(), 'x/y.js'));
});

test('nonexistent paths take the nearest existing ancestor verdict', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const other = mkRepo('other'); const plain = mkdir('plain');
  expect((await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'nope/x.js')] }, noEpics)).verdict).toBe('fix-at-home');
  expect((await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(other, 'nope/x.js')] }, noEpics)).verdict).toBe('reroute');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(plain, 'nope/x.js')] }, noEpics);
  expect(r.ok).toBe(true);
  expect(r.facts.unowned).toHaveLength(1);
});

test('free-text area -> ok, exists:false', async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['the scheduler settings pane'] }, noEpics);
  expect(r.ok).toBe(true);
  expect(r.facts.where[0].exists).toBe(false);
});

test('unowned existing path -> ok, listed', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const plain = mkdir('plain');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [plain] }, noEpics);
  expect(r.ok).toBe(true);
  expect(r.facts.unowned).toEqual([plain]);
});

function epic(over = {}) {
  return {
    id: 'psess-1', status: 'proposed', goalText: 'Fix  The Thing',
    source: { producer: 'cross-project-feedback', fromCwd: '/from', proposal: { ask: 'Please change X' } },
    events: [], ...over,
  };
}

test('duplicate by title and by ask', async () => {
  const to = mkRepo('to');
  const listEpics = () => [epic()];
  const a = await checkOwnership({ toCwd: to, fromCwd: '/from', where: [], title: 'fix the thing', ask: 'other' }, { listEpics });
  expect(a).toMatchObject({ ok: false, verdict: 'duplicate', existingEpicId: 'psess-1' });
  const b = await checkOwnership({ toCwd: to, fromCwd: '/from', title: 'new', ask: ' please CHANGE x ' }, { listEpics });
  expect(b.verdict).toBe('duplicate');
  const c = await checkOwnership({ toCwd: to, fromCwd: '/elsewhere', title: 'fix the thing' }, { listEpics });
  expect(c.ok).toBe(true);
  const d = await checkOwnership({ toCwd: to, fromCwd: '/from', title: 'new', ask: 'please change x' },
    { listEpics: () => [epic({ source: { producer: 'cross-project-feedback', fromCwd: '/from' } })] });
  expect(d.ok).toBe(true);
});

test('sent-back original -> revised send with same title is ok', async () => {
  const to = mkRepo('to');
  for (const ev of [{ notice: 'owner-comment', ownerComment: { mode: 'send-back' } }, { notice: 'cross-project-reply-sent' }]) {
    const r = await checkOwnership({ toCwd: to, fromCwd: '/from', title: 'Fix the thing' }, { listEpics: () => [epic({ events: [ev] })] });
    expect(r.ok).toBe(true);
  }
});

test('git failure -> ok with errors', async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  const failing = async () => { const e = new Error('spawn git ENOENT'); e.code = 'ENOENT'; throw e; };
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'a.txt'), '/usr'] }, { ...noEpics, git: failing });
  expect(r.ok).toBe(true);
  expect(r.facts.errors.length).toBeGreaterThan(0);
});

const timeoutGit = async () => { const e = new Error('git timed out'); e.code = 'ETIMEDOUT'; throw e; };

test('git timeout + duplicate -> duplicate', async () => {
  const to = mkdir('to'); const from = mkdir('from');
  const listEpics = () => [epic({ source: { producer: 'cross-project-feedback', fromCwd: from, proposal: { ask: 'x' } } })];
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['/usr'], title: 'fix the thing' }, { listEpics, git: timeoutGit });
  expect(r).toMatchObject({ ok: false, verdict: 'duplicate', existingEpicId: 'psess-1' });
});

test('git timeout without duplicate -> ok with errors', async () => {
  const to = mkdir('to'); const from = mkdir('from');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: ['/usr'], title: 'new thing' }, { ...noEpics, git: timeoutGit });
  expect(r.ok).toBe(true);
  expect(r.facts.errors.length).toBeGreaterThan(0);
});

test('git timeout + sender-owned entry + duplicate -> duplicate', async () => {
  const to = mkdir('to'); const from = mkdir('from');
  fs.writeFileSync(path.join(from, 'a.txt'), 'x');
  const listEpics = () => [epic({ source: { producer: 'cross-project-feedback', fromCwd: from } })];
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'a.txt')], title: 'fix the thing' }, { listEpics, git: timeoutGit });
  expect(r).toMatchObject({ ok: false, verdict: 'duplicate' });
});

test('git timeout + sender-owned entry, no duplicate -> ok (no path verdict)', async () => {
  const to = mkdir('to'); const from = mkdir('from');
  fs.writeFileSync(path.join(from, 'a.txt'), 'x');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'a.txt')] }, { ...noEpics, git: timeoutGit });
  expect(r.ok).toBe(true);
  expect(r.facts.errors.length).toBeGreaterThan(0);
});

test('no git error + sender-owned entry + duplicate -> fix-at-home', async () => {
  const to = mkRepo('to'); const from = mkRepo('from');
  const listEpics = () => [epic({ source: { producer: 'cross-project-feedback', fromCwd: from } })];
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(from, 'a.txt')], title: 'fix the thing' }, { listEpics });
  expect(r.verdict).toBe('fix-at-home');
});

// Fails only git calls for `dir` (args = ['-C', dir, ...]); real git otherwise.
const gitFailingFor = (dir) => async (args) => {
  if (args[1] === dir) { const e = new Error('git timed out'); e.code = 'ETIMEDOUT'; throw e; }
  return { stdout: execFileSync('git', args, { encoding: 'utf8' }) };
};

test('no git error + third-repo entry + duplicate -> reroute beats duplicate', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const other = mkRepo('other');
  const listEpics = () => [epic({ source: { producer: 'cross-project-feedback', fromCwd: from } })];
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(other, 'a.txt')], title: 'fix the thing' }, { listEpics });
  expect(r).toMatchObject({ ok: false, verdict: 'reroute', suggestedCwd: other });
  const d = await checkOwnership({ toCwd: to, fromCwd: from, where: [], title: 'fix the thing' }, { listEpics });
  expect(d).toMatchObject({ ok: false, verdict: 'duplicate', existingEpicId: 'psess-1' });
});

test('git error on sender + third-repo entry + duplicate -> duplicate', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const other = mkRepo('other');
  const listEpics = () => [epic({ source: { producer: 'cross-project-feedback', fromCwd: from } })];
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(other, 'a.txt')], title: 'fix the thing' }, { listEpics, git: gitFailingFor(from) });
  expect(r).toMatchObject({ ok: false, verdict: 'duplicate', existingEpicId: 'psess-1' });
});

test('git error on sender + third-repo entry, no duplicate -> reroute suppressed', async () => {
  const to = mkRepo('to'); const from = mkRepo('from'); const other = mkRepo('other');
  const r = await checkOwnership({ toCwd: to, fromCwd: from, where: [path.join(other, 'a.txt')], title: 'fix the thing' }, { ...noEpics, git: gitFailingFor(from) });
  expect(r.ok).toBe(true);
  expect(r.facts.errors).toHaveLength(1);
  expect(r.facts.where[0].ownerRepo).toBe(other);
});
