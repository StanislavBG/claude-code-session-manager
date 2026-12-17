/**
 * schedulerMcpServerDesktop.test.cjs — desktop_status / desktop_run_task /
 * desktop_stop MCP tools over GET /admin/desktop/status, POST
 * /admin/desktop/run-task and POST /admin/desktop/stop-task. Same fake
 * admin server + HOME-repointing pattern as schedulerMcpServerMacros.test.cjs.
 *
 * Run: timeout 120 npx vitest run src/main/lib/__tests__/schedulerMcpServerDesktop.test.cjs
 */
'use strict';

import { test, expect, afterEach, beforeEach } from 'vitest';
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const SERVER_PATH = path.join(__dirname, '../../../../scripts/scheduler-mcp-server.cjs');
const { MCP_TOOL_CATALOG, composeDescription } = require('../mcpToolCatalog.cjs');

const ENV_KEYS = ['SM_CHAT_SESSION_ID', 'SM_SCHEDULER_JOB_SLUG', 'SM_SCHEDULER_JOB_MCP_TOOLS', 'HOME'];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
const tmpDirs = [];
const servers = [];

beforeEach(() => {
  delete process.env.SM_CHAT_SESSION_ID;
  delete process.env.SM_SCHEDULER_JOB_SLUG;
  delete process.env.SM_SCHEDULER_JOB_MCP_TOOLS;
});

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  delete require.cache[require.resolve(SERVER_PATH)];
  while (servers.length) await new Promise((r) => servers.pop().close(r));
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

const TOKEN = 'test-token';

// Fake admin API: answers each request with reply(req) -> { status, body }.
function startFake(reply) {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const r = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
        requests.push(r);
        const { status, body } = reply(r);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, requests }));
  });
}

async function load(port) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-mcp-desktop-'));
  tmpDirs.push(home);
  if (port) {
    const p = path.join(home, '.claude', 'session-manager', 'admin-api.json');
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, JSON.stringify({ port, token: TOKEN }), 'utf8');
  }
  process.env.HOME = home;
  delete require.cache[require.resolve(SERVER_PATH)];
  return require(SERVER_PATH);
}

const call = (mod, name, args) => mod.handleCallTool({ params: { name, arguments: args } });
const textOf = (r) => r.content[0].text;
const ARGS = { text: 'Open the Downloads folder', mode: 'dry-run', seconds: 30 };

test('the three tools are listed with catalog descriptions; run_task schema is strict', async () => {
  const { TOOLS } = await load();
  for (const n of ['desktop_status', 'desktop_run_task', 'desktop_stop']) {
    const t = TOOLS.find((x) => x.name === n);
    expect(t.description).toBe(composeDescription(MCP_TOOL_CATALOG.find((e) => e.name === n)));
  }
  const s = TOOLS.find((x) => x.name === 'desktop_run_task').inputSchema;
  expect(s.additionalProperties).toBe(false);
  expect(s.properties.mode.enum).toEqual(['dry-run', 'guide', 'background', 'drive']);
  expect([s.properties.text.minLength, s.properties.text.maxLength]).toEqual([1, 500]);
  expect([s.properties.seconds.minimum, s.properties.seconds.maximum]).toEqual([5, 300]);
});

test('job + chat: run_task refused with no call', async () => {
  const fake = await startFake(() => ({ status: 200, body: { ok: true } }));
  process.env.SM_SCHEDULER_JOB_SLUG = 'some-job';
  process.env.SM_CHAT_SESSION_ID = 'chat-1';
  const r = await call(await load(fake.port), 'desktop_run_task', ARGS);
  expect(r.isError).toBe(true);
  expect(textOf(r)).toMatch(/refused/);
  expect(fake.requests).toHaveLength(0);
});

test('neither job nor chat: run_task refused with no call', async () => {
  const fake = await startFake(() => ({ status: 200, body: { ok: true } }));
  const r = await call(await load(fake.port), 'desktop_run_task', ARGS);
  expect(r.isError).toBe(true);
  expect(fake.requests).toHaveLength(0);
});

test('chat only: run_task posts the body with X-SM-Origin', async () => {
  const fake = await startFake(() => ({ status: 200, body: { ok: true, outcome: 'started' } }));
  process.env.SM_CHAT_SESSION_ID = 'chat-1';
  const r = await call(await load(fake.port), 'desktop_run_task', ARGS);
  expect(r.isError).toBeFalsy();
  expect(fake.requests).toHaveLength(1);
  const q = fake.requests[0];
  expect([q.method, q.url]).toEqual(['POST', '/admin/desktop/run-task']);
  expect(q.body).toEqual(ARGS);
  expect(q.headers['x-sm-origin']).toBe('mcp:chat-1');
  expect(q.headers.authorization).toBe(`Bearer ${TOKEN}`);
});

test('status and stop are allowed in a job and with no chat', async () => {
  const fake = await startFake(() => ({ status: 200, body: { ok: true } }));
  process.env.SM_SCHEDULER_JOB_SLUG = 'some-job';
  const mod = await load(fake.port);
  expect((await call(mod, 'desktop_status', {})).isError).toBeFalsy();
  expect((await call(mod, 'desktop_stop', {})).isError).toBeFalsy();
  expect(fake.requests.map((q) => `${q.method} ${q.url}`)).toEqual(['GET /admin/desktop/status', 'POST /admin/desktop/stop-task']);
});

test.each([
  [409, { ok: false, reason: 'desktop-control-off' }, /App Settings > Voice/],
  [400, { ok: false, reason: 'invalid-input', detail: 'text: too long' }, /invalid-input — text: too long/],
  [500, { ok: false, reason: 'internal' }, /internal/],
  [502, { ok: false }, /HTTP 502/],
  [404, { ok: false, error: 'not found' }, /running app is older than the MCP server, so restart/],
])('HTTP %i maps to a clear error', async (status, body, re) => {
  const fake = await startFake(() => ({ status, body }));
  process.env.SM_CHAT_SESSION_ID = 'chat-1';
  const r = await call(await load(fake.port), 'desktop_run_task', ARGS);
  expect(r.isError).toBe(true);
  expect(textOf(r)).toMatch(re);
});

test('app not running surfaces NOT_RUNNING_ERROR', async () => {
  const mod = await load();
  const r = await call(mod, 'desktop_status', {});
  expect(r.isError).toBe(true);
  expect(textOf(r)).toBe(mod.NOT_RUNNING_ERROR);
});
