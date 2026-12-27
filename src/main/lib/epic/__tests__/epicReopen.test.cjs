/**
 * epicReopen.test.cjs — reopenEpic flips a completed Epic back to active in place.
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/epicReopen.test.cjs
 */
'use strict';

import { test, expect, afterEach, beforeEach, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { reopenEpic, reopenEpicWithReason } = require('../epicReopen.cjs');
const { activeIndexPath, withPathLock } = require('../epicMint.cjs');
const { appendArchivedEpicEvent } = require('../archivedEpicEvents.cjs');
const { appendResponseEventWithReason, attachWindow, REOPENED_CHANNEL } = require('../../../promptSessionEvents.cjs');
const config = require('../../../config.cjs');
const { epicMirrorPath } = require('../epicStatusMirror.cjs');
const { __resetCacheForTests } = require('../epicTranscriptPath.cjs');
const { planEpicSpawn } = require('../epicSpawnPlan.cjs');
const { writeSidecar } = require('../archivedTranscript.cjs');
const { encodeCwd } = require('../../util/encodeCwd.cjs');

const tmpDirs = [];
beforeEach(() => __resetCacheForTests());
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

const EPIC = 'epic-1';
const SID = 'sid-abc';

async function setup({ worktree, withTranscript = true, indexStatus } = {}) {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-reopen-cwd-'));
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-reopen-home-'));
  tmpDirs.push(cwd, homeDir);
  const session = { id: EPIC, cwd, claudeSessionId: SID, status: 'completed', completedAt: 'x', tag: 't', agentType: 'a', ...(worktree ? { worktree } : {}) };
  const events = [{ id: 'e1' }, { id: 'e2' }];
  fs.mkdirSync(path.dirname(activeIndexPath(cwd)), { recursive: true });
  const index = {
    sessions: { other: { id: 'other', status: 'active' }, ...(indexStatus ? { [EPIC]: { id: EPIC, status: indexStatus } } : {}) },
    events: { other: [{ id: 'o1' }] },
    tombstones: { [EPIC]: 'iso', keep: 'iso2' },
  };
  fs.writeFileSync(activeIndexPath(cwd), JSON.stringify(index));
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify({ session, events, status: 'completed', archivedAt: 'z', transcriptRef: 'r' }));
  if (withTranscript) {
    const f = path.join(homeDir, '.claude', 'projects', encodeCwd(cwd), `${SID}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{"a":1}\n');
  }
  return { cwd, homeDir };
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('happy path reopens in place', async () => {
  const { cwd, homeDir } = await setup();
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => null } });
  expect(r.ok).toBe(true);
  expect(r.alreadyOpen).toBe(false);
  const idx = readJson(activeIndexPath(cwd));
  expect(idx.sessions[EPIC]).toMatchObject({ id: EPIC, claudeSessionId: SID, status: 'active', completedAt: null });
  expect(idx.events[EPIC]).toEqual([{ id: 'e1' }, { id: 'e2' }]);
  expect(idx.tombstones[EPIC]).toBeUndefined();
  expect(idx.tombstones.keep).toBe('iso2');
  expect(idx.sessions.other.status).toBe('active');
  expect(idx.events.other).toEqual([{ id: 'o1' }]);
  const m = readJson(epicMirrorPath(cwd, EPIC));
  expect(m).toMatchObject({ id: EPIC, status: 'active', archivedAt: null, claudeSessionId: SID });
  for (const k of ['session', 'events', 'transcriptRef']) expect(m).not.toHaveProperty(k);
});

test('merged worktree mints a new one', async () => {
  const { cwd, homeDir } = await setup({ worktree: { dir: '/gone', branch: 'sm-epic/epic-1', baseCwd: '/b', status: 'merged' } });
  const fresh = { dir: cwd, branch: 'sm-epic/epic-1', baseCwd: cwd, status: 'active' };
  let calls = 0;
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => { calls++; return fresh; } } });
  expect(r.ok).toBe(true);
  expect(calls).toBe(1);
  expect(readJson(activeIndexPath(cwd)).sessions[EPIC].worktree).toEqual(fresh);
});

test('needs_merge_resolution with existing dir is reused', async () => {
  const { cwd, homeDir } = await setup();
  const wtDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-reopen-wt-'));
  tmpDirs.push(wtDir);
  const wt = { dir: wtDir, branch: 'sm-epic/epic-1', baseCwd: cwd, status: 'needs_merge_resolution' };
  const m = readJson(epicMirrorPath(cwd, EPIC));
  m.session.worktree = wt;
  fs.writeFileSync(epicMirrorPath(cwd, EPIC), JSON.stringify(m));
  let calls = 0;
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => { calls++; return null; }, restoreWorktree: () => { calls++; return false; } } });
  expect(r.ok).toBe(true);
  expect(calls).toBe(0);
  expect(readJson(activeIndexPath(cwd)).sessions[EPIC].worktree).toEqual({ ...wt, status: 'active' });
});

test('missing transcript leaves files byte-identical', async () => {
  const { cwd, homeDir } = await setup({ withTranscript: false });
  const a = fs.readFileSync(activeIndexPath(cwd), 'utf8');
  const b = fs.readFileSync(epicMirrorPath(cwd, EPIC), 'utf8');
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => null } });
  expect(r).toMatchObject({ ok: false, code: 'transcript_missing' });
  expect(fs.readFileSync(activeIndexPath(cwd), 'utf8')).toBe(a);
  expect(fs.readFileSync(epicMirrorPath(cwd, EPIC), 'utf8')).toBe(b);
});

test('already active returns alreadyOpen without writes', async () => {
  const { cwd, homeDir } = await setup({ indexStatus: 'active' });
  const a = fs.readFileSync(activeIndexPath(cwd), 'utf8');
  const b = fs.readFileSync(epicMirrorPath(cwd, EPIC), 'utf8');
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir } });
  expect(r).toMatchObject({ ok: true, alreadyOpen: true });
  expect(fs.readFileSync(activeIndexPath(cwd), 'utf8')).toBe(a);
  expect(fs.readFileSync(epicMirrorPath(cwd, EPIC), 'utf8')).toBe(b);
});

test('concurrent calls share one in-flight promise', async () => {
  const { cwd, homeDir } = await setup();
  let calls = 0;
  const deps = { homeDir, createWorktree: async () => { calls++; return null; } };
  const [x, y] = await Promise.all([reopenEpic({ cwd, epicId: EPIC, deps }), reopenEpic({ cwd, epicId: EPIC, deps })]);
  expect(x.ok && y.ok).toBe(true);
  expect(calls).toBe(1);
});

// ─── project in a subfolder of its repo: the transcript must land where the next turn launches ───

async function subfolderWorktree(cwd) {
  const wtDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-reopen-wt-'));
  tmpDirs.push(wtDir);
  const sub = path.join(wtDir, 'packages/app');
  fs.mkdirSync(sub, { recursive: true });
  return { sub, fresh: { dir: wtDir, subdir: 'packages/app', branch: 'sm-epic/epic-1', baseCwd: cwd, status: 'active' } };
}
const jsonlUnder = (homeDir, dir) => path.join(homeDir, '.claude', 'projects', encodeCwd(dir), `${SID}.jsonl`);

function expectResumesIn({ cwd, homeDir, sub }) {
  expect(fs.readFileSync(jsonlUnder(homeDir, sub), 'utf8')).toBe('{"a":1}\n');
  expect(planEpicSpawn({ cwd, claudeSessionId: SID, deps: { homeDir } })).toMatchObject({ ok: true, execCwd: sub, useResume: true });
}

test('subfolder project: merged Epic archived without subdir, transcript under the old <dir>, resumes in the subfolder', async () => {
  const old = '/gone/session-manager-epic-worktrees/x/epic-1';
  const { cwd, homeDir } = await setup({ withTranscript: false, worktree: { dir: old, branch: 'sm-epic/epic-1', baseCwd: '/b', status: 'merged' } });
  const f = jsonlUnder(homeDir, old);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{"a":1}\n');
  const { sub, fresh } = await subfolderWorktree(cwd);
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => fresh } });
  expect(r.ok).toBe(true);
  expect(r.session.worktree).toEqual(fresh);
  expectResumesIn({ cwd, homeDir, sub });
});

test('subfolder project: sidecar-only restore lands in the subfolder encoding', async () => {
  const { cwd, homeDir } = await setup({ withTranscript: false, worktree: { dir: '/gone', branch: 'sm-epic/epic-1', baseCwd: '/b', status: 'merged' } });
  writeSidecar(cwd, EPIC, '{"a":1}\n');
  const { sub, fresh } = await subfolderWorktree(cwd);
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => fresh } });
  expect(r.ok).toBe(true);
  expect(fs.existsSync(jsonlUnder(homeDir, fresh.dir))).toBe(false);
  expectResumesIn({ cwd, homeDir, sub });
});

// ─── no result is lost while a session reopens ───

const late = (tail) => ({ id: 'late', promptSessionId: EPIC, kind: 'response', causedByEventId: tail.id });

test('an event archived while createWorktree is pending is in the reopened chain', async () => {
  const { cwd, homeDir } = await setup();
  const createWorktree = async () => {
    expect(await appendArchivedEpicEvent(cwd, EPIC, late)).toMatchObject({ ok: true });
    return null;
  };
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree } });
  expect(r.events.map((e) => e.id)).toEqual(['e1', 'e2', 'late']);
  expect(readJson(activeIndexPath(cwd)).events[EPIC]).toEqual(r.events);
});

test('an event archived while restoreWorktree is pending is in the reopened chain', async () => {
  const { cwd, homeDir } = await setup({ worktree: { dir: '/gone', branch: 'sm-epic/epic-1', baseCwd: '/b', status: 'active' } });
  const restoreWorktree = vi.fn(async () => {
    expect(await appendArchivedEpicEvent(cwd, EPIC, late)).toMatchObject({ ok: true });
    return false;
  });
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, restoreWorktree } });
  expect(restoreWorktree).toHaveBeenCalledTimes(1);
  expect(readJson(activeIndexPath(cwd)).events[EPIC].map((e) => e.id)).toEqual(['e1', 'e2', 'late']);
  expect(r.ok).toBe(true);
});

test('the final section waits for the archive lock, then re-reads the events', async () => {
  const { cwd, homeDir } = await setup();
  const file = epicMirrorPath(cwd, EPIC);
  let release;
  const held = withPathLock(file, async () => {
    await new Promise((resolve) => { release = resolve; });
    const m = readJson(file);
    m.events.push({ id: 'late' });
    fs.writeFileSync(file, JSON.stringify(m));
  });
  const p = reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree: async () => null } });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  expect(readJson(activeIndexPath(cwd)).sessions[EPIC]).toBeUndefined();
  release();
  await held;
  expect((await p).events.map((e) => e.id)).toEqual(['e1', 'e2', 'late']);
});

test('an archive that vanished during the reopen is not_found, and the new worktree is removed', async () => {
  const { cwd, homeDir } = await setup();
  const fresh = { dir: cwd, branch: 'sm-epic/epic-1', baseCwd: cwd, status: 'active' };
  const cleanupWorktree = vi.fn(async () => {});
  const createWorktree = async () => { fs.rmSync(epicMirrorPath(cwd, EPIC)); return fresh; };
  const r = await reopenEpic({ cwd, epicId: EPIC, deps: { homeDir, createWorktree, cleanupWorktree } });
  expect(r).toMatchObject({ ok: false, code: 'not_found' });
  expect(readJson(activeIndexPath(cwd)).sessions[EPIC]).toBeUndefined();
  expect(cleanupWorktree).toHaveBeenCalledWith({ cwd, dir: cwd, branch: fresh.branch, keepBranch: false });
});

test('a response event that waited on the archive lock during a reopen lands on the live chain', async () => {
  const { cwd } = await setup();
  config.addAllowedRoot(cwd);
  const file = epicMirrorPath(cwd, EPIC);
  const held = withPathLock(file, async () => {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const index = readJson(activeIndexPath(cwd));
    index.sessions[EPIC] = { id: EPIC, cwd, status: 'active' };
    index.events[EPIC] = [{ id: 'e1' }, { id: 'e2' }];
    delete index.tombstones[EPIC];
    fs.writeFileSync(activeIndexPath(cwd), JSON.stringify(index));
    fs.writeFileSync(file, JSON.stringify({ id: EPIC, cwd, status: 'active', archivedAt: null }));
  });
  const delay = () => { throw new Error('must not wait'); };
  expect(await appendResponseEventWithReason(cwd, EPIC, 'result', { allowArchived: true }, { delay })).toEqual({ ok: true });
  await held;
  const events = readJson(activeIndexPath(cwd)).events[EPIC];
  expect(events).toHaveLength(3);
  expect(events[2]).toMatchObject({ text: 'result', causedByEventId: 'e2' });
  expect(readJson(file)).not.toHaveProperty('events');
});

// ─── reopenEpicWithReason ───

function captureWindow() {
  const send = vi.fn();
  attachWindow({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } });
  return () => send.mock.calls.filter(([ch]) => ch === REOPENED_CHANNEL).map(([, p]) => p);
}
afterEach(() => attachWindow(null));

test.each([['user', 'user'], ['scheduler', 'scheduler'], [undefined, 'scheduler']])(
  'reopenEpicWithReason (by %s) writes one event and broadcasts what is on disk', async (by, expected) => {
    const { cwd, homeDir } = await setup();
    config.addAllowedRoot(cwd);
    const reopened = captureWindow();
    const r = await reopenEpicWithReason({ cwd, epicId: EPIC, reason: 'A check failed.', by, deps: { homeDir, createWorktree: async () => null } });
    expect(r).toMatchObject({ ok: true, alreadyOpen: false });
    const idx = readJson(activeIndexPath(cwd));
    expect(idx.events[EPIC]).toHaveLength(3);
    expect(idx.events[EPIC][2]).toMatchObject({
      kind: 'response', notice: 'session-reopened', text: 'A check failed.', reopenedBy: expected, causedByEventId: 'e2',
    });
    expect(REOPENED_CHANNEL).toBe('promptSessions:reopened');
    expect(reopened()).toEqual([{ cwd, epicId: EPIC, session: idx.sessions[EPIC], events: idx.events[EPIC] }]);
    expect(r.events).toEqual(idx.events[EPIC]);
  },
);

test('concurrent reopenEpicWithReason calls write one event and broadcast once', async () => {
  const { cwd, homeDir } = await setup();
  config.addAllowedRoot(cwd);
  const reopened = captureWindow();
  const deps = { homeDir, createWorktree: async () => null };
  await Promise.all(['a', 'b'].map((reason) => reopenEpicWithReason({ cwd, epicId: EPIC, reason, deps })));
  expect(readJson(activeIndexPath(cwd)).events[EPIC]).toHaveLength(3);
  expect(reopened()).toHaveLength(1);
});

test('already open or failed: no event, no broadcast', async () => {
  const appendEvent = vi.fn();
  const broadcastReopened = vi.fn();
  const open = await setup({ indexStatus: 'active' });
  expect(await reopenEpicWithReason({ cwd: open.cwd, epicId: EPIC, reason: 'x', deps: { homeDir: open.homeDir, appendEvent, broadcastReopened } }))
    .toMatchObject({ ok: true, alreadyOpen: true });
  const bad = await setup({ withTranscript: false });
  const deps = { homeDir: bad.homeDir, appendEvent, broadcastReopened };
  const plain = await reopenEpic({ cwd: bad.cwd, epicId: EPIC, deps });
  expect(plain).toMatchObject({ ok: false, code: 'transcript_missing', message: expect.any(String) });
  expect(await reopenEpicWithReason({ cwd: bad.cwd, epicId: EPIC, reason: 'x', deps })).toEqual(plain);
  expect(appendEvent).not.toHaveBeenCalled();
  expect(broadcastReopened).not.toHaveBeenCalled();
});

test('a failed event append still broadcasts the reopened session', async () => {
  const { cwd, homeDir } = await setup();
  const broadcastReopened = vi.fn();
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const r = await reopenEpicWithReason({
    cwd, epicId: EPIC, reason: 'x',
    deps: { homeDir, createWorktree: async () => null, appendEvent: async () => ({ ok: false, reason: 'error' }), broadcastReopened },
  });
  expect(r.ok).toBe(true);
  expect(broadcastReopened).toHaveBeenCalledWith(expect.objectContaining({ cwd, epicId: EPIC, events: [{ id: 'e1' }, { id: 'e2' }] }));
  expect(err).toHaveBeenCalled();
  err.mockRestore();
});
