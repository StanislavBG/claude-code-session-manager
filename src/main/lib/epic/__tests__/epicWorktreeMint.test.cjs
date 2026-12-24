/**
 * epicWorktreeMint.test.cjs — unit tests for the
 * 'promptSessions:create-worktree' IPC handler (lib/epic/epicWorktreeMint.cjs),
 * PRD 1033: the main-process entry point the renderer's approveProposed
 * fires (fire-and-forget) at the Epic proposed->active transition to create
 * its isolated git worktree.
 *
 * Exercises the handler the same way index.cjs wires it — schema validation
 * (ipcSchemas.cjs's `validated` wrapper) in front of the business logic,
 * mirroring promptSessionsCreateEpicHandler.test.cjs's pattern.
 *
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/epicWorktreeMint.test.cjs
 */

'use strict';

import { test, expect, afterEach, describe, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { schemas, validated } = require('../../../ipcSchemas.cjs');
const { createEpicWorktreeViaIpc } = require('../epicWorktreeMint.cjs');
const gitWorktree = require('../../git/gitWorktree.cjs');
const config = require('../../../config.cjs');

const handler = validated(schemas.promptSessionsCreateWorktree, ({ cwd, epicId }) => createEpicWorktreeViaIpc(cwd, epicId));

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'initial'], dir);
}

const tmpDirs = [];
afterEach(async () => {
  gitWorktree._resetActiveWorktreeCountForTests('epic', 0);
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    try { await gitWorktree.reconcileWorktreesOnBoot([d], { kind: 'epic' }); } catch { /* ignore */ }
    await fsp.rm(d, { recursive: true, force: true });
  }
});

async function mkRepoCwd() {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemint-'));
  initRepo(cwd);
  config.addAllowedRoot(cwd);
  tmpDirs.push(cwd);
  return cwd;
}

test('a valid request creates the Epic worktree and returns the field shape ready to persist', async () => {
  const cwd = await mkRepoCwd();
  const result = await handler(null, { cwd, epicId: 'epic-mint-1' });

  expect(result).not.toBeNull();
  expect(result.branch).toBe('sm-epic/epic-mint-1');
  expect(result.baseCwd).toBe(cwd);
  expect(result.status).toBe('active');
  expect(fs.existsSync(result.dir)).toBe(true);
  expect(fs.existsSync(path.join(result.dir, 'README.md'))).toBe(true);
});

test('a non-git cwd resolves to null rather than throwing (Epic proceeds unisolated)', async () => {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemint-nongit-'));
  config.addAllowedRoot(cwd);
  tmpDirs.push(cwd);

  const result = await handler(null, { cwd, epicId: 'epic-mint-2' });
  expect(result).toBeNull();
});

test('a dirty base tree still creates the worktree, carrying the uncommitted edit in rather than falling back unisolated', async () => {
  const cwd = await mkRepoCwd();
  fs.writeFileSync(path.join(cwd, 'README.md'), 'uncommitted tracked edit\n', 'utf8');

  const result = await handler(null, { cwd, epicId: 'epic-mint-3' });
  expect(result).not.toBeNull();
  expect(fs.readFileSync(path.join(result.dir, 'README.md'), 'utf8')).toBe('uncommitted tracked edit\n');
  expect(fs.readFileSync(path.join(cwd, 'README.md'), 'utf8')).toBe('uncommitted tracked edit\n');
});

test('SM_EPIC_WORKTREE_DISABLE=1 resolves to null rather than throwing', async () => {
  const cwd = await mkRepoCwd();
  const original = process.env.SM_EPIC_WORKTREE_DISABLE;
  process.env.SM_EPIC_WORKTREE_DISABLE = '1';
  try {
    const result = await handler(null, { cwd, epicId: 'epic-mint-4' });
    expect(result).toBeNull();
  } finally {
    if (original === undefined) delete process.env.SM_EPIC_WORKTREE_DISABLE;
    else process.env.SM_EPIC_WORKTREE_DISABLE = original;
  }
});

test('a cwd outside every allowed root is rejected before anything is created', async () => {
  const unregistered = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemint-unregistered-'));
  initRepo(unregistered);
  tmpDirs.push(unregistered);

  await expect(handler(null, { cwd: unregistered, epicId: 'epic-mint-5' })).rejects.toThrow(/outside allowed boundaries/);
});

test('a request missing epicId is rejected by ipcSchemas validation', async () => {
  const cwd = await mkRepoCwd();
  expect(() => handler(null, { cwd })).toThrow();
});

describe('pending mint registry', () => {
  const { awaitPendingEpicWorktree, hasPendingEpicWorktree, __resetPendingForTests } = require('../epicWorktreeMint.cjs');
  afterEach(() => { vi.restoreAllMocks(); __resetPendingForTests(); });

  test('registers synchronously, resolves the mint result, and clears once settled', async () => {
    const cwd = await mkRepoCwd();
    const p = createEpicWorktreeViaIpc(cwd, 'epic-pend-1');
    const awaited = awaitPendingEpicWorktree(cwd, 'epic-pend-1');
    const [result, viaAwait] = await Promise.all([p, awaited]);
    expect(result).not.toBeNull();
    expect(viaAwait).toEqual(result);
    expect(await awaitPendingEpicWorktree(cwd, 'epic-pend-1')).toBeNull();
  });

  test('hasPendingEpicWorktree is true only while a mint is in flight', async () => {
    const cwd = await mkRepoCwd();
    expect(hasPendingEpicWorktree(cwd, 'epic-has-1')).toBe(false);
    const p = createEpicWorktreeViaIpc(cwd, 'epic-has-1');
    expect(hasPendingEpicWorktree(cwd, 'epic-has-1')).toBe(true);
    expect(hasPendingEpicWorktree(cwd, 'epic-other')).toBe(false);
    await p;
    await new Promise((r) => setTimeout(r, 0));
    expect(hasPendingEpicWorktree(cwd, 'epic-has-1')).toBe(false);
    expect(hasPendingEpicWorktree(undefined, undefined)).toBe(false);
  });

  test('nothing pending resolves null at once', async () => {
    expect(await awaitPendingEpicWorktree('/nowhere', 'epic-none')).toBeNull();
  });

  test('a mint slower than timeoutMs resolves null and logs once', async () => {
    const cwd = await mkRepoCwd();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(gitWorktree, 'createEpicWorktree');
    const p = createEpicWorktreeViaIpc(cwd, 'epic-pend-2');
    expect(await awaitPendingEpicWorktree(cwd, 'epic-pend-2', { timeoutMs: 0 })).toBeNull();
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('pending mint timed out')).length).toBe(1);
    await p;
  });
});

describe('restored-session Epics stay in the project checkout', () => {
  const { hasPendingEpicWorktree, __resetPendingForTests } = require('../epicWorktreeMint.cjs');
  const { activeIndexPath } = require('../epicMint.cjs');
  const { epicMirrorPath } = require('../epicStatusMirror.cjs');
  afterEach(() => { vi.restoreAllMocks(); __resetPendingForTests(); });

  function seedIndex(cwd, { sessions = {}, tombstones = {} } = {}) {
    fs.mkdirSync(path.dirname(activeIndexPath(cwd)), { recursive: true });
    fs.writeFileSync(activeIndexPath(cwd), JSON.stringify({ sessions, events: {}, tombstones }));
  }

  test('createEpicWorktree is not called for a restored Epic and is called for a normal one', async () => {
    const cwd = await mkRepoCwd();
    seedIndex(cwd, {
      sessions: {
        'epic-restored-1': { id: 'epic-restored-1', cwd, status: 'proposed', restoredSession: true },
        'epic-normal-1': { id: 'epic-normal-1', cwd, status: 'proposed' },
      },
    });
    const create = vi.spyOn(gitWorktree, 'createEpicWorktree');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const pending = handler(null, { cwd, epicId: 'epic-restored-1' });
    expect(hasPendingEpicWorktree(cwd, 'epic-restored-1')).toBe(true);
    expect(await pending).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[epicWorktreeMint] epic-restored-1: not isolated (restored-session)');
    expect(git(['branch', '--list', 'sm-epic/epic-restored-1'], cwd).trim()).toBe('');
    await new Promise((r) => setTimeout(r, 0));
    expect(hasPendingEpicWorktree(cwd, 'epic-restored-1')).toBe(false);

    const normal = await handler(null, { cwd, epicId: 'epic-normal-1' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ cwd, epicId: 'epic-normal-1' });
    expect(normal).not.toBeNull();
    expect(normal.branch).toBe('sm-epic/epic-normal-1');
    expect(fs.existsSync(normal.dir)).toBe(true);
  });

  test('reopening a completed restored Epic leaves worktree unset: archived out of the index, its own record carries the flag', async () => {
    const { reopenEpic } = require('../epicReopen.cjs');
    const { encodeCwd } = require('../../util/encodeCwd.cjs');
    const { __resetCacheForTests } = require('../epicTranscriptPath.cjs');
    __resetCacheForTests();
    const cwd = await mkRepoCwd();
    const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemint-home-'));
    tmpDirs.push(homeDir);
    const epicId = 'epic-restored-reopen';
    const sid = 'sid-restored-reopen';
    const transcript = path.join(homeDir, '.claude', 'projects', encodeCwd(cwd), `${sid}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"a":1}\n');
    // Completion tombstones the Epic out of active-index.json; the full record
    // lives only in its prompt-sessions/<id>.json archive when reopen mints.
    seedIndex(cwd, { tombstones: { [epicId]: 'iso' } });
    const session = { id: epicId, cwd, claudeSessionId: sid, status: 'completed', completedAt: 'x', restoredSession: true };
    fs.writeFileSync(epicMirrorPath(cwd, epicId), JSON.stringify({ session, events: [], status: 'completed', archivedAt: 'z', transcriptRef: 'r' }));
    const create = vi.spyOn(gitWorktree, 'createEpicWorktree');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // No deps.createWorktree: provisionWorktree goes through the real createEpicWorktreeViaIpc.
    const r = await reopenEpic({ cwd, epicId, deps: { homeDir } });
    expect(r.session && r.session.worktree).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(r.session.restoredSession).toBe(true);
    expect(JSON.parse(fs.readFileSync(activeIndexPath(cwd), 'utf8')).sessions[epicId]).not.toHaveProperty('worktree');
    expect(git(['branch', '--list', `sm-epic/${epicId}`], cwd).trim()).toBe('');
  });
});

describe('a project that is a subfolder of a larger repo', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const NOT_COMMITTED = 'not isolated (project folder is not committed in its repo)';

  /** Repo with a committed packages/app holding an ignored node_modules and .venv. */
  async function mkSubfolderRepo() {
    const repo = await mkRepoCwd();
    const app = path.join(repo, 'packages', 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'app.txt'), 'app\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.venv/\n');
    git(['add', 'packages', '.gitignore'], repo);
    git(['commit', '-q', '-m', 'app'], repo);
    fs.mkdirSync(path.join(app, 'node_modules', 'dep'), { recursive: true });
    fs.mkdirSync(path.join(app, '.venv'));
    return { repo, app };
  }

  test('committed subfolder: subdir is recorded, deps are linked there, status stays clean, reuse syncs there', async () => {
    const { app } = await mkSubfolderRepo();
    const result = await handler(null, { cwd: app, epicId: 'epic-sub-1' });
    expect(result.subdir).toBe('packages/app');
    expect(result.baseCwd).toBe(app);
    // dir stays the top of the repo's copy.
    expect(fs.existsSync(path.join(result.dir, 'README.md'))).toBe(true);
    const wtApp = path.join(result.dir, 'packages', 'app');
    expect(fs.readlinkSync(path.join(wtApp, 'node_modules', 'dep'))).toBe(path.join(app, 'node_modules', 'dep'));
    expect(fs.readlinkSync(path.join(wtApp, '.venv'))).toBe(path.join(app, '.venv'));
    expect(fs.existsSync(path.join(result.dir, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(result.dir, '.venv'))).toBe(false);
    expect(git(['status', '--porcelain'], result.dir)).toBe('');

    fs.mkdirSync(path.join(app, 'node_modules', 'later'));
    const again = await handler(null, { cwd: app, epicId: 'epic-sub-1' });
    expect(again.dir).toBe(result.dir);
    expect(again.subdir).toBe('packages/app');
    expect(fs.readlinkSync(path.join(wtApp, 'node_modules', 'later'))).toBe(path.join(app, 'node_modules', 'later'));
    expect(git(['status', '--porcelain'], result.dir)).toBe('');
  });

  test('repo root: no subdir key, deps linked at the worktree top', async () => {
    const { repo } = await mkSubfolderRepo();
    fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
    const result = await handler(null, { cwd: repo, epicId: 'epic-sub-root' });
    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty('subdir');
    expect(fs.readlinkSync(path.join(result.dir, 'node_modules', 'dep'))).toBe(path.join(repo, 'node_modules', 'dep'));
    expect(git(['status', '--porcelain'], result.dir)).toBe('');
  });

  test('uncommitted subfolder: null, no worktree, no branch, one log line', async () => {
    const repo = await mkRepoCwd();
    const cwd = path.join(repo, 'packages', 'new');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'x.txt'), 'x\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await handler(null, { cwd, epicId: 'epic-sub-2' })).toBeNull();
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('epic-sub-2'));
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith(NOT_COMMITTED)).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'], repo).match(/^worktree /gm)).toHaveLength(1);
    expect(git(['branch', '--list', 'sm-epic/*'], repo).trim()).toBe('');
  });

  test('a subfolder reached through a symlink records its path in the repo', async () => {
    const { app } = await mkSubfolderRepo();
    const linkRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemint-link-'));
    config.addAllowedRoot(linkRoot);
    const link = path.join(linkRoot, 'my-app');
    fs.symlinkSync(app, link, 'dir');
    try {
      const result = await handler(null, { cwd: link, epicId: 'epic-sub-3' });
      expect(result.subdir).toBe('packages/app');
      expect(result.baseCwd).toBe(link);
      expect(fs.existsSync(path.join(result.dir, 'packages', 'app', 'node_modules', 'dep'))).toBe(true);
      expect(git(['status', '--porcelain'], result.dir)).toBe('');
    } finally {
      await fsp.rm(linkRoot, { recursive: true, force: true });
    }
  });

  test('a repo with no commits resolves to null without the not-committed line', async () => {
    const repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-epicworktreemint-unborn-'));
    config.addAllowedRoot(repo);
    tmpDirs.push(repo);
    git(['init', '-q'], repo);
    const cwd = path.join(repo, 'packages', 'app');
    fs.mkdirSync(cwd, { recursive: true });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await handler(null, { cwd, epicId: 'epic-sub-4' })).toBeNull();
    expect(log.mock.calls.some((c) => String(c[0]).includes(NOT_COMMITTED))).toBe(false);
  });
});
