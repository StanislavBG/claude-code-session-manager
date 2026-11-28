/**
 * scheduler-reap-sandbox-widen.test.cjs — the shared fix-plan sandbox-widen
 * helper, and both landing paths (finalize + reap) calling it.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-reap-sandbox-widen.test.cjs
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SM_SCHEDULER_HOME = process.env.SM_SCHEDULER_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'sched-reap-widen-home-'));
const { fixBranchSandboxWidenPaths } = require('../scheduler.cjs');

const fixJob = { slug: '100-fix', isFixPlan: true };
const base = { cwd: '/tmp/x', branch: 'sm-job/100-fix', forkSha: 'f0', baseBranch: 'main' };

describe('fixBranchSandboxWidenPaths', () => {
  it('fix plan + sandbox env hit → hit paths', async () => {
    let args = null;
    const hits = await fixBranchSandboxWidenPaths({ ...base, job: fixJob, changedPaths: async (a) => { args = a; return ['.claude/environments/default.json', 'src/a.cjs']; } });
    assert.equal(hits.length, 1);
    assert.equal(args.forkSha, 'f0');
    assert.equal(args.branch, base.branch);
  });
  it('fix plan + no hit → []', async () => {
    assert.deepEqual(await fixBranchSandboxWidenPaths({ ...base, job: fixJob, changedPaths: async () => ['src/a.cjs'] }), []);
  });
  it('non-fix job → [] without listing', async () => {
    let called = false;
    const r = await fixBranchSandboxWidenPaths({ ...base, job: { slug: '100-thing', isFixPlan: false }, changedPaths: async () => { called = true; return ['.claude/environments/default.json']; } });
    assert.deepEqual(r, []);
    assert.equal(called, false);
  });
  it('git error → []', async () => {
    assert.deepEqual(await fixBranchSandboxWidenPaths({ ...base, job: fixJob, changedPaths: async () => { throw new Error('boom'); } }), []);
  });
  it('scheduler.cjs calls the helper from finalize and reap', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scheduler.cjs'), 'utf8');
    const calls = src.split('await fixBranchSandboxWidenPaths(').length - 1;
    assert.ok(calls >= 2, `expected >=2 calls, got ${calls}`);
    const reapStart = src.indexOf('async function reapDeadRunningJobs');
    assert.ok(src.indexOf('await fixBranchSandboxWidenPaths(', reapStart) > reapStart);
    assert.match(src, /'fix_plan_sandbox_widen_refused', \{[^}]*source: 'reap'/);
  });
});
