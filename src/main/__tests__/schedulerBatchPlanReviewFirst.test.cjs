'use strict';

// Eligible plan-review jobs start before a project's other eligible jobs, even
// though a review is always numbered after the plan it reviews. In-project only.
//
// Run: timeout 120 npx vitest run src/main/__tests__/schedulerBatchPlanReviewFirst.test.cjs

const assert = require('node:assert/strict');
const { pickForProject, pickNextBatch, DEFAULT_PROJECT_CWD } = require('../lib/scheduler/schedulerBatch.cjs');

process.env.SM_PROJECT_JOB_CAP = '5'; // keep the per-project cap out of the way
const job = (n, extra = {}) => ({
  slug: `${n}-job`, status: 'pending', cwd: DEFAULT_PROJECT_CWD, dependsOn: [], parallelGroup: n, agentType: 'dev-lead', ...extra,
});
const review = (n, extra = {}) => job(n, { slug: `${n}-review`, agentType: 'plan-reviewer', ...extra });
const slugs = (r) => r.batch.map((j) => j.slug);

test('review with the highest number is picked first with 1 slot', () => {
  const jobs = [job(1), job(2, { agentType: undefined }), review(9)];
  assert.deepEqual(slugs(pickForProject(jobs, new Set(), 1)), ['9-review']);
  assert.deepEqual(slugs(pickNextBatch(jobs, new Set(), 1)), ['9-review']);
});

test('two reviews go in number order, then ordinary jobs in number order', () => {
  const jobs = [job(2), review(9), job(1), review(8)];
  assert.deepEqual(slugs(pickForProject(jobs, new Set(), 4)), ['8-review', '9-review', '1-job', '2-job']);
});

test('a report handler ranks with a review: both in number order, before ordinary jobs', () => {
  const jobs = [job(1), review(9), job(8, { slug: '8-report', agentType: 'report-handler' }), job(10, { slug: '10-report', agentType: 'report-handler' })];
  assert.deepEqual(slugs(pickForProject(jobs, new Set(), 4)), ['8-report', '9-review', '10-report', '1-job']);
  assert.deepEqual(slugs(pickNextBatch(jobs, new Set(), 1)), ['8-report']);
});

test('a held review is skipped and the next ordinary job is picked', () => {
  const held = new Map([['9-review', 'launch blocked']]);
  const r = pickForProject([job(2), job(1), review(9)], new Set(), 1, held);
  assert.deepEqual(slugs(r), ['1-job']);
  assert.equal(r.holds.find((h) => h.slug === '9-review').reason, 'launch blocked');
});

test('a review with an unfinished dependsOn is skipped', () => {
  const jobs = [job(2), job(1), review(9, { dependsOn: ['2-job'] })];
  assert.deepEqual(slugs(pickForProject(jobs, new Set(), 1)), ['1-job']);
});

test('the per-project cap still limits a project that has a review waiting', () => {
  const running = [1, 2, 3, 4, 5].map((n) => job(n, { status: 'running' }));
  const r = pickForProject([...running, review(9)], new Set(running.map((j) => j.slug)), 3);
  assert.deepEqual(r.batch, []);
  assert.match(r.reason, /project-cap/);
});

test('two projects, one slot: a waiting review does not change which project is chosen', () => {
  const at = (h) => ({ createdAt: `2026-12-24T0${h}:00:00.000Z` });
  const rows = (lastAgentType) => [
    job(1, { cwd: '/p/old', slug: 'old-1', ...at(1) }),
    job(1, { cwd: '/p/young', slug: 'young-1', ...at(2) }),
    job(9, { cwd: '/p/young', slug: 'young-9', agentType: lastAgentType, ...at(3) }),
  ];
  for (const agentType of ['dev-lead', 'plan-reviewer']) {
    assert.deepEqual(slugs(pickNextBatch(rows(agentType), new Set(), 1)), ['old-1'], agentType);
  }
  // Second slot goes to the young project either way; only its own order differs.
  assert.deepEqual(slugs(pickNextBatch(rows('dev-lead'), new Set(), 2)), ['old-1', 'young-1']);
  assert.deepEqual(slugs(pickNextBatch(rows('plan-reviewer'), new Set(), 2)), ['old-1', 'young-9']);
});
