'use strict';

/**
 * A queue row whose PRD sits only under prds-archived/<ISO>/ (5656 on 12-18)
 * stayed needs_review forever: reconcile retired only pending rows, and the
 * archived-twin check looked only at prds-archived/<slug>.md. Reconcile now
 * drops any non-running such row; the archive route answers alreadyArchived.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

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

describe('5838 orphan-row drop hardening', () => {
  test('ac-1: a dropped needs_review/investigating row appends one history entry', async () => {
    const queueHistory = require('../queueHistory.cjs');
    const slugs = ['needs_review', 'investigating'].map((s) => [`hist-${s}-${process.pid}`, s]);
    for (const [slug] of slugs) archived('ep3', slug);
    const state = { jobs: slugs.map(([slug, st]) => row(slug, st, 'ep3')) };
    await scheduler.reconcile(state);
    const hist = await queueHistory.readHistory({ limit: 500 });
    for (const [slug, st] of slugs) {
      expect(state.jobs.find((j) => j.slug === slug)).toBeUndefined();
      const hits = hist.filter((e) => e.slug === slug && e.kind === 'orphan-row-drop');
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ slug, cwd, priorStatus: st, reason: 'prd-archived' });
    }
    // terminal lookup must not read the drop record as a job outcome
    const term = await queueHistory.historyTerminalBySlug();
    expect(term.has(slugs[0][0])).toBe(false);
  });

  test('ac-2: enumeration throwing for the project keeps the row', async () => {
    const prdParser = require('../../../scheduler/prdParser.cjs');
    const slug = `enum-fail-${process.pid}`;
    archived('ep4', slug);
    const real = prdParser.listPrdFiles;
    const spy = vi.spyOn(prdParser, 'listPrdFiles').mockImplementation(async (dir) => {
      if (dir.startsWith(cwd + path.sep)) throw new Error('EIO');
      return real(dir);
    });
    try {
      const state = { jobs: [row(slug, 'needs_review', 'ep4')] };
      await scheduler.reconcile(state);
      expect(state.jobs.find((j) => j.slug === slug)?.status).toBe('needs_review');
    } finally {
      spy.mockRestore();
    }
  });

  test('ac-3: dropOrphanRows with no cwd drops only the archived project row', async () => {
    const queueOps = require('../../../queueOps.cjs');
    const other = path.join(tmpHome, 'other');
    const slug = `same-slug-${process.pid}`;
    const archivedTo = path.join(epicDir('ep5'), 'prds-archived', '2026-12-17T17-14-49-702Z', `${slug}.md`);
    let jobs = [row(slug, 'needs_review', 'ep5'), { slug, title: slug, cwd: other, status: 'needs_review', epicId: 'ep5' }];
    queueOps.bindQueueAccess({ readQueue: async () => ({ jobs }), mutate: async (fn) => { const s = { jobs }; fn(s); jobs = s.jobs; } });
    await queueOps.dropOrphanRows([{ slug, archivedTo }], undefined);
    expect(jobs.map((j) => j.cwd)).toEqual([other]);
    queueOps.bindQueueAccess(null);
  });

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  test.skipIf(isRoot)('5841 ac-2: a REAL unreadable prds/ keeps the row and writes no drop entry', async () => {
    const queueHistory = require('../queueHistory.cjs');
    const slug = `enum-eacces-${process.pid}`;
    archived('ep6', slug);
    const prdsDir = path.join(epicDir('ep6'), 'prds');
    live('ep6', `other-${process.pid}`);
    fs.chmodSync(prdsDir, 0o000);
    try {
      const state = { jobs: [row(slug, 'needs_review', 'ep6')] };
      await scheduler.reconcile(state);
      expect(state.jobs.find((j) => j.slug === slug)?.status).toBe('needs_review');
      const hist = await queueHistory.readHistory({ limit: 500 });
      expect(hist.filter((e) => e.slug === slug && e.kind === 'orphan-row-drop')).toHaveLength(0);
    } finally {
      fs.chmodSync(prdsDir, 0o755);
    }
  });

  test('5841 ac-1: listPrdFiles returns [] for ENOENT and throws for ENOTDIR', async () => {
    const prdParser = require('../../../scheduler/prdParser.cjs');
    expect(await prdParser.listPrdFiles(path.join(tmpHome, 'nope', 'prds'))).toEqual([]);
    const file = path.join(tmpHome, 'afile');
    fs.writeFileSync(file, 'x');
    await expect(prdParser.listPrdFiles(path.join(file, 'prds'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  test('5841 ac-3: a re-queued slug dropped again gets a second history entry', async () => {
    const queueHistory = require('../queueHistory.cjs');
    const slug = `redrop-${process.pid}`;
    archived('ep7', slug);
    await scheduler.reconcile({ jobs: [row(slug, 'needs_review', 'ep7')] });
    await new Promise((r) => setTimeout(r, 5));
    await scheduler.reconcile({ jobs: [row(slug, 'needs_review', 'ep7')] });
    const hist = await queueHistory.readHistory({ limit: 500 });
    const hits = hist.filter((e) => e.slug === slug && e.kind === 'orphan-row-drop');
    expect(hits).toHaveLength(2);
    expect(new Set(hits.map((h) => h.runId)).size).toBe(2);
    for (const h of hits) expect(h.runId).toMatch(new RegExp(`^orphan-drop:${slug}:needs_review:\\d+$`));
  });
});
