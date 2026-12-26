/**
 * scheduler-worktree-exec-cwd.test.cjs — PRD 994, LOAD-BEARING acceptance
 * criterion: when a job is isolated into a worktree, its PRD file, queue
 * state, and run logs must still resolve to the MAIN tree, never the
 * worktree — `session-manager-operations/` is resolved from a `cwd` param
 * (lib/prd/prdLocations.cjs), so a naive cwd swap would give the job a
 * different, empty ops root and orphan its own PRD.
 *
 * Drives executeJob's real `execCwd` parameter (the 5th arg scheduler.cjs
 * passes when a worktree was created) with a stub `claude` binary, proving:
 *   1. the child process's OWN cwd is the worktree dir (execCwd) — verified
 *      by having the stub write a marker file to `process.cwd()`;
 *   2. the PRD source is still found via job.cwd (the main tree) even though
 *      the worktree dir has no PRD file in it at all;
 *   3. the run's meta.json still records job.cwd, not the worktree dir.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-worktree-exec-cwd.test.cjs
 */

'use strict';

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { BUILTIN_ENVIRONMENTS } = require('../lib/claude/environmentProfiles.cjs');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

let tmpHome;
let originalHome;
let executeJob;
let scheduler;
let stubBin;
const savedEnv = {};

beforeAll(() => {
  originalHome = process.env.HOME;
  // The scheduler probes its OS-sandbox binaries once per process, so stubs go on PATH before the
  // first spawn: every job here gets an os-sandbox policy whatever the host has installed.
  for (const k of ['PATH', 'SM_ENVIRONMENT_ENFORCEMENT', 'SM_JOB_SANDBOX']) savedEnv[k] = process.env[k];
  stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-sandbox-bins-'));
  for (const name of ['bwrap', 'socat', 'sandbox-exec']) {
    fs.writeFileSync(path.join(stubBin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  process.env.PATH = `${stubBin}${path.delimiter}${process.env.PATH}`;
  process.env.SM_ENVIRONMENT_ENFORCEMENT = 'enforce';
  delete process.env.SM_JOB_SANDBOX;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-worktree-execcwd-'));
  process.env.HOME = tmpHome;
  scheduler = require('../scheduler.cjs');
  ({ executeJob } = scheduler);
});

afterAll(() => {
  process.env.HOME = originalHome;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(stubBin, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.SM_CLAUDE_BIN;
});

// Stub `claude` binary: writes a marker file into its OWN process.cwd() (proving
// where it actually ran), captures the '-p' prompt, then emits a stream-json
// success result and exits 0.
function writeClaudeStub() {
  return claudeStub.writeClaudeStub({ body: `
    const fs = require('fs');
    const path = require('path');
    fs.writeFileSync(path.join(process.cwd(), 'ran-here.marker'), 'yes', 'utf8');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
    process.exit(0);
  ` });
}

test('executeJob spawns the child in execCwd (worktree) while resolving the PRD from job.cwd (main tree)', async () => {
  const mainCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-worktree-main-'));
  const worktreeCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-worktree-exec-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-worktree-run-'));

  try {
    const slug = `994-test-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
    const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
    fs.mkdirSync(prdsDir, { recursive: true });
    const bodyText = 'Do the isolated-worktree thing.';
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), bodyText, 'utf8');

    process.env.SM_CLAUDE_BIN = writeClaudeStub();

    const job = { slug, cwd: mainCwd };
    const result = await executeJob(job, runDir, mainCwd, () => Promise.resolve(), worktreeCwd);

    expect(result.exitCode).toBe(0);

    // 1. The child process really ran with cwd = worktreeCwd, not mainCwd.
    expect(fs.existsSync(path.join(worktreeCwd, 'ran-here.marker'))).toBe(true);
    expect(fs.existsSync(path.join(mainCwd, 'ran-here.marker'))).toBe(false);

    // 2. The PRD source itself is untouched — resolved via job.cwd, not execCwd.
    const onDiskPrd = fs.readFileSync(path.join(prdsDir, `${slug}.md`), 'utf8');
    expect(onDiskPrd).toBe(bodyText);

    // 3. The run's meta.json records job.cwd (the main tree), not the worktree.
    const metaPath = path.join(runDir, `${slug}.meta.json`);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    expect(meta.cwd).toBe(mainCwd);
  } finally {
    fs.rmSync(mainCwd, { recursive: true, force: true });
    fs.rmSync(worktreeCwd, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('executeJob falls back to job.cwd for the spawn cwd when no execCwd is supplied (unchanged behaviour)', async () => {
  const mainCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-worktree-fallback-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-worktree-run2-'));
  try {
    const slug = `994-test-fallback-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
    const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
    fs.mkdirSync(prdsDir, { recursive: true });
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'no worktree here', 'utf8');
    process.env.SM_CLAUDE_BIN = writeClaudeStub();

    const job = { slug, cwd: mainCwd };
    const result = await executeJob(job, runDir, mainCwd, () => Promise.resolve());

    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(mainCwd, 'ran-here.marker'))).toBe(true);
  } finally {
    fs.rmSync(mainCwd, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test('a refused host named in the FAIL reason is found above the last 16 KB of the log', async () => {
  const mainCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-denied-host-'));
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-denied-host-run-'));
  try {
    const slug = `6914-denied-host-${process.pid}`;
    const prdsDir = path.join(mainCwd, 'session-manager-operations', 'scheduler', 'prds');
    fs.mkdirSync(prdsDir, { recursive: true });
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'fetch a page', 'utf8');
    const deny = 'deny network-outbound x.example.org:443 (host is not on the allow list)';
    process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
      const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: {} }] } });
      say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: '<sandbox_violations>\\n${deny}\\n</sandbox_violations>' }] } });
      for (let i = 0; i < 40; i++) say({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
      say({ type: 'result', subtype: 'success', result: 'SCHEDULER_VERDICT: FAIL x.example.org is refused' });
    ` });
    const result = await executeJob({ slug, cwd: mainCwd }, runDir, mainCwd, () => Promise.resolve());
    expect(fs.statSync(path.join(runDir, `${slug}.log`)).size).toBeGreaterThan(2 * 16384);
    expect(result.sandboxLimit?.kind).toBe('network-allowlist');
    expect(result.sandboxLimit.evidence).toBe(deny);
  } finally {
    fs.rmSync(mainCwd, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

// ─── spawnJob end to end: project in a subfolder of a larger repo (fb_my0pb2pc_fgclv9ow) ───

const EPIC = 'test-fixture-epic';
const OPS = 'session-manager-operations';
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });

// The stub records where it ran, writes plan records + artifacts relative to its
// cwd and to the repo top, and commits one file at each of the two places.
function writeJobStub(cwdFile) {
  return claudeStub.writeClaudeStub({
    allowCommitUnder: fs.realpathSync(process.env.SM_WORKTREE_ROOT || os.tmpdir()),
    body: `
    const fs = require('fs');
    const path = require('path');
    const here = process.cwd();
    fs.writeFileSync(${JSON.stringify(cwdFile)}, here, 'utf8');
    fs.writeFileSync(${JSON.stringify(`${cwdFile}.argv`)}, JSON.stringify(process.argv), 'utf8');
    if (here.includes('session-manager-job-worktrees')) {
      const top = runGit(['rev-parse', '--show-toplevel']).trim();
      const put = (root, rel, text) => {
        const f = path.join(root, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, text);
      };
      const rec = '${OPS}/plan-records/${EPIC}/';
      put(top, rec + 'top.md', 'top');
      put(top, rec + 'both.md', 'from top');
      put(here, rec + 'launch.md', 'launch');
      put(here, rec + 'both.md', 'from launch');
      put(top, 'out/top.txt', 'top');
      put(top, 'out/both.txt', 'from top');
      put(here, 'out/launch.txt', 'launch');
      put(here, 'out/both.txt', 'from launch');
      put(here, 'done-here.txt', 'x');
      put(top, 'done-top.txt', 'x');
      runGit(['add', path.join(here, 'done-here.txt'), path.join(top, 'done-top.txt')]);
      runGit(['commit', '-q', '-m', 'job commit']);
    }
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok\\nSCHEDULER_VERDICT: PASS' }) + '\\n');
    process.exit(0);
  ` });
}

async function runProjectJob({ sub, commitProject = true }) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-subfolder-repo-')));
  const project = sub ? path.join(repo, sub) : repo;
  git(['init', '-q'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), `out/\n${OPS}/\n`);
  fs.mkdirSync(project, { recursive: true });
  if (commitProject) fs.writeFileSync(path.join(project, 'a.txt'), 'a\n');
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);
  if (!commitProject) fs.writeFileSync(path.join(project, 'a.txt'), 'a\n');

  // A repo without a hooks folder: the prepare step must create it.
  fs.rmSync(path.join(repo, '.git', 'hooks'), { recursive: true, force: true });

  const transcripts = path.join(tmpHome, '.claude', 'projects', `fake-${path.basename(repo)}`);
  fs.mkdirSync(transcripts, { recursive: true });
  fs.writeFileSync(path.join(transcripts, 't.jsonl'), JSON.stringify({ cwd: project }) + '\n');

  const slug = `6366-sub-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  // Session Manager resolves a subfolder project's ops root to its repo root.
  const ops = path.join(repo, OPS);
  const prdsDir = path.join(ops, 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'subfolder job', 'utf8');
  const stateDir = path.join(ops, 'scheduler', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const artifactPaths = ['out/launch.txt', 'out/top.txt', 'out/both.txt'];
  fs.writeFileSync(path.join(stateDir, 'queue.json'), JSON.stringify({ jobs: [{ slug, status: 'pending', cwd: project, epicId: EPIC }] }));

  const cwdFile = path.join(tmpHome, `cwd-${slug}`);
  process.env.SM_CLAUDE_BIN = writeJobStub(cwdFile);
  const runDir = path.join(tmpHome, '.claude', 'session-manager', 'scheduled-plans', 'runs', `run-${slug}`);
  fs.mkdirSync(runDir, { recursive: true });
  await scheduler.spawnJob({ slug, cwd: project, epicId: EPIC, artifactPaths }, `run-${slug}`, runDir, project);

  const argv = JSON.parse(fs.readFileSync(`${cwdFile}.argv`, 'utf8'));
  const settings = argv.map((a) => { try { return JSON.parse(a); } catch { return null; } }).find((v) => v && v.sandbox);
  const json = (name) => JSON.parse(fs.readFileSync(path.join(runDir, `${slug}.${name}.json`), 'utf8'));
  const history = path.join(stateDir, 'history.jsonl');
  const rows = [
    ...JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8')).jobs,
    ...(fs.existsSync(history) ? fs.readFileSync(history, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  ];
  return {
    repo, project, slug, runDir, settings,
    ranIn: fs.readFileSync(cwdFile, 'utf8'),
    meta: json('meta'), supervisor: json('supervisor'),
    row: rows.find((r) => r.slug === slug),
    record: (n) => fs.readFileSync(path.join(ops, 'plan-records', EPIC, n), 'utf8'),
    artifacts: path.join(ops, 'artifacts', EPIC),
    cleanup: () => { for (const d of [repo, runDir]) fs.rmSync(d, { recursive: true, force: true }); },
  };
}

// The policy protects the hooks and config of the git dir it lets the job write to.
function expectGitDirProtected(settings, gitDir) {
  const { denyWrite } = settings.sandbox.filesystem;
  expect(denyWrite).toEqual(expect.arrayContaining([`${gitDir}/hooks`, `${gitDir}/config`]));
  expect(settings.permissions.deny).toEqual(expect.arrayContaining([
    `Edit(/${gitDir}/hooks/**)`, `Write(/${gitDir}/hooks/**)`, `Edit(/${gitDir}/config)`, `Write(/${gitDir}/config)`,
  ]));
  expect(fs.statSync(path.join(gitDir, 'hooks')).isDirectory()).toBe(true);
}

test('a committed subfolder project: the job runs in <dir>/<subdir>, git steps keep the top, both folders are harvested', async () => {
  const r = await runProjectJob({ sub: 'packages/app' });
  try {
    const top = r.supervisor.worktreeDir;
    expect(path.basename(top)).toBe(r.slug);
    expect(r.supervisor.execCwd).toBe(path.join(top, 'packages/app'));
    expect(r.ranIn).toBe(path.join(top, 'packages/app'));
    // PRD, queue and run logs stay on the main tree.
    expect(r.meta.cwd).toBe(r.project);
    expect(r.supervisor.cwd).toBe(r.project);
    expect(fs.existsSync(path.join(r.runDir, `${r.slug}.log`))).toBe(true);
    expect(r.row.status).toBe('completed');
    expect(r.row.worktreeFallbackReason).toBeUndefined();
    // The commit reached outside the launch folder and landed; the checkout is gone.
    expect(fs.existsSync(path.join(r.project, 'done-here.txt'))).toBe(true);
    expect(fs.existsSync(path.join(r.repo, 'done-top.txt'))).toBe(true);
    expect(fs.existsSync(top)).toBe(false);
    expect(['launch.md', 'top.md', 'both.md'].map(r.record)).toEqual(['launch', 'top', 'from launch']);
    expect(fs.readdirSync(r.artifacts).filter((n) => n.endsWith('.txt')).sort()).toEqual(['both.txt', 'launch.txt', 'top.txt']);
    expect(fs.readFileSync(path.join(r.artifacts, 'both.txt'), 'utf8')).toBe('from launch');
    // The repo's real git folder is writable, its hooks and config are not.
    const { allowWrite, denyWrite } = r.settings.sandbox.filesystem;
    expect(allowWrite).toContain(path.join(r.repo, '.git'));
    expectGitDirProtected(r.settings, path.join(r.repo, '.git'));
    // Nothing is listed (so nothing is created) under the project's own, absent .git.
    expect(denyWrite.filter((d) => d.startsWith(path.join(r.project, '.git')))).toEqual([]);
    expect(fs.existsSync(path.join(r.project, '.git'))).toBe(false);
    for (const d of [top, path.join(top, 'packages/app')]) expect(denyWrite).toContain(path.join(d, '.claude/environments'));
  } finally { r.cleanup(); }
}, 60_000);

test('a repo-root project still runs at the worktree top and publishes each file once', async () => {
  const r = await runProjectJob({ sub: '' });
  try {
    expect(r.ranIn).toBe(r.supervisor.worktreeDir);
    expect(r.supervisor.execCwd).toBe(r.supervisor.worktreeDir);
    expect(r.row.status).toBe('completed');
    expect(fs.readdirSync(r.artifacts).filter((n) => n.endsWith('.txt')).sort()).toEqual(['both.txt', 'launch.txt', 'top.txt']);
    const { allowWrite } = r.settings.sandbox.filesystem;
    expect(allowWrite.filter((d) => /\.git$/.test(d))).toEqual([path.join(r.repo, '.git')]);
    // The profile's roots plus the run's artifacts folder: no extra entry.
    expect(allowWrite).toHaveLength(BUILTIN_ENVIRONMENTS['headless-default'].writeRoots.length + 1);
    expectGitDirProtected(r.settings, path.join(r.repo, '.git'));
  } finally { r.cleanup(); }
}, 60_000);

test('an uncommitted subfolder project runs in place and is never deferred', async () => {
  const r = await runProjectJob({ sub: 'app', commitProject: false });
  try {
    expect(r.ranIn).toBe(r.project);
    expect(r.supervisor.worktreeDir).toBe(null);
    expect(r.row.status).not.toBe('pending');
    expect(r.row.heldReason).toBeUndefined();
    expect(r.row.worktreeFallbackReason).toMatch(/project folder is not committed in its repo/);
  } finally { r.cleanup(); }
}, 60_000);

test('the sandbox gets the worktree top and protects the environments folder of both the top and the launch folder', async () => {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-top-main-'));
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-top-wt-'));
  const launch = path.join(top, 'app');
  fs.mkdirSync(launch);
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  const runDir = fs.mkdtempSync(path.join(tmpHome, '.claude', 'sm-top-run-'));
  try {
    const slug = `6366-sandbox-${process.pid}`;
    const prdsDir = path.join(main, OPS, 'scheduler', 'prds');
    fs.mkdirSync(prdsDir, { recursive: true });
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), 'x', 'utf8');
    const argvFile = path.join(tmpHome, 'argv.json');
    process.env.SM_CLAUDE_BIN = claudeStub.writeClaudeStub({ body: `
      require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv));
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');
    ` });
    await executeJob({ slug, cwd: main }, runDir, main, () => Promise.resolve(), launch, null, null, null, null, true, null, top);
    const argv = fs.readFileSync(argvFile, 'utf8');
    for (const dir of [`${top}/.claude/environments`, `${launch}/.claude/environments`]) {
      expect(argv).toContain(`Write(/${dir}/**)`);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    }
    // `main` is in no repo: the policy keeps its profile roots and names no hooks folder.
    expect(argv).toContain(`${main}/.git`);
    expect(argv).not.toContain('.git/hooks');
    const rec = JSON.parse(fs.readFileSync(path.join(runDir, `${slug}.supervisor.json`), 'utf8'));
    expect(rec).toMatchObject({ execCwd: launch, worktreeDir: top });
  } finally {
    for (const d of [main, top, runDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('resolveJobGitCommonDir', () => {
  let dir;
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-common-dir-'))); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const initRepo = () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'packages/app'), { recursive: true });
    git(['init', '-q'], repo);
    return repo;
  };

  test('repo root, plain or through a symlink: the project\'s own .git spelling', async () => {
    const repo = initRepo();
    const link = path.join(dir, 'link');
    fs.symlinkSync(repo, link);
    expect(await scheduler.resolveJobGitCommonDir(repo)).toBe(path.join(repo, '.git'));
    expect(await scheduler.resolveJobGitCommonDir(link)).toBe(path.join(link, '.git'));
  });

  test('a subfolder, plain or through a symlink: the repo\'s real .git', async () => {
    const repo = initRepo();
    const link = path.join(dir, 'app-link');
    fs.symlinkSync(path.join(repo, 'packages/app'), link);
    expect(await scheduler.resolveJobGitCommonDir(path.join(repo, 'packages/app'))).toBe(path.join(repo, '.git'));
    expect(await scheduler.resolveJobGitCommonDir(link)).toBe(path.join(repo, '.git'));
  });

  test('a linked worktree: the common dir of its main checkout', async () => {
    const repo = initRepo();
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'], repo);
    const wt = path.join(dir, 'wt');
    git(['worktree', 'add', '-q', '--detach', wt], repo);
    expect(await scheduler.resolveJobGitCommonDir(wt)).toBe(path.join(repo, '.git'));
  });

  test('no repo, a missing folder or a failing git: null, never a throw', async () => {
    expect(await scheduler.resolveJobGitCommonDir(dir)).toBe(null);
    expect(await scheduler.resolveJobGitCommonDir(path.join(dir, 'nope'))).toBe(null);
    expect(await scheduler.resolveJobGitCommonDir(initRepo(), async () => { throw new Error('git'); })).toBe(null);
    expect(await scheduler.resolveJobGitCommonDir(dir, async () => '\n')).toBe(null);
  });
});
