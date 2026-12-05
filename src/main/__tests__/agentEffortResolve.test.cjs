/**
 * agentEffortResolve.test.cjs — the effort twin of agentModelResolve.test.cjs:
 * persona `effort:` wins (global; a same-name project file is ignored), inherit/absent/dangling → no flag.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/agentEffortResolve.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveEpicEffort, effortArgs } = require('../lib/claude/agentEffortResolve.cjs');

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

async function mkTmpDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeIndex(cwd, sessions) {
  const dir = path.join(cwd, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active-index.json'), JSON.stringify({ sessions, events: {} }));
}

function writePersona(dir, name, frontmatter) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), ['---', `name: ${name}`, ...frontmatter, '---', 'body'].join('\n'));
}

const noopValidatePath = (p) => p;

test('persona effort wins (global) for a matching Epic', async () => {
  const cwd = await mkTmpDir('sm-effort-cwd-');
  const globalDir = await mkTmpDir('sm-effort-agents-');
  writeIndex(cwd, { e1: { id: 'e1', claudeSessionId: 's1', agentType: 'p' } });
  writePersona(globalDir, 'p', ['effort: high']);
  expect(resolveEpicEffort({ cwd, claudeSessionId: 's1', deps: { globalDir, validatePath: noopValidatePath } }))
    .toEqual({ effort: 'high', source: 'persona' });
});

test('a same-name project file effort is ignored; the global persona wins', async () => {
  const cwd = await mkTmpDir('sm-effort-cwd-');
  const globalDir = await mkTmpDir('sm-effort-agents-');
  const projectDir = await mkTmpDir('sm-effort-proj-');
  writePersona(globalDir, 'p', ['effort: low']);
  writePersona(projectDir, 'p', ['effort: max']);
  expect(resolveEpicEffort({ cwd, agentType: 'p', deps: { globalDir, projectDir, validatePath: noopValidatePath } }))
    .toEqual({ effort: 'low', source: 'persona' });
});

test('inherit and absent resolve to null effort', async () => {
  const cwd = await mkTmpDir('sm-effort-cwd-');
  const globalDir = await mkTmpDir('sm-effort-agents-');
  writePersona(globalDir, 'inh', ['effort: inherit']);
  writePersona(globalDir, 'none', []);
  const deps = { globalDir, validatePath: noopValidatePath };
  expect(resolveEpicEffort({ cwd, agentType: 'inh', deps })).toEqual({ effort: null, source: 'inherit' });
  expect(resolveEpicEffort({ cwd, agentType: 'none', deps })).toEqual({ effort: null, source: 'inherit' });
});

test('a persona effort of `auto` (a /effort reset verb) resolves to no flag', async () => {
  const cwd = await mkTmpDir('sm-effort-cwd-');
  const globalDir = await mkTmpDir('sm-effort-agents-');
  writePersona(globalDir, 'au', ['effort: auto']);
  const deps = { globalDir, validatePath: noopValidatePath };
  const r = resolveEpicEffort({ cwd, agentType: 'au', deps });
  expect(r.effort).toBeNull();
  expect(effortArgs(r.effort)).toEqual([]);
});

test('dangling agentType / unknown Epic / empty opts resolve to null without throwing', async () => {
  const cwd = await mkTmpDir('sm-effort-cwd-');
  const globalDir = await mkTmpDir('sm-effort-agents-');
  writeIndex(cwd, {});
  const deps = { globalDir, validatePath: noopValidatePath };
  expect(resolveEpicEffort({ cwd, agentType: 'gone', deps })).toEqual({ effort: null, source: null });
  expect(resolveEpicEffort({ cwd, claudeSessionId: 'nope', deps })).toEqual({ effort: null, source: null });
  expect(resolveEpicEffort({})).toEqual({ effort: null, source: null });
  expect(resolveEpicEffort({ cwd, agentType: '../../etc/passwd', deps })).toEqual({ effort: null, source: null });
});

test('an unknown level is passed through unchanged (CLI warns and degrades)', async () => {
  const cwd = await mkTmpDir('sm-effort-cwd-');
  const globalDir = await mkTmpDir('sm-effort-agents-');
  writePersona(globalDir, 'odd', ['effort: turbo']);
  expect(resolveEpicEffort({ cwd, agentType: 'odd', deps: { globalDir, validatePath: noopValidatePath } }).effort).toBe('turbo');
});

test('effortArgs emits the pair only for a real level', () => {
  expect(effortArgs('high')).toEqual(['--effort', 'high']);
  for (const v of [null, undefined, '', 'inherit']) expect(effortArgs(v)).toEqual([]);
});

// Epic-level override (New Session card) > persona frontmatter > no flag.
test('an Epic-level effort override beats the persona effort; an Epic without the field resolves unchanged', async () => {
  const cwd = await mkTmpDir('sm-effort-ovr-cwd-');
  const globalDir = await mkTmpDir('sm-effort-ovr-agents-');
  writeIndex(cwd, {
    withOverride: { id: 'withOverride', claudeSessionId: 's-ovr', agentType: 'p', effort: 'max' },
    legacy: { id: 'legacy', claudeSessionId: 's-old', agentType: 'p' },
    noPersona: { id: 'noPersona', claudeSessionId: 's-np', effort: 'low' },
  });
  writePersona(globalDir, 'p', ['effort: low']);
  const deps = { globalDir, validatePath: noopValidatePath };
  expect(resolveEpicEffort({ cwd, claudeSessionId: 's-ovr', deps })).toEqual({ effort: 'max', source: 'epic' });
  expect(resolveEpicEffort({ cwd, claudeSessionId: 's-old', deps })).toEqual({ effort: 'low', source: 'persona' });
  expect(resolveEpicEffort({ cwd, claudeSessionId: 's-np', deps })).toEqual({ effort: 'low', source: 'epic' });
});

// PRD frontmatter `effort` (a per-run level from a macro press) > Epic > persona.
test('a valid prdEffort beats the persona effort (source prd); an invalid one falls back to the persona', async () => {
  const cwd = await mkTmpDir('sm-effort-prd-cwd-');
  const globalDir = await mkTmpDir('sm-effort-prd-agents-');
  writePersona(globalDir, 'p', ['effort: max']);
  const deps = { globalDir, validatePath: noopValidatePath };
  expect(resolveEpicEffort({ cwd, agentType: 'p', prdEffort: 'medium', deps })).toEqual({ effort: 'medium', source: 'prd' });
  expect(resolveEpicEffort({ cwd, agentType: 'p', prdEffort: 'turbo', deps })).toEqual({ effort: 'max', source: 'persona' });
});
