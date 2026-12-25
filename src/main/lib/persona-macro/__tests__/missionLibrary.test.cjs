'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MISSION_ID_RE, RESERVED_MISSION_IDS, shippedMissionsDir,
  listShippedMissions, resolveShippedMission, resolveProjectMission,
} = require('../missionLibrary.cjs');
const { splitFrontmatter } = require('../../prd/prdFrontmatter.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const bundledSm = splitFrontmatter(fs.readFileSync(path.join(REPO_ROOT, 'src', 'seed', 'agents', 'sm.md'), 'utf8')).fm;

const MISSION = '---\nname: dev-lead\ntools: Read, Bash\nmodel: haiku\neffort: max\npacks: session-manager-dev\n---\nDo the PRD.\n';
const UNCLOSED = '---\nname: dev-lead\ntools: Read\nno closing fence\n';

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});
function mk() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mission-'));
  tmpDirs.push(d);
  return d;
}

/** @param {{ files?: Record<string,string>, sm?: string }} [o] */
function setup({ files = {}, sm } = {}) {
  const root = mk();
  const cwd = path.join(root, 'project');
  const missionsDir = path.join(root, 'missions');
  const projectMissions = path.join(cwd, '.claude', 'missions');
  const globalDir = path.join(root, 'agents');
  for (const d of [missionsDir, projectMissions, globalDir]) fs.mkdirSync(d, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(missionsDir, name), text);
    fs.writeFileSync(path.join(projectMissions, name), text);
  }
  if (sm !== undefined) fs.writeFileSync(path.join(globalDir, 'sm.md'), sm);
  return { cwd, missionsDir, projectMissions, globalDir, deps: { missionsDir, globalDir, validatePath: (p) => p } };
}

test('exports: id rule, reserved ids and the shipped folder', () => {
  expect(MISSION_ID_RE.test('dev-lead')).toBe(true);
  for (const bad of ['', 'Dev', '1a', '../x', 'a/b', 'a.b']) expect(MISSION_ID_RE.test(bad)).toBe(false);
  expect([...RESERVED_MISSION_IDS].sort()).toEqual(['claude', 'sm']);
  expect(shippedMissionsDir()).toBe(path.join(REPO_ROOT, 'src', 'seed', 'missions'));
});

test('a shipped mission resolves with the full shape', () => {
  const { missionsDir, deps } = setup({ files: { 'dev-lead.md': MISSION } });
  expect(resolveShippedMission('dev-lead', deps)).toEqual({
    fm: { name: 'dev-lead', tools: 'Read, Bash', packs: 'session-manager-dev', model: bundledSm.model, effort: bundledSm.effort },
    body: 'Do the PRD.\n',
    text: MISSION,
    path: path.join(missionsDir, 'dev-lead.md'),
    source: 'mission',
    loadout: 'equipped',
    shadowedProjectPath: null,
  });
});

test('absent, invalid, reserved and unclosed missions are null, never a throw', () => {
  const { cwd, deps } = setup({ files: { 'sm.md': MISSION, 'claude.md': MISSION, 'broken.md': UNCLOSED, 'Bad.md': MISSION } });
  for (const id of ['absent', 'sm', 'claude', 'broken', 'Bad', '../agents/sm', '', null, undefined, 7, {}]) {
    expect(resolveShippedMission(id, deps), String(id)).toBeNull();
    expect(resolveProjectMission(cwd, id, deps), String(id)).toBeNull();
  }
  expect(resolveShippedMission('absent')).toBeNull();
  expect(resolveShippedMission('dev-lead', { ...deps, missionsDir: path.join(cwd, 'gone') })).toBeNull();
});

test('model and effort come from the installed sm', () => {
  const { cwd, deps } = setup({ files: { 'dev-lead.md': MISSION }, sm: '---\nname: sm\nmodel: sonnet\neffort: low\n---\nx\n' });
  for (const m of [resolveShippedMission('dev-lead', deps), resolveProjectMission(cwd, 'dev-lead', deps)]) {
    expect(m.fm).toMatchObject({ model: 'sonnet', effort: 'low' });
  }
});

test('an empty, inherit, absent or malformed installed value falls back to the bundled sm, per field', () => {
  expect(bundledSm.model).toBeTruthy();
  expect(bundledSm.effort).toBeTruthy();
  const cases = [
    ['---\nmodel: inherit\neffort: low\n---\n', { model: bundledSm.model, effort: 'low' }],
    ['---\nmodel: sonnet\neffort:\n---\n', { model: 'sonnet', effort: bundledSm.effort }],
    ['---\nname: sm\n---\n', { model: bundledSm.model, effort: bundledSm.effort }],
    ['---\nmodel: sonnet\neffort: low\n', { model: bundledSm.model, effort: bundledSm.effort }],
  ];
  for (const [sm, want] of cases) {
    const { deps } = setup({ files: { 'dev-lead.md': MISSION }, sm });
    expect(resolveShippedMission('dev-lead', deps).fm, sm).toMatchObject(want);
  }
});

test('a project mission resolves from <cwd>/.claude/missions through validatePath', () => {
  const { cwd, projectMissions, deps } = setup({ files: { 'local-one.md': MISSION } });
  const file = path.join(projectMissions, 'local-one.md');
  const seen = [];
  const m = resolveProjectMission(cwd, 'local-one', { ...deps, validatePath: (p) => { seen.push(p); return p; } });
  expect(seen).toContain(file);
  expect(m).toMatchObject({ source: 'project-mission', path: file, text: MISSION, body: 'Do the PRD.\n', loadout: 'equipped', shadowedProjectPath: null });
  expect(m.fm).toMatchObject({ model: bundledSm.model, effort: bundledSm.effort });
});

test('a project mission is null when validatePath rejects the path', () => {
  const { cwd, deps } = setup({ files: { 'local-one.md': MISSION } });
  expect(resolveProjectMission(cwd, 'local-one', { ...deps, validatePath: () => { throw new Error('outside'); } })).toBeNull();
  expect(resolveProjectMission('', 'local-one', deps)).toBeNull();
  expect(resolveProjectMission(undefined, 'local-one', deps)).toBeNull();
});

test('an injected globalDir without missionsDir hides the shipped missions', () => {
  // Serve a real-looking shipped folder, so the null comes from the rule and not from an absent file.
  const shipped = path.join(shippedMissionsDir(), 'dev-lead.md');
  const { globalDir } = setup();
  const realRead = fs.readFileSync;
  const realDir = fs.readdirSync;
  fs.readFileSync = (p, ...a) => (p === shipped ? MISSION : realRead(p, ...a));
  fs.readdirSync = (p, ...a) => (p === shippedMissionsDir() ? ['dev-lead.md'] : realDir(p, ...a));
  try {
    expect(listShippedMissions()).toEqual(['dev-lead']);
    expect(resolveShippedMission('dev-lead')).not.toBeNull();
    expect(resolveShippedMission('dev-lead', { globalDir })).toBeNull();
    expect(listShippedMissions({ globalDir })).toEqual([]);
  } finally {
    fs.readFileSync = realRead;
    fs.readdirSync = realDir;
  }
});

test('listShippedMissions returns the sorted ids that resolve', () => {
  const { missionsDir, deps } = setup({ files: { 'zeta.md': MISSION, 'alpha.md': MISSION, 'sm.md': MISSION, 'README.md': 'x', 'broken.md': UNCLOSED, 'note.txt': 'x' } });
  fs.mkdirSync(path.join(missionsDir, 'folder.md'));
  expect(listShippedMissions(deps)).toEqual(['alpha', 'zeta']);
  expect(listShippedMissions({ ...deps, missionsDir: path.join(missionsDir, 'gone') })).toEqual([]);
});

test('listMissions: shipped list, project list, shadowed id, malformed file, bad name', () => {
  const { cwd, missionsDir, projectMissions, deps } = setup();
  const M2 = '---\nname: Local\ndescription: d\ntools: Read, Bash\nmcpServers: a, b\npacks: p\n---\nbody\n';
  fs.writeFileSync(path.join(missionsDir, 'zeta.md'), MISSION);
  fs.writeFileSync(path.join(missionsDir, 'alpha.md'), MISSION);
  for (const n of ['zlocal.md', 'blocal.md', 'alpha.md']) fs.writeFileSync(path.join(projectMissions, n), M2);
  fs.writeFileSync(path.join(projectMissions, 'broken.md'), UNCLOSED);
  fs.writeFileSync(path.join(projectMissions, 'Bad.md'), M2);
  fs.writeFileSync(path.join(projectMissions, 'sm.md'), M2);
  const rows = require('../missionLibrary.cjs').listMissions({ cwd }, deps);
  expect(rows.map((r) => r.id)).toEqual(['alpha', 'zeta', 'blocal', 'zlocal']);
  expect(rows[0]).toMatchObject({ source: 'mission', tools: ['Read', 'Bash'], packs: ['session-manager-dev'], mcpServers: [], description: null });
  expect(rows[2]).toMatchObject({ source: 'project-mission', title: 'Local', description: 'd', mcpServers: ['a', 'b'], body: 'body\n' });
});

test('listMissions: no cwd or missing folder gives shipped only', () => {
  const { cwd, missionsDir, deps } = setup();
  fs.writeFileSync(path.join(missionsDir, 'alpha.md'), MISSION);
  const { listMissions } = require('../missionLibrary.cjs');
  expect(listMissions({}, deps).map((r) => r.id)).toEqual(['alpha']);
  expect(listMissions({ cwd: path.join(cwd, 'nope') }, deps).map((r) => r.id)).toEqual(['alpha']);
  expect(listMissions({ cwd }, { ...deps, validatePath: () => { throw new Error('x'); } }).map((r) => r.id)).toEqual(['alpha']);
});
