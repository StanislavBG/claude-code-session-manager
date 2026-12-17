/**
 * schedulerMcpServerDesktop.test.cjs — the desktop_stop MCP tool over POST
 * /admin/desktop/stop-task (status/run_task are agent ops: desktopOps.test.cjs). Same fake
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
test('only desktop_stop is listed, with its catalog description', async () => {
  const { TOOLS } = await load();
  expect(TOOLS.filter((x) => x.name.startsWith('desktop_')).map((x) => x.name)).toEqual(['desktop_stop']);
  const t = TOOLS.find((x) => x.name === 'desktop_stop');
  expect(t.description).toBe(composeDescription(MCP_TOOL_CATALOG.find((e) => e.name === 'desktop_stop')));
});

test('stop is allowed in a job and with no chat', async () => {
  const fake = await startFake(() => ({ status: 200, body: { ok: true } }));
  process.env.SM_SCHEDULER_JOB_SLUG = 'some-job';
  const mod = await load(fake.port);
  expect((await call(mod, 'desktop_stop', {})).isError).toBeFalsy();
  expect(fake.requests.map((q) => `${q.method} ${q.url}`)).toEqual(['POST /admin/desktop/stop-task']);
});

test.each([
  [500, { ok: false, reason: 'internal' }, /internal/],
  [502, { ok: false }, /HTTP 502/],
  [404, { ok: false, error: 'not found' }, /running app is older than the MCP server, so restart/],
])('HTTP %i maps to a clear error', async (status, body, re) => {
  const fake = await startFake(() => ({ status, body }));
  const r = await call(await load(fake.port), 'desktop_stop', {});
  expect(r.isError).toBe(true);
  expect(textOf(r)).toMatch(re);
});

test('app not running surfaces NOT_RUNNING_ERROR', async () => {
  const mod = await load();
  const r = await call(mod, 'desktop_stop', {});
  expect(r.isError).toBe(true);
  expect(textOf(r)).toBe(mod.NOT_RUNNING_ERROR);
});
