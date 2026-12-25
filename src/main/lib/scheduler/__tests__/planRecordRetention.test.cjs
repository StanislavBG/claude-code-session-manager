/**
 * planRecordRetention.test.cjs — prunePlanRecords over a tmp project with a fixed now.
 *
 * Run: timeout 300 npx vitest run src/main/lib/scheduler/__tests__/planRecordRetention.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const opsOwnership = require('../../opsOwnership.cjs');
const { prunePlanRecords, defaultEpicStatus } = require('../planRecordRetention.cjs');

const DAY = 86400000;
const NOW = Date.parse('2026-11-22T12:00:00Z');
let root;
let home;
let recordsDir;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-plan-ret-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-plan-ret-home-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  recordsDir = path.join(root, 'session-manager-operations', 'plan-records');
  fs.mkdirSync(recordsDir, { recursive: true });
  fs.writeFileSync(path.join(recordsDir, 'README.md'), '# plan records\n');
  fs.writeFileSync(path.join(recordsDir, '.gitignore'), '*\n');
  const old = (NOW - 400 * DAY) / 1000;
  fs.utimesSync(path.join(recordsDir, 'README.md'), old, old);
  fs.utimesSync(path.join(recordsDir, '.gitignore'), old, old);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function folder(id, ageDays, files = ['a.md']) {
  const dir = path.join(recordsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const t = (NOW - ageDays * DAY) / 1000;
  for (const f of files) {
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x');
    fs.utimesSync(p, t, t);
  }
  return dir;
}

const iso = (ageDays) => new Date(NOW - ageDays * DAY).toISOString();

function statusTable(table) {
  return (id) => (Object.prototype.hasOwnProperty.call(table, id) ? table[id] : null);
}

test('removes old completed + old orphan; keeps recent, proposed, active and meta files', () => {
  folder('done-old', 1);
  folder('done-new', 1);
  folder('orphan-old', 30, ['a.md', 'nested/b.md']);
  folder('orphan-new', 30, ['a.md']);
  fs.writeFileSync(path.join(recordsDir, 'orphan-new', 'fresh.md'), 'y'); // newest file is now
  fs.utimesSync(path.join(recordsDir, 'orphan-new', 'fresh.md'), NOW / 1000, NOW / 1000);
  folder('prop-old', 500);
  folder('active-old', 500);
  const epicStatus = statusTable({
    'done-old': { status: 'completed', completedAt: iso(20) },
    'done-new': { status: 'completed', completedAt: iso(3) },
    'prop-old': { status: 'proposed', completedAt: null },
    'active-old': { status: 'active', completedAt: iso(900) },
  });
  const r = prunePlanRecords({ projectRoot: root, epicStatus, now: NOW, days: 14 });
  expect(r.removed.sort()).toEqual(['done-old', 'orphan-old']);
  expect(r.kept).toBe(4);
  for (const id of ['done-old', 'orphan-old']) expect(fs.existsSync(path.join(recordsDir, id))).toBe(false);
  for (const id of ['done-new', 'orphan-new', 'prop-old', 'active-old']) {
    expect(fs.existsSync(path.join(recordsDir, id))).toBe(true);
  }
  expect(fs.existsSync(path.join(recordsDir, 'README.md'))).toBe(true);
  expect(fs.existsSync(path.join(recordsDir, '.gitignore'))).toBe(true);
});

test('dryRun removes nothing and reports the same list', () => {
  folder('done-old', 1);
  folder('orphan-old', 30);
  folder('done-new', 1);
  const epicStatus = statusTable({
    'done-old': { status: 'completed', completedAt: iso(20) },
    'done-new': { status: 'completed', completedAt: iso(3) },
  });
  const dry = prunePlanRecords({ projectRoot: root, epicStatus, now: NOW, days: 14, dryRun: true });
  expect(fs.existsSync(path.join(recordsDir, 'done-old'))).toBe(true);
  expect(fs.existsSync(path.join(recordsDir, 'orphan-old'))).toBe(true);
  const real = prunePlanRecords({ projectRoot: root, epicStatus, now: NOW, days: 14 });
  expect(dry.removed.sort()).toEqual(real.removed.sort());
  expect(dry.kept).toBe(real.kept);
  expect(real.removed.sort()).toEqual(['done-old', 'orphan-old']);
});

test('unsafe folder names and symlinks are never removed', () => {
  folder('.hidden', 500);
  folder('bad name', 500);
  const target = folder('real-target', 500);
  fs.symlinkSync(target, path.join(recordsDir, 'link-epic'));
  const epicStatus = statusTable({ 'real-target': { status: 'active', completedAt: null } });
  const r = prunePlanRecords({ projectRoot: root, epicStatus, now: NOW, days: 14 });
  expect(r.removed).toEqual([]);
  expect(fs.existsSync(path.join(recordsDir, '.hidden'))).toBe(true);
  expect(fs.existsSync(path.join(recordsDir, 'bad name'))).toBe(true);
  expect(fs.existsSync(path.join(recordsDir, 'link-epic'))).toBe(true);
  expect(fs.existsSync(target)).toBe(true);
});

test('completed with missing/garbled completedAt, or a throwing epicStatus, is kept', () => {
  folder('done-nodate', 500);
  folder('done-garbled', 500);
  folder('boom', 500);
  const epicStatus = (id) => {
    if (id === 'boom') throw new Error('boom');
    if (id === 'done-nodate') return { status: 'completed', completedAt: null };
    return { status: 'completed', completedAt: 'not a date' };
  };
  const r = prunePlanRecords({ projectRoot: root, epicStatus, now: NOW, days: 14 });
  expect(r.removed).toEqual([]);
  expect(r.kept).toBe(3);
});

test('removal goes through opsPath + the opsOwnership write guard as scheduler', () => {
  folder('orphan-old', 30);
  const spy = vi.spyOn(opsOwnership, 'assertOpsWrite');
  prunePlanRecords({ projectRoot: root, epicStatus: () => null, now: NOW, days: 14 });
  expect(spy).toHaveBeenCalledWith(path.join(recordsDir, 'orphan-old'), 'scheduler');
});

test('a guard refusal or rm failure keeps the folder and never throws', () => {
  folder('orphan-old', 30);
  const fsImpl = { ...fs, rmSync: () => { throw new Error('EACCES'); } };
  const r = prunePlanRecords({ projectRoot: root, epicStatus: () => null, now: NOW, days: 14, fsImpl });
  expect(r).toEqual({ removed: [], kept: 1, missionsRemoved: [] });
});

test('never throws on bad input or a missing plan-records dir', () => {
  expect(prunePlanRecords({})).toEqual({ removed: [], kept: 0, missionsRemoved: [] });
  expect(prunePlanRecords()).toEqual({ removed: [], kept: 0, missionsRemoved: [] });
  expect(prunePlanRecords({ projectRoot: 'relative/path', epicStatus: () => null })).toEqual({ removed: [], kept: 0, missionsRemoved: [] });
  fs.rmSync(recordsDir, { recursive: true, force: true });
  expect(prunePlanRecords({ projectRoot: root, epicStatus: () => null, now: NOW, days: 14 })).toEqual({ removed: [], kept: 0, missionsRemoved: [] });
});

test('days defaults to opsRetentionSettings planRecordsDays (14)', () => {
  folder('orphan-13', 13);
  folder('orphan-15', 15);
  const r = prunePlanRecords({ projectRoot: root, epicStatus: () => null, now: NOW });
  expect(r.removed).toEqual(['orphan-15']);
});

test('defaultEpicStatus reads the prompt-sessions mirror/archive', () => {
  const ps = path.join(root, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(ps, { recursive: true });
  fs.writeFileSync(path.join(ps, 'e-live.json'), JSON.stringify({ id: 'e-live', status: 'active' }));
  fs.writeFileSync(path.join(ps, 'e-done.json'), JSON.stringify({
    session: { id: 'e-done', status: 'completed', completedAt: iso(20) },
  }));
  const read = defaultEpicStatus(root);
  expect(read('e-live')).toEqual({ status: 'active', completedAt: null });
  expect(read('e-done')).toEqual({ status: 'completed', completedAt: iso(20) });
  expect(read('missing')).toBeNull();
  expect(read('../escape')).toBeNull();
});

// ---------- scheduler/missions/<epicId>/<slug>/ ----------

const missionsDir = () => path.join(root, 'session-manager-operations', 'scheduler', 'missions');
const done = (ageDays) => ({ status: 'completed', completedAt: iso(ageDays) });
const missionExists = (...p) => fs.existsSync(path.join(missionsDir(), ...p));

function mission(epicId, slug) {
  const dir = path.join(missionsDir(), epicId, slug);
  fs.mkdirSync(path.join(dir, 'rounds', '1'), { recursive: true });
  // mission.json says 'running' on purpose: a cancelled mission keeps that status.
  fs.writeFileSync(path.join(dir, 'mission.json'), '{"status":"running"}');
  fs.writeFileSync(path.join(dir, 'rounds', '1', 'shot.png'), Buffer.alloc(1000));
  return dir;
}

function pruneM(table, extra = {}) {
  return prunePlanRecords({
    projectRoot: root, epicStatus: statusTable(table), now: NOW, days: 14, isActive: () => false, ...extra,
  });
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const pins = () => git('for-each-ref', '--format=%(refname)', 'refs/sm-mission/').split('\n').filter(Boolean);
function gitRepoWithPins(...names) {
  git('init', '-q');
  const sha = git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', '-m', 'x', git('hash-object', '-w', '-t', 'tree', '/dev/null'));
  for (const n of names) git('update-ref', `refs/sm-mission/${n}`, sha);
}

test('missions: only an old completed Epic goes; recent, open and unknown stay; plan-records may be absent', () => {
  fs.rmSync(recordsDir, { recursive: true, force: true });
  for (const id of ['e-old', 'e-new', 'e-open', 'e-proposed', 'e-unknown', 'e-nodate', 'e-throws']) mission(id, '1-m');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const table = {
    'e-old': done(20), 'e-new': done(3), 'e-open': { status: 'active', completedAt: iso(900) },
    'e-proposed': { status: 'proposed', completedAt: null }, 'e-nodate': { status: 'completed', completedAt: null },
  };
  const epicStatus = (id) => { if (id === 'e-throws') throw new Error('x'); return table[id] ?? null; };
  const r = pruneM(table, { epicStatus });
  expect(r).toEqual({ removed: [], kept: 0, missionsRemoved: ['e-old/1-m'] });
  expect(fs.readdirSync(missionsDir()).sort()).toEqual(['e-new', 'e-nodate', 'e-open', 'e-proposed', 'e-throws', 'e-unknown']);
  expect(log.mock.calls.flat().join(' ')).toMatch(/e-old\/1-m.*1020 bytes/);
});

test('missions: kept when active, when the rows are unreadable, and without an isActive function', () => {
  mission('e-old', '1-m');
  const table = { 'e-old': done(20) };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const isActive of [() => true, () => { throw new Error('rows unreadable'); }, () => undefined, undefined]) {
    expect(pruneM(table, { isActive }).missionsRemoved).toEqual([]);
    expect(missionExists('e-old', '1-m')).toBe(true);
  }
  expect(warn.mock.calls.flat().join(' ')).toContain('rows unreadable');
});

test('missions: a symlink at any level of the path is refused', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const outside = path.join(home, 'outside');
  fs.mkdirSync(path.join(outside, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'inner', 'keep.txt'), 'x');
  const table = { 'e-link': done(20), 'e-old': done(20), outside: done(20) };
  mission('e-old', '1-m');
  fs.symlinkSync(outside, path.join(missionsDir(), 'e-link'));
  fs.symlinkSync(outside, path.join(missionsDir(), 'e-old', '2-link'));
  expect(pruneM(table).missionsRemoved).toEqual(['e-old/1-m']);
  expect(missionExists('e-link')).toBe(true);
  expect(missionExists('e-old', '2-link')).toBe(true);
  expect(warn.mock.calls.flat().join(' ')).toMatch(/e-link.*symlink/);

  fs.rmSync(missionsDir(), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, 'elsewhere', 'e-old', '1-m'), { recursive: true });
  fs.symlinkSync(path.join(home, 'elsewhere'), missionsDir());
  expect(pruneM(table).missionsRemoved).toEqual([]);
  expect(missionExists('e-old', '1-m')).toBe(true);
  expect(fs.existsSync(path.join(outside, 'inner', 'keep.txt'))).toBe(true);
});

test('missions: a folder name that fails the slug check is kept with its Epic folder and never reaches git', () => {
  gitRepoWithPins('1-m/round-1');
  mission('e-old', '1-m');
  mission('e-old', 'Bad*name');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const execFile = vi.fn(execFileSync);
  expect(pruneM({ 'e-old': done(20) }, { execFile }).missionsRemoved).toEqual(['e-old/1-m']);
  expect(missionExists('e-old', 'Bad*name', 'mission.json')).toBe(true);
  expect(JSON.stringify(execFile.mock.calls)).not.toContain('Bad*name');
  expect(warn.mock.calls.flat().join(' ')).toContain('Bad*name');
});

test('missions: pins are deleted before the folder, by argument array with a timeout; other pins stay', () => {
  gitRepoWithPins('1-m/round-1', '1-m/head', '1-m-reset-5/round-1', '2-other/round-1');
  const dir = mission('e-old', '1-m');
  const calls = [];
  const execFile = (cmd, args, o) => {
    calls.push([cmd, args[0], o.timeout, fs.existsSync(dir)]);
    return execFileSync(cmd, args, o);
  };
  expect(pruneM({ 'e-old': done(20) }, { execFile }).missionsRemoved).toEqual(['e-old/1-m']);
  expect(pins()).toEqual(['refs/sm-mission/1-m-reset-5/round-1', 'refs/sm-mission/2-other/round-1']);
  expect(calls).toEqual([
    ['git', 'for-each-ref', 10000, true], ['git', 'update-ref', 10000, true], ['git', 'update-ref', 10000, true],
  ]);
  expect(missionExists('e-old')).toBe(false);
});

test('missions: a failing git call keeps the folder, is logged, and the next pass finishes', () => {
  gitRepoWithPins('1-m/round-1');
  mission('e-old', '1-m');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (const failing of ['for-each-ref', 'update-ref']) {
    const execFile = (cmd, args, o) => {
      if (args[0] === failing) throw new Error(`${failing} timed out`);
      return execFileSync(cmd, args, o);
    };
    expect(pruneM({ 'e-old': done(20) }, { execFile }).missionsRemoved).toEqual([]);
    expect(missionExists('e-old', '1-m', 'mission.json')).toBe(true);
    expect(warn.mock.calls.flat().join(' ')).toContain(`${failing} timed out`);
  }
  expect(pruneM({ 'e-old': done(20) }).missionsRemoved).toEqual(['e-old/1-m']);
  expect(pins()).toEqual([]);
});

test('missions: a broken git repository is a git failure, not "no repository"', () => {
  mission('e-old', '1-m');
  fs.mkdirSync(path.join(root, '.git'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(pruneM({ 'e-old': done(20) }).missionsRemoved).toEqual([]);
  expect(missionExists('e-old', '1-m')).toBe(true);
});

test('missions: one bad folder does not stop the others', () => {
  mission('e-a', '1-bad');
  mission('e-a', '2-good');
  mission('e-b', '3-good');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fsImpl = { ...fs, rmSync: (p, o) => { if (p.endsWith('1-bad')) throw new Error('EACCES'); return fs.rmSync(p, o); } };
  expect(pruneM({ 'e-a': done(20), 'e-b': done(20) }, { fsImpl }).missionsRemoved.sort()).toEqual(['e-a/2-good', 'e-b/3-good']);
  expect(missionExists('e-a', '1-bad')).toBe(true);
  expect(missionExists('e-b')).toBe(false);
});

test('missions: dryRun reports but deletes no folder and no git ref', () => {
  gitRepoWithPins('1-m/round-1');
  mission('e-old', '1-m');
  expect(pruneM({ 'e-old': done(20) }, { dryRun: true }).missionsRemoved).toEqual(['e-old/1-m']);
  expect(missionExists('e-old', '1-m', 'mission.json')).toBe(true);
  expect(pins()).toEqual(['refs/sm-mission/1-m/round-1']);
});
