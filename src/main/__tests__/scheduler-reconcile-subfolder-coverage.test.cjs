/**
 * scheduler-reconcile-subfolder-coverage.test.cjs — GitHub issue 82: reconcile's
 * "did this read cover the project" check compares queue FILES, so a repo root
 * that was read covers PRDs whose cwd is one of its subfolders.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-reconcile-subfolder-coverage.test.cjs
 */

'use strict';

import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerActiveProject, writeProjectQueue } = require('./_helpers/schedulerHarness.cjs');

let tmpHome;
let originalHome;
let scheduler;
let queueStore;

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-reconcile-subfolder-'));
  process.env.HOME = tmpHome;
  scheduler = require('../scheduler.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
});

afterEach(() => { vi.restoreAllMocks(); });

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function makeRepo(name) {
  const R = path.join(tmpHome, 'Projects', name);
  const sub = path.join(R, 'apps', 'local');
  const prdsDir = path.join(R, 'session-manager-operations', 'scheduler', 'epics', 'test-epic-1', 'prds');
  fs.mkdirSync(path.join(R, '.git'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(prdsDir, { recursive: true });
  registerActiveProject(R);
  writeProjectQueue(R, []);
  const addPrd = (slug) => fs.writeFileSync(
    path.join(prdsDir, `${slug}.md`),
    `---\ntitle: ${slug}\ncwd: ${sub}\nestimateMinutes: 15\ncreatedVia: scheduler-api\nissuedAt: 2026-08-07T00:00:00.000Z\n---\n\n# Goal\nx\n`,
  );
  return { R, sub, addPrd };
}

async function reconcileWith(sourceCwds) {
  queueStore.bustCwdCache();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const bust = vi.spyOn(queueStore, 'bustCwdCache');
  const state = { config: {}, jobs: [], invalidJobs: [], paused: null, sourceCwds };
  await scheduler.reconcile(state);
  const notCovered = warn.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('did not cover'));
  return { state, bust, notCovered };
}

test('a PRD whose cwd is a subfolder of a repo root that was read is minted', async () => {
  const { R, sub, addPrd } = makeRepo('covered-repo');
  addPrd('9201-in-subfolder');
  // A relative source cwd has no queue file; it must not abort the pass.
  const { state, bust, notCovered } = await reconcileWith([R, 'not/absolute']);
  expect(state.jobs.find((j) => j.slug === '9201-in-subfolder')).toMatchObject({ status: 'pending', cwd: sub });
  expect(notCovered).toEqual([]);
  expect(bust).not.toHaveBeenCalled();
  fs.rmSync(R, { recursive: true, force: true });
});

test('a project whose queue file was not read is still skipped and warned about once', async () => {
  const { sub, addPrd } = makeRepo('unread-repo');
  const other = makeRepo('other-repo');
  addPrd('9202-one');
  addPrd('9203-two');
  const { state, bust, notCovered } = await reconcileWith([other.R]);
  expect(state.jobs).toEqual([]);
  expect(notCovered).toHaveLength(1);
  expect(notCovered[0]).toContain(sub);
  expect(bust).toHaveBeenCalledTimes(1);
});
