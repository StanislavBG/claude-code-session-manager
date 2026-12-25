'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { encodeCwd } = require('../../util/encodeCwd.cjs');
const { readContextStart } = require('../contextStart.cjs');

let home;
let cwd;
let archive;
const ids = { n: 0 };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxstart-'));
  cwd = path.join(home, 'proj');
  archive = path.join(home, 'archive');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(archive, { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const asst = (o) => JSON.stringify({
  type: 'assistant', isSidechain: !!o.side, timestamp: o.ts || '2026-01-01T00:00:00Z',
  message: { model: o.model || 'claude-opus-5', usage: { input_tokens: o.i || 1, cache_creation_input_tokens: o.c || 2, cache_read_input_tokens: o.r || 3 } },
});
function transcript(id, lines, launchDir = cwd) {
  const dir = path.join(home, '.claude', 'projects', encodeCwd(launchDir));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.join('\n') + '\n');
}
const sess = (id, extra = {}) => ({ claudeSessionId: id, createdAt: `2026-01-0${++ids.n % 9 + 1}T00:00:00Z`, ...extra });
const run = (agentType, active = {}) => readContextStart({
  cwd, agentType,
  deps: { homeDir: home, readActiveIndex: () => ({ sessions: active }), opsPath: () => archive, activeSessions: { projectRootOf: (p) => p } },
});

test('plain claude ignores agent sessions', async () => {
  transcript('a', [asst({ i: 10, c: 20, r: 30 })]);
  transcript('b', [asst({ i: 99 })]);
  const r = await run(null, { a: sess('a'), b: sess('b', { agentType: 'sm' }) });
  expect(r.claudeSessionId).toBe('a');
  expect(r.tokens).toBe(60);
  expect(r.measuredAt).toBe('2026-01-01T00:00:00Z');
});

test('named agent only', async () => {
  transcript('a', [asst({})]);
  transcript('b', [asst({ i: 7 })]);
  const r = await run('sm', { a: sess('a'), b: sess('b', { agentType: 'sm' }) });
  expect(r.claudeSessionId).toBe('b');
  expect(r.tokens).toBe(12);
});

test('sidechain first and synthetic are skipped', async () => {
  transcript('a', [asst({ side: true, i: 500 }), asst({ model: '<synthetic>', i: 600 }), asst({ i: 1, c: 1, r: 1, model: 'claude-x' })]);
  const r = await run(null, { a: sess('a') });
  expect(r.tokens).toBe(3);
  expect(r.model).toBe('claude-x');
});

test('missing transcript falls to older session', async () => {
  transcript('old', [asst({})]);
  const r = await run(null, { new: sess('new', { createdAt: '2026-02-01T00:00:00Z' }), old: sess('old', { createdAt: '2026-01-01T00:00:00Z' }) });
  expect(r.claudeSessionId).toBe('old');
});

test('newest completed session exists only in archive', async () => {
  transcript('arch', [asst({ i: 4 })]);
  transcript('act', [asst({})]);
  fs.writeFileSync(path.join(archive, 'x.json'), JSON.stringify({ session: sess('arch', { createdAt: '2026-03-01T00:00:00Z' }) }));
  const r = await run(null, { act: sess('act', { createdAt: '2026-01-01T00:00:00Z' }) });
  expect(r.claudeSessionId).toBe('arch');
  expect(r.tokens).toBe(9);
});

test('archived session whose transcript lives under its worktree folder', async () => {
  const dir = path.join(home, 'wt', 'epic-1');
  transcript('arch', [asst({ i: 5 })], dir);
  fs.writeFileSync(path.join(archive, 'x.json'), JSON.stringify({ session: sess('arch', { cwd, worktree: { dir, status: 'merged' } }) }));
  const r = await run(null);
  expect(r?.claudeSessionId).toBe('arch');
  expect(r.tokens).toBe(10);
});

test('malformed archive file is skipped', async () => {
  transcript('act', [asst({})]);
  fs.writeFileSync(path.join(archive, 'bad.json'), '{not json');
  const r = await run(null, { act: sess('act') });
  expect(r.claudeSessionId).toBe('act');
});

test('no evidence returns null', async () => {
  transcript('a', [JSON.stringify({ type: 'user' })]);
  expect(await run(null, { a: sess('a'), b: sess('b') })).toBeNull();
  expect(await readContextStart({})).toBeNull();
});
