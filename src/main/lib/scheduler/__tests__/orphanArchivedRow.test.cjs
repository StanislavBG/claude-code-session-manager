'use strict';

/**
 * A queue row whose PRD sits only under prds-archived/<ISO>/ (5656 on 12-18)
 * stayed needs_review forever: reconcile retired only pending rows, and the
 * archived-twin check looked only at prds-archived/<slug>.md. Reconcile now
 * drops any non-running such row; the archive route answers alreadyArchived.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { clearMainModuleCache } = require('../../../__tests__/_helpers/schedulerHarness.cjs');

let tmpHome;
let originalHome;
let scheduler;
let config;
let prdAdminRoutes;
let createAdminHttp;
let cwd;

function epicDir(epicId) {
  return path.join(cwd, 'session-manager-operations', 'scheduler', 'epics', epicId);
}
function writePrd(file, slug) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\ntitle: ${slug}\ncwd: ${cwd}\nestimateMinutes: 5\n---\n\n# Goal\n\nx\n`);
}
function archived(epicId, slug) {
  const f = path.join(epicDir(epicId), 'prds-archived', '2026-12-17T17-14-49-702Z', `${slug}.md`);
  writePrd(f, slug);
}
function live(epicId, slug) {
  writePrd(path.join(epicDir(epicId), 'prds', `${slug}.md`), slug);
}
function row(slug, status, epicId) {
  return { slug, title: slug, cwd, status, epicId };
}

beforeAll(() => {
  clearMainModuleCache();
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-orphan-archived-'));
  process.env.HOME = tmpHome;
  scheduler = require('../../../scheduler.cjs');
  config = require('../../../config.cjs');
  prdAdminRoutes = require('../../prd/prdAdminRoutes.cjs');
  ({ createAdminHttp } = require('../../feedback-remote/localAdminHttp.cjs'));
  cwd = path.join(tmpHome, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  config.addAllowedRoot(cwd);
  const projDir = path.join(tmpHome, '.claude', 'projects', 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 's.jsonl'), `${JSON.stringify({ cwd })}\n`);
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('reconcile drops rows whose PRD is archived at any depth', () => {
  for (const status of ['needs_review', 'pending', 'investigating']) {
    test(`${status} row with PRD only in prds-archived/<ts>/ is removed`, async () => {
      const slug = `orphan-${status}-${process.pid}`;
      archived('ep1', slug);
      const state = { jobs: [row(slug, status, 'ep1')] };
      await scheduler.reconcile(state);
      expect(state.jobs.find((j) => j.slug === slug)).toBeUndefined();
    });
  }

  test('a running row is never removed', async () => {
    const slug = `orphan-running-${process.pid}`;
    archived('ep1', slug);
    const state = { jobs: [row(slug, 'running', 'ep1')] };
    await scheduler.reconcile(state);
    expect(state.jobs.find((j) => j.slug === slug)?.status).toBe('running');
  });

  test('a row whose PRD is still in prds/ is unchanged', async () => {
    const slug = `live-needs-review-${process.pid}`;
    live('ep1', slug);
    const state = { jobs: [row(slug, 'needs_review', 'ep1')] };
    await scheduler.reconcile(state);
    expect(state.jobs.find((j) => j.slug === slug)?.status).toBe('needs_review');
  });
});

function request(port, token, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, method: 'POST', path: '/admin/scheduler/archive-prd',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

test('archive-prd on an already-archived slug answers alreadyArchived and drops the row', async () => {
  const slug = `already-archived-${process.pid}`;
  const runningSlug = `already-archived-running-${process.pid}`;
  archived('ep2', slug);
  archived('ep2', runningSlug);
  await scheduler.writeQueue({ jobs: [row(slug, 'needs_review', 'ep2'), row(runningSlug, 'running', 'ep2')], config: {}, paused: null });
  const prevE2e = process.env.SM_E2E;
  process.env.SM_E2E = '1';
  const admin = createAdminHttp();
  prdAdminRoutes.registerAdminRoute(admin, scheduler.remote);
  const { port, token } = await admin.start();
  if (prevE2e === undefined) delete process.env.SM_E2E; else process.env.SM_E2E = prevE2e;
  try {
    const res = await request(port, token, { slugs: [slug, runningSlug] });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.alreadyArchived).toBe(true);
    expect(res.json.results.find((r) => r.slug === slug)).toMatchObject({ ok: true, alreadyArchived: true });
    const q = await scheduler.readQueue();
    expect(q.jobs.find((j) => j.slug === slug)).toBeUndefined();
    expect(q.jobs.find((j) => j.slug === runningSlug)?.status).toBe('running');
  } finally {
    await admin.stop();
    await scheduler.writeQueue({ jobs: [], config: {}, paused: null });
  }
});
