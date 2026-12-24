/**
 * epicWorktreeRecordRoundTrip.test.cjs — a stored Epic's worktree record keeps
 * carriedPaths and conflictReason through the merge-active-index path (schema
 * parse, then the disk merge), and a malformed one never costs the session.
 *
 * Run: timeout 120 npx vitest run src/main/lib/__tests__/epicWorktreeRecordRoundTrip.test.cjs
 */

'use strict';

import { test, expect, afterEach } from 'vitest';
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { schemas, validated } = require('../../ipcSchemas.cjs');
const { mergeActiveIndex } = require('../epic/activeIndexMerge.cjs');
const { readActiveIndex } = require('../epic/epicMint.cjs');
const { EpicWorktreeSchema } = require('../promptSessionSchema.cjs');
const config = require('../../config.cjs');

const ID = 'psess-worktree-1';
const BASE = { dir: '/wt/x', branch: 'sm-epic/x', baseCwd: '/proj', status: 'needs_merge_resolution', subdir: 'app' };
const CARRIED = ['README.md', 'src/a b.ts'];
const REASON = 'both branches edited README.md line 4';

const tmpDirs = [];
afterEach(async () => {
  while (tmpDirs.length) await fsp.rm(tmpDirs.pop(), { recursive: true, force: true });
});

/** Same composition as registerActiveIndexMergeHandlers: validated(schema, merge). */
async function mergeAndReadBack(worktree) {
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-worktree-record-'));
  tmpDirs.push(cwd);
  config.addAllowedRoot(cwd);
  const session = {
    id: ID, cwd, goalText: 'goal', claudeSessionId: 'claude-1', status: 'active',
    createdAt: '2026-12-23T00:00:00.000Z', completedAt: null, worktree,
  };
  const handler = validated(schemas.promptSessionsMergeActiveIndex, (p) => mergeActiveIndex(p.cwd, p));
  await handler(null, { cwd, sessions: { [ID]: session }, events: {}, source: 'epics' });
  return readActiveIndex(cwd).sessions[ID];
}

test('carriedPaths and conflictReason survive the merge-active-index path', async () => {
  const worktree = { ...BASE, carriedPaths: CARRIED, conflictReason: REASON };
  expect((await mergeAndReadBack(worktree)).worktree).toStrictEqual(worktree);
});

test('a record without the two fields parses as before, adding no keys', () => {
  expect(EpicWorktreeSchema.parse(BASE)).toStrictEqual(BASE);
});

test.each([
  ['carriedPaths is not an array', { carriedPaths: 'README.md', conflictReason: REASON }, { conflictReason: REASON }],
  ['carriedPaths holds a non-string', { carriedPaths: ['a', 7], conflictReason: REASON }, { conflictReason: REASON }],
  ['conflictReason is not a string', { carriedPaths: CARRIED, conflictReason: { code: 1 } }, { carriedPaths: CARRIED }],
  ['both are null', { carriedPaths: null, conflictReason: null }, {}],
])('malformed: %s — only the bad field goes', async (_name, extra, kept) => {
  const stored = await mergeAndReadBack({ ...BASE, ...extra });
  expect(stored.goalText).toBe('goal');
  expect(stored.worktree).toStrictEqual({ ...BASE, ...kept });
});
