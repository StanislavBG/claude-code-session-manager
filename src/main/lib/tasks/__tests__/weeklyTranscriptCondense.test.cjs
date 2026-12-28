/**
 * weeklyTranscriptCondense.test.cjs — transcripts → short line-numbered batch files.
 * Run: timeout 120 npx vitest run src/main/lib/tasks/__tests__/weeklyTranscriptCondense.test.cjs
 */
'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../weeklyTranscriptCondense.cjs');
const chat = require('../../../chatRunner.cjs');

const SINCE = Date.parse('2026-12-20T00:00:00Z');
const UNTIL = Date.parse('2026-12-27T00:00:00Z');
const IN = '2026-12-22T10:00:00.000Z';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'condense-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

const user = (content, extra = {}) => ({ type: 'user', timestamp: IN, isSidechain: false, message: { content }, ...extra });
const agent = (text, extra = {}) => ({ type: 'assistant', timestamp: IN, message: { content: [{ type: 'text', text }] }, ...extra });
const call = (id, name, input, extra = {}) => ({ type: 'assistant', timestamp: IN, message: { content: [{ type: 'tool_use', id, name, input }] }, ...extra });
const result = (id, content, isError = true) => user([{ type: 'tool_result', tool_use_id: id, is_error: isError, content }]);

function save(name, rows) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  return file;
}
const run = (rows, maxChars) => c.condenseTranscript({ file: save('s.jsonl', rows), sinceMs: SINCE, untilMs: UNTIL, maxChars });
const session = (id, rows, mtimeMs = 1) => ({ path: save(`${id}.jsonl`, rows), sessionId: id, mtimeMs, cwd: '/p' });
const batches = (transcripts, opts = {}) =>
  c.writeBatches({ transcripts, sinceMs: SINCE, untilMs: UNTIL, outDir: path.join(dir, 'out'), ...opts });
const readAll = (r) => r.batches.map((b) => fs.readFileSync(b.path, 'utf8'));

test('ac-1: numbered lines; drops sidechain, meta, out-of-window; counts malformed', async () => {
  const r = await run([
    user('hello\n  there'),
    '{"type":"user", broken',
    agent('hi'),
    user('side', { isSidechain: true }),
    user('meta', { isMeta: true }),
    user('early', { timestamp: '2026-12-19T23:59:59.999Z' }),
    user('edge in', { timestamp: '2026-12-20T00:00:00.000Z' }),
    user('edge out', { timestamp: '2026-12-27T00:00:00.000Z' }),
    user('no time', { timestamp: undefined }),
    '',
    'null',
    user([{ type: 'text', text: 'blocks' }]),
  ]);
  expect(r.text.split('\n')).toEqual(['L1 USER: hello there', 'L3 AGENT: hi', 'L7 USER: edge in', 'L12 USER: blocks']);
  expect(r).toMatchObject({ messages: 4, errors: 0, skippedLines: 2 });
});

test('U+2028 inside a message does not split the row, and a row may span read chunks', async () => {
  const r = await run([user('a\u2028b'), result('x', 'é'.repeat(700_000), false), agent('after')]);
  expect(r.text).toBe('L1 USER: a b\nL3 AGENT: after');
  expect(r.skippedLines).toBe(0);
});

test('ac-2: the real app paragraphs and reminders are stripped before the cut, the owner sentence stays', async () => {
  const app = chat.STOP_SIGNAL_INSTRUCTION + chat.CHAT_MODE_TRUTH_INSTRUCTION + chat.SCHEDULER_TURN_INSTRUCTION;
  const reminder = `<system-reminder>\nsecret\n\n${'r'.repeat(2000)}</system-reminder>`;
  for (const text of [
    `${app}Please fix the tax page.`,
    `${reminder}${app}${reminder}\nPlease fix the tax page.`,
    `Please fix the tax page.\n\n${app.trim()}`,
    `${app.replace(/\n\n/g, ' ')}Please fix the tax page.`,
  ]) {
    expect((await run([user(text)])).text).toBe('L1 USER: Please fix the tax page.');
  }
  expect((await run([user(app)])).text).toBe('');
});

test('ac-2: a reworded paragraph is still cut at its blank line; a stray sentinel line goes too', async () => {
  const r = await run([user('IMPORTANT: This is a one-shot headless run. New words.\n\nDo it.\n<<<SM_NEEDS_INPUT>>>\n{"questions":["..."]}')]);
  expect(r.text).toBe('L1 USER: Do it.');
});

test('ac-3: per-line cuts, and a failed call names its tool, input and error', async () => {
  const r = await run([
    user('u'.repeat(2000)),
    agent('a'.repeat(2000)),
    call('t1', 'Bash', { command: 'i'.repeat(1000) }, { timestamp: '2026-12-01T00:00:00Z' }),
    result('t1', [{ type: 'text', text: 'e'.repeat(1000) }]),
    call('t2', 'Read', { file_path: '/x' }),
    result('t2', 'fine', false),
    result('gone', 'lost'),
  ]);
  const [u, a, e, lost] = r.text.split('\n');
  expect(u.slice('L1 USER: '.length)).toHaveLength(900);
  expect(a.slice('L2 AGENT: '.length)).toHaveLength(450);
  expect(e).toMatch(/^L4 ERR: Bash \{"command":"i+… => e+…$/);
  const [input, error] = e.slice('L4 ERR: Bash '.length).split(' => ');
  expect([input.length, error.length]).toEqual([260, 350]);
  expect(lost).toBe('L7 ERR: unknown tool => lost');
  expect(r).toMatchObject({ messages: 2, errors: 2 });
});

test('a multi-byte character at a cut is never split', async () => {
  for (const pad of [898, 899]) {
    const r = await run([user('x'.repeat(pad) + '😀'.repeat(20))]);
    expect(r.text.isWellFormed()).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual('L1 USER: '.length + 900);
  }
  for (const max of [100, 101]) {
    const r = await run([user('😀'.repeat(200))], max);
    expect(r.text.isWellFormed()).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(max);
  }
});

test('ac-3: maxChars is hard, also at 800 with 900-character USER lines', async () => {
  const rows = Array.from({ length: 30 }, () => user('w'.repeat(900)));
  for (const max of [10, 50, 800, 801, 1700, 5000]) {
    const r = await run(rows, max);
    expect(r.text.length).toBeLessThanOrEqual(max);
    if (max >= 800) {
      expect(r.text).toMatch(/^L1 USER: w+/);
      expect(r.text.length).toBeGreaterThan(max - 40);
      const kept = r.text.split('\n').filter((l) => l.startsWith('L')).length;
      expect(r.text).toContain(`[${30 - kept} lines left out]`);
    }
  }
});

test('ac-3: over the limit keeps first 4, last 8, then USER/ERR, then AGENT, in line order', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => (i === 30 ? user('OWNER ' + 'o'.repeat(80)) : i === 40 ? result('t', 'E'.repeat(60)) : agent('a'.repeat(90))));
  const nums = (r) => [...r.text.matchAll(/^L(\d+) /gm)].map((m) => Number(m[1]));
  const ends = [1, 2, 3, 4, 53, 54, 55, 56, 57, 58, 59, 60];
  // 12 end lines = 1220 characters + USER + ERR ≈ 185 + note
  const small = nums(await run(rows, 1440));
  expect(small.filter((n) => ![31, 41].includes(n))).toEqual(ends);
  expect(small).toEqual([1, 2, 3, 4, 31, 41, ...ends.slice(4)]);
  const more = nums(await run(rows, 2000));
  expect(more).toEqual([...more].sort((a, b) => a - b));
  expect(more).toEqual(expect.arrayContaining([...ends, 31, 41, 5]));
  // The end lines come before a USER line in the middle.
  expect(nums(await run(rows, 1215))).not.toContain(41);
});

test('ac-4: batches respect the size, modes, header and oldest-first order', async () => {
  const list = Array.from({ length: 12 }, (_, i) => session(`s${i}`, [user(`${i} ` + 'q'.repeat(800))], 100 - i));
  list.push(session('empty', [user('old', { timestamp: '2026-01-01T00:00:00Z' })]));
  const r = await batches(list, { batchChars: 3000 });
  expect(r).toMatchObject({ sessionsTotal: 13, sessionsWithText: 12, sessionsEmpty: 1, unreadable: [] });
  const texts = readAll(r);
  expect(texts.length).toBeGreaterThan(1);
  texts.forEach((t, i) => {
    expect(t.length).toBe(r.batches[i].chars);
    expect(t.length).toBeLessThanOrEqual(3000);
    expect(t.match(/^##### session /gm)).toHaveLength(r.batches[i].sessions);
    expect(path.basename(r.batches[i].path)).toBe(`batch-${i + 1}.txt`);
    expect(fs.statSync(r.batches[i].path).mode & 0o777).toBe(0o600);
  });
  expect(fs.statSync(path.join(dir, 'out')).mode & 0o777).toBe(0o700);
  const ids = [...texts.join('').matchAll(/^##### session (\S+) \| \/p$/gm)].map((m) => m[1]);
  expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => `s${11 - i}`));
});

test('ac-4: 400 sessions are all present; only the floor goes over the total', async () => {
  const rows = Array.from({ length: 10 }, () => user('z'.repeat(900)));
  const list = Array.from({ length: 400 }, (_, i) => session(`id-${i}-end`, rows));
  const chars = (r) => r.batches.reduce((n, b) => n + b.chars, 0);

  const fits = await batches(list, { totalChars: 600_000 });
  expect(chars(fits)).toBeLessThanOrEqual(600_000);
  expect(chars(fits)).toBeGreaterThan(550_000);

  const floor = await batches(list, { totalChars: 1000 });
  expect(chars(floor)).toBeLessThanOrEqual(400 * 850);
  expect(chars(floor)).toBeGreaterThan(400 * 750);
  for (const r of [fits, floor]) {
    const all = readAll(r).join('');
    for (const t of list) expect(all).toContain(`##### session ${t.sessionId} | /p\n`);
    for (const b of r.batches) expect(b.chars).toBeLessThanOrEqual(80_000);
  }
});

test('ac-4: one session is held to 24000 characters', async () => {
  const r = await batches([session('big', Array.from({ length: 100 }, () => user('b'.repeat(900))))]);
  expect(r.batches[0].chars).toBeLessThanOrEqual(24_000 + 40);
  expect(r.batches[0].chars).toBeGreaterThan(23_000);
});

test('an empty window writes nothing', async () => {
  expect(await batches([])).toEqual({ batches: [], sessionsTotal: 0, sessionsWithText: 0, sessionsEmpty: 0, unreadable: [] });
  expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
});

test('ac-5: a vanished file is named, the rest finish; streamed, at most 4 open at once', async () => {
  const list = Array.from({ length: 12 }, (_, i) => session(`s${i}`, [user(`m${i}`)]));
  fs.rmSync(list[3].path);
  let open = 0;
  let peak = 0;
  const real = fs.createReadStream;
  vi.spyOn(fs, 'createReadStream').mockImplementation((...a) => {
    peak = Math.max(peak, ++open);
    const s = real(...a);
    s.once('close', () => { open--; });
    return s;
  });
  const sync = vi.spyOn(fs, 'readFileSync');
  const r = await batches(list);
  expect(sync).not.toHaveBeenCalled();
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(r.unreadable).toEqual([{ path: list[3].path, sessionId: 's3', error: 'ENOENT' }]);
  expect(r).toMatchObject({ sessionsTotal: 12, sessionsWithText: 11, sessionsEmpty: 0 });
});

test('ac-5: the event loop turns while one file is read', async () => {
  const file = save('long.jsonl', Array.from({ length: 6000 }, () => agent('t'.repeat(400))));
  let turns = 0;
  let going = true;
  const tick = () => { turns++; if (going) setImmediate(tick); };
  setImmediate(tick);
  await c.condenseTranscript({ file, sinceMs: SINCE, untilMs: UNTIL });
  going = false;
  expect(turns).toBeGreaterThan(8);
});

test('ac-6: the sweep removes only old subfolders and never follows a symlink', async () => {
  const root = path.join(dir, 'root');
  const outside = path.join(dir, 'outside');
  for (const d of [path.join(root, 'old'), path.join(root, 'new'), outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
  fs.symlinkSync(outside, path.join(root, 'old', 'inner'));
  fs.symlinkSync(outside, path.join(root, 'link'));
  fs.writeFileSync(path.join(root, 'file.txt'), 'f');
  const past = new Date(Date.now() - 10 * 86400_000);
  for (const p of [path.join(root, 'old'), path.join(root, 'file.txt'), outside]) fs.utimesSync(p, past, past);
  fs.lutimesSync(path.join(root, 'link'), past, past);

  expect(await c.sweepOldBatchDirs(root, 86400_000)).toEqual({ removed: [path.join(root, 'old')], failed: [] });
  expect(fs.readdirSync(root).sort()).toEqual(['file.txt', 'link', 'new']);
  expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);

  // A root that is itself a symlink is left alone; a missing root is a no-op.
  fs.mkdirSync(path.join(outside, 'sub'));
  fs.utimesSync(path.join(outside, 'sub'), past, past);
  expect((await c.sweepOldBatchDirs(path.join(root, 'link'), 1)).removed).toEqual([]);
  expect((await c.sweepOldBatchDirs(path.join(dir, 'nope'), 1)).removed).toEqual([]);
});
