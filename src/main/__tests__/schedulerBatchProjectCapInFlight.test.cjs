'use strict';

// The per-project cap counts launched rows (tracked, but still `pending` in the
// queue) as well as `running` ones, so a tick between a launch and its queue
// write cannot overshoot the cap (issue #82).
//
// Run: timeout 120 npx vitest run src/main/__tests__/schedulerBatchProjectCapInFlight.test.cjs

const assert = require('node:assert/strict');
const { pickForProject, pickNextBatch } = require('../lib/scheduler/schedulerBatch.cjs');

process.env.SM_PROJECT_JOB_CAP = '2';
const ONE = '/p/one';
const TWO = '/p/two';
const job = (slug, status, cwd = ONE) => ({ slug, status, cwd, dependsOn: [] });
const slugs = (batch) => batch.map((j) => j.slug);

test('two tracked pending rows fill a cap of 2', () => {
  const jobs = [job('1-a', 'pending'), job('2-b', 'pending'), job('3-c', 'pending'), job('4-d', 'pending')];
  const { batch, reason } = pickForProject(jobs, new Set(['1-a', '2-b']), 5);
  assert.deepEqual(slugs(batch), []);
  assert.ok(reason.includes('2/2 already running'), reason);
});

test('one running row plus one tracked pending row holds the project', () => {
  const jobs = [job('1-a', 'running'), job('2-b', 'pending'), job('3-c', 'pending'), job('4-d', 'pending')];
  // With and without the running row tracked (an untracked one is a boot orphan).
  for (const tracked of [['1-a', '2-b'], ['2-b']]) {
    const { batch, reason } = pickForProject(jobs, new Set(tracked), 5);
    assert.deepEqual(slugs(batch), []);
    assert.ok(reason.includes('2/2 already running'), reason);
  }
});

test('one tracked pending row leaves room for exactly one job', () => {
  const jobs = [job('1-a', 'pending'), job('2-b', 'pending'), job('3-c', 'pending')];
  assert.deepEqual(slugs(pickForProject(jobs, new Set(['1-a']), 5).batch), ['2-b']);
});

test('a row that is both running and tracked counts once', () => {
  const jobs = [job('1-a', 'running'), job('2-b', 'pending'), job('3-c', 'pending')];
  assert.deepEqual(slugs(pickForProject(jobs, new Set(['1-a']), 5).batch), ['2-b']);
});

test('tracked rows with a final status are not counted', () => {
  for (const status of ['completed', 'failed', 'needs_review']) {
    const jobs = [job('1-a', status), job('2-b', status), job('3-c', 'pending'), job('4-d', 'pending')];
    assert.deepEqual(slugs(pickForProject(jobs, new Set(['1-a', '2-b']), 5).batch), ['3-c', '4-d'], status);
  }
});

test('pickNextBatch: a project capped by tracked rows leaves free slots to another project', () => {
  const jobs = [
    job('1-a', 'pending'), job('2-b', 'pending'), job('3-c', 'pending'), job('4-d', 'pending'),
    job('5-e', 'pending', TWO), job('6-f', 'pending', TWO),
  ];
  const { batch } = pickNextBatch(jobs, new Set(['1-a', '2-b']), 4);
  assert.deepEqual(slugs(batch), ['5-e', '6-f']);
});

test('pickNextBatch: tracked rows count in the fairness order', () => {
  const jobs = [job('1-a', 'pending'), job('2-b', 'pending'), job('3-c', 'pending', TWO)];
  const { batch } = pickNextBatch(jobs, new Set(['1-a']), 1);
  assert.deepEqual(slugs(batch), ['3-c']);
});
