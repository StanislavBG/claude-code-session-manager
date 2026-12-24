'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePersona, PERSONA_NAME_RE } = require('../personaResolve.cjs');

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});
function mk(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const GLOBAL_TEXT = '---\nname: dev-lead\nmodel: sonnet\ntools: Read\n---\nGlobal body.\n';
const PROJECT_TEXT = '---\nname: dev-lead\nmodel: opus\n---\nProject body.\n';
const MALFORMED = '---\nname: dev-lead\nmodel: opus\nno closing fence\n';

function setup({ global, project, validatePath } = {}) {
  const cwd = mk('sm-pr-cwd-');
  const globalDir = mk('sm-pr-global-');
  const projectDir = path.join(cwd, '.claude', 'agents');
  fs.mkdirSync(projectDir, { recursive: true });
  if (global !== undefined) fs.writeFileSync(path.join(globalDir, 'dev-lead.md'), global);
  if (project !== undefined) fs.writeFileSync(path.join(projectDir, 'dev-lead.md'), project);
  const calls = [];
  const deps = {
    globalDir,
    projectDir,
    validatePath: validatePath || ((p) => p),
    appendError: (e) => calls.push(e),
  };
  return { cwd, globalDir, projectDir, deps, calls };
}

test('global wins over a same-name project file, raw and unchanged', () => {
  const { cwd, globalDir, projectDir, deps } = setup({ global: GLOBAL_TEXT, project: PROJECT_TEXT });
  const r = resolvePersona(cwd, 'dev-lead', deps);
  expect(r.source).toBe('global');
  expect(r.text).toBe(GLOBAL_TEXT);
  expect(r.path).toBe(path.join(globalDir, 'dev-lead.md'));
  expect(r.fm.model).toBe('sonnet');
  expect(r.body).toContain('Global body.');
  expect(r.loadout).toBe('equipped');
  expect(r.shadowedProjectPath).toBe(path.join(projectDir, 'dev-lead.md'));
});

test('shadow reported once across two calls', () => {
  const { cwd, deps, calls } = setup({ global: GLOBAL_TEXT, project: PROJECT_TEXT });
  resolvePersona(cwd, 'dev-lead', deps);
  resolvePersona(cwd, 'dev-lead', deps);
  expect(calls).toHaveLength(1);
  expect(calls[0].scope).toBe('personaResolve');
  expect(calls[0].level).toBe('warn');
});

test('global only: no shadow, no report', () => {
  const { cwd, deps, calls } = setup({ global: GLOBAL_TEXT });
  const r = resolvePersona(cwd, 'dev-lead', deps);
  expect(r.source).toBe('global');
  expect(r.shadowedProjectPath).toBeNull();
  expect(calls).toHaveLength(0);
});

test('project-only agent resolves from the project file', () => {
  const { cwd, projectDir, deps } = setup({ project: PROJECT_TEXT });
  const r = resolvePersona(cwd, 'dev-lead', deps);
  expect(r.source).toBe('project');
  expect(r.text).toBe(PROJECT_TEXT);
  expect(r.path).toBe(path.join(projectDir, 'dev-lead.md'));
  expect(r.shadowedProjectPath).toBeNull();
});

test('malformed project-only file returns null, reported once', () => {
  const { cwd, deps, calls } = setup({ project: MALFORMED });
  expect(resolvePersona(cwd, 'dev-lead', deps)).toBeNull();
  expect(resolvePersona(cwd, 'dev-lead', deps)).toBeNull();
  expect(calls).toHaveLength(1);
});

test('rejected global (validatePath throws) returns null, no project fallback, reported once', () => {
  const ctx = setup({ global: GLOBAL_TEXT, project: PROJECT_TEXT });
  ctx.deps.validatePath = (p) => {
    if (p.startsWith(ctx.globalDir)) throw new Error('rejected');
    return p;
  };
  expect(resolvePersona(ctx.cwd, 'dev-lead', ctx.deps)).toBeNull();
  expect(resolvePersona(ctx.cwd, 'dev-lead', ctx.deps)).toBeNull();
  expect(ctx.calls).toHaveLength(1);
});

test('unreadable global (a directory) returns null, no project fallback', () => {
  const ctx = setup({ project: PROJECT_TEXT });
  fs.mkdirSync(path.join(ctx.globalDir, 'dev-lead.md'));
  expect(resolvePersona(ctx.cwd, 'dev-lead', ctx.deps)).toBeNull();
  expect(ctx.calls).toHaveLength(1);
});

test('malformed global returns null and never falls back to the project file', () => {
  const { cwd, deps, calls } = setup({ global: MALFORMED, project: PROJECT_TEXT });
  expect(resolvePersona(cwd, 'dev-lead', deps)).toBeNull();
  expect(calls).toHaveLength(1);
});

test('rejected project path with a readable global: global unaffected, shadow null', () => {
  const ctx = setup({ global: GLOBAL_TEXT, project: PROJECT_TEXT });
  ctx.deps.validatePath = (p) => {
    if (p.startsWith(ctx.projectDir)) throw new Error('rejected');
    return p;
  };
  const r = resolvePersona(ctx.cwd, 'dev-lead', ctx.deps);
  expect(r.source).toBe('global');
  expect(r.text).toBe(GLOBAL_TEXT);
  expect(r.shadowedProjectPath).toBeNull();
});

test('invalid name returns null without throwing', () => {
  const { cwd, deps } = setup({ global: GLOBAL_TEXT });
  for (const bad of ['../x', 'Dev', '', null, undefined, 'a/b']) {
    expect(resolvePersona(cwd, bad, deps)).toBeNull();
  }
  expect(PERSONA_NAME_RE.test('dev-lead')).toBe(true);
});

test('nothing on disk returns null', () => {
  const { cwd, deps } = setup();
  expect(resolvePersona(cwd, 'dev-lead', deps)).toBeNull();
});

// ---------- missions ----------

const MISSION_TEXT = '---\nname: dev-lead\ntools: Read\nmodel: haiku\n---\nMission body.\n';
const SM_TEXT = '---\nname: sm\nmodel: fable\neffort: high\n---\nsm\n';

/** setup() plus a shipped missions folder (`shipped`), a project mission and an installed sm. */
function setupMissions({ shipped, projectMission, ...rest } = {}) {
  const ctx = setup(rest);
  const missionsDir = mk('sm-pr-missions-');
  const projectMissions = path.join(ctx.cwd, '.claude', 'missions');
  fs.mkdirSync(projectMissions);
  if (shipped !== undefined) fs.writeFileSync(path.join(missionsDir, 'dev-lead.md'), shipped);
  if (projectMission !== undefined) fs.writeFileSync(path.join(projectMissions, 'dev-lead.md'), projectMission);
  fs.writeFileSync(path.join(ctx.globalDir, 'sm.md'), SM_TEXT);
  return { ...ctx, deps: { ...ctx.deps, missionsDir } };
}

test('a shipped mission wins over an installed agent with another model, on sm\'s model and effort', () => {
  const { cwd, deps, calls } = setupMissions({
    shipped: MISSION_TEXT, global: GLOBAL_TEXT, projectMission: MISSION_TEXT, project: PROJECT_TEXT,
  });
  const r = resolvePersona(cwd, 'dev-lead', deps);
  expect(r.source).toBe('mission');
  expect(r.path).toBe(path.join(deps.missionsDir, 'dev-lead.md'));
  expect(r.fm.model).toBe('fable');
  expect(r.fm.effort).toBe('high');
  expect(r.body).toContain('Mission body.');
  expect(calls).toHaveLength(0);
});

test('a malformed or unreadable installed copy cannot break a shipped mission', () => {
  const { cwd, deps } = setupMissions({ shipped: MISSION_TEXT, global: MALFORMED });
  expect(resolvePersona(cwd, 'dev-lead', deps).source).toBe('mission');
});

test('a project mission never replaces an installed global agent', () => {
  const { cwd, deps } = setupMissions({ global: GLOBAL_TEXT, projectMission: MISSION_TEXT });
  const r = resolvePersona(cwd, 'dev-lead', deps);
  expect(r.source).toBe('global');
  expect(r.fm.model).toBe('sonnet');
});

test('a project mission wins over a project-only agent, on sm\'s model', () => {
  const { cwd, deps } = setupMissions({ projectMission: MISSION_TEXT, project: PROJECT_TEXT });
  const r = resolvePersona(cwd, 'dev-lead', deps);
  expect(r.source).toBe('project-mission');
  expect(r.fm.model).toBe('fable');
});

test('an unreadable global agent resolves to null even with a project mission', () => {
  const ctx = setupMissions({ projectMission: MISSION_TEXT });
  fs.mkdirSync(path.join(ctx.globalDir, 'dev-lead.md'));
  expect(resolvePersona(ctx.cwd, 'dev-lead', ctx.deps)).toBeNull();
});
