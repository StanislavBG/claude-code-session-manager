/**
 * scheduler-usage-hold-row-tick.test.cjs — tickQueue clears persisted
 * `held: usage` reasons on the first unheld tick (not only on a hold change),
 * and the usage stamp never overwrites a preflight reason.
 * Also: the tick tells the plan-review hold which rows cannot start.
 * Run: timeout 180 npx vitest run src/main/__tests__/scheduler-usage-hold-row-tick.test.cjs
 */
'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PRD_BODY = '---\ntitle: Row PRD\ncreatedVia: scheduler-api\n---\n\nRow PRD.\n';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let tmpHome, originalHome, originalMeminfo, scheduler, billing, queueStore, originalFetchUsage;
let seq = 0;

function queueRows(rows) {
  seq += 1;
  const cwd = path.join(tmpHome, 'Projects', `row-proj-${seq}`);
  const stateDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'state');
  const prdsDir = path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', 'fixture-epic', 'prds');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(prdsDir, { recursive: true });
  const slugDir = path.join(tmpHome, '.claude', 'projects', `fake-project-slug-row-${seq}`);
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, 'transcript.jsonl'), JSON.stringify({ cwd }) + '\n');
  const jobs = rows.map(({ prdBody = PRD_BODY, ...r }, i) => {
    const slug = r.slug ?? `9401-row-${process.pid}-${seq}-${i}`;
    fs.writeFileSync(path.join(prdsDir, `${slug}.md`), prdBody, 'utf8');
    return { slug, title: slug, status: 'pending', cwd, dependsOn: ['never'], createdAt: new Date().toISOString(), ...r };
  });
  const queueFile = path.join(stateDir, 'queue.json');
  fs.writeFileSync(queueFile, JSON.stringify({ jobs }));
  queueStore.bustCwdCache();
  return { queueFile, slugs: jobs.map((j) => j.slug) };
}

function rowOnDisk(queueFile, slug) {
  return JSON.parse(fs.readFileSync(queueFile, 'utf8')).jobs.find((j) => j.slug === slug);
}

function weekly(pct) {
  const iso = (ms) => new Date(Date.now() + ms).toISOString();
  return {
    kind: 'ok',
    data: { usage: { five_hour: { utilization: 10, resets_at: iso(2 * HOUR) }, limits: [
      { kind: 'session', percent: 10, resets_at: iso(2 * HOUR), scope: null },
      { kind: 'weekly_all', percent: pct, resets_at: iso(7 * DAY + HOUR), scope: null },
    ] } },
  };
}

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-usage-row-'));
  process.env.HOME = tmpHome;
  process.env.SM_JOB_WORKTREE_DISABLE = '1';
  process.env.SM_AUTOFIX_DISABLE = '1';
  process.env.SM_CLAUDE_VERSION = '2.0.0-test';
  fs.mkdirSync(path.join(tmpHome, '.claude', 'session-manager'), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, '.claude', 'projects'), { recursive: true });
  originalMeminfo = process.env.SM_MEMINFO_PATH;
  const ample = path.join(tmpHome, 'meminfo-64gb');
  fs.writeFileSync(ample, 'MemAvailable:    67108864 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n');
  process.env.SM_MEMINFO_PATH = ample;
  scheduler = require('../scheduler.cjs');
  billing = require('../usage.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
  originalFetchUsage = billing.fetchUsage;
  scheduler._setSpawnJobForTests(async () => {});
});

afterEach(() => { billing.fetchUsage = originalFetchUsage; });

afterAll(() => {
  scheduler._setSpawnJobForTests(null);
  billing.fetchUsage = originalFetchUsage;
  if (originalMeminfo === undefined) delete process.env.SM_MEMINFO_PATH;
  else process.env.SM_MEMINFO_PATH = originalMeminfo;
  delete process.env.SM_JOB_WORKTREE_DISABLE;
  delete process.env.SM_AUTOFIX_DISABLE;
  delete process.env.SM_CLAUDE_VERSION;
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('the first unheld tick after restart clears a persisted held: usage reason', async () => {
  const stamp = 'held: usage — weekly_all at 96% ≥ 90%, resets 2026-12-01T00:00:00Z';
  const { queueFile, slugs } = queueRows([{ heldReason: stamp }]);
  await scheduler.tickQueue();
  const row = rowOnDisk(queueFile, slugs[0]);
  expect(row).toBeTruthy();
  expect(row.heldReason).toBeUndefined();
});

test.each([
  // Interrupted last: holds are keyed by slug, and both cases use the same slugs.
  ['a reviewer that can start moves the plan-review clock', {}, true],
  ['an interrupted reviewer leaves the plan-review clock alone', { interrupted: { runId: 'r1' } }, false],
])('%s', async (_name, reviewerExtra, moves) => {
  const clockAt = new Date(Date.now() - HOUR).toISOString();
  const plan = { sourcePromptId: 'fixture-epic' };
  // The tick re-reads planReview from the PRD's frontmatter.
  const validatorPrd = PRD_BODY.replace('---\n\n', 'agentType: validator\nplanReview: required\ndependsOn: [a, b, c]\n---\n\n');
  const { queueFile } = queueRows([
    ...['1-a', '2-b', '3-c'].map((slug) => ({ ...plan, slug, dependsOn: [] })),
    { ...plan, slug: '90-validate', prdBody: validatorPrd, agentType: 'validator', planReview: 'required', dependsOn: ['a', 'b', 'c'], planReviewHeldAt: clockAt, planReviewClockAt: clockAt },
    { ...plan, slug: '91-plan-review-validate', agentType: 'plan-reviewer', ...reviewerExtra },
  ]);
  await scheduler.tickQueue();
  expect(rowOnDisk(queueFile, '1-a').heldReason).toMatch(/^held: plan-review/);
  expect(rowOnDisk(queueFile, '90-validate').planReviewClockAt !== clockAt).toBe(moves);
});

test('a utilization hold stamps a pending row and leaves a preflight row unchanged', async () => {
  await scheduler._mutateForTests((s) => { s.config = { ...(s.config || {}), firePolicy: 'when-available', utilizationThreshold: 90 }; });
  billing.usageCircuit.recordSuccess({});
  billing.fetchUsage = async () => weekly(96);
  await scheduler.refreshNextReset();
  const pre = 'waiting on precondition: test -f x exited 1 — re-check at 2099-01-01T00:00:00Z';
  const { queueFile, slugs } = queueRows([{}, { heldReason: pre }]);
  const r = await scheduler.tickQueue();
  expect(r).toMatchObject({ fired: false, reason: 'utilization-held' });
  expect(rowOnDisk(queueFile, slugs[0]).heldReason).toMatch(/^held: usage — queue lane: weekly_all at 96%/);
  expect(rowOnDisk(queueFile, slugs[1]).heldReason).toBe(pre);
});

async function holdAt(pct) {
  // Drop plan releases an earlier human tick recorded, so this tick is a plain held tick.
  await scheduler._mutateForTests((s) => { s.config = { ...(s.config || {}), firePolicy: 'when-available', utilizationThreshold: 90 }; s.usageHoldReleases = {}; });
  billing.usageCircuit.recordSuccess({});
  billing.fetchUsage = async () => weekly(pct);
  await scheduler.refreshNextReset();
}

test('a human tick under a utilization hold does not stamp held: usage on a pending row', async () => {
  await holdAt(96);
  const { queueFile, slugs } = queueRows([{}]);
  await scheduler.tickQueue({ human: true, bypassLoadGate: true });
  expect(rowOnDisk(queueFile, slugs[0]).heldReason).toBeUndefined();
});

test('one held tick that stamps a row broadcasts exactly once', async () => {
  await holdAt(97);
  const { queueFile, slugs } = queueRows([{}]);
  const original = scheduler.broadcast;
  let calls = 0;
  scheduler.broadcast = async () => { calls += 1; };
  try {
    const r = await scheduler.tickQueue();
    expect(r).toMatchObject({ fired: false, reason: 'utilization-held' });
  } finally { scheduler.broadcast = original; }
  expect(rowOnDisk(queueFile, slugs[0]).heldReason).toMatch(/^held: usage — queue lane: weekly_all at 97%/);
  expect(calls).toBe(1);
});
