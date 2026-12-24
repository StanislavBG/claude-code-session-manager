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

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const claudeStub = require('../../../tests/helpers/claudeStub.cjs');

let tmpHome;
let originalHome;
let executeJob;
let scheduler;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-worktree-execcwd-'));
  process.env.HOME = tmpHome;
  scheduler = require('../scheduler.cjs');
  ({ executeJob } = scheduler);
});

afterAll(() => {
  process.env.HOME = originalHome;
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

  const json = (name) => JSON.parse(fs.readFileSync(path.join(runDir, `${slug}.${name}.json`), 'utf8'));
  const history = path.join(stateDir, 'history.jsonl');
  const rows = [
    ...JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'), 'utf8')).jobs,
    ...(fs.existsSync(history) ? fs.readFileSync(history, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  ];
  return {
    repo, project, slug, runDir,
    ranIn: fs.readFileSync(cwdFile, 'utf8'),
    meta: json('meta'), supervisor: json('supervisor'),
    row: rows.find((r) => r.slug === slug),
    record: (n) => fs.readFileSync(path.join(ops, 'plan-records', EPIC, n), 'utf8'),
    artifacts: path.join(ops, 'artifacts', EPIC),
    cleanup: () => { for (const d of [repo, runDir]) fs.rmSync(d, { recursive: true, force: true }); },
  };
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
  } finally { r.cleanup(); }
}, 60_000);

test('a repo-root project still runs at the worktree top and publishes each file once', async () => {
  const r = await runProjectJob({ sub: '' });
  try {
    expect(r.ranIn).toBe(r.supervisor.worktreeDir);
    expect(r.supervisor.execCwd).toBe(r.supervisor.worktreeDir);
    expect(r.row.status).toBe('completed');
    expect(fs.readdirSync(r.artifacts).filter((n) => n.endsWith('.txt')).sort()).toEqual(['both.txt', 'launch.txt', 'top.txt']);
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

test('the sandbox and its setup/cleanup get the worktree top, not the launch folder', async () => {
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
    // Tool rules and the OS sandbox both deny writes to <worktreeDir>/.claude/environments.
    const argv = fs.readFileSync(argvFile, 'utf8');
    expect(argv).toContain(`${top}/.claude/environments`);
    expect(argv).not.toContain(`${launch}/.claude/environments`);
    const rec = JSON.parse(fs.readFileSync(path.join(runDir, `${slug}.supervisor.json`), 'utf8'));
    expect(rec).toMatchObject({ execCwd: launch, worktreeDir: top });
  } finally {
    for (const d of [main, top, runDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});
