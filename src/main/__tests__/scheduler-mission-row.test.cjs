'use strict';

/**
 * scheduler-mission-row.test.cjs — reconcile() copies a PRD's `mission` brief
 * onto its queue row (discovery, refresh and repair), the row schema accepts
 * `mission` and `missionProgress`, and resetJobFields drops missionProgress
 * only when the mission record on disk is gone.
 *
 * Run: npx vitest run src/main/__tests__/scheduler-mission-row.test.cjs
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearMainModuleCache, registerActiveProject } = require('./_helpers/schedulerHarness.cjs');

const EPIC = 'mission-row-epic';
const BRIEF = {
  outcome: 'A landing page that "reads" well',
  qualities: [{ id: 'clear', name: 'Clear', guide: 'Says what it is.', pass: 8 }],
  maxRounds: 4,
};
const PROGRESS = {
  status: 'running',
  round: 2,
  maxRounds: 4,
  bestRound: 1,
  stopReason: null,
  rounds: [{ n: 1, total: 7, passed: false, scores: { clear: 7 } }, { n: 2 }],
};

let tmpHome;
let originalHome;
let originalSchedHome;
let projectCwd;
let prdsDir;
let scheduler;
let queueStore;
let missionStore;

beforeAll(() => {
  clearMainModuleCache();
  originalHome = process.env.HOME;
  originalSchedHome = process.env.SM_SCHEDULER_HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-row-'));
  process.env.HOME = tmpHome;
  process.env.SM_SCHEDULER_HOME = tmpHome;
  projectCwd = fs.mkdtempSync(path.join(tmpHome, 'project-'));
  registerActiveProject(projectCwd);
  prdsDir = path.join(projectCwd, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  scheduler = require('../scheduler.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
  missionStore = require('../lib/scheduler/missionStore.cjs');
});

afterAll(() => {
  process.env.HOME = originalHome;
  if (originalSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = originalSchedHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writePrd(slug, extraFm = []) {
  const fm = [`title: ${slug}`, `cwd: ${projectCwd}`, 'createdVia: scheduler-api', ...extraFm];
  fs.writeFileSync(path.join(prdsDir, `${slug}.md`), `---\n${fm.join('\n')}\n---\n# Goal\n\nx\n`, 'utf8');
}

describe('reconcile copies the mission brief onto the queue row', () => {
  const missionSlug = '9201-mission-row';
  const plainSlug = '9202-plain-row';
  const rowOf = (state, slug) => state.jobs.find((j) => j.slug === slug);

  test('discovery and refresh: brief on a mission row, null on an ordinary one; progress is kept', async () => {
    writePrd(missionSlug, [`mission: ${JSON.stringify(BRIEF)}`]);
    writePrd(plainSlug);
    const state = { jobs: [] };
    await scheduler.reconcile(state);
    expect(rowOf(state, missionSlug).mission).toEqual(BRIEF);
    expect(rowOf(state, plainSlug).mission).toBeNull();
    expect(rowOf(state, plainSlug)).not.toHaveProperty('missionProgress');

    // Refresh: the brief comes back from the PRD, the progress stays, and the ordinary row does not change.
    const plainBefore = structuredClone(rowOf(state, plainSlug));
    delete rowOf(state, missionSlug).mission;
    rowOf(state, missionSlug).missionProgress = PROGRESS;
    await scheduler.reconcile(state);
    expect(rowOf(state, missionSlug).mission).toEqual(BRIEF);
    expect(rowOf(state, missionSlug).missionProgress).toEqual(PROGRESS);
    expect(rowOf(state, plainSlug)).toEqual(plainBefore);

    // Both fields survive a queue.json save and load.
    const merged = queueStore.readMergedSync();
    merged.jobs = state.jobs;
    await queueStore.writeSplit(merged, projectCwd);
    const reloaded = queueStore.readMergedSync();
    expect(reloaded.invalidJobs).toEqual([]);
    expect(rowOf(reloaded, missionSlug)).toMatchObject({ mission: BRIEF, missionProgress: PROGRESS });
  });

  test('repair of a row with an invalid status copies the brief too', async () => {
    writePrd(missionSlug, [`mission: ${JSON.stringify(BRIEF)}`]);
    writePrd(plainSlug);
    const invalid = (slug) => ({ slug, row: { slug, status: 'queued', cwd: projectCwd }, issues: 'status: invalid' });
    const state = { jobs: [], invalidJobs: [invalid(missionSlug), invalid(plainSlug)] };
    await scheduler.reconcile(state);
    expect(rowOf(state, missionSlug)).toMatchObject({ status: 'pending', mission: BRIEF });
    expect(rowOf(state, missionSlug).statusHistory.at(-1).source).toBe('reconcile-repair');
    expect(rowOf(state, plainSlug).mission).toBeNull();
  });
});

describe('missionParent', () => {
  const PARENT = '9201-mission-row';
  const rowOf = (state, slug) => state.jobs.find((j) => j.slug === slug);

  test('is copied on discovery, refresh and repair, and survives a queue save; other rows hold null', async () => {
    const child = '9211-mission-row-tree';
    const plain = '9212-no-parent';
    writePrd(child, [`mission: ${JSON.stringify(BRIEF)}`, `missionParent: ${PARENT}`]);
    writePrd(plain);
    const state = { jobs: [] };
    await scheduler.reconcile(state);
    expect(rowOf(state, child).missionParent).toBe(PARENT);
    expect(rowOf(state, plain).missionParent).toBeNull();

    delete rowOf(state, child).missionParent;
    await scheduler.reconcile(state);
    expect(rowOf(state, child).missionParent).toBe(PARENT);

    const merged = queueStore.readMergedSync();
    merged.jobs = state.jobs;
    await queueStore.writeSplit(merged, projectCwd);
    expect(rowOf(queueStore.readMergedSync(), child).missionParent).toBe(PARENT);

    const broken = { jobs: [], invalidJobs: [{ slug: child, row: { slug: child, status: 'queued', cwd: projectCwd }, issues: 'status: invalid' }] };
    await scheduler.reconcile(broken);
    expect(rowOf(broken, child)).toMatchObject({ status: 'pending', missionParent: PARENT });
  });

  test('the PRD listing returns it for live and archived PRDs', async () => {
    const archived = path.join(path.dirname(prdsDir), 'prds-archived');
    fs.mkdirSync(archived, { recursive: true });
    writePrd('9213-live', [`missionParent: ${PARENT}`]);
    writePrd('9214-archived', [`missionParent: ${PARENT}`]);
    writePrd('9215-plain');
    fs.renameSync(path.join(prdsDir, '9214-archived.md'), path.join(archived, '9214-archived.md'));
    const { prds } = await scheduler.remote.listPrds({ cwd: projectCwd, epicId: EPIC, fields: 'full', limit: 1000, fresh: true });
    expect(prds.find((p) => p.slug === '9213-live')).toMatchObject({ missionParent: PARENT, archived: false });
    expect(prds.find((p) => p.slug === '9214-archived')).toMatchObject({ missionParent: PARENT, archived: true });
    expect(prds.find((p) => p.slug === '9215-plain').missionParent).toBeNull();
  });
});

describe('ScheduleJobSchema', () => {
  const parse = (extra) => {
    const { ScheduleJobSchema } = require('../lib/scheduler/scheduleJobSchema.cjs');
    return ScheduleJobSchema.safeParse({ slug: 's', status: 'pending', ...extra });
  };

  test('accepts both fields, an unscored round, null bestRound/stopReason, and neither field', () => {
    const ok = parse({ mission: BRIEF, missionProgress: PROGRESS });
    expect(ok.success).toBe(true);
    expect(ok.data).toMatchObject({ mission: BRIEF, missionProgress: PROGRESS });
    expect(parse({ mission: null, missionProgress: { ...PROGRESS, bestRound: null, rounds: [] } }).success).toBe(true);
    expect(parse({ missionProgress: { ...PROGRESS, status: 'stopped', stopReason: 'no-gain' } }).success).toBe(true);
    expect(parse({}).success).toBe(true);
  });

  test('rejects an unknown status and a non-numeric score', () => {
    expect(parse({ missionProgress: { ...PROGRESS, status: 'done' } }).success).toBe(false);
    expect(parse({ missionProgress: { ...PROGRESS, rounds: [{ n: 1, scores: { clear: 'good' } }] } }).success).toBe(false);
  });
});

describe('resetJobFields and missionProgress', () => {
  const row = (slug, extra) => ({
    slug, status: 'failed', cwd: projectCwd, epicId: EPIC, mission: BRIEF, missionProgress: PROGRESS, ...extra,
  });

  test('keeps the progress while the mission record exists, drops it once the record is gone', () => {
    const slug = '9203-reset';
    missionStore.writeMission(projectCwd, { slug, epicId: EPIC, brief: BRIEF, status: 'running' });
    const kept = row(slug);
    expect(scheduler.resetJobFields(kept, 'again')).toBe(true);
    expect(kept.missionProgress).toEqual(PROGRESS);

    fs.rmSync(missionStore.missionDir(projectCwd, EPIC, slug), { recursive: true });
    const dropped = row(slug);
    expect(scheduler.resetJobFields(dropped, 'again')).toBe(true);
    expect(dropped).not.toHaveProperty('missionProgress');
    expect(dropped.mission).toEqual(BRIEF);
  });

  test('a refused reset touches nothing, and a row with no Epic has no record to keep', () => {
    const refused = row('9204-done', { status: 'completed' });
    expect(scheduler.resetJobFields(refused, 'again')).toBe(false);
    expect(refused.missionProgress).toEqual(PROGRESS);

    const noEpic = row('9205-no-epic', { epicId: null });
    expect(scheduler.resetJobFields(noEpic, 'again')).toBe(true);
    expect(noEpic).not.toHaveProperty('missionProgress');
  });

  test('shouldDropMissionProgress asks the injected check, and only for a row with progress', () => {
    const { shouldDropMissionProgress } = scheduler;
    const job = row('9206-pure');
    expect(shouldDropMissionProgress(job, () => true)).toBe(false);
    expect(shouldDropMissionProgress(job, () => false)).toBe(true);
    const never = () => { throw new Error('must not be asked'); };
    expect(shouldDropMissionProgress({ slug: 'x', status: 'failed' }, never)).toBe(false);
  });
});
