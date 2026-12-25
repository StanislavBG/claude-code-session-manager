/**
 * projectHomeAdminRoutes.test.cjs — the Competitor matrix admin routes
 * (POST /admin/project-home/matrix/read and /matrix/write). The page/video
 * routes are covered in src/main/__tests__/projectHomeAdminRoutes.test.cjs.
 *
 * Run: timeout 120 npx vitest run src/main/lib/feedback-remote/__tests__/projectHomeAdminRoutes.test.cjs
 */

'use strict';

import { test, expect, afterEach, describe, vi } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const config = require('../../../config.cjs');
const { registerAdminRoute } = require('../projectHomeAdminRoutes.cjs');
const { matrixJsonSchema, MAX_MATRIX_BYTES } = require('../../project-pages/competitiveMatrix.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkProjectCwd() {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-matrix-admin-')));
  config.addAllowedRoot(dir);
  fs.mkdirSync(path.join(dir, 'session-manager-operations'), { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

/** Fake adminHttp stub: captures registered routes and invokes one directly. */
function makeFakeAdminHttp() {
  const routes = new Map();
  return {
    registerRoute(method, url, handler) {
      routes.set(`${method} ${url}`, handler);
    },
    async call(method, url, { rawBody, body } = {}) {
      const handler = routes.get(`${method} ${url}`);
      if (!handler) throw new Error(`no route registered for ${method} ${url}`);
      const text = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : '';
      const chunks = text ? [Buffer.from(text)] : [];
      const req = {
        on(event, cb) {
          if (event === 'data') chunks.forEach((c) => cb(c));
          if (event === 'end') cb();
          return req;
        },
        destroy() {},
      };
      let status = null;
      let payload = null;
      const res = {
        writeHead(s) { status = s; },
        end(b) { payload = b ? JSON.parse(b) : null; },
      };
      await handler(req, res, new URLSearchParams());
      return { status, body: payload };
    },
    routes,
  };
}

const T = '2026-11-08T12:00:00.000Z';
function buildMatrix() {
  return {
    schemaVersion: 1,
    product: { id: 'self', name: 'Session Manager', summary: 'cockpit' },
    competitors: [{ id: 'opencode', name: 'OpenCode', category: 'harness', chosenBy: 'user', why: '' }],
    groups: [{ id: 'sessions', title: 'Sessions', description: '' }],
    features: [{
      id: 'f-1', groupId: 'sessions', title: 'Thing', description: 'A thing',
      sentiment: { signal: 'loved', summary: '', sourceIds: [] },
      support: { self: { status: 'no', note: '', sourceIds: [] }, opencode: { status: 'yes', note: '', sourceIds: [] } },
      recommendation: { priority: 'P1', rationale: '', sessionGoal: 'build it' },
      firstSeenAt: T, updatedAt: T,
    }],
    sources: [],
    runs: [{ at: T, model: 'opus', competitors: ['OpenCode'], added: ['f-1'], changed: [], notes: '' }],
    updatedAt: T,
  };
}

function setup() {
  const adminHttp = makeFakeAdminHttp();
  registerAdminRoute(adminHttp);
  return adminHttp;
}

test('registers both matrix routes', () => {
  const keys = [...setup().routes.keys()];
  expect(keys).toContain('POST /admin/project-home/matrix/read');
  expect(keys).toContain('POST /admin/project-home/matrix/write');
});

test('read on a fresh project returns matrix null plus the schema', async () => {
  const cwd = await mkProjectCwd();
  const { status, body } = await setup().call('POST', '/admin/project-home/matrix/read', { body: { cwd } });
  expect(status).toBe(200);
  expect(body.ok).toBe(true);
  expect(body.matrix).toBeNull();
  expect(body.error).toBeNull();
  expect(body.path).toBe(path.join(cwd, 'session-manager-operations', 'project-pages', 'matrix', 'matrix.json'));
  expect(body.schema).toEqual(JSON.parse(JSON.stringify(matrixJsonSchema())));
});

test('write then read round-trips', async () => {
  const cwd = await mkProjectCwd();
  const http = setup();
  const m = buildMatrix();
  const w = await http.call('POST', '/admin/project-home/matrix/write', { body: { cwd, matrix: m, model: 'opus' } });
  expect(w.status).toBe(200);
  expect(w.body.ok).toBe(true);
  expect(fs.existsSync(w.body.path)).toBe(true);
  expect(fs.existsSync(w.body.htmlPath)).toBe(true);
  expect(w.body.historyPath).toBeNull();
  const r = await http.call('POST', '/admin/project-home/matrix/read', { body: { cwd } });
  expect(r.body.ok).toBe(true);
  expect(r.body.matrix).toEqual(m);
  expect(r.body.path).toBe(w.body.path);
});

test('invalid matrix returns ok false and writes nothing', async () => {
  const cwd = await mkProjectCwd();
  const bad = buildMatrix();
  delete bad.product;
  const { status, body } = await setup().call('POST', '/admin/project-home/matrix/write', { body: { cwd, matrix: bad } });
  expect(status).toBe(400);
  expect(body.ok).toBe(false);
  expect(typeof body.error).toBe('string');
  expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'project-pages'))).toBe(false);
});

test('rejects a missing cwd and an oversized body with 4xx JSON', async () => {
  const http = setup();
  const noCwd = await http.call('POST', '/admin/project-home/matrix/read', { body: {} });
  expect(noCwd.status).toBe(400);
  expect(noCwd.body.ok).toBe(false);
  const cwd = await mkProjectCwd();
  const huge = JSON.stringify({ cwd, matrix: { pad: 'x'.repeat(MAX_MATRIX_BYTES + 65 * 1024) } });
  const big = await http.call('POST', '/admin/project-home/matrix/write', { rawBody: huge });
  expect(big.status).toBeGreaterThanOrEqual(400);
  expect(big.status).toBeLessThan(500);
  expect(big.body.ok).toBe(false);
});

test('pages/write refuses the reserved competitive-matrix id and writes nothing; matrix/write still writes it', async () => {
  const cwd = await mkProjectCwd();
  const http = setup();
  const html = '<!doctype html><html><head><title>x</title></head><body>builder page</body></html>';
  const page = await http.call('POST', '/admin/project-home/pages/write', {
    body: { cwd, pageId: 'competitive-matrix', title: 'Competitive matrix', html },
  });
  expect(page.status).toBe(400);
  expect(page.body).toEqual({
    ok: false,
    error: "pageId 'competitive-matrix' is reserved for the Competitor matrix (written by project_matrix_write)",
  });
  const pageDir = path.join(cwd, 'session-manager-operations', 'project-pages', 'knowledge', 'competitive-matrix');
  expect(fs.existsSync(pageDir)).toBe(false);
  const w = await http.call('POST', '/admin/project-home/matrix/write', { body: { cwd, matrix: buildMatrix(), model: 'opus' } });
  expect(w.status).toBe(200);
  expect(w.body.ok).toBe(true);
  expect(fs.existsSync(path.join(pageDir, 'index.html'))).toBe(true);
});

test('videos/write refuses a video that draws its own button, with the htmlLimits reason', async () => {
  const cwd = await mkProjectCwd();
  const html = '<!DOCTYPE html><html><head><meta name="sm-demo-duration" content="15"></head>'
    + '<body><canvas id="c"></canvas><button>Play</button><script>window.smDemo = { scenes: [] };</script></body></html>';
  const meta = {
    style: 'plain', character: null, sources: [],
    report: { lufs: null, truePeakDb: null, speechS: null, readingGrade: null, checks: [] },
    macroVersion: 1, seedVersion: 1, model: 'm', effort: 'low', title: 'T', kind: 'project-demo', lengthS: 15,
  };
  const body = { cwd, videoId: 'my-vid', title: 'My video', kind: 'project-demo', lengthS: 15, html, meta };
  const r = await setup().call('POST', '/admin/project-home/videos/write', { body });
  expect(r.status).toBe(400);
  expect(r.body.ok).toBe(false);
  expect(JSON.stringify(r.body)).toContain('htmlLimits check failed');
  expect(JSON.stringify(r.body)).toContain('own playback controls: button');
  expect(fs.existsSync(path.join(cwd, 'session-manager-operations', 'project-pages', 'videos'))).toBe(false);

  const clean = html.replace('<button>Play</button>', '');
  const ok = await setup().call('POST', '/admin/project-home/videos/write', { body: { ...body, html: clean } });
  expect(ok.status).toBe(200);
});

test('no Project Home or macro admin route can decide, approve or retry a review', () => {
  const http = setup();
  require('../macroAdminRoutes.cjs').registerAdminRoute(http, { startExternalNewSession: () => {} });
  const keys = [...http.routes.keys()];
  expect(keys).toContain('POST /admin/project-home/videos/review/write');
  expect(keys).toContain('POST /admin/macros/run');
  expect(keys.filter((k) => /decide|approve|retry/i.test(k))).toEqual([]);
});

describe('review write auto-approves a scripted press entry', () => {
  const videoReview = require('../../project-pages/videoReview.cjs');
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');
  async function dispatched(cwd, id, extra = {}) {
    const r = await videoReview.recordDispatch(cwd, id, { macroId: 'builtin-demo-video', stage: 'review', ...extra });
    expect(r.ok).toBe(true);
  }
  /** runs: the run record; sources: { epicId: saved Epic source } of the active index. */
  function setupWith(cwd, runs, sources = {}) {
    const http = makeFakeAdminHttp();
    const autoApproveScripted = vi.fn(async () => ({ ok: true, stage: 'final', slug: 's' }));
    const audit = [];
    const recordScriptRun = vi.fn();
    registerAdminRoute(http, {
      videoScriptPress: { listScriptRuns: () => ({ [cwd]: runs }), recordScriptRun },
      readActiveIndex: () => ({ sessions: Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, { status: 'active', source }])) }),
      autoApproveScripted,
      appendAuditEvent: (k, f) => audit.push([k, f]),
    });
    return { http, autoApproveScripted, audit, recordScriptRun };
  }

  test('ledger entry: auto-approved once, audited, 200 autoApproved', async () => {
    const cwd = await mkProjectCwd();
    const caller = { pipeline: 'blog' };
    const { http, autoApproveScripted, audit } = setupWith(cwd, [{ entryId: 'vid-a1', epicId: 'e1', caller }]);
    await dispatched(cwd, 'vid-a1');
    const r = await http.call('POST', '/admin/project-home/videos/review/write', { body: { cwd, videoId: 'vid-a1', text: 'draft', images: [{ base64: PNG }] } });
    expect(r.status).toBe(200);
    expect(r.body.autoApproved).toBe(true);
    expect(autoApproveScripted).toHaveBeenCalledTimes(1);
    expect(autoApproveScripted).toHaveBeenCalledWith(cwd, 'vid-a1', { caller });
    expect(audit.map((a) => a[0])).toEqual(['admin_video_script_auto_approve']);
  });

  test('ledger entry whose approve fails: still 200 with autoApproveError', async () => {
    const cwd = await mkProjectCwd();
    const { http, autoApproveScripted } = setupWith(cwd, [{ entryId: 'vid-a2', epicId: 'e2' }]);
    autoApproveScripted.mockResolvedValueOnce({ ok: false, error: 'busy' });
    await dispatched(cwd, 'vid-a2');
    const r = await http.call('POST', '/admin/project-home/videos/review/write', { body: { cwd, videoId: 'vid-a2', text: 'draft', images: [{ base64: PNG }] } });
    expect(r.status).toBe(200);
    expect(r.body.autoApproveError).toBe('busy');
  });

  test('human press entry (no ledger run): untouched', async () => {
    const cwd = await mkProjectCwd();
    const { http, autoApproveScripted, audit } = setupWith(cwd, []);
    await dispatched(cwd, 'vid-h1');
    const r = await http.call('POST', '/admin/project-home/videos/review/write', { body: { cwd, videoId: 'vid-h1', text: 'draft', images: [{ base64: PNG }] } });
    expect(r.status).toBe(200);
    expect(r.body).not.toHaveProperty('autoApproved');
    expect(autoApproveScripted).not.toHaveBeenCalled();
    expect(audit).toEqual([]);
  });

  const scriptSource = (extra = {}) => ({
    macroId: 'builtin-demo-video', startedBy: { kind: 'script', route: '/admin/project-home/videos/run', caller: { pipeline: 'blog' } }, ...extra,
  });
  const write = (http, cwd, videoId) => http.call('POST', '/admin/project-home/videos/review/write', { body: { cwd, videoId, text: 'draft', images: [{ base64: PNG }] } });

  test('script-started entry missing from the run record: approved, and then recorded', async () => {
    const cwd = await mkProjectCwd();
    const { http, autoApproveScripted, audit, recordScriptRun } = setupWith(cwd, [], { e1: scriptSource({ externalRef: 'post:a' }) });
    await dispatched(cwd, 'vid-u1', { epicId: 'e1', slug: 'demo-1', extraInstructions: 'Video kind: Blog post' });
    const r = await write(http, cwd, 'vid-u1');
    expect(r.status).toBe(200);
    expect(r.body.autoApproved).toBe(true);
    expect(autoApproveScripted).toHaveBeenCalledTimes(1);
    expect(recordScriptRun).toHaveBeenCalledWith(cwd, {
      entryId: 'vid-u1', epicId: 'e1', slug: 'demo-1', kind: 'Blog post', at: expect.any(String), externalRef: 'post:a', caller: { pipeline: 'blog' },
    });
    expect(audit).toEqual([['admin_video_script_auto_approve', expect.objectContaining({ route: '/admin/project-home/videos/review/write', entryId: 'vid-u1', epicId: 'e1', ok: true, stage: 'final' })]]);
  });

  test('duplicate of a saved video: closed, answered with supersededBy, never approved', async () => {
    const cwd = await mkProjectCwd();
    const { http, autoApproveScripted, audit } = setupWith(cwd, [], { e1: scriptSource({ externalRef: 'post:a' }), e2: scriptSource({ externalRef: 'post:a' }) });
    await dispatched(cwd, 'vid-w', { epicId: 'e1' });
    const dir = path.join(cwd, 'session-manager-operations', 'project-pages', 'videos', 'vid-w');
    for (const f of ['index.html', 'meta.json']) fs.writeFileSync(path.join(dir, f), '{}');
    await dispatched(cwd, 'vid-d', { epicId: 'e2' });
    const r = await write(http, cwd, 'vid-d');
    expect(r.body).toEqual({ ok: true, entryId: 'vid-d', status: 'superseded', supersededBy: 'vid-w' });
    expect(autoApproveScripted).not.toHaveBeenCalled();
    expect(audit.map((a) => a[1])).toEqual([expect.objectContaining({ entryId: 'vid-d', ok: true, supersededBy: 'vid-w' })]);
  });

  test('duplicate of a draft that still waits: left waiting, not approved', async () => {
    const cwd = await mkProjectCwd();
    const { http, autoApproveScripted } = setupWith(cwd, [{ entryId: 'vid-w', epicId: 'e1', externalRef: 'post:a' }], { e2: scriptSource({ externalRef: 'post:a' }) });
    await dispatched(cwd, 'vid-w', { epicId: 'e1' });
    await dispatched(cwd, 'vid-d', { epicId: 'e2' });
    autoApproveScripted.mockResolvedValueOnce({ ok: false, error: 'busy', activeSlug: 'x' });
    expect((await write(http, cwd, 'vid-w')).body.autoApproveError).toBe('busy');
    const r = await write(http, cwd, 'vid-d');
    expect(r.body).toEqual({ ok: true, entryId: 'vid-d', status: 'waiting', waitingFor: 'vid-w' });
    expect(autoApproveScripted).toHaveBeenCalledTimes(1);
  });

  test("a person's Review first entry gets no approval and stays waiting", async () => {
    const cwd = await mkProjectCwd();
    const { http, autoApproveScripted, audit } = setupWith(cwd, [], { e1: { macroId: 'builtin-demo-video', producer: 'new-epic-ui' } });
    await dispatched(cwd, 'vid-p', { epicId: 'e1', extraInstructions: 'Video kind: Blog post' });
    expect((await write(http, cwd, 'vid-p')).body).toEqual({ ok: true, entryId: 'vid-p', status: 'waiting' });
    expect(autoApproveScripted).not.toHaveBeenCalled();
    expect(audit).toEqual([]);
  });
});
