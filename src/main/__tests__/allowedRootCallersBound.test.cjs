/**
 * allowedRootCallersBound.test.cjs — callers that register a project cwd with
 * config.addAllowedRoot route it through isProjectRoot first: '/' and HOME are
 * refused (addAllowedRoot never called); a marked project dir outside HOME is registered.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/allowedRootCallersBound.test.cjs
 */
'use strict';

import { test, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../config.cjs');
const { createPrd } = require('../lib/prd/prdCreate.cjs');
const { registerAdminRoute } = require('../lib/feedback-remote/projectHomeAdminRoutes.cjs');
const inbox = require('../lib/feedback-remote/siteFeedbackInbox.cjs');
const keystore = require('../lib/feedback-remote/feedbackBoxKeys.cjs');
const { __resetWarnedForTests } = require('../lib/projectRootBound.cjs');

const tmpDirs = [];
let prevSchedHome;
let schedHome;
beforeAll(() => {
  prevSchedHome = process.env.SM_SCHEDULER_HOME;
  schedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-bound-sched-'));
  process.env.SM_SCHEDULER_HOME = schedHome;
});
afterAll(() => {
  if (prevSchedHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevSchedHome;
  fs.rmSync(schedHome, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetWarnedForTests();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/** A marked project (ops root + .git) outside the real HOME, already a read root. */
function mkProject() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-bound-')));
  fs.mkdirSync(path.join(dir, 'session-manager-operations', 'feedback-inbox'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'));
  config.addAllowedRoot(dir);
  tmpDirs.push(dir);
  return dir;
}

function spyAdd() {
  return vi.spyOn(config, 'addAllowedRoot').mockImplementation(() => {});
}

async function callRoute(url, body) {
  const routes = new Map();
  registerAdminRoute({ registerRoute: (m, u, h) => routes.set(`${m} ${u}`, h) });
  const chunks = [Buffer.from(JSON.stringify(body))];
  const req = { on(ev, cb) { if (ev === 'data') chunks.forEach((c) => cb(c)); if (ev === 'end') cb(); return req; } };
  let status = null; let payload = null;
  const res = { writeHead(s) { status = s; }, end(b) { payload = b ? JSON.parse(b) : null; } };
  await routes.get(`POST ${url}`)(req, res, new URLSearchParams());
  return { status, body: payload };
}

const HTML = '<!DOCTYPE html><html><head></head><body><p>x</p></body></html>';

const prdInput = (cwd) => ({ title: 'Bound check', cwd, estimateMinutes: 5, goal: 'g', acceptanceCriteria: ['a'], implementationNotes: 'n' });
const noRemote = {
  async allocateParallelGroup() { return '1'; },
  async readPrd() { return { ok: false, error: 'missing' }; },
  async writePrd() { return { ok: false, error: 'stop' }; },
  async listPrds() { return { prds: [], total: 0, limit: 0, offset: 0, hasMore: false }; },
  async requestReconcile() {},
  async getJob() { return null; },
};

test('prdCreate refuses / and HOME without registering', async () => {
  const home = mkProject();
  const add = spyAdd();
  const r = await createPrd(prdInput('/'), noRemote);
  expect(r.ok).toBe(false);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const h = await createPrd(prdInput(home), noRemote);
  expect(h.ok).toBe(false);
  expect(h.status).toBe(400);
  expect(add).not.toHaveBeenCalled();
});

test('prdCreate registers a marked project outside HOME', async () => {
  const dir = mkProject();
  const add = spyAdd();
  await createPrd(prdInput(dir), noRemote);
  expect(add).toHaveBeenCalledWith(dir);
});

test('projectHomeAdminRoutes refuses / and HOME, registers a marked project', async () => {
  const home = mkProject();
  const dir = mkProject();
  const add = spyAdd();
  const root = await callRoute('/admin/project-home/write', { cwd: '/', html: HTML });
  expect(root.status).toBeGreaterThanOrEqual(400);
  expect(root.status).toBeLessThan(500);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const h = await callRoute('/admin/project-home/write', { cwd: home, html: HTML });
  expect(h.status).toBe(400);
  expect(h.body.error).toMatch(/not a project root/);
  const m = await callRoute('/admin/project-home/matrix/write', { cwd: home, matrix: {} });
  expect(m.status).toBe(400);
  expect(add).not.toHaveBeenCalled();
  vi.mocked(os.homedir).mockRestore();
  await callRoute('/admin/project-home/write', { cwd: dir, html: HTML });
  expect(add).toHaveBeenCalledWith(dir);
});

function feedbackItem(cwd) {
  return {
    cwd, hostId: 'FB-AB123', boxId: 'box_1', receivedAt: '2026-12-01T00:00:00.000Z', origin: 'https://example.com',
    report: { schemaVersion: 1, clientReportId: '00000000-0000-4000-8000-000000000001', project: 'p', type: 'bug', title: 't', details: 'd', user: null },
    screenshot: Buffer.from([1]), annotated: Buffer.from([2]),
  };
}

test('siteFeedbackInbox refuses / and HOME, registers a marked project', async () => {
  const home = mkProject();
  const dir = mkProject();
  const add = spyAdd();
  await expect(inbox.writeItem(feedbackItem('/'))).rejects.toThrow();
  await keystore.addBox({ boxId: 'box_h', projectCwd: home, publicKey: 'pkh', fingerprint: 'fph', privateKeyJwk: { kty: 'EC' } });
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  await expect(inbox.writeItem(feedbackItem(home))).rejects.toThrow();
  expect(add).not.toHaveBeenCalled();
  vi.mocked(os.homedir).mockRestore();
  await keystore.addBox({ boxId: 'box_d', projectCwd: dir, publicKey: 'pkd', fingerprint: 'fpd', privateKeyJwk: { kty: 'EC' } });
  add.mockRestore();
  const add2 = vi.spyOn(config, 'addAllowedRoot');
  await inbox.writeItem(feedbackItem(dir));
  expect(add2).toHaveBeenCalledWith(dir);
});

/** A marker-less dir outside HOME (no .git, no ops root). */
function mkBare() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-bare-')));
  tmpDirs.push(dir);
  return dir;
}

test('prdCreate refuses a marker-less dir outside HOME', async () => {
  const dir = mkBare();
  const add = spyAdd();
  const r = await createPrd(prdInput(dir), noRemote);
  expect(r.ok).toBe(false);
  expect(add).not.toHaveBeenCalledWith(dir);
});

test('delegationReadiness.installGuard refuses a marker-less dir outside HOME', async () => {
  const dir = mkBare();
  const add = spyAdd();
  const { installPrdWriteGuard } = require('../lib/epic/delegationReadiness.cjs');
  const r = await installPrdWriteGuard({ cwd: dir });
  expect(r.ok).toBe(false);
  expect(add).not.toHaveBeenCalledWith(dir);
  expect(fs.existsSync(path.join(dir, '.claude', 'settings.json'))).toBe(false);
});

test('toolRiskIpc refuses a marker-less dir outside HOME', async () => {
  const dir = mkBare();
  fs.mkdirSync(path.join(dir, '.claude'));
  const { removeToolRiskGuard, TOOL_RISK_GUARD_DEF } = require('../lib/claude/toolRiskIpc.cjs');
  const settings = { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node ${TOOL_RISK_GUARD_DEF.guardName}` }] }] } };
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(settings));
  const add = spyAdd();
  const r = await removeToolRiskGuard({ cwd: dir });
  expect(r.ok).toBe(false);
  expect(add).not.toHaveBeenCalledWith(dir);
});
