/**
 * scheduler-reap-sandbox-widen.test.cjs — the shared fix-plan sandbox-widen
 * helper used by both landing paths (finalize + reap).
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
    assert.deepEqual(hits, { paths: ['.claude/environments/default.json'], unavailable: false });
    assert.equal(args.forkSha, 'f0');
    assert.equal(args.branch, base.branch);
  });
  it('fix plan + no hit → []', async () => {
    assert.deepEqual(await fixBranchSandboxWidenPaths({ ...base, job: fixJob, changedPaths: async () => ['src/a.cjs'] }), { paths: [], unavailable: false });
  });
  it('non-fix job → [] without listing', async () => {
    let called = false;
    const r = await fixBranchSandboxWidenPaths({ ...base, job: { slug: '100-thing', isFixPlan: false }, changedPaths: async () => { called = true; return ['.claude/environments/default.json']; } });
    assert.deepEqual(r, { paths: [], unavailable: false });
    assert.equal(called, false);
  });
  it('git error → unavailable', async () => {
    assert.deepEqual(await fixBranchSandboxWidenPaths({ ...base, job: fixJob, changedPaths: async () => { throw new Error('boom'); } }), { paths: [], unavailable: true, error: 'boom' });
  });
});
