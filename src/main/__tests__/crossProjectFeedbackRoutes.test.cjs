/**
 * crossProjectFeedbackRoutes.test.cjs — the HTTP hop for the project-to-project
 * conduit (lib/feedback-remote/crossProjectFeedback.cjs's registerAdminRoute).
 *
 * Why this is its own file. crossProjectFeedback.test.cjs drives
 * openFeedbackSession() directly, and the MCP tool definitions live in
 * scripts/scheduler-mcp-server.cjs — so the ROUTE REGISTRATION between them was
 * the one layer nothing exercised. That layer has a real, silent failure mode:
 * a route registered under a path the MCP client doesn't call (or not
 * registered at all) surfaces only as `{"ok":false,"error":"not found"}` from a
 * tool that otherwise looks perfectly wired. Confirmed live 2026-08-08 against
 * a running app whose process predated the route being added.
 *
 * These tests boot the real transport (localAdminHttp.cjs) on a throwaway port
 * and speak real HTTP to it, so the method+path pair is asserted end to end
 * rather than assumed.
 *
 * Run: timeout 300 npx vitest run src/main/__tests__/crossProjectFeedbackRoutes.test.cjs
 */

'use strict';

import { test, expect, beforeAll, afterAll, afterEach } from 'vitest';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const config = require('../config.cjs');
const { createAdminHttp, TOKEN_PATH } = require('../lib/feedback-remote/localAdminHttp.cjs');
const crossProjectFeedback = require('../lib/feedback-remote/crossProjectFeedback.cjs');
const { readActiveIndex } = require('../lib/epic/epicMint.cjs');

// Never let start() overwrite the RUNNING app's admin-api.json — that orphans
// scheduler-mcp-server.cjs until an app restart (the incident documented in
// localAdminHttp.cjs's resolveTokenPath).
const TEST_TOKEN_PATH = path.join(path.dirname(TOKEN_PATH), `admin-api.xproj-test-${process.pid}.json`);
process.env.SM_ADMIN_TOKEN_PATH = TEST_TOKEN_PATH;

let adminHttp;
let port;
let token;

beforeAll(async () => {
  adminHttp = createAdminHttp();
  crossProjectFeedback.registerAdminRoute(adminHttp);
  ({ port, token } = await adminHttp.start());
});

afterAll(async () => {
  if (adminHttp) await adminHttp.stop();
  fs.rmSync(TEST_TOKEN_PATH, { force: true });
});

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkProject({ managed = true } = {}) {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-xproj-route-'));
  config.addAllowedRoot(cwd);
  tmpDirs.push(cwd);
  if (managed) fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
  // Project-overlay fixture for the DEFAULT_FEEDBACK_AGENT ('architect') —
  // ensureEpic's write-time persona-existence check (epicMint.cjs) now
  // requires a real persona file to mint against; this keeps these tests
  // hermetic instead of depending on the host's ~/.claude/agents/.
  const agentsDir = path.join(cwd, '.claude', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, 'architect.md'), '---\nname: architect\nmodel: sonnet\n---\nFixture persona for tests.\n');
  return fs.realpathSync(cwd);
}

function request({ method = 'GET', path: reqPath, body, auth = true }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* non-JSON body */ }
        resolve({ status: res.statusCode, json, raw: data });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// The exact method+path pairs scripts/scheduler-mcp-server.cjs calls.
// If either of these two tests fails, the MCP tool is dead in the water and
// reports only "not found".
// ---------------------------------------------------------------------------

test('GET /admin/feedback/targets is registered and answers', async () => {
  // Scanned against an EMPTY throwaway root, never the developer's real
  // ~/.claude/projects/ — the transcripts tests create and delete folders
  // there in their own afterEach, and scanning it made this test race their
  // teardown (green alone, intermittently red under the full suite).
  const emptyRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-xproj-scan-'));
  tmpDirs.push(emptyRoot);
  const res = await request({
    method: 'GET',
    path: `/admin/feedback/targets?projectsDir=${encodeURIComponent(emptyRoot)}`,
  });
  expect(res.status).toBe(200);
  expect(res.json.ok).toBe(true);
  expect(res.json.projects).toEqual([]);
});

test('POST /admin/feedback/open-session is registered and delivers', async () => {
  const to = await mkProject();
  const from = await mkProject();
  const res = await request({
    method: 'POST',
    path: '/admin/feedback/open-session',
    body: {
      toCwd: to,
      fromCwd: from,
      title: 'Route smoke',
      body: 'Delivered over real HTTP.',
      ask: 'Carry the structured contract over the route.',
      where: ['src/main/adminApi.cjs'],
      motivation: 'Prove the route carries the structured contract.',
      acceptanceCriteria: ['Epic lands proposed'],
    },
  });
  expect(res.status).toBe(200);
  expect(res.json.ok).toBe(true);
  expect(res.json.status).toBe('proposed');

  // The write really landed in the receiving project, not just in the response.
  const epic = readActiveIndex(to).sessions[res.json.epicId];
  expect(epic.status).toBe('proposed');
  expect(epic.source.producer).toBe('cross-project-feedback');
  expect(epic.source.proposal.motivation).toBe('Prove the route carries the structured contract.');
  expect(epic.source.proposal.ask).toBe('Carry the structured contract over the route.');
  expect(epic.source.proposal.where).toEqual(['src/main/adminApi.cjs']);
});

test('a POST without ask answers 400 naming ask', async () => {
  const to = await mkProject();
  const from = await mkProject();
  const res = await request({
    method: 'POST',
    path: '/admin/feedback/open-session',
    body: {
      toCwd: to, fromCwd: from, title: 'No ask', body: 'b',
      where: ['w'], motivation: 'm', acceptanceCriteria: ['c'],
    },
  });
  expect(res.status).toBe(400);
  expect(res.json.ok).toBe(false);
  expect(res.json.error).toMatch(/ask is required/);
});

test('a refusal comes back as a 400 with the reason, not a 500 or a silent 200', async () => {
  const p = await mkProject();
  const res = await request({
    method: 'POST',
    path: '/admin/feedback/open-session',
    body: {
      toCwd: p, fromCwd: p, title: 'Same project', body: 'Should be refused.',
      ask: 'a', where: ['w'], motivation: 'm', acceptanceCriteria: ['c'],
    },
  });
  expect(res.status).toBe(400);
  expect(res.json.ok).toBe(false);
  expect(res.json.error).toMatch(/\/develop/);
});

test('a malformed JSON body is a 400, never an unhandled throw', async () => {
  const res = await request({ method: 'POST', path: '/admin/feedback/open-session', body: '{not json' });
  expect(res.status).toBe(400);
  expect(res.json.error).toMatch(/invalid JSON body/);
});

test('both routes are behind the transport\'s bearer auth', async () => {
  expect((await request({ method: 'GET', path: '/admin/feedback/targets', auth: false })).status).toBe(401);
  expect((await request({ method: 'POST', path: '/admin/feedback/open-session', body: {}, auth: false })).status).toBe(401);
});

test('a service id in the HTTP body gets no service ground; only invoke()\'s trusted channel does', async () => {
  const to = await mkProject();
  const from = await mkProject();
  const base = { toCwd: to, fromCwd: from, body: 'b', where: ['w'], motivation: 'm', acceptanceCriteria: ['a'], tag: 'bug', autoStart: true };
  // Distinct title + ask per send: the duplicate check stays on.
  let n = 0;
  const next = () => { n += 1; return { ...base, title: `Svc ${n}`, ask: `Change ${n}` }; };
  const spoof = await request({
    method: 'POST',
    path: '/admin/feedback/open-session',
    body: { ...next(), serviceId: 'svc-1', service: { serviceId: 'svc-1', startWork: { targets: ['*'] } }, trustedService: { serviceId: 'svc-1' } },
  });
  expect(spoof.status).toBe(200);
  expect(spoof.json.status).toBe('proposed');

  const local = createAdminHttp();
  const service = { serviceId: 'svc-1', name: 'Kiln', startWork: { targets: [to] } };
  crossProjectFeedback.registerAdminRoute(local, { getServiceStore: () => ({ list: () => [service] }) });
  const viaInvoke = await local.invoke('POST', '/admin/feedback/open-session', { body: next(), trustedService: { serviceId: 'svc-1' } });
  expect(viaInvoke.json.status).toBe('auto-approved');
  const noChannel = await local.invoke('POST', '/admin/feedback/open-session', { body: { ...next(), serviceId: 'svc-1' } });
  expect(noChannel.json.status).toBe('proposed');
  service.startWork = null; // revoke: takes effect at once
  const revoked = await local.invoke('POST', '/admin/feedback/open-session', { body: next(), trustedService: { serviceId: 'svc-1' } });
  expect(revoked.json.status).toBe('proposed');
});

test('owner check over real HTTP: a where path inside the sender\'s own repo answers 409 and mints nothing', async () => {
  const to = await mkProject();
  const from = await mkProject();
  const { execFileSync } = require('node:child_process');
  for (const d of [to, from]) execFileSync('git', ['init', '-q', d]);
  fs.writeFileSync(path.join(from, 'own.js'), '// sender file\n');
  const before = Object.keys(readActiveIndex(to).sessions).length;
  const res = await request({
    method: 'POST',
    path: '/admin/feedback/open-session',
    body: {
      toCwd: to, fromCwd: from, title: 'Fix own file', body: 'b', ask: 'Change own.js',
      where: [path.join(from, 'own.js')], motivation: 'm', acceptanceCriteria: ['a'],
    },
  });
  expect(res.status).toBe(409);
  expect(res.json.error).toMatch(/^Owner check: fix-at-home/);
  expect(res.json.error).toMatch(/run \/develop in your own session/);
  expect(Object.keys(readActiveIndex(to).sessions).length).toBe(before);
});
