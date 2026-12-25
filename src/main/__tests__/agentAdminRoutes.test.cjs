/**
 * agentAdminRoutes.test.cjs — the read-only persona roster route
 * GET /admin/agents, with injected listPersonas + resolver functions. The
 * mission tests use the real listMissions + resolvePersona on temporary folders.
 * Follows epicAdminRoutes.test.cjs: a fake adminHttp captures handlers and a
 * fake response object records the answer.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/agentAdminRoutes.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerAdminRoute } = require('../lib/persona-macro/agentAdminRoutes.cjs');
const missionLibrary = require('../lib/persona-macro/missionLibrary.cjs');
const personaResolve = require('../lib/persona-macro/personaResolve.cjs');
const { schemas } = require('../ipcSchemas.cjs');

const tmpDirs = [];

async function mkTmp(prefix) {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

function fakeAdminHttp() {
  const routes = new Map();
  return {
    routes,
    registerRoute(method, p, handler) { routes.set(`${method} ${p}`, handler); },
  };
}

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}); return this; },
    setHeader(k, v) { this.headers[k] = v; },
    end(chunk) { if (chunk) this.body += String(chunk); },
    get json() { return JSON.parse(this.body); },
  };
}

function persona(name, overrides = {}) {
  return {
    name,
    description: `desc ${name}`,
    tools: ['Read'],
    model: 'opus',
    effort: 'high',
    color: 'blue',
    tags: ['feature'],
    projects: [],
    action: null,
    actionLabel: null,
    title: `Title ${name}`,
    seedVersion: 3,
    executorOnly: false,
    agentCli: null,
    agentCliModel: null,
    path: `/home/x/.claude/agents/${name}.md`,
    body: `SECRET BODY of ${name}`,
    overridingProjects: ['proj'],
    overrideDetails: [{ project: 'proj', cwd: '/p', fields: ['model'], values: { model: 'haiku' }, bodyOverridden: true, issue: null }],
    ...overrides,
  };
}

async function project() {
  const cwd = await mkTmp('sm-agent-routes-cwd-');
  fs.mkdirSync(path.join(cwd, 'session-manager-operations'), { recursive: true });
  return cwd;
}

function setup(deps) {
  const http = fakeAdminHttp();
  registerAdminRoute(http, { listMissions: () => [], ...deps });
  return http;
}

async function call(http, params) {
  const handler = http.routes.get('GET /admin/agents');
  if (!handler) throw new Error('no route GET /admin/agents');
  const res = fakeRes();
  await handler({}, res, new URLSearchParams(params));
  return res;
}

const PUBLIC_KEYS = ['agentCli', 'agentCliModel', 'description', 'effort', 'executorOnly', 'kind', 'model', 'name', 'path', 'seedVersion', 'tags', 'title', 'tools'];

test('the query schema is exported', () => {
  expect(schemas.adminListAgentsQuery).toBeDefined();
  expect(schemas.adminListAgentsQuery.parse({})).toEqual({});
});

test('registers exactly GET /admin/agents', () => {
  const http = setup({});
  expect([...http.routes.keys()]).toEqual(['GET /admin/agents']);
});

test('without cwd: 200, sorted by name, public fields only, no resolved key', async () => {
  let resolverCalls = 0;
  const http = setup({
    listPersonas: async () => [persona('zeta'), persona('alpha'), persona('mid')],
    resolveEffectiveModelInfo: async () => { resolverCalls += 1; return {}; },
  });
  const res = await call(http, {});
  expect(res.statusCode).toBe(200);
  const body = res.json;
  expect(body.ok).toBe(true);
  expect(body.agents.map((a) => a.name)).toEqual(['alpha', 'mid', 'zeta']);
  for (const a of body.agents) {
    expect(Object.keys(a).sort()).toEqual(PUBLIC_KEYS);
    expect('resolved' in a).toBe(false);
    expect(a.kind).toBe('agent');
  }
  expect(body.agents[0]).toMatchObject({ title: 'Title alpha', model: 'opus', effort: 'high', seedVersion: 3, path: '/home/x/.claude/agents/alpha.md' });
  expect(res.body).not.toContain('SECRET BODY');
  expect(res.body).not.toContain('overrideDetails');
  expect(resolverCalls).toBe(0);
});

test('with cwd: each agent carries resolved; a throwing resolution gives resolved: null', async () => {
  const cwd = await project();
  const seen = [];
  const http = setup({
    listPersonas: async () => [persona('beta'), persona('alpha'), persona('broken')],
    resolveEffectiveModelInfo: async ({ cwd: c, agentType }) => {
      seen.push([c, agentType]);
      if (agentType === 'broken') throw new Error('boom');
      return {
        modelAlias: 'opus',
        modelSource: 'persona',
        resolvedModelId: `claude-${agentType}`,
        personaEffort: 'medium',
        personaEffortSource: 'persona',
      };
    },
  });
  const res = await call(http, { cwd });
  expect(res.statusCode).toBe(200);
  const { agents } = res.json;
  expect(agents.map((a) => a.name)).toEqual(['alpha', 'beta', 'broken']);
  expect(agents[0].resolved).toEqual({ modelId: 'claude-alpha', modelAlias: 'opus', modelSource: 'persona', effort: 'medium', effortSource: 'persona' });
  expect(agents[1].resolved).toEqual({ modelId: 'claude-beta', modelAlias: 'opus', modelSource: 'persona', effort: 'medium', effortSource: 'persona' });
  expect(agents[2].resolved).toBeNull();
  expect(agents.map((a) => a.kind)).toEqual(['agent', 'agent', 'agent']);
  expect(seen.map((s) => s[0]).every((c) => c === cwd)).toBe(true);
  expect(seen.map((s) => s[1]).sort()).toEqual(['alpha', 'beta', 'broken']);
  expect(res.body).not.toContain('SECRET BODY');
});

test('with cwd: a persona with its own model, one that inherits, and a failed resolution', async () => {
  const cwd = await project();
  const http = setup({
    listPersonas: async () => [persona('own', { model: 'sonnet' }), persona('inherits', { model: 'inherit' }), persona('failed')],
    resolveEffectiveModelInfo: async ({ agentType }) => {
      if (agentType === 'failed') throw new Error('boom');
      if (agentType === 'own') {
        return { modelAlias: 'sonnet', modelSource: 'persona', resolvedModelId: 'claude-sonnet-x', personaEffort: 'high', personaEffortSource: 'persona' };
      }
      // Inherits: the Settings default alias, no concrete id evidence yet.
      return { modelAlias: 'opus', modelSource: 'settings', resolvedModelId: null, personaEffort: null, personaEffortSource: 'inherit' };
    },
  });
  const res = await call(http, { cwd });
  expect(res.statusCode).toBe(200);
  const byName = Object.fromEntries(res.json.agents.map((a) => [a.name, a]));
  expect(byName.own.resolved).toEqual({ modelId: 'claude-sonnet-x', modelAlias: 'sonnet', modelSource: 'persona', effort: 'high', effortSource: 'persona' });
  expect(byName.inherits.model).toBe('inherit');
  expect(byName.inherits.resolved).toEqual({ modelId: null, modelAlias: 'opus', modelSource: 'settings', effort: null, effortSource: 'inherit' });
  expect(byName.failed.resolved).toBeNull();
});

test('with cwd: a resolver answer without modelAlias gives modelAlias: null', async () => {
  const cwd = await project();
  const http = setup({
    listPersonas: async () => [persona('bare', { model: null })],
    resolveEffectiveModelInfo: async () => ({ modelSource: 'inherit', resolvedModelId: null }),
  });
  const res = await call(http, { cwd });
  expect(res.json.agents[0].resolved).toEqual({ modelId: null, modelAlias: null, modelSource: 'inherit', effort: null, effortSource: null });
});

test('a relative cwd answers 400 naming the reason', async () => {
  const http = setup({ listPersonas: async () => [persona('a')], resolveEffectiveModelInfo: async () => ({}) });
  const res = await call(http, { cwd: 'relative/path' });
  expect(res.statusCode).toBe(400);
  expect(res.json).toEqual({ ok: false, error: 'cwd must be an absolute path' });
});

test('a cwd with no session-manager-operations folder answers 400 naming the reason', async () => {
  const cwd = await mkTmp('sm-agent-routes-bare-');
  const http = setup({ listPersonas: async () => [persona('a')], resolveEffectiveModelInfo: async () => ({}) });
  const res = await call(http, { cwd });
  expect(res.statusCode).toBe(400);
  expect(res.json).toEqual({ ok: false, error: 'cwd has no session-manager-operations folder' });
});

// ── missions: real listMissions + resolvePersona on temporary folders ──

function writeMd(dir, name, fmLines, body) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, ['---', `name: ${name}`, ...fmLines, '---', '', body, ''].join('\n'));
  return file;
}

/** Temporary installed-agent, shipped-mission and project folders, plus the real functions bound to them. */
async function missionWorld() {
  const globalDir = await mkTmp('sm-agent-routes-global-');
  const missionsDir = await mkTmp('sm-agent-routes-missions-');
  const cwd = await project();
  writeMd(globalDir, 'sm', ['model: opus', 'effort: medium'], 'SM BODY');
  const lib = { globalDir, missionsDir, validatePath: (p) => p };
  return {
    globalDir,
    missionsDir,
    cwd,
    projectMissionsDir: path.join(cwd, '.claude', 'missions'),
    deps: {
      listMissions: (o) => missionLibrary.listMissions(o, lib),
      resolvePersona: (c, n) => personaResolve.resolvePersona(c, n, lib),
    },
  };
}

const info = (over = {}) => ({
  modelAlias: 'opus', modelSource: 'persona', resolvedModelId: null, personaEffort: 'medium', personaEffortSource: 'persona', ...over,
});

test('a shipped mission is listed without cwd, with sm\'s model and effort and no instructions', async () => {
  const w = await missionWorld();
  const file = writeMd(w.missionsDir, 'builder', ['title: Builds', 'description: builds things', 'tools: Read, Bash', 'tags: feature, bug', 'model: haiku'], 'MISSION SECRET');
  writeMd(w.missionsDir, 'worker', ['executorOnly: true'], 'MISSION SECRET');
  const http = setup({ ...w.deps, listPersonas: async () => [persona('sm'), persona('alpha')] });
  const res = await call(http, {});
  expect(res.statusCode).toBe(200);
  const { agents } = res.json;
  expect(agents.map((a) => [a.name, a.kind])).toEqual([['alpha', 'agent'], ['builder', 'mission'], ['sm', 'agent'], ['worker', 'mission']]);
  expect(agents[1]).toEqual({
    name: 'builder', kind: 'mission', title: 'Builds', description: 'builds things', model: 'opus', effort: 'medium',
    tags: ['feature', 'bug'], tools: ['Read', 'Bash'], executorOnly: false, agentCli: null, agentCliModel: null,
    seedVersion: null, path: file,
  });
  expect(agents[3].executorOnly).toBe(true);
  expect(res.body).not.toContain('MISSION SECRET');
});

test('a project mission is listed only with cwd', async () => {
  const w = await missionWorld();
  const file = writeMd(w.projectMissionsDir, 'local-job', ['title: Local'], 'PROJECT SECRET');
  const http = setup({ ...w.deps, listPersonas: async () => [persona('sm')], resolveEffectiveModelInfo: async () => info() });
  expect((await call(http, {})).json.agents.map((a) => a.name)).toEqual(['sm']);
  const res = await call(http, { cwd: w.cwd });
  const { agents } = res.json;
  expect(agents.map((a) => a.name)).toEqual(['local-job', 'sm']);
  expect(agents[0]).toMatchObject({ kind: 'mission', path: file, executorOnly: false, model: 'opus', effort: 'medium' });
  expect(res.body).not.toContain('PROJECT SECRET');
});

test('a shipped mission replaces an installed agent of the same name', async () => {
  const w = await missionWorld();
  writeMd(w.globalDir, 'dev-lead', ['model: sonnet'], 'OLD');
  const file = writeMd(w.missionsDir, 'dev-lead', [], 'NEW');
  const http = setup({ ...w.deps, listPersonas: async () => [persona('dev-lead', { model: 'sonnet' }), persona('sm')] });
  const { agents } = (await call(http, {})).json;
  expect(agents.map((a) => a.name)).toEqual(['dev-lead', 'sm']);
  expect(agents[0]).toMatchObject({ kind: 'mission', model: 'opus', path: file, seedVersion: null });
});

test('an installed agent hides a project mission of the same name', async () => {
  const w = await missionWorld();
  const file = writeMd(w.globalDir, 'helper', ['model: sonnet'], 'AGENT');
  writeMd(w.projectMissionsDir, 'helper', [], 'MISSION');
  const seen = [];
  const http = setup({
    ...w.deps,
    listPersonas: async () => [persona('helper', { path: file })],
    resolveEffectiveModelInfo: async ({ agentType }) => { seen.push(agentType); return info(); },
  });
  const { agents } = (await call(http, { cwd: w.cwd })).json;
  expect(agents).toHaveLength(1);
  expect(agents[0]).toMatchObject({ name: 'helper', kind: 'agent', path: file });
  // No mission is listed, so there is no extra resolver call.
  expect(seen).toEqual(['helper']);
});

/** Three missions beside sm; `answer(agentType)` is the resolver. Returns the mission rows and the resolver calls. */
async function resolveThree(answer) {
  const w = await missionWorld();
  writeMd(w.missionsDir, 'one', [], 'x');
  writeMd(w.missionsDir, 'two', [], 'x');
  writeMd(w.projectMissionsDir, 'three', [], 'x');
  const seen = [];
  const http = setup({
    ...w.deps,
    listPersonas: async () => [persona('sm')],
    resolveEffectiveModelInfo: async ({ agentType }) => { seen.push(agentType); return answer(agentType); },
  });
  const res = await call(http, { cwd: w.cwd });
  expect(res.statusCode).toBe(200);
  const missions = res.json.agents.filter((a) => a.kind === 'mission');
  expect(missions.map((a) => a.name)).toEqual(['one', 'three', 'two']);
  return { missions, seen };
}

test('mission rows carry sm\'s modelId after exactly one extra resolver call', async () => {
  const { missions, seen } = await resolveThree((t) => info({ resolvedModelId: t === 'sm' ? 'claude-sm-id' : 'claude-own-id' }));
  expect(seen).toHaveLength(2);
  expect(seen.filter((t) => t === 'sm')).toHaveLength(1);
  for (const m of missions) {
    expect(m.resolved).toEqual({ modelId: 'claude-sm-id', modelAlias: 'opus', modelSource: 'persona', effort: 'medium', effortSource: 'persona' });
  }
});

test('mission rows keep the call\'s own modelId when sm has another alias or no id, else null', async () => {
  const other = await resolveThree((t) => (t === 'sm' ? info({ modelAlias: 'sonnet', resolvedModelId: 'claude-sm-id' }) : info({ resolvedModelId: 'claude-own-id' })));
  expect(other.missions.map((m) => m.resolved.modelId)).toEqual(['claude-own-id', 'claude-own-id', 'claude-own-id']);
  const noId = await resolveThree((t) => info({ resolvedModelId: t === 'sm' ? null : 'claude-own-id' }));
  expect(noId.missions[0].resolved.modelId).toBe('claude-own-id');
  const none = await resolveThree(() => info());
  expect(none.missions[0].resolved.modelId).toBeNull();
});

test('a throwing mission resolution gives every mission resolved: null and still 200', async () => {
  const { missions, seen } = await resolveThree((t) => { if (t !== 'sm') throw new Error('boom'); return info(); });
  expect(missions.map((m) => m.resolved)).toEqual([null, null, null]);
  expect(seen).toHaveLength(2);
});
