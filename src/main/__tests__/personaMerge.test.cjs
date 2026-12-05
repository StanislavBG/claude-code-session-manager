/**
 * personaMerge.test.cjs — overlay-over-global persona MERGE (lib/persona-macro/personaMerge.cjs)
 * and every reader that goes through it.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/personaMerge.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveMergedPersona } = require('../lib/persona-macro/personaMerge.cjs');
const { readOverlayAwarePersonaModel, resolvePrdPersonaForSpawn } = require('../lib/claude/agentModelResolve.cjs');
const { resolveEpicEffort } = require('../lib/claude/agentEffortResolve.cjs');
const { resolveEffectiveModelInfo } = require('../lib/claude/effectiveModelInfo.cjs');
const { getPersonaBody, listPersonas } = require('../agentLibrary.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

function mk(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const noop = (p) => p;

function persona(dir, name, fmLines, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), ['---', ...fmLines, '---', body].join('\n'));
}

function setup({ global, overlay }) {
  const cwd = mk('sm-pm-cwd-');
  const globalDir = mk('sm-pm-global-');
  if (global) persona(globalDir, 'dev-lead', global.fm, global.body);
  if (overlay) persona(path.join(cwd, '.claude', 'agents'), 'dev-lead', overlay.fm, overlay.body);
  return { cwd, globalDir, deps: { globalDir, validatePath: noop } };
}

const GLOBAL = { fm: ['name: dev-lead', 'description: d', 'model: sonnet', 'effort: low'], body: 'Global body.' };

test('a key absent from the overlay falls back to the global (model stays global, effort from overlay)', () => {
  const { cwd, deps } = setup({ global: GLOBAL, overlay: { fm: ['effort: high'], body: '' } });
  expect(readOverlayAwarePersonaModel('dev-lead', { ...deps, cwd })).toBe('sonnet');
  // and the reverse: effort absent from overlay -> global effort, sourced 'persona'
  const s2 = setup({ global: GLOBAL, overlay: { fm: ['model: opus'], body: '' } });
  expect(resolveEpicEffort({ cwd: s2.cwd, agentType: 'dev-lead', deps: s2.deps })).toEqual({ effort: 'low', source: 'persona' });
});

test('an overlay with no body uses the global body', () => {
  const { cwd, deps } = setup({ global: GLOBAL, overlay: { fm: ['model: opus'], body: '\n  \n' } });
  const m = resolveMergedPersona(cwd, 'dev-lead', deps);
  expect(m.body.trim()).toBe('Global body.');
  expect(m.bodySource).toBe('global');
});

test('a full-body overlay replaces the body wholesale and keeps its raw text byte-identical', () => {
  const { cwd, deps } = setup({ global: GLOBAL, overlay: { fm: ['name: dev-lead', 'model: haiku'], body: 'Overlay body.' } });
  const m = resolveMergedPersona(cwd, 'dev-lead', deps);
  expect(m.body.trim()).toBe('Overlay body.');
  expect(m.bodySource).toBe('overlay');
  expect(m.text).toBe(fs.readFileSync(path.join(cwd, '.claude', 'agents', 'dev-lead.md'), 'utf8'));
});

test('malformed overlay frontmatter degrades to the global persona, never throws, and is reported', () => {
  const { cwd, globalDir } = setup({ global: GLOBAL });
  fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'dev-lead.md'), '---\nmodel: claude-opus-4-6\nno closing fence');
  const deps = { globalDir, validatePath: noop };
  const m = resolveMergedPersona(cwd, 'dev-lead', deps);
  expect(m.fm.model).toBe('sonnet');
  expect(m.fromOverlay).toBe(false);
  expect(m.overlayIssue).toMatch(/malformed/);
  expect(readOverlayAwarePersonaModel('dev-lead', { ...deps, cwd })).toBe('sonnet');
  const { todayFile } = require('../lib/telemetry/opsErrorLog.cjs');
  expect(fs.readFileSync(todayFile(cwd), 'utf8')).toMatch(/malformed frontmatter/);
});

test('an overlay with no global counterpart works standalone', () => {
  const { cwd, deps } = setup({ overlay: { fm: ['name: dev-lead', 'model: opus'], body: 'Solo body.' } });
  const m = resolveMergedPersona(cwd, 'dev-lead', deps);
  expect(m.body.trim()).toBe('Solo body.');
  expect(m.globalPath).toBeNull();
  expect(readOverlayAwarePersonaModel('dev-lead', { ...deps, cwd })).toBe('opus');
});

test('a crafted agentType is rejected by every reader (PERSONA_NAME_RE traversal guard)', async () => {
  const { cwd, deps } = setup({ global: GLOBAL });
  const evil = '../../other-project/CLAUDE';
  expect(resolveMergedPersona(cwd, evil, deps)).toBeNull();
  expect(readOverlayAwarePersonaModel(evil, { ...deps, cwd })).toBeNull();
  expect(await getPersonaBody({ cwd, name: evil, ...deps })).toBeNull();
});

test('overlay gear keys REPLACE the global values (no union); absent keys inherit; loadout is computed on the merged result', () => {
  const g = { fm: ['name: dev-lead', 'description: d', 'model: sonnet', 'tools: Read, Bash', 'mcpServers: a, b', 'packs: p1', 'environment: headless-default'], body: 'G.' };
  const { cwd, deps } = setup({ global: g, overlay: { fm: ['tools: Grep', 'mcpServers: c', 'packs: p2', 'environment: sandboxed'], body: '' } });
  const m = resolveMergedPersona(cwd, 'dev-lead', deps);
  expect(m.fm).toMatchObject({ tools: 'Grep', mcpServers: 'c', packs: 'p2', environment: 'sandboxed' });
  expect(m.provenance.tools).toBe('overlay');
  expect(m.loadout).toBe('equipped');

  const inherit = setup({ global: g, overlay: { fm: ['model: opus'], body: '' } });
  const mi = resolveMergedPersona(inherit.cwd, 'dev-lead', inherit.deps);
  expect(mi.fm).toMatchObject({ tools: 'Read, Bash', mcpServers: 'a, b', packs: 'p1', environment: 'headless-default' });
  expect(mi.loadout).toBe('equipped');

  const bare = setup({ global: g, overlay: { fm: ['tools: []'], body: '' } });
  expect(resolveMergedPersona(bare.cwd, 'dev-lead', bare.deps).loadout).toBe('bare');
});
