/**
 * transcriptsUsageFor.test.cjs — unit tests for transcripts.cjs's usageFor(),
 * the batched token-usage reader backing the `transcript:usageFor` IPC (Epics
 * workspace tokens metric).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/transcriptsUsageFor.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { usageFor, transcriptPath } = require('../transcripts.cjs');
const contextWindow = require('../lib/claude/contextWindow.cjs');

let cwd;
let settingsSpy;

beforeEach(() => {
  // Never depend on the real ~/.claude/settings.json or this shell's env.
  settingsSpy = vi
    .spyOn(contextWindow, 'readCompactWindowSettings')
    .mockReturnValue({ compactWindow: null, disable1m: false });
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-usage-test-'));
});

afterEach(() => {
  settingsSpy.mockRestore();
  fs.rmSync(cwd, { recursive: true, force: true });
  // writeTranscript mkdir -p's this run's folder under the REAL
  // ~/.claude/projects (that's where transcriptPath resolves to), so leaving
  // it behind accumulates one phantom project directory per test run. Thousands
  // had piled up before this cleanup existed, and Home counted every one as a
  // project. Remove it with the tmp cwd it mirrors.
  fs.rmSync(path.dirname(transcriptPath(cwd, 'x')), { recursive: true, force: true });
});

function writeTranscript(cwdArg, sessionId, lines) {
  const filePath = transcriptPath(cwdArg, sessionId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return filePath;
}

test('sums input/output tokens across usage events in a session transcript', async () => {
  const sessionId = 'sess-aaaa-1111';
  writeTranscript(cwd, sessionId, [
    { type: 'assistant', usage: { input_tokens: 100, output_tokens: 20 } },
    { type: 'assistant', usage: { input_tokens: 50, output_tokens: 10 } },
    { type: 'user', message: { content: 'no usage here' } },
  ]);

  const result = await usageFor(cwd, [sessionId]);
  expect(result[sessionId]).toMatchObject({ inputTokens: 150, outputTokens: 30 });
});

test('maps a session with no transcript file to null', async () => {
  const result = await usageFor(cwd, ['no-such-session']);
  expect(result['no-such-session']).toBeNull();
});

test('batches multiple sessions in one call', async () => {
  writeTranscript(cwd, 'sess-a', [{ usage: { input_tokens: 5, output_tokens: 1 } }]);
  writeTranscript(cwd, 'sess-b', [{ usage: { input_tokens: 7, output_tokens: 2 } }]);

  const result = await usageFor(cwd, ['sess-a', 'sess-b', 'sess-missing']);
  expect(result).toMatchObject({
    'sess-a': { inputTokens: 5, outputTokens: 1 },
    'sess-b': { inputTokens: 7, outputTokens: 2 },
    'sess-missing': null,
  });
});

test('a repeat call against an unchanged file returns the same cached totals', async () => {
  const sessionId = 'sess-cache';
  writeTranscript(cwd, sessionId, [{ usage: { input_tokens: 10, output_tokens: 5 } }]);

  const first = await usageFor(cwd, [sessionId]);
  const second = await usageFor(cwd, [sessionId]);
  expect(second[sessionId]).toMatchObject(first[sessionId]);
  expect(second[sessionId]).toMatchObject({ inputTokens: 10, outputTokens: 5 });
});

test('a growing transcript is re-summed after the file mtime/size change', async () => {
  const sessionId = 'sess-grow';
  writeTranscript(cwd, sessionId, [{ usage: { input_tokens: 10, output_tokens: 5 } }]);
  const before = await usageFor(cwd, [sessionId]);
  expect(before[sessionId]).toMatchObject({ inputTokens: 10, outputTokens: 5 });

  // Force a distinct mtime — some filesystems have coarse mtime resolution.
  const filePath = transcriptPath(cwd, sessionId);
  const future = new Date(Date.now() + 5000);
  fs.appendFileSync(filePath, JSON.stringify({ usage: { input_tokens: 3, output_tokens: 1 } }) + '\n');
  fs.utimesSync(filePath, future, future);

  const after = await usageFor(cwd, [sessionId]);
  expect(after[sessionId]).toMatchObject({ inputTokens: 13, outputTokens: 6 });
});

// ── incremental tail parse + bounded cache ─────────────────────────────────

const fsp = require('node:fs/promises');
const transcripts = require('../transcripts.cjs');

function fromScratch(filePath) {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const u = o.usage || {};
    inputTokens += u.input_tokens ?? 0;
    outputTokens += u.output_tokens ?? 0;
  }
  return { inputTokens, outputTokens };
}

test('incremental result equals a from-scratch parse across 5 appends (partial line + repeated id)', async () => {
  const sessionId = 'sess-incr';
  const filePath = writeTranscript(cwd, sessionId, [
    { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } },
  ]);
  const check = async () => {
    const r = await usageFor(cwd, [sessionId]);
    expect(r[sessionId]).toMatchObject(fromScratch(filePath));
  };
  await check();
  const l2 = JSON.stringify({ id: 'm2', usage: { input_tokens: 20, output_tokens: 2 } });
  // 1: append ending mid-line
  fs.appendFileSync(filePath, l2.slice(0, 15));
  await check();
  // 2: complete that line
  fs.appendFileSync(filePath, l2.slice(15) + '\n');
  await check();
  // 3: repeat an earlier message id (full parse sums it again)
  fs.appendFileSync(filePath, JSON.stringify({ id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } }) + '\n');
  await check();
  // 4: non-usage + malformed line
  fs.appendFileSync(filePath, JSON.stringify({ type: 'user' }) + '\nnot json\n');
  await check();
  // 5: multibyte content then usage
  fs.appendFileSync(filePath, JSON.stringify({ t: 'héllo 日本', usage: { input_tokens: 4, output_tokens: 4 } }) + '\n');
  await check();
  expect((await usageFor(cwd, [sessionId]))[sessionId]).toMatchObject({ inputTokens: 44, outputTokens: 8 });
});

test('the call after a one-line append reads < 4 KB from disk', async () => {
  const sessionId = 'sess-bytes';
  const big = Array.from({ length: 2000 }, (_, i) => ({ i, pad: 'x'.repeat(100), usage: { input_tokens: 1, output_tokens: 1 } }));
  const filePath = writeTranscript(cwd, sessionId, big);
  await usageFor(cwd, [sessionId]);
  expect(fs.statSync(filePath).size).toBeGreaterThan(200_000);

  fs.appendFileSync(filePath, JSON.stringify({ usage: { input_tokens: 5, output_tokens: 5 } }) + '\n');
  const fh = await fsp.open(filePath, 'r');
  const proto = Object.getPrototypeOf(fh);
  await fh.close();
  const orig = proto.read;
  const lengths = [];
  const spy = vi.spyOn(proto, 'read').mockImplementation(function (buf, off, len, pos) {
    lengths.push(len);
    return orig.call(this, buf, off, len, pos);
  });
  try {
    const r = await usageFor(cwd, [sessionId]);
    expect(r[sessionId]).toMatchObject({ inputTokens: 2005, outputTokens: 2005 });
  } finally {
    spy.mockRestore();
  }
  expect(lengths.length).toBeGreaterThan(0);
  expect(lengths.reduce((a, b) => a + b, 0)).toBeLessThan(4096);
});

test('truncation / replacement triggers a full re-parse', async () => {
  const sessionId = 'sess-trunc';
  const filePath = writeTranscript(cwd, sessionId, [
    { usage: { input_tokens: 100, output_tokens: 100 } },
    { usage: { input_tokens: 100, output_tokens: 100 } },
  ]);
  await usageFor(cwd, [sessionId]);
  fs.writeFileSync(filePath, JSON.stringify({ usage: { input_tokens: 1, output_tokens: 2 } }) + '\n');
  expect((await usageFor(cwd, [sessionId]))[sessionId]).toMatchObject({ inputTokens: 1, outputTokens: 2 });
});

test('usageCache is bounded and evicts the least-recently-used entry', async () => {
  const cache = transcripts.__usageCacheForTest;
  const max = transcripts.__usageCacheMaxForTest;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-usage-lru-'));
  try {
    const files = [];
    for (let i = 0; i < max + 5; i++) {
      const f = path.join(dir, `s${i}.jsonl`);
      fs.writeFileSync(f, JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }) + '\n');
      files.push(f);
    }
    const before = cache.size;
    for (const f of files) {
      // usageForOne is reached through usageFor's path; call via a cwd-independent route.
      await transcripts.__usageForOneForTest(f);
    }
    expect(cache.size).toBeLessThanOrEqual(max);
    expect(before).toBeLessThanOrEqual(max);
    expect(cache.has(files[0])).toBe(false);
    expect(cache.has(files[files.length - 1])).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── one message.id counted once ────────────────────────────────────────────

function asst(id, input, output) {
  const message = { role: 'assistant', usage: { input_tokens: input, output_tokens: output } };
  if (id) message.id = id;
  return { type: 'assistant', message };
}

test('three lines of one message.id are counted once (larger value per field)', async () => {
  const sessionId = 'sess-dedup-one';
  writeTranscript(cwd, sessionId, [asst('msg_1', 100, 5), asst('msg_1', 100, 40), asst('msg_1', 100, 12)]);
  const r = await usageFor(cwd, [sessionId]);
  expect(r[sessionId]).toMatchObject({ inputTokens: 100, outputTokens: 40 });
});

test('two distinct message ids are both counted', async () => {
  const sessionId = 'sess-dedup-two';
  writeTranscript(cwd, sessionId, [asst('msg_1', 100, 10), asst('msg_1', 100, 10), asst('msg_2', 30, 7), asst('msg_2', 30, 9)]);
  const r = await usageFor(cwd, [sessionId]);
  expect(r[sessionId]).toMatchObject({ inputTokens: 130, outputTokens: 19 });
});

test('a repeat of a message id arriving in a later tail read is counted once', async () => {
  const sessionId = 'sess-dedup-tail';
  const filePath = writeTranscript(cwd, sessionId, [asst('msg_1', 100, 5)]);
  expect((await usageFor(cwd, [sessionId]))[sessionId]).toMatchObject({ inputTokens: 100, outputTokens: 5 });
  const future = new Date(Date.now() + 5000);
  fs.appendFileSync(filePath, JSON.stringify(asst('msg_1', 100, 50)) + '\n' + JSON.stringify(asst('msg_2', 1, 1)) + '\n');
  fs.utimesSync(filePath, future, future);
  expect((await usageFor(cwd, [sessionId]))[sessionId]).toMatchObject({ inputTokens: 101, outputTokens: 51 });
});

test('usage lines without a message id are each added', async () => {
  const sessionId = 'sess-dedup-noid';
  writeTranscript(cwd, sessionId, [asst(null, 10, 1), asst(null, 10, 1), asst('msg_1', 5, 5)]);
  const r = await usageFor(cwd, [sessionId]);
  expect(r[sessionId]).toMatchObject({ inputTokens: 25, outputTokens: 7 });
});

// ── lastContext + calls ────────────────────────────────────────────────────

function ctxLine(id, input, cacheRead, cacheCreate, output, model) {
  const message = {
    role: 'assistant',
    usage: {
      input_tokens: input,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreate,
      output_tokens: output,
    },
  };
  if (id) message.id = id;
  if (model) message.model = model;
  return { type: 'assistant', message };
}

test('one call: lastContext sums input + cache read + cache creation, calls = 1', async () => {
  const sessionId = 'sess-ctx-one';
  writeTranscript(cwd, sessionId, [ctxLine('msg_1', 3, 50_000, 2_000, 10)]);
  const r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r).toEqual({ inputTokens: 3, outputTokens: 10, lastContext: 52_003, calls: 1, contextWindow: null });
});

test('several calls: lastContext is the newest call, calls counts each message id once', async () => {
  const sessionId = 'sess-ctx-many';
  writeTranscript(cwd, sessionId, [
    ctxLine('msg_1', 1, 100, 10, 5),
    ctxLine('msg_1', 1, 100, 10, 9),
    ctxLine('msg_2', 2, 200, 20, 5),
    ctxLine(null, 4, 300, 30, 1),
    ctxLine('msg_3', 7, 700, 70, 2),
    { type: 'user', message: { content: 'no usage' } },
  ]);
  const r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r.calls).toBe(4);
  expect(r.lastContext).toBe(777);
});

test('a message split over two tail reads counts as one call; lastContext follows the newest call', async () => {
  const sessionId = 'sess-ctx-split';
  const filePath = writeTranscript(cwd, sessionId, [ctxLine('msg_1', 1, 100, 0, 5), ctxLine('msg_2', 2, 1_000, 0, 5)]);
  let r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r.calls).toBe(2);
  expect(r.lastContext).toBe(1_002);

  // Second line of msg_2 lands in the next read, with a larger cache creation.
  fs.appendFileSync(filePath, JSON.stringify(ctxLine('msg_2', 2, 1_000, 50, 40)) + '\n');
  fs.utimesSync(filePath, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r.calls).toBe(2);
  expect(r.lastContext).toBe(1_052);

  // A late repeat of an older id neither adds a call nor moves lastContext.
  fs.appendFileSync(filePath, JSON.stringify(ctxLine('msg_1', 1, 100, 0, 5)) + '\n');
  fs.utimesSync(filePath, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r.calls).toBe(2);
  expect(r.lastContext).toBe(1_052);

  // A new call becomes the newest.
  const l3 = JSON.stringify(ctxLine('msg_3', 3, 2_000, 0, 1));
  fs.appendFileSync(filePath, l3.slice(0, 20));
  fs.utimesSync(filePath, new Date(Date.now() + 15000), new Date(Date.now() + 15000));
  r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r.calls).toBe(2);
  fs.appendFileSync(filePath, l3.slice(20) + '\n');
  fs.utimesSync(filePath, new Date(Date.now() + 20000), new Date(Date.now() + 20000));
  r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r).toEqual({ inputTokens: 6, outputTokens: 46, lastContext: 2_003, calls: 3, contextWindow: null });
});

test('a transcript with no usage has lastContext null and calls 0', async () => {
  const sessionId = 'sess-ctx-none';
  writeTranscript(cwd, sessionId, [{ type: 'user', message: { content: 'hi' } }]);
  const r = (await usageFor(cwd, [sessionId]))[sessionId];
  expect(r).toEqual({ inputTokens: 0, outputTokens: 0, lastContext: null, calls: 0, contextWindow: null });
});

// ── contextWindow, compaction, synthetic and sidechain rows ────────────────

const OPUS = 'claude-opus-5-6'; // 400000 window
const HAIKU = 'claude-haiku-4-5'; // 200000 window

function boundary(postTokens, extra = {}) {
  const compactMetadata = { trigger: 'auto', preTokens: 390_000 };
  if (postTokens !== undefined) compactMetadata.postTokens = postTokens;
  return { type: 'system', subtype: 'compact_boundary', compactMetadata, ...extra };
}

async function readOne(sessionId) {
  return (await usageFor(cwd, [sessionId]))[sessionId];
}

let mtimeStep = 0;
function append(filePath, lines) {
  fs.appendFileSync(filePath, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  mtimeStep += 5000;
  const t = new Date(Date.now() + mtimeStep);
  fs.utimesSync(filePath, t, t);
}

test('a Claude model gives its context window, and no lastModel field leaks', async () => {
  writeTranscript(cwd, 'sess-win', [ctxLine('m1', 1, 100, 0, 5, HAIKU), ctxLine('m2', 1, 200, 0, 5, OPUS)]);
  const want = { inputTokens: 2, outputTokens: 10, lastContext: 201, calls: 2, contextWindow: 400_000 };
  expect(await readOne('sess-win')).toEqual(want);
  expect(await readOne('sess-win')).toEqual(want); // cache hit
});

test('a row with no model id keeps the last seen model', async () => {
  writeTranscript(cwd, 'sess-win-nomodel', [ctxLine('m1', 1, 100, 0, 5, HAIKU), ctxLine('m2', 1, 200, 0, 5)]);
  expect(await readOne('sess-win-nomodel')).toMatchObject({ lastContext: 201, contextWindow: 200_000 });
});

test('a non-Claude model has contextWindow null', async () => {
  writeTranscript(cwd, 'sess-win-other', [ctxLine('m1', 1, 100, 0, 5, 'gpt-5')]);
  expect(await readOne('sess-win-other')).toMatchObject({ lastContext: 101, contextWindow: null });
});

test('a settings change shows on an unchanged transcript; settings are read once per batch', async () => {
  writeTranscript(cwd, 'sess-set-a', [ctxLine('m1', 1, 100, 0, 5, OPUS)]);
  writeTranscript(cwd, 'sess-set-b', [ctxLine('m1', 1, 100, 0, 5, OPUS)]);
  expect(await readOne('sess-set-a')).toMatchObject({ contextWindow: 400_000 });
  settingsSpy.mockClear();
  settingsSpy.mockReturnValue({ compactWindow: 300_000, disable1m: false });
  const r = await usageFor(cwd, ['sess-set-a', 'sess-set-b']);
  expect(r['sess-set-a'].contextWindow).toBe(300_000);
  expect(r['sess-set-b'].contextWindow).toBe(300_000);
  expect(settingsSpy).toHaveBeenCalledTimes(1);
});

test('compaction with postTokens sets lastContext to it; a late repeat of an old call does not undo it', async () => {
  const filePath = writeTranscript(cwd, 'sess-compact', [
    ctxLine('m1', 1, 390_000, 0, 5, OPUS),
    boundary(12_345),
    ctxLine('m1', 1, 390_000, 0, 9, OPUS),
  ]);
  expect(await readOne('sess-compact')).toEqual({
    inputTokens: 1, outputTokens: 9, lastContext: 12_345, calls: 1, contextWindow: 400_000,
  });
  append(filePath, [ctxLine('m2', 1, 20_000, 0, 5, OPUS)]);
  expect(await readOne('sess-compact')).toMatchObject({ lastContext: 20_001, calls: 2 });
});

test.each([[undefined], [0], [-5], ['900']])('compaction with postTokens %s gives lastContext null', async (post) => {
  writeTranscript(cwd, 'sess-compact-none', [ctxLine('m1', 1, 390_000, 0, 5, OPUS), boundary(post)]);
  expect(await readOne('sess-compact-none')).toMatchObject({ lastContext: null, calls: 1, contextWindow: 400_000 });
});

test('a compaction with no compactMetadata gives lastContext null', async () => {
  writeTranscript(cwd, 'sess-compact-bare', [
    ctxLine('m1', 1, 390_000, 0, 5, OPUS),
    { type: 'system', subtype: 'compact_boundary' },
  ]);
  expect((await readOne('sess-compact-bare')).lastContext).toBeNull();
});

test('a synthetic row is counted but changes neither lastContext nor contextWindow', async () => {
  writeTranscript(cwd, 'sess-synth', [
    ctxLine('m1', 1, 1_000, 0, 5, OPUS),
    ctxLine('s1', 0, 0, 0, 0, '<synthetic>'),
    ctxLine(null, 0, 0, 0, 0, '<synthetic>'),
    ctxLine('m1', 1, 1_500, 0, 5, OPUS), // m1 is still the newest call
  ]);
  expect(await readOne('sess-synth')).toEqual({
    inputTokens: 1, outputTokens: 5, lastContext: 1_501, calls: 3, contextWindow: 400_000,
  });
});

test('a sidechain row is counted but changes neither lastContext nor contextWindow', async () => {
  writeTranscript(cwd, 'sess-side', [
    ctxLine('m1', 1, 1_000, 0, 5, OPUS),
    { ...ctxLine('a1', 10, 90_000, 0, 7, HAIKU), isSidechain: true },
  ]);
  expect(await readOne('sess-side')).toEqual({
    inputTokens: 11, outputTokens: 12, lastContext: 1_001, calls: 2, contextWindow: 400_000,
  });
});

test('a sidechain compact_boundary changes nothing', async () => {
  writeTranscript(cwd, 'sess-side-compact', [
    ctxLine('m1', 1, 1_000, 0, 5, OPUS),
    boundary(77, { isSidechain: true }),
    ctxLine('m1', 1, 1_500, 0, 5, OPUS),
  ]);
  expect(await readOne('sess-side-compact')).toMatchObject({ lastContext: 1_501, contextWindow: 400_000 });
});

test('a compaction in a later tail read gives the same result as a cold read at every step', async () => {
  const filePath = writeTranscript(cwd, 'sess-tail', [ctxLine('m1', 1, 390_000, 0, 5, OPUS)]);
  const steps = [
    [[{ type: 'user', message: { content: 'hi' } }], 390_001],
    [[boundary(9_000)], 9_000],
    [[ctxLine('m1', 1, 390_000, 0, 5, OPUS)], 9_000],
    [[{ ...ctxLine('a1', 1, 50, 0, 1, HAIKU), isSidechain: true }], 9_000],
    [[ctxLine('m2', 1, 15_000, 0, 5)], 15_001],
  ];
  await readOne('sess-tail');
  for (const [lines, lastContext] of steps) {
    append(filePath, lines);
    const tailed = await readOne('sess-tail');
    expect(tailed).toMatchObject({ lastContext, contextWindow: 400_000 });
    fs.copyFileSync(filePath, transcriptPath(cwd, 'sess-tail-cold'));
    transcripts.__usageCacheForTest.delete(transcriptPath(cwd, 'sess-tail-cold'));
    expect(await readOne('sess-tail-cold')).toEqual(tailed);
  }
});

test('a 200000-window model above 200000 is a 1M session; a 400000 model above its window is not', async () => {
  writeTranscript(cwd, 'sess-1m', [ctxLine('m1', 1, 250_000, 0, 5, 'claude-sonnet-4-6')]);
  writeTranscript(cwd, 'sess-at-200k', [ctxLine('m1', 0, 200_000, 0, 5, 'claude-sonnet-4-6')]);
  writeTranscript(cwd, 'sess-over-400k', [ctxLine('m1', 1, 405_000, 0, 5, OPUS)]);
  const r = await usageFor(cwd, ['sess-1m', 'sess-at-200k', 'sess-over-400k']);
  expect(r['sess-1m'].contextWindow).toBe(1_000_000);
  expect(r['sess-at-200k'].contextWindow).toBe(200_000);
  expect(r['sess-over-400k'].contextWindow).toBe(400_000);
});

test('one call over more transcripts than usageCache holds gives every one a contextWindow', async () => {
  const ids = Array.from({ length: transcripts.__usageCacheMaxForTest + 50 }, (_, i) => `sess-many-${i}`);
  for (const id of ids) writeTranscript(cwd, id, [ctxLine('m1', 1, 100, 0, 5, OPUS)]);
  const r = await usageFor(cwd, ids);
  expect(ids.length).toBeGreaterThan(200);
  expect(ids.filter((id) => r[id]?.contextWindow !== 400_000)).toEqual([]);
});
