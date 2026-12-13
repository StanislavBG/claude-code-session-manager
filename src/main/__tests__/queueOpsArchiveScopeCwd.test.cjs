/**
 * queueOpsArchiveScopeCwd.test.cjs — schedule:archive-prd's renderer scope cwd.
 * A project with no Claude transcript must still archive when its cwd is given;
 * resolveArchiveScopeCwd rejects unknown/relative/missing cwds.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/queueOpsArchiveScopeCwd.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const electronPath = require.resolve('electron');
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { ipcMain: { handle: () => {} } } };

const config = require('../config.cjs');
const { resolveArchiveScopeCwd, archiveMany, bindQueueAccess } = require('../queueOps.cjs');

const EPIC = 'scope-epic';
let tmp; let proj; let other; let unregistered;

function seed(root, slug) {
  const dir = path.join(root, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${slug}.md`);
  fs.writeFileSync(p, `---\ntitle: t\ncwd: ${root}\n---\nbody\n`);
  return p;
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archscope-')));
  proj = path.join(tmp, 'proj'); other = path.join(tmp, 'other'); unregistered = path.join(tmp, 'unreg');
  for (const d of [proj, other, unregistered]) fs.mkdirSync(path.join(d, 'session-manager-operations'), { recursive: true });
  config.addAllowedRoot(proj); config.addAllowedRoot(other);
});
afterEach(() => {
  bindQueueAccess(null);
  config.removeAllowedRoot(proj); config.removeAllowedRoot(other);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a given cwd with no transcripts archives into epics/<id>/prds-archived/<ts>/', async () => {
  const src = seed(proj, '9001-a');
  const scope = resolveArchiveScopeCwd(proj);
  expect(scope).toEqual({ ok: true, cwd: proj });
  const res = await archiveMany(['9001-a'], scope.cwd, { retire: false, jobs: [] });
  expect(res.archived).toBe(1);
  const dst = res.results[0].archivedTo;
  expect(path.dirname(path.dirname(dst))).toBe(path.join(proj, 'session-manager-operations', 'scheduler', 'epics', EPIC, 'prds-archived'));
  expect(fs.existsSync(src)).toBe(false);
  expect(fs.existsSync(dst)).toBe(true);
});

test('unknown, relative and non-existent cwds are refused and nothing moves', () => {
  const src = seed(unregistered, '9002-b');
  const noOps = path.join(tmp, 'plain'); fs.mkdirSync(noOps); config.addAllowedRoot(noOps);
  for (const c of [unregistered, 'relative/proj', path.join(tmp, 'missing'), noOps, '']) {
    expect(resolveArchiveScopeCwd(c)).toEqual({ ok: false, error: 'unknown project cwd' });
  }
  config.removeAllowedRoot(noOps);
  expect(fs.existsSync(src)).toBe(true);
  expect(resolveArchiveScopeCwd(undefined)).toEqual({ ok: true, cwd: undefined });
});

test('a cancelled queue row is still refused when cwd is given', async () => {
  const src = seed(proj, '9003-c');
  const jobs = [{ slug: '9003-c', cwd: proj, status: 'failed', cancelledAt: '2026-12-01T00:00:00Z' }];
  const res = await archiveMany(['9003-c'], proj, { retire: false, jobs });
  expect(res.archived).toBe(0);
  expect(res.results[0].cancelled).toBe(true);
  expect(res.warnings[0]).toMatch(/cancelled job/);
  expect(fs.existsSync(src)).toBe(true);
});

test('a slug only in another project is not found and not moved', async () => {
  const src = seed(other, '9004-d');
  const res = await archiveMany(['9004-d'], proj, { retire: false, jobs: [] });
  expect(res.archived).toBe(0);
  expect(res.results[0]).toMatchObject({ ok: false, error: 'not found in any PRDs dir' });
  expect(fs.existsSync(src)).toBe(true);
});
