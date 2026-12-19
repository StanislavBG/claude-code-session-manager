/**
 * tokenAttributionHandlers.test.cjs — gatherTokenAttribution over a temp projects dir.
 * Run: timeout 300 npx vitest run src/main/__tests__/tokenAttributionHandlers.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gatherTokenAttribution, __testing } = require('../tokenAttributionHandlers.cjs');
const { computeTokenAttribution } = require('../lib/usage/tokenAttribution.cjs');

const NOW = Date.now();
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
let root;

function line(id, agoMs, { output = 10, model = 'claude-opus-4-1', cw = 1000 } = {}) {
  return JSON.stringify({
    type: 'assistant', timestamp: iso(agoMs),
    message: { id, model, usage: { input_tokens: 5, cache_creation_input_tokens: cw, cache_read_input_tokens: 0, output_tokens: output } },
  });
}
function write(rel, lines) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}
const run = (extra = {}) => gatherTokenAttribution({ projectsDir: root, nowMs: NOW, taskIds: new Set(['task1']), ...extra });

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-')); __testing.reset(); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('classifies kinds; subagent file is its own session', async () => {
  write('-home-x/main1.jsonl', [line('m1', 1000)]);
  write('-home-x/task1.jsonl', [line('t1', 1000)]);
  write('-home-x-job-worktrees-a/j1.jsonl', [line('j1', 1000)]);
  write('-home-x-epic-worktrees-b/e1.jsonl', [line('e1', 1000)]);
  write('-home-x/main1/subagents/agent-1.jsonl', [line('s1', 500), line('syn', 400, { model: '<synthetic>' })]);
  const r = await run();
  expect(r.totals.calls).toBe(5);
  for (const k of ['main', 'task', 'job', 'epic', 'subagent']) expect(r.costShareByKind[k]).toBeCloseTo(0.2, 5);
  // every call is a first call of its own session -> all writes are startup writes
  expect(r.startupWriteShare).toBe(1);
  expect(Object.keys(r).sort()).toEqual(Object.keys(computeTokenAttribution([])).sort());
});

test('dedupes message.id across files (largest output wins) and drops old rows', async () => {
  write('-a/s1.jsonl', [line('dup', 1000, { output: 10 }), line('old', 8 * 24 * 3600 * 1000)]);
  write('-b/s2.jsonl', [line('dup', 1000, { output: 99 })]);
  const r = await run();
  expect(r.totals.calls).toBe(1);
  expect(r.totals.output).toBe(99);
});

test('memo: unchanged file is not re-parsed', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  await run();
  const n = __testing.parseCount();
  const r = await run();
  expect(__testing.parseCount()).toBe(n);
  expect(r.totals.calls).toBe(1);
});

test('concurrent calls share one promise', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  const p1 = run();
  expect(run()).toBe(p1);
  await p1;
});

test('concurrent calls on different projectsDir each get their own totals', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'ta2-'));
  try {
    for (const id of ['x', 'y', 'z']) {
      const p = path.join(other, '-b', `${id}.jsonl`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, line(id, 1000) + '\n');
    }
    const p1 = run();
    const p2 = run({ projectsDir: other });
    expect(p2).not.toBe(p1);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.totals.calls).toBe(1);
    expect(r2.totals.calls).toBe(3);
  } finally { fs.rmSync(other, { recursive: true, force: true }); }
});

test('different cutoff day starts a separate scan', async () => {
  const p1 = run();
  expect(run({ nowMs: NOW + 2 * 86400000 })).not.toBe(p1);
  await p1;
});

test('a rejected stat skips only that entry', async () => {
  const bad = write('-a/s1.jsonl', [line('a', 1000)]);
  write('-a/s2.jsonl', [line('b', 1000)]);
  const real = fsp.stat;
  const spy = vi.spyOn(fsp, 'stat').mockImplementation((p, ...rest) =>
    (p === bad ? Promise.reject(new Error('EIO')) : real.call(fsp, p, ...rest)));
  try {
    const r = await run();
    expect(r.totals.calls).toBe(1);
  } finally { spy.mockRestore(); }
});

test('unreadable file is skipped', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  const bad = write('-a/s2.jsonl', [line('b', 1000)]);
  fs.chmodSync(bad, 0o000);
  let r;
  try { r = await run(); } finally { fs.chmodSync(bad, 0o644); }
  const readable = (() => { try { fs.chmodSync(bad, 0o000); fs.readFileSync(bad); return true; } catch { return false; } finally { fs.chmodSync(bad, 0o644); } })();
  expect(r.totals.calls).toBe(readable ? 2 : 1);
});

test('missing projectsDir returns the empty result', async () => {
  const r = await gatherTokenAttribution({ projectsDir: path.join(root, 'nope'), nowMs: NOW, taskIds: new Set() });
  expect(r).toEqual(computeTokenAttribution([]));
});

function mkB() {
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-'));
  const p = path.join(b, '-b', 'x.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, line('x', 1000) + '\n');
  return b;
}

test('memo scope: A, B, A re-parses nothing in A; deleted A file still evicted', async () => {
  const keep = write('-a/s1.jsonl', [line('a', 1000)]);
  const gone = write('-a/s2.jsonl', [line('a2', 1000)]);
  const b = mkB();
  try {
    await run();
    await run({ projectsDir: b, nowMs: NOW + 1 });
    const n = __testing.parseCount();
    await run({ nowMs: NOW + 2 });
    expect(__testing.parseCount()).toBe(n);
    fs.rmSync(gone);
    await run({ nowMs: NOW + 3 });
    const keys = __testing.memoKeys();
    expect(keys).toContain(keep);
    expect(keys).not.toContain(gone);
    expect(keys.some((k) => k.startsWith(path.join(b, path.sep)))).toBe(true);
  } finally { fs.rmSync(b, { recursive: true, force: true }); }
});

test('memo scope: nonexistent dir keeps A; missing A clears only A', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  const b = mkB();
  try {
    await run();
    await run({ projectsDir: path.join(os.tmpdir(), 'ta-nope-' + process.pid), nowMs: NOW + 1 });
    const n = __testing.parseCount();
    await run({ nowMs: NOW + 2 });
    expect(__testing.parseCount()).toBe(n);
    await run({ projectsDir: b, nowMs: NOW + 3 });
    fs.rmSync(root, { recursive: true, force: true });
    await run({ nowMs: NOW + 4 });
    const keys = __testing.memoKeys();
    expect(keys.some((k) => k.startsWith(path.join(root, path.sep)))).toBe(false);
    expect(keys.filter((k) => k.startsWith(path.join(b, path.sep))).length).toBe(1);
  } finally { fs.rmSync(b, { recursive: true, force: true }); }
});

test('memo scope: concurrent A and B, then A re-parses nothing', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  const b = mkB();
  try {
    await Promise.all([run(), run({ projectsDir: b })]);
    const n = __testing.parseCount();
    await run({ nowMs: NOW + 1 });
    expect(__testing.parseCount()).toBe(n);
  } finally { fs.rmSync(b, { recursive: true, force: true }); }
});

test('memo scope: trailing-slash projectsDir still evicts', async () => {
  write('-a/s1.jsonl', [line('a', 1000)]);
  const gone = write('-a/s2.jsonl', [line('a2', 1000)]);
  await run({ projectsDir: root + path.sep });
  expect(__testing.memoKeys()).toContain(gone);
  fs.rmSync(gone);
  await run({ projectsDir: root + path.sep, nowMs: NOW + 1 });
  expect(__testing.memoKeys()).not.toContain(gone);
  expect(__testing.memoKeys().length).toBe(1);
});
