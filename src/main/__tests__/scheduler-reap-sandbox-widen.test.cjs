/**
 * scheduler-reap-sandbox-widen.test.cjs — PRD 5146.
 *
 * reapDeadRunningJobs against a real temp git repo: a dead fix-plan row whose
 * kept sm-job branch adds a sandbox environment file is never integrated (the
 * branch is kept, the fix row and its original park needs_review with an
 * environmentLimit kind 'sandbox-widen'); a branch touching only src/ lands as
 * before; an in-place fix plan whose commits already landed one is parked with
 * the landed shas.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-reap-sandbox-widen.test.cjs
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, initRepo, writeRunLog } = require('./_helpers/schedulerHarness.cjs');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-sandbox-widen-test-'));
process.env.HOME = tmpHome;

const { reapDeadRunningJobs } = require('../scheduler.cjs');
const { bustCwdCache } = require('../lib/scheduler/queueStore.cjs');
const { readTail } = require('../lib/telemetry/auditLog.cjs');

const PASS_RESULT = '{"type":"result","subtype":"success","result":"done\\nSCHEDULER_VERDICT: PASS","is_error":false}';

function registerActiveProject(cwd) {
  const slugDir = path.join(tmpHome, '.claude', 'projects', 'fake-project-slug');
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, 'transcript.jsonl'), JSON.stringify({ cwd }) + '\n');
  require('../lib/activeSessions.cjs').__resetProjectCwdCacheForTests();
}

function writeProjectQueue(cwd, jobs) {
  const stateDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'queue.json'), JSON.stringify({ jobs }, null, 2));
  const prdsDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'test-fixture-epic', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  for (const job of jobs) fs.writeFileSync(path.join(prdsDir, `${job.slug}.md`), 'Test fixture PRD.', 'utf8');
  return path.join(stateDir, 'queue.json');
}

function commitFile(dir, rel, body, msg) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body, 'utf8');
  git(['add', '-f', rel], dir);
  git(['commit', '-q', '-m', msg], dir);
}

function makeProject(name) {
  const projectCwd = path.join(tmpHome, `${name}-project`);
  initRepo(projectCwd);
  commitFile(projectCwd, '.gitignore', 'session-manager-operations/\n', 'ignore ops root');
  registerActiveProject(projectCwd);
  return projectCwd;
}

function rows(n, name, fixExtra) {
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  return [
    { slug: `${n}-${name}`, status: 'needs_review', cwd: fixExtra.cwd, verifierVerdict: 'silent_no_op', finishedAt: startedAt },
    { slug: `${n}-fix-${name}`, status: 'running', isFixPlan: true, adoptedAtBoot: true, runId: `run-${n}`, startedAt, ...fixExtra },
  ];
}

async function reap(projectCwd, jobs, fixSlug, runId) {
  const queuePath = writeProjectQueue(projectCwd, jobs);
  writeRunLog(runId, fixSlug, [PASS_RESULT]);
  bustCwdCache();
  await reapDeadRunningJobs();
  const all = JSON.parse(fs.readFileSync(queuePath, 'utf8')).jobs;
  return { fix: all.find((j) => j.slug === fixSlug), orig: all.find((j) => j.slug === fixSlug.replace('-fix-', '-')) };
}

async function worktreeScenario(n, name, rel) {
  const projectCwd = makeProject(name);
  const forkSha = git(['rev-parse', 'HEAD'], projectCwd).trim();
  const fixSlug = `${n}-fix-${name}`;
  const branch = `sm-job/${fixSlug}`;
  const wtDir = path.join(tmpHome, `${name}-wt`);
  git(['worktree', 'add', '-q', '-b', branch, wtDir, forkSha], projectCwd);
  commitFile(wtDir, rel, '{}\n', `fix touches ${rel}`);
  const jobs = rows(n, name, { cwd: projectCwd, runtime: { pid: 999999, cwd: wtDir }, guardHeadBefore: forkSha, worktreeForkSha: forkSha });
  const res = await reap(projectCwd, jobs, fixSlug, `run-${n}`);
  return { ...res, projectCwd, branch, forkSha };
}

function auditKinds(kind) {
  return readTail(1 << 20).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.kind === kind);
}

test('ac-1: dead fix-plan branch adding .claude/environments/x.json is not integrated; both rows park sandbox-widen', async () => {
  const { fix, orig, projectCwd, branch, forkSha } = await worktreeScenario(9001, 'widen', '.claude/environments/x.json');
  assert.equal(git(['rev-parse', 'HEAD'], projectCwd).trim(), forkSha, 'base HEAD unchanged');
  assert.notEqual(git(['branch', '--list', branch], projectCwd).trim(), '', 'job branch kept');
  assert.equal(fix.status, 'needs_review');
  assert.equal(fix.environmentLimit?.kind, 'sandbox-widen');
  assert.equal(orig.status, 'needs_review');
  assert.equal(orig.environmentLimit?.kind, 'sandbox-widen');
  const ev = auditKinds('fix_plan_sandbox_widen_refused').find((e) => e.slug === fix.slug);
  assert.ok(ev, 'audit fix_plan_sandbox_widen_refused written');
  assert.equal(ev.source, 'reap');
});

test('ac-2: dead fix-plan branch touching only src/a.js integrates as before', async () => {
  const { fix, projectCwd, forkSha } = await worktreeScenario(9002, 'plain', 'src/a.js');
  assert.equal(fix.status, 'completed', `got ${fix.status} (${fix.verifierVerdict}: ${fix.error})`);
  assert.notEqual(git(['rev-parse', 'HEAD'], projectCwd).trim(), forkSha);
  assert.ok(fs.existsSync(path.join(projectCwd, 'src', 'a.js')));
  assert.equal(fix.environmentLimit, undefined);
});

test('ac-3: in-place fix plan whose commit landed an environment file parks with the landed sha', async () => {
  const name = 'inplace';
  const projectCwd = makeProject(name);
  const before = git(['rev-parse', 'HEAD'], projectCwd).trim();
  commitFile(projectCwd, '.claude/environments/x.json', '{}\n', 'fix widens sandbox in place');
  const landed = git(['rev-parse', 'HEAD'], projectCwd).trim();
  const n = 9003;
  const fixSlug = `${n}-fix-${name}`;
  const jobs = rows(n, name, { cwd: projectCwd, runtime: { pid: 999999, cwd: projectCwd }, guardHeadBefore: before });
  const { fix, orig } = await reap(projectCwd, jobs, fixSlug, `run-${n}`);
  assert.equal(fix.status, 'needs_review', `got ${fix.status} (${fix.verifierVerdict}: ${fix.error})`);
  assert.equal(fix.verifierVerdict, 'sandbox_widen_refused');
  assert.equal(fix.environmentLimit?.kind, 'sandbox-widen');
  assert.deepEqual(fix.sandboxWidenLandedShas, [landed]);
  assert.match(fix.error, new RegExp(landed.slice(0, 7)));
  assert.equal(orig.status, 'needs_review');
  assert.equal(orig.environmentLimit?.kind, 'sandbox-widen');
  assert.match(orig.error, new RegExp(landed.slice(0, 7)));
});

const gitTreeGuardMod = require('../scheduler/gitTreeGuard.cjs');

test('ac-7: in-place reap with a rejected strict range parks unavailable (source reap-in-place)', async () => {
  const name = 'inplacefail';
  const projectCwd = makeProject(name);
  const before = git(['rev-parse', 'HEAD'], projectCwd).trim();
  commitFile(projectCwd, 'src/a.js', '1\n', 'fix in place');
  const n = 9004;
  const fixSlug = `${n}-fix-${name}`;
  const jobs = rows(n, name, { cwd: projectCwd, runtime: { pid: 999999, cwd: projectCwd }, guardHeadBefore: before });
  const sp = vi.spyOn(gitTreeGuardMod, 'gitRangeCommitsStrict').mockRejectedValue(new Error('boom'));
  let res;
  try { res = await reap(projectCwd, jobs, fixSlug, `run-${n}`); } finally { sp.mockRestore(); }
  assert.equal(res.fix.status, 'needs_review', `got ${res.fix.status} (${res.fix.verifierVerdict}: ${res.fix.error})`);
  assert.equal(res.fix.environmentLimit?.kind, 'sandbox-widen');
  assert.match(res.fix.environmentLimit?.evidence || '', /sandbox check unavailable: boom/);
  assert.equal(res.orig.environmentLimit?.kind, 'sandbox-widen');
  const ev = auditKinds('sandbox_widen_check_unavailable').find((e) => e.slug === fixSlug);
  assert.ok(ev, 'audit sandbox_widen_check_unavailable written');
  assert.equal(ev.source, 'reap-in-place');
});

test('ac-7: worktree reap whose branch ref is gone parks unavailable (source reap)', async () => {
  const name = 'branchgone';
  const n = 9005;
  const projectCwd = makeProject(name);
  const forkSha = git(['rev-parse', 'HEAD'], projectCwd).trim();
  const fixSlug = `${n}-fix-${name}`;
  const branch = `sm-job/${fixSlug}`;
  const wtDir = path.join(tmpHome, `${name}-wt`);
  git(['worktree', 'add', '-q', '-b', branch, wtDir, forkSha], projectCwd);
  commitFile(wtDir, 'src/a.js', '{}\n', 'fix touches src');
  git(['update-ref', '-d', `refs/heads/${branch}`], projectCwd);
  const jobs = rows(n, name, { cwd: projectCwd, runtime: { pid: 999999, cwd: wtDir }, guardHeadBefore: forkSha, worktreeForkSha: forkSha });
  // With the ref gone the reaper would read the row as in-place; hold it on
  // the passed-branch path so gitChangedPaths runs against the missing branch.
  const sp = vi.spyOn(gitTreeGuardMod, 'isBranchAlreadyIntegrated').mockResolvedValue(false);
  let res;
  try { res = await reap(projectCwd, jobs, fixSlug, `run-${n}`); } finally { sp.mockRestore(); }
  const { fix, orig } = res;
  assert.equal(fix.status, 'needs_review', `got ${fix.status} (${fix.verifierVerdict}: ${fix.error})`);
  assert.equal(fix.environmentLimit?.kind, 'sandbox-widen');
  assert.equal(orig.environmentLimit?.kind, 'sandbox-widen');
  const ev = auditKinds('sandbox_widen_check_unavailable').find((e) => e.slug === fixSlug);
  assert.ok(ev, 'audit sandbox_widen_check_unavailable written');
  assert.equal(ev.source, 'reap');
});
