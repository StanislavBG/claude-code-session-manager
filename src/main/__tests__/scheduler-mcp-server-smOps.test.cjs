/**
 * scheduler-mcp-server-smOps.test.cjs — the sm_get / sm_set MCP tools: request
 * shapes over POST /admin/ops/get|set, caller identity from env only, sm_set
 * refused before any request outside a human chat session, error passthrough.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/scheduler-mcp-server-smOps.test.cjs
 */
'use strict';

import { test, expect, afterEach } from 'vitest';
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const SERVER_PATH = path.join(__dirname, '../../../scripts/scheduler-mcp-server.cjs');
const ENV_KEYS = ['HOME', 'SM_CHAT_SESSION_ID', 'SM_PROJECT_ROOT', 'SM_SCHEDULER_JOB_SLUG', 'SM_SCHEDULER_JOB_MCP_TOOLS', 'SM_KG_INTERNAL'];
const tmpDirs = [];
const servers = [];
let savedEnv = null;

afterEach(async () => {
  if (savedEnv) {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    savedEnv = null;
  }
  delete require.cache[require.resolve(SERVER_PATH)];
  while (servers.length) await new Promise((r) => servers.pop().close(r));
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

function startFakeAdminServer(status, body) {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
  });
}

async function setup(env, { status = 200, body = { ok: true, op: 'x', result: {} } } = {}) {
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-mcp-smops-'));
  tmpDirs.push(homeDir);
  const { server, requests } = await startFakeAdminServer(status, body);
  servers.push(server);
  const tokenPath = path.join(homeDir, '.claude', 'session-manager', 'admin-api.json');
  await fsp.mkdir(path.dirname(tokenPath), { recursive: true });
  await fsp.writeFile(tokenPath, JSON.stringify({ port: server.address().port, token: 't' }), 'utf8');
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.HOME = homeDir;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  delete require.cache[require.resolve(SERVER_PATH)];
  return { ...require(SERVER_PATH), requests };
}

const call = (h, name, args) => h({ params: { name, arguments: args } });
const CHAT = { SM_CHAT_SESSION_ID: 'sess-1', SM_PROJECT_ROOT: '/proj' };

test('TOOLS has sm_get and sm_set with op required', async () => {
  const { TOOLS } = await setup({});
  for (const n of ['sm_get', 'sm_set']) {
    const t = TOOLS.find((x) => x.name === n);
    expect(t).toBeTruthy();
    expect(t.inputSchema.required).toEqual(['op']);
  }
  expect(TOOLS.find((x) => x.name === 'sm_set').inputSchema.properties.humanRequestQuote.type).toBe('string');
});

test('sm_get posts to /admin/ops/get with env identity, ignoring caller identity args', async () => {
  const { handleCallTool, requests } = await setup(CHAT);
  const r = await call(handleCallTool, 'sm_get', {
    op: 'ops.list', args: { a: 1 }, originClaudeSessionId: 'evil', originProjectRoot: '/evil', humanRequestQuote: 'q',
  });
  expect(r.isError).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('POST');
  expect(requests[0].url).toBe('/admin/ops/get');
  expect(requests[0].body).toEqual({ op: 'ops.list', args: { a: 1 }, originClaudeSessionId: 'sess-1', originProjectRoot: '/proj' });
});

test('sm_set posts to /admin/ops/set with env identity and the quote', async () => {
  const { handleCallTool, requests } = await setup(CHAT);
  const r = await call(handleCallTool, 'sm_set', {
    op: 'epic.complete', args: { x: 'y' }, humanRequestQuote: 'mark it done', originClaudeSessionId: 'evil', originProjectRoot: '/evil',
  });
  expect(r.isError).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('/admin/ops/set');
  expect(requests[0].body).toEqual({
    op: 'epic.complete', args: { x: 'y' }, humanRequestQuote: 'mark it done', originClaudeSessionId: 'sess-1', originProjectRoot: '/proj',
  });
});

test.each([
  ['a Task / internal headless run', { ...CHAT, SM_KG_INTERNAL: '1' }],
  ['a scheduled job', { ...CHAT, SM_SCHEDULER_JOB_SLUG: '42-job' }],
  ['no chat session', { SM_PROJECT_ROOT: '/proj' }],
])('sm_set refused inside %s with 0 requests', async (_l, env) => {
  const { handleCallTool, requests } = await setup(env);
  const r = await call(handleCallTool, 'sm_set', { op: 'epic.complete', humanRequestQuote: 'q' });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/refused: sm_set/);
  expect(requests).toHaveLength(0);
});

test('missing op is refused without a request', async () => {
  const { handleCallTool, requests } = await setup(CHAT);
  expect((await call(handleCallTool, 'sm_get', {})).isError).toBe(true);
  expect((await call(handleCallTool, 'sm_set', { op: '' })).isError).toBe(true);
  expect(requests).toHaveLength(0);
});

test('admin error passes through', async () => {
  const { handleCallTool } = await setup(CHAT, { status: 403, body: { ok: false, error: 'human_request_unverified', reason: 'quote not found' } });
  const r = await call(handleCallTool, 'sm_set', { op: 'epic.complete', humanRequestQuote: 'q' });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/human_request_unverified|quote not found/);
});
