/**
 * chatCacheState.test.cjs — readChatCacheState says "cold" only for a big chat whose last
 * main-chain model call is older than the prompt-cache lifetime; any doubt is "not cold".
 *
 * Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/chatCacheState.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encodeCwd } = require('../../util/encodeCwd.cjs');
const { readChatCacheState, CHAT_CACHE_TTL_MS, MIN_COLD_CONTEXT_TOKENS } = require('../chatCacheState.cjs');

const NOW = Date.parse('2026-12-24T20:00:00.000Z');
const MIN = 60 * 1000;
const SID = 'sid-1';

let dir;
let file;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-cache-state-'));
  file = path.join(dir, `${SID}.jsonl`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function asst({ idleMin = 90, tokens = 100000, model = 'claude-opus-5-5', ...extra } = {}) {
  return JSON.stringify({
    type: 'assistant',
    isSidechain: false,
    timestamp: new Date(NOW - idleMin * MIN).toISOString(),
    message: {
      model,
      usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: tokens - 1010, output_tokens: 7 },
    },
    ...extra,
  });
}
const user = JSON.stringify({ type: 'user', message: { content: 'hi' } });

function read(lines) {
  if (lines) fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return readChatCacheState({ cwd: dir, claudeSessionId: SID, now: NOW, deps: { resolvePath: () => ({ path: file, existingPaths: [file] }) } });
}

const UNKNOWN = { cold: false, idleMs: null, reason: expect.stringMatching(/./) };

test('cold: big chat, last call over 60 minutes ago', () => {
  expect(read([asst({ idleMin: 300, tokens: 5000 }), asst(), user])).toEqual({
    cold: true,
    idleMs: 90 * MIN,
    contextTokens: 100000,
    reason: expect.stringMatching(/./),
  });
});

test('warm by time, including exactly at the limit', () => {
  expect(read([asst({ idleMin: 300 }), asst({ idleMin: 5 })])).toMatchObject({ cold: false, idleMs: 5 * MIN });
  expect(read([asst({ idleMin: CHAT_CACHE_TTL_MS / MIN })]).cold).toBe(false);
});

test('small context is not cold; the minimum itself is', () => {
  expect(read([asst({ tokens: MIN_COLD_CONTEXT_TOKENS - 1 })])).toMatchObject({ cold: false, contextTokens: 59999 });
  expect(read([asst({ tokens: MIN_COLD_CONTEXT_TOKENS })]).cold).toBe(true);
});

test('missing or empty transcript', () => {
  expect(read()).toMatchObject(UNKNOWN);
  expect(read([])).toMatchObject(UNKNOWN);
});

test('torn first line of the tail is skipped', () => {
  const pad = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(600 * 1024) } });
  expect(read([pad, asst()]).cold).toBe(true);
  expect(read([asst(), pad])).toMatchObject(UNKNOWN);
});

test('sidechain-only tail', () => {
  expect(read([asst({ isSidechain: true })])).toMatchObject(UNKNOWN);
});

test('sidechain, synthetic, usage-less and malformed rows never hide the real last call', () => {
  const state = read([
    asst(),
    asst({ idleMin: 1, isSidechain: true }),
    asst({ idleMin: 1, model: '<synthetic>' }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5' } }),
    'null',
    '{"type":"assis',
  ]);
  expect(state).toMatchObject({ cold: true, idleMs: 90 * MIN });
});

test('a compaction hides the calls before it, not the ones after', () => {
  const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', isSidechain: false });
  const summary = JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'summary' } });
  expect(read([asst(), boundary, summary])).toMatchObject(UNKNOWN);
  expect(read([asst({ idleMin: 300 }), boundary, summary, asst()])).toMatchObject({ cold: true, idleMs: 90 * MIN });
});

test('unparseable or absent timestamp', () => {
  expect(read([asst({ timestamp: 'nope' })])).toMatchObject(UNKNOWN);
  expect(read([asst({ timestamp: undefined })])).toMatchObject(UNKNOWN);
});

test('never throws', () => {
  expect(readChatCacheState()).toMatchObject(UNKNOWN);
  expect(readChatCacheState(null)).toMatchObject(UNKNOWN);
  expect(readChatCacheState({ cwd: dir, claudeSessionId: SID, now: NOW, deps: { resolvePath: () => { throw new Error('boom'); } } })).toMatchObject(UNKNOWN);
  expect(readChatCacheState({ cwd: dir, claudeSessionId: SID, now: NOW, deps: { resolvePath: () => null } })).toMatchObject(UNKNOWN);
});

test('default resolver: the newest of several transcripts wins', () => {
  const worktree = path.join(dir, 'gone-worktree');
  const write = (cwd, line, ageMin) => {
    const p = path.join(dir, '.claude', 'projects', encodeCwd(cwd), `${SID}.jsonl`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${line}\n`);
    fs.utimesSync(p, (NOW - ageMin * MIN) / 1000, (NOW - ageMin * MIN) / 1000);
  };
  write(worktree, asst({ idleMin: 300 }), 300);
  write(dir, asst({ idleMin: 5 }), 5);
  const readActiveIndex = () => ({ sessions: { a: { claudeSessionId: SID, cwd: dir, worktree: { dir: worktree } } } });
  const state = readChatCacheState({ cwd: dir, claudeSessionId: SID, now: NOW, deps: { homeDir: dir, readActiveIndex } });
  expect(state).toMatchObject({ cold: false, idleMs: 5 * MIN });
});
