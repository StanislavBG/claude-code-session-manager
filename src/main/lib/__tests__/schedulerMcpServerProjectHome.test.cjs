/**
 * schedulerMcpServerProjectHome.test.cjs — the single project_home_write MCP
 * tool that wraps POST /admin/project-home/write.
 * Covers: presence in TOOLS, catalog-composed descriptions, correct
 * route/payload dispatch via a stubbed admin HTTP server, cwd defaulting to
 * SM_PROJECT_ROOT/process.cwd() when omitted, and the app-not-running failure
 * shape.
 *
 * Same HOME-repointing pattern as schedulerMcpServerHelp.test.cjs — see that
 * file's header for why.
 *
 * Run: timeout 120 npx vitest run src/main/lib/__tests__/schedulerMcpServerProjectHome.test.cjs
 */
'use strict';

import { test, expect, afterEach } from 'vitest';
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const SERVER_PATH = path.join(__dirname, '../../../../scripts/scheduler-mcp-server.cjs');
const { MCP_TOOL_CATALOG, composeDescription } = require('../mcpToolCatalog.cjs');

const TOOL_NAME = 'project_home_write';
const OLD_TOOL_NAMES = [
  'project_home_get_contract',
  'project_home_validate_summary',
  'project_home_render',
  'project_home_status',
];

const tmpDirs = [];
const servers = [];
let originalHome;
let originalProjectRoot;

afterEach(async () => {
  if (originalHome !== undefined) {
    process.env.HOME = originalHome;
    originalHome = undefined;
  }
  if (originalProjectRoot !== undefined) {
    if (originalProjectRoot === null) delete process.env.SM_PROJECT_ROOT;
    else process.env.SM_PROJECT_ROOT = originalProjectRoot;
    originalProjectRoot = undefined;
  }
  delete require.cache[require.resolve(SERVER_PATH)];
  while (servers.length) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    await fsp.rm(d, { recursive: true, force: true });
  }
});

async function mkTmp() {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-mcp-project-home-'));
  tmpDirs.push(d);
  return d;
}

/** Starts a fake admin HTTP server that records every request and answers with `body`. */
function startFakeAdminServer(token, body) {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'bad token' }));
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        requests.push({
          method: req.method,
          url: req.url,
          body: raw ? JSON.parse(raw) : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
  });
}

function requireServerWithHome(homeDir) {
  originalHome = process.env.HOME;
  process.env.HOME = homeDir;
  delete require.cache[require.resolve(SERVER_PATH)];
  const mod = require(SERVER_PATH);
  // HOME stays redirected until afterEach: admin-token path resolves lazily.
  return mod;
}

async function writeAdminConfig(homeDir, { port, token, appVersion }) {
  const tokenPath = path.join(homeDir, '.claude', 'session-manager', 'admin-api.json');
  await fsp.mkdir(path.dirname(tokenPath), { recursive: true });
  const cfg = appVersion === undefined ? { port, token } : { port, token, appVersion };
  await fsp.writeFile(tokenPath, JSON.stringify(cfg), 'utf8');
}

function callTool(handleCallTool, name, args) {
  return handleCallTool({ params: { name, arguments: args } });
}

test('project_home_write is the only project_home_* tool, with html required and cwd optional', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  expect(TOOLS.filter((t) => t.name.startsWith('project_home_')).map((t) => t.name)).toEqual([TOOL_NAME]);
  for (const old of OLD_TOOL_NAMES) expect(TOOLS.find((t) => t.name === old)).toBeUndefined();
  const tool = TOOLS.find((t) => t.name === TOOL_NAME);
  expect(tool.inputSchema.type).toBe('object');
  expect(tool.inputSchema.properties.cwd).toBeTruthy();
  expect(tool.inputSchema.properties.html).toBeTruthy();
  expect(tool.inputSchema.required).toEqual(['html']);
});

test('project_home_write description equals the catalog-composed string; old entries are gone', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const tool = TOOLS.find((t) => t.name === TOOL_NAME);
  const entry = MCP_TOOL_CATALOG.find((e) => e.name === TOOL_NAME);
  expect(entry).toBeTruthy();
  expect(entry.group).toBe('project-home');
  expect(tool.description).toBe(composeDescription(entry));
  for (const old of OLD_TOOL_NAMES) expect(MCP_TOOL_CATALOG.find((e) => e.name === old)).toBeUndefined();
});

test('project_home_write dispatches POST /admin/project-home/write with cwd+html', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true, path: '/abs/home.html', bytes: 12 });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  const { handleCallTool } = requireServerWithHome(homeDir);
  const html = '<!DOCTYPE html><html></html>';
  const result = await callTool(handleCallTool, TOOL_NAME, { cwd: '/home/bilko/Projects/session-manager', html });
  expect(result.isError).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('POST');
  expect(requests[0].url).toBe('/admin/project-home/write');
  expect(requests[0].body).toEqual({ cwd: '/home/bilko/Projects/session-manager', html });
});

test('project_home_write requires a non-empty html', async () => {
  const homeDir = await mkTmp();
  const { handleCallTool } = requireServerWithHome(homeDir);
  for (const args of [{ cwd: '/x' }, { cwd: '/x', html: '' }]) {
    const result = await callTool(handleCallTool, TOOL_NAME, args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('html');
  }
});

test('project_home_write defaults cwd to SM_PROJECT_ROOT when omitted', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  originalProjectRoot = process.env.SM_PROJECT_ROOT ?? null;
  process.env.SM_PROJECT_ROOT = '/home/bilko/Projects/session-manager/session-manager-operations/scheduler/epics/some-epic/worktree';

  const { handleCallTool } = requireServerWithHome(homeDir);
  await callTool(handleCallTool, TOOL_NAME, { html: '<p>x</p>' });
  expect(requests).toHaveLength(1);
  expect(requests[0].body.cwd).toBe(process.env.SM_PROJECT_ROOT);
});

test('project_home_write returns the app-not-running error when the admin API is unreachable', async () => {
  const homeDir = await mkTmp();
  const { handleCallTool, NOT_RUNNING_ERROR } = requireServerWithHome(homeDir);
  const result = await callTool(handleCallTool, TOOL_NAME, { html: '<p>x</p>' });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe(NOT_RUNNING_ERROR);
});

const DEMO_VIDEO_TOOL_NAME = 'project_demo_video_write';

test('project_demo_video_write is listed in TOOLS with html/htmlPath optional and cwd optional', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const tool = TOOLS.find((t) => t.name === DEMO_VIDEO_TOOL_NAME);
  expect(tool).toBeTruthy();
  expect(tool.inputSchema.type).toBe('object');
  expect(tool.inputSchema.properties.cwd).toBeTruthy();
  expect(tool.inputSchema.properties.html).toBeTruthy();
  expect(tool.inputSchema.properties.htmlPath.type).toBe('string');
  expect(tool.inputSchema.required ?? []).not.toContain('html');
});

test('project_demo_video_write html description advertises 5 <= N <= 300', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const tool = TOOLS.find((t) => t.name === DEMO_VIDEO_TOOL_NAME);
  const d = tool.inputSchema.properties.html.description;
  expect(d).toContain('5 <= N <= 300');
  expect(d).toContain('5-300 seconds');
  expect(d).toContain('2 MiB per started 30 s');
  expect(d).not.toContain('30-second');
  expect(d).not.toMatch(/<= 30\b/);
});

test('project_demo_video_write description equals the catalog-composed string', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const tool = TOOLS.find((t) => t.name === DEMO_VIDEO_TOOL_NAME);
  const entry = MCP_TOOL_CATALOG.find((e) => e.name === DEMO_VIDEO_TOOL_NAME);
  expect(entry).toBeTruthy();
  expect(entry.group).toBe('project-home');
  expect(tool.description).toBe(composeDescription(entry));
});

test('project_demo_video_write dispatches POST /admin/project-home/demo-video/write with cwd+html', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true, path: '/abs/demo-video/index.html', bytes: 12 });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  const { handleCallTool } = requireServerWithHome(homeDir);
  const html = '<!DOCTYPE html><html></html>';
  const result = await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, { cwd: '/home/bilko/Projects/session-manager', html });
  expect(result.isError).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('POST');
  expect(requests[0].url).toBe('/admin/project-home/demo-video/write');
  expect(requests[0].body).toEqual({ cwd: '/home/bilko/Projects/session-manager', html });
});

test('project_demo_video_write defaults cwd to SM_PROJECT_ROOT when omitted', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  originalProjectRoot = process.env.SM_PROJECT_ROOT ?? null;
  process.env.SM_PROJECT_ROOT = '/home/bilko/Projects/session-manager/session-manager-operations/scheduler/epics/some-epic/worktree';

  const { handleCallTool } = requireServerWithHome(homeDir);
  await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, { html: '<p>x</p>' });
  expect(requests).toHaveLength(1);
  expect(requests[0].body.cwd).toBe(process.env.SM_PROJECT_ROOT);
});

test('project_demo_video_write requires html or htmlPath', async () => {
  const homeDir = await mkTmp();
  const { handleCallTool } = requireServerWithHome(homeDir);
  for (const args of [{ cwd: '/x' }, { cwd: '/x', html: '' }]) {
    const result = await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('html');
  }
});

test('project_demo_video_write surfaces a 4xx admin error to the caller', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: false, error: 'html must declare <meta name="sm-demo-duration" ...>' });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  const { handleCallTool } = requireServerWithHome(homeDir);
  const result = await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, { html: '<p>x</p>' });
  expect(requests).toHaveLength(1);
  expect(result.content[0].text).toContain('sm-demo-duration');
});

test('project_demo_video_write htmlPath posts the file contents verbatim', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const dir = await mkTmp();
  const file = path.join(dir, 'demo.html');
  const html = '<!DOCTYPE html><html><body>data:audio/wav;base64,' + 'QUJD'.repeat(1000) + ' é</body></html>';
  await fsp.writeFile(file, html, 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  const result = await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, { cwd: '/proj', htmlPath: file });
  expect(result.isError).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('/admin/project-home/demo-video/write');
  expect(requests[0].body).toEqual({ cwd: '/proj', html });
});

test('project_demo_video_write rejects bad html/htmlPath combinations without calling the admin API', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const dir = await mkTmp();
  const good = path.join(dir, 'ok.html');
  await fsp.writeFile(good, '<p>x</p>', 'utf8');
  const txt = path.join(dir, 'a.txt');
  await fsp.writeFile(txt, '<p>x</p>', 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  const cases = [
    { html: '<p>x</p>', htmlPath: good },
    {},
    { htmlPath: 'relative/demo.html' },
    { htmlPath: txt },
    { htmlPath: path.join(dir, 'missing.html') },
    { htmlPath: dir + '.html' },
  ];
  for (const args of cases) {
    const result = await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, { cwd: '/proj', ...args });
    expect(result.isError).toBe(true);
  }
  expect(requests).toHaveLength(0);
});

test('project_demo_video_write rejects an htmlPath over 2MB', async () => {
  const homeDir = await mkTmp();
  const dir = await mkTmp();
  const big = path.join(dir, 'big.html');
  await fsp.writeFile(big, 'a'.repeat(2 * 1024 * 1024 + 1), 'utf8');
  const { handleCallTool } = requireServerWithHome(homeDir);
  const result = await callTool(handleCallTool, DEMO_VIDEO_TOOL_NAME, { cwd: '/proj', htmlPath: big });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('exceeds');
});

test('project_page_write and project_video_write are listed with catalog descriptions and required fields', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const page = TOOLS.find((t) => t.name === 'project_page_write');
  const video = TOOLS.find((t) => t.name === 'project_video_write');
  expect(page.inputSchema.required).toEqual(['pageId', 'title']);
  expect(video.inputSchema.required).toEqual(['videoId', 'title', 'kind', 'lengthS', 'meta']);
  expect(video.inputSchema.properties.kind.enum).toContain('real-content');
  for (const [tool, name] of [[page, 'project_page_write'], [video, 'project_video_write']]) {
    expect(tool.inputSchema.properties.htmlPath.type).toBe('string');
    expect(tool.description).toBe(composeDescription(MCP_TOOL_CATALOG.find((e) => e.name === name)));
  }
  expect(page.inputSchema.properties.html.description).toContain('scripts never run');
  expect(video.inputSchema.properties.meta).toBeTruthy();
  // aliases still present
  expect(TOOLS.find((t) => t.name === 'project_home_write')).toBeTruthy();
  expect(TOOLS.find((t) => t.name === 'project_demo_video_write')).toBeTruthy();
});

test('project_page_write posts to /admin/project-home/pages/write, reading htmlPath via the shared helper', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const dir = await mkTmp();
  const file = path.join(dir, 'p.html');
  await fsp.writeFile(file, '<p>é</p>', 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  let r = await callTool(handleCallTool, 'project_page_write', { cwd: '/proj', pageId: 'arch', title: 'Arch', topic: 't', html: '<p>x</p>' });
  expect(r.isError).toBeFalsy();
  r = await callTool(handleCallTool, 'project_page_write', { cwd: '/proj', pageId: 'arch', title: 'Arch', htmlPath: file });
  expect(r.isError).toBeFalsy();
  expect(requests.map((q) => q.url)).toEqual(['/admin/project-home/pages/write', '/admin/project-home/pages/write']);
  expect(requests[0].body).toEqual({ cwd: '/proj', pageId: 'arch', title: 'Arch', topic: 't', html: '<p>x</p>' });
  expect(requests[1].body).toEqual({ cwd: '/proj', pageId: 'arch', title: 'Arch', html: '<p>é</p>' });
});

test('project_page_write rejects missing fields and bad html/htmlPath without calling the admin API', async () => {
  const homeDir = await mkTmp();
  const { server, requests } = await startFakeAdminServer('t', { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token: 't' });
  const { handleCallTool } = requireServerWithHome(homeDir);
  for (const args of [{ title: 'x', html: '<p/>' }, { pageId: 'a', html: '<p/>' }, { pageId: 'a', title: 'x' },
    { pageId: 'a', title: 'x', html: '<p/>', htmlPath: '/a.html' }, { pageId: 'a', title: 'x', htmlPath: 'rel.html' }]) {
    const r = await callTool(handleCallTool, 'project_page_write', args);
    expect(r.isError).toBe(true);
  }
  expect(requests).toHaveLength(0);
});

test('project_video_write posts to /admin/project-home/videos/write with meta and htmlPath support', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const dir = await mkTmp();
  const file = path.join(dir, 'v.html');
  await fsp.writeFile(file, '<p>v</p>', 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  const base = { cwd: '/proj', videoId: 'demo', title: 'Demo', kind: 'project-demo', lengthS: 30, meta: { a: 1 } };
  let r = await callTool(handleCallTool, 'project_video_write', { ...base, html: '<p>x</p>' });
  expect(r.isError).toBeFalsy();
  r = await callTool(handleCallTool, 'project_video_write', { ...base, htmlPath: file });
  expect(r.isError).toBeFalsy();
  expect(requests.map((q) => q.url)).toEqual(['/admin/project-home/videos/write', '/admin/project-home/videos/write']);
  expect(requests[0].body).toEqual({ ...base, html: '<p>x</p>' });
  expect(requests[1].body).toEqual({ ...base, html: '<p>v</p>' });
  for (const bad of [{ lengthS: 'x' }, { kind: '' }, { videoId: undefined }]) {
    const e = await callTool(handleCallTool, 'project_video_write', { ...base, html: '<p>x</p>', ...bad });
    expect(e.isError).toBe(true);
  }
  expect(requests).toHaveLength(2);
});

const CHARACTER_TOOL = 'project_character_write';

test('project_character_write is listed with json required, js/jsPath/replace/cwd optional', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const tool = TOOLS.find((t) => t.name === CHARACTER_TOOL);
  expect(tool).toBeTruthy();
  expect(tool.inputSchema.required).toEqual(['json']);
  for (const k of ['cwd', 'json', 'js', 'jsPath', 'replace']) expect(tool.inputSchema.properties[k]).toBeTruthy();
});

test('project_character_write dispatches POST /admin/project-home/character/write', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  const { handleCallTool } = requireServerWithHome(homeDir);
  const json = { name: 'Bit' };
  const result = await callTool(handleCallTool, CHARACTER_TOOL, { cwd: '/p', json, js: 'x', replace: true });
  expect(result.isError).toBeFalsy();
  expect(requests[0].url).toBe('/admin/project-home/character/write');
  expect(requests[0].body).toEqual({ cwd: '/p', json, js: 'x', replace: true });
});

test('project_character_write reads jsPath verbatim and omits replace when unset', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const jsPath = path.join(homeDir, 'character.js');
  await fsp.writeFile(jsPath, 'module.exports = 1;', 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  const result = await callTool(handleCallTool, CHARACTER_TOOL, { cwd: '/p', json: '{"name":"Bit"}', jsPath });
  expect(result.isError).toBeFalsy();
  expect(requests[0].body).toEqual({ cwd: '/p', json: '{"name":"Bit"}', js: 'module.exports = 1;' });
});

test('project_character_write rejects bad argument combinations without calling the admin API', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });

  const { handleCallTool } = requireServerWithHome(homeDir);
  const noJson = await callTool(handleCallTool, CHARACTER_TOOL, { js: 'x' });
  expect(noJson.isError).toBe(true);
  const neither = await callTool(handleCallTool, CHARACTER_TOOL, { json: {} });
  expect(neither.isError).toBe(true);
  const both = await callTool(handleCallTool, CHARACTER_TOOL, { json: {}, js: 'x', jsPath: '/a.js' });
  expect(both.isError).toBe(true);
  const relative = await callTool(handleCallTool, CHARACTER_TOOL, { json: {}, jsPath: 'a.js' });
  expect(relative.isError).toBe(true);
  expect(requests).toHaveLength(0);
});

const { SOUND_NAME_RE, MAX_BED_WAV_BYTES, MAX_SOUNDS_TOTAL_BYTES } = require('../demo-video-kit/projectSounds.cjs');

test('project_character_write lists optional soundPaths (object of strings); json stays the only required arg', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const tool = TOOLS.find((t) => t.name === CHARACTER_TOOL);
  expect(tool.inputSchema.required).toEqual(['json']);
  expect(tool.inputSchema.properties.soundPaths).toMatchObject({ type: 'object', additionalProperties: { type: 'string' } });
});

test('project_character_write without soundPaths sends no sounds key', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const { handleCallTool } = requireServerWithHome(homeDir);
  const r = await callTool(handleCallTool, CHARACTER_TOOL, { cwd: '/p', json: { name: 'Bit' }, js: 'x' });
  expect(r.isError).toBeFalsy();
  expect(requests[0].body).toEqual({ cwd: '/p', json: { name: 'Bit' }, js: 'x' });
  expect('sounds' in requests[0].body).toBe(false);
});

test('project_character_write reads soundPaths into body.sounds as base64', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true, sounds: ['bark', 'garden'] });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token, appVersion: '0.150.0' });
  const bark = path.join(homeDir, 'bark.wav');
  const garden = path.join(homeDir, 'garden.WAV');
  await fsp.writeFile(bark, Buffer.from('RIFFbark'));
  await fsp.writeFile(garden, Buffer.from('RIFFgarden'));
  const { handleCallTool } = requireServerWithHome(homeDir);
  const r = await callTool(handleCallTool, CHARACTER_TOOL, {
    cwd: '/p', json: { name: 'Bit' }, js: 'x', replace: true, soundPaths: { bark, garden },
  });
  expect(r.isError).toBeFalsy();
  expect(requests[0].body).toEqual({
    cwd: '/p', json: { name: 'Bit' }, js: 'x', replace: true,
    sounds: { bark: Buffer.from('RIFFbark').toString('base64'), garden: Buffer.from('RIFFgarden').toString('base64') },
  });
});

test('project_character_write refuses bad soundPaths by name, without file contents or an admin call', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true, sounds: [] });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const good = path.join(homeDir, 'good.wav');
  await fsp.writeFile(good, 'SECRETCONTENT');
  const empty = path.join(homeDir, 'empty.wav');
  await fsp.writeFile(empty, '');
  const mp3 = path.join(homeDir, 'x.mp3');
  await fsp.writeFile(mp3, 'SECRETCONTENT');
  const dir = path.join(homeDir, 'dir.wav');
  await fsp.mkdir(dir);
  const big = path.join(homeDir, 'big.wav');
  await fsp.writeFile(big, Buffer.alloc(MAX_BED_WAV_BYTES + 1));
  const near = path.join(homeDir, 'near.wav');
  await fsp.writeFile(near, Buffer.alloc(MAX_BED_WAV_BYTES));
  const { handleCallTool } = requireServerWithHome(homeDir);
  const base = { cwd: '/p', json: { name: 'Bit' }, js: 'x' };
  const cases = [
    [['a.wav'], /soundPaths must be an object/],
    ['nope', /soundPaths must be an object/],
    [{ Bark: good }, new RegExp(`soundPaths key "Bark" is not a sound name`)],
    [{ bark: 'rel/bark.wav' }, /soundPaths\.bark must be an absolute path/],
    [{ bark: 42 }, /soundPaths\.bark must be an absolute path/],
    [{ bark: mp3 }, /soundPaths\.bark must end in \.wav/],
    [{ bark: dir }, /soundPaths\.bark is not a regular file/],
    [{ bark: empty }, /soundPaths\.bark file is empty/],
    [{ bark: big }, new RegExp(`soundPaths\\.bark file exceeds ${MAX_BED_WAV_BYTES} bytes`)],
    [{ bark: path.join(homeDir, 'missing.wav') }, /cannot read soundPaths\.bark: ENOENT/],
    [{ a: near, b: near, c: near }, new RegExp(`soundPaths files exceed ${MAX_SOUNDS_TOTAL_BYTES} bytes in all`)],
  ];
  expect(SOUND_NAME_RE.test('Bark')).toBe(false);
  for (const [soundPaths, re] of cases) {
    const r = await callTool(handleCallTool, CHARACTER_TOOL, { ...base, soundPaths });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(re);
    expect(r.content[0].text).not.toContain('SECRETCONTENT');
  }
  expect(requests).toHaveLength(0);
});

test('project_character_write reports an app too old to save sounds instead of a false success', async () => {
  for (const appVersion of ['0.142.0', undefined]) {
    const homeDir = await mkTmp();
    const token = 'test-token';
    const { server } = await startFakeAdminServer(token, { ok: true });
    servers.push(server);
    await writeAdminConfig(homeDir, { port: server.address().port, token, appVersion });
    const bark = path.join(homeDir, 'bark.wav');
    await fsp.writeFile(bark, 'RIFF');
    const { handleCallTool } = requireServerWithHome(homeDir);
    const r = await callTool(handleCallTool, CHARACTER_TOOL, { cwd: '/p', json: { name: 'Bit' }, js: 'x', soundPaths: { bark } });
    expect(r.isError).toBe(true);
    const text = r.content[0].text;
    expect(text).toContain(appVersion ? 'v0.142.0' : 'version not reported');
    expect(text).toMatch(/saved character\.json but ignored its sounds/);
    expect(text).toMatch(/predates project sounds/);
    expect(text).toMatch(/replace: true/);
    delete require.cache[require.resolve(SERVER_PATH)];
    process.env.HOME = originalHome;
    originalHome = undefined;
  }
});

// ── project_matrix_read / project_matrix_write ──────────────────────────────

const MATRIX_READ = 'project_matrix_read';
const MATRIX_WRITE = 'project_matrix_write';
const SAMPLE_MATRIX = { version: 1, products: [{ id: 'self', name: 'Session Manager' }], groups: [] };

let originalJobScope;
afterEach(() => {
  if (originalJobScope !== undefined) {
    if (originalJobScope === null) delete process.env.SM_SCHEDULER_JOB_MCP_TOOLS;
    else process.env.SM_SCHEDULER_JOB_MCP_TOOLS = originalJobScope;
    originalJobScope = undefined;
  }
});

test('project_matrix_read and project_matrix_write are listed with catalog descriptions and optional args', async () => {
  const homeDir = await mkTmp();
  const { TOOLS } = requireServerWithHome(homeDir);
  const read = TOOLS.find((t) => t.name === MATRIX_READ);
  const write = TOOLS.find((t) => t.name === MATRIX_WRITE);
  expect(read).toBeTruthy();
  expect(write).toBeTruthy();
  expect(read.inputSchema.properties.cwd).toBeTruthy();
  for (const k of ['cwd', 'matrix', 'matrixPath', 'model']) expect(write.inputSchema.properties[k]).toBeTruthy();
  expect(write.inputSchema.properties.matrix.type).toBe('object');
  expect(write.inputSchema.properties.matrixPath.type).toBe('string');
  expect(read.inputSchema.required ?? []).toEqual([]);
  expect(write.inputSchema.required ?? []).toEqual([]);
  for (const [tool, name] of [[read, MATRIX_READ], [write, MATRIX_WRITE]]) {
    const entry = MCP_TOOL_CATALOG.find((e) => e.name === name);
    expect(entry.group).toBe('project-home');
    expect(tool.description).toBe(composeDescription(entry));
  }
});

test('project_matrix_read posts {cwd} to /admin/project-home/matrix/read, defaulting cwd to SM_PROJECT_ROOT', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const reply = { ok: true, matrix: SAMPLE_MATRIX, error: null, path: '/p/matrix.json', schema: { type: 'object' } };
  const { server, requests } = await startFakeAdminServer(token, reply);
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  originalProjectRoot = process.env.SM_PROJECT_ROOT ?? null;
  process.env.SM_PROJECT_ROOT = '/home/bilko/Projects/session-manager';

  const { handleCallTool } = requireServerWithHome(homeDir);
  const explicit = await callTool(handleCallTool, MATRIX_READ, { cwd: '/proj' });
  expect(explicit.isError).toBeFalsy();
  expect(JSON.parse(explicit.content[0].text)).toEqual(reply);
  const defaulted = await callTool(handleCallTool, MATRIX_READ, undefined);
  expect(defaulted.isError).toBeFalsy();
  expect(requests.map((q) => [q.method, q.url])).toEqual([
    ['POST', '/admin/project-home/matrix/read'], ['POST', '/admin/project-home/matrix/read'],
  ]);
  expect(requests[0].body).toEqual({ cwd: '/proj' });
  expect(requests[1].body).toEqual({ cwd: '/home/bilko/Projects/session-manager' });
});

test('project_matrix_write forwards an inline matrix (and model) to /admin/project-home/matrix/write', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true, path: '/p/matrix.json' });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  originalProjectRoot = process.env.SM_PROJECT_ROOT ?? null;
  process.env.SM_PROJECT_ROOT = '/root-proj';

  const { handleCallTool } = requireServerWithHome(homeDir);
  let r = await callTool(handleCallTool, MATRIX_WRITE, { cwd: '/proj', matrix: SAMPLE_MATRIX, model: 'claude-opus-5-5' });
  expect(r.isError).toBeFalsy();
  r = await callTool(handleCallTool, MATRIX_WRITE, { matrix: SAMPLE_MATRIX });
  expect(r.isError).toBeFalsy();
  expect(requests.map((q) => q.url)).toEqual(['/admin/project-home/matrix/write', '/admin/project-home/matrix/write']);
  expect(requests[0].body).toEqual({ cwd: '/proj', matrix: SAMPLE_MATRIX, model: 'claude-opus-5-5' });
  expect(requests[1].body).toEqual({ cwd: '/root-proj', matrix: SAMPLE_MATRIX });
});

test('project_matrix_write loads matrixPath as parsed JSON', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const dir = await mkTmp();
  const file = path.join(dir, 'matrix.json');
  const matrix = { ...SAMPLE_MATRIX, note: 'é' };
  await fsp.writeFile(file, JSON.stringify(matrix, null, 2), 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  const r = await callTool(handleCallTool, MATRIX_WRITE, { cwd: '/proj', matrixPath: file, model: 'opus' });
  expect(r.isError).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe('/admin/project-home/matrix/write');
  expect(requests[0].body).toEqual({ cwd: '/proj', matrix, model: 'opus' });
});

test('project_matrix_write rejects bad matrix/matrixPath arguments by name without calling the admin API', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  const dir = await mkTmp();
  const good = path.join(dir, 'ok.json');
  await fsp.writeFile(good, JSON.stringify(SAMPLE_MATRIX), 'utf8');
  const txt = path.join(dir, 'm.txt');
  await fsp.writeFile(txt, JSON.stringify(SAMPLE_MATRIX), 'utf8');
  const broken = path.join(dir, 'broken.json');
  await fsp.writeFile(broken, '{"version": 1,', 'utf8');
  const notObject = path.join(dir, 'array.json');
  await fsp.writeFile(notObject, '[1,2]', 'utf8');
  const big = path.join(dir, 'big.json');
  await fsp.writeFile(big, '"' + 'a'.repeat(1048576) + '"', 'utf8');

  const { handleCallTool } = requireServerWithHome(homeDir);
  const cases = [
    [{}, 'exactly one of matrix or matrixPath'],
    [{ matrix: SAMPLE_MATRIX, matrixPath: good }, 'exactly one of matrix or matrixPath'],
    [{ matrix: 'not-an-object' }, 'matrix must be a JSON object'],
    [{ matrix: [1, 2] }, 'matrix must be a JSON object'],
    [{ matrixPath: 'relative/matrix.json' }, 'matrixPath must be an absolute path'],
    [{ matrixPath: txt }, 'matrixPath must end in .json'],
    [{ matrixPath: path.join(dir, 'missing.json') }, 'cannot read matrixPath'],
    [{ matrixPath: big }, 'exceeds 1048576 bytes'],
    [{ matrixPath: broken }, 'matrixPath is not valid JSON'],
    [{ matrixPath: notObject }, 'matrixPath must hold a JSON object'],
  ];
  for (const [args, msg] of cases) {
    const r = await callTool(handleCallTool, MATRIX_WRITE, { cwd: '/proj', ...args });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(msg);
  }
  expect(requests).toHaveLength(0);
});

test('matrix tools obey SM_SCHEDULER_JOB_MCP_TOOLS: omitted from a job scope they are refused without calling the admin API', async () => {
  const homeDir = await mkTmp();
  const token = 'test-token';
  const { server, requests } = await startFakeAdminServer(token, { ok: true });
  servers.push(server);
  await writeAdminConfig(homeDir, { port: server.address().port, token });
  originalJobScope = process.env.SM_SCHEDULER_JOB_MCP_TOOLS ?? null;
  process.env.SM_SCHEDULER_JOB_MCP_TOOLS = JSON.stringify(['mcp__session-manager-scheduler__project_page_write']);

  const { handleCallTool } = requireServerWithHome(homeDir);
  for (const [name, args] of [[MATRIX_READ, { cwd: '/proj' }], [MATRIX_WRITE, { cwd: '/proj', matrix: SAMPLE_MATRIX }]]) {
    const r = await callTool(handleCallTool, name, args);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`refused: ${name} is outside the tool scope`);
  }
  expect(requests).toHaveLength(0);

  process.env.SM_SCHEDULER_JOB_MCP_TOOLS = JSON.stringify([
    'mcp__session-manager-scheduler__project_matrix_read', 'mcp__session-manager-scheduler__project_matrix_write',
  ]);
  const ok1 = await callTool(handleCallTool, MATRIX_READ, { cwd: '/proj' });
  const ok2 = await callTool(handleCallTool, MATRIX_WRITE, { cwd: '/proj', matrix: SAMPLE_MATRIX });
  expect(ok1.isError).toBeFalsy();
  expect(ok2.isError).toBeFalsy();
  expect(requests.map((q) => q.url)).toEqual(['/admin/project-home/matrix/read', '/admin/project-home/matrix/write']);
});

test('matrix tools are listed over stdio only when the job scope includes them', async () => {
  const { spawn } = require('node:child_process');
  const listOver = (scope) => new Promise((resolve, reject) => {
    const env = { ...process.env, SM_SCHEDULER_JOB_SLUG: 'probe-job' };
    delete env.SM_SCHEDULER_JOB_MCP_TOOLS;
    if (scope !== undefined) env.SM_SCHEDULER_JOB_MCP_TOOLS = JSON.stringify(scope);
    const child = spawn(process.execPath, [SERVER_PATH], { stdio: ['pipe', 'pipe', 'ignore'], env });
    let buf = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, 20000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === 2) {
          clearTimeout(timer);
          child.kill('SIGKILL');
          resolve(msg.result.tools.map((t) => t.name));
        }
      }
    });
    child.on('error', reject);
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });

  const omitted = await listOver(['mcp__session-manager-scheduler__project_page_write']);
  expect(omitted).toEqual(['project_page_write']);
  const included = await listOver(['mcp__session-manager-scheduler__project_matrix_read', 'mcp__session-manager-scheduler__project_matrix_write']);
  expect(included.sort()).toEqual([MATRIX_READ, MATRIX_WRITE]);
}, 30000);
