/**
 * weeklyConsolidationInputs.test.cjs — own-project transcripts + Lessons, half-open windows.
 * Run: timeout 120 npx vitest run src/main/lib/tasks/__tests__/weeklyConsolidationInputs.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const w = require('../weeklyConsolidationInputs.cjs');

const ROOT = '/home/u/proj';
const WT = '/home/u/.local/state/session-manager/session-manager-job-worktrees/h/1-x';
const PD = '/p';

// files: { '<folder>/<name>': { mtimeMs, cwd } }
function tdeps(files) {
  const folders = {};
  for (const k of Object.keys(files)) { const [f, n] = k.split('/'); (folders[f] ||= []).push(n); }
  return {
    projectsDir: PD,
    readdir: (d) => (d === PD ? Object.keys(folders) : folders[d.slice(PD.length + 1)] || []),
    stat: (p) => { const f = files[p.slice(PD.length + 1)]; return f ? { mtimeMs: f.mtimeMs, size: f.size } : null; },
    readFirstCwd: (p) => files[p.slice(PD.length + 1)]?.cwd ?? null,
    mainRootOf: (c) => (c === WT ? ROOT : null),
    worktreeKeyOf: (r) => (r === ROOT ? 'KEYA' : 'KEYB'),
  };
}
const own = '-home-u-proj';
const sib = '-home-u-proj-two';
const wtf = '-home-u--local-state-session-manager-session-manager-job-worktrees-h-1-x';

test('own vs sibling prefix project, worktree mapped, subagents excluded', () => {
  const files = {
    [`${own}/a.jsonl`]: { mtimeMs: 100, cwd: ROOT },
    [`${sib}/b.jsonl`]: { mtimeMs: 100, cwd: '/home/u/proj-two' },
    [`${wtf}/c.jsonl`]: { mtimeMs: 100, cwd: WT },
    [`${own}/subagents`]: { mtimeMs: 100, cwd: ROOT },
    ['-other/d.jsonl']: { mtimeMs: 100, cwd: '/x' },
  };
  const r = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 1000, deps: tdeps(files) });
  expect(r.transcripts.map((t) => t.sessionId).sort()).toEqual(['a', 'c']);
  expect(r.range).toEqual({ since: 0, until: 1000 });
  expect(r.transcripts[0]).toHaveProperty('cwd');
});

test('window is half-open; consecutive windows never overlap', () => {
  const files = { [`${own}/a.jsonl`]: { mtimeMs: 100, cwd: ROOT }, [`${own}/b.jsonl`]: { mtimeMs: 200, cwd: ROOT } };
  const d = tdeps(files);
  const r1 = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 100, deps: d });
  const r2 = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 100, untilMs: 200, deps: d });
  const r3 = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 200, untilMs: 300, deps: d });
  expect(r1.transcripts).toHaveLength(0);
  expect(r2.transcripts.map((t) => t.sessionId)).toEqual(['a']);
  expect(r3.transcripts.map((t) => t.sessionId)).toEqual(['b']);
});

test('each transcript carries sizeBytes, 0 when the size is unknown', () => {
  const files = { [`${own}/a.jsonl`]: { mtimeMs: 200, cwd: ROOT, size: 1234 }, [`${own}/b.jsonl`]: { mtimeMs: 100, cwd: ROOT } };
  const r = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 1000, deps: tdeps(files) });
  expect(r.transcripts.map((t) => t.sizeBytes)).toEqual([1234, 0]);
});

test('cap at 200 newest with truncated count', () => {
  const files = {};
  for (let i = 0; i < 205; i++) files[`${own}/s${i}.jsonl`] = { mtimeMs: 10 + i, cwd: ROOT };
  const r = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 1e6, deps: tdeps(files) });
  expect(r.transcripts).toHaveLength(200);
  expect(r.truncated).toBe(5);
  expect(r.transcripts[0].sessionId).toBe('s204');
});

test('empty inputs', () => {
  expect(w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 1, deps: tdeps({}) }).transcripts).toEqual([]);
  expect(w.listProjectTranscripts({ sinceMs: 0, untilMs: 1, deps: tdeps({}) }).transcripts).toEqual([]);
  expect(w.collectLessons({ cwd: ROOT, sinceMs: 0, untilMs: 1, deps: { readJobs: () => [] } }).lessons).toEqual([]);
  expect(w.parseLessonsBlock('')).toEqual([]);
  expect(w.parseLessonsBlock('no block here')).toEqual([]);
});

const T = (iso) => Date.parse(iso);
function ldeps(jobs, texts, structured = {}, hist = []) {
  return {
    readJobs: () => jobs,
    readHistory: () => hist,
    runsDir: () => '/runs',
    mainRootOf: (c) => (c === WT ? ROOT : null),
    readResultText: (p) => texts[p] ?? null,
    readStructured: (p) => structured[p] ?? null,
  };
}

test('lessons: dev-lead trailing block + validator field, own project only, 3 lines, 200 chars', () => {
  const long = 'x'.repeat(300);
  const jobs = [
    { id: 'j1', slug: 'p1', cwd: ROOT, finishedAt: '2026-11-20T00:00:00Z', runId: 'r1' },
    { id: 'j2', slug: 'p2', cwd: WT, finishedAt: '2026-11-21T00:00:00Z', runId: 'r2', agentType: 'validator' },
    { id: 'j3', slug: 'p3', cwd: '/home/u/proj-two', finishedAt: '2026-11-21T00:00:00Z', runId: 'r3' },
    { id: 'j4', slug: 'p4', cwd: ROOT, finishedAt: null, runId: 'r4' },
  ];
  const texts = {
    '/runs/r1/p1.log': `done\n\nLessons:\n- a\n- ${long}\n- c\n- d`,
    '/runs/r3/p3.log': 'Lessons:\n- other',
    '/runs/r4/p4.log': 'Lessons:\n- unfinished',
  };
  const so = { '/runs/r2/p2.log': { verdicts: [{ prd: 'p9', lessons: ['v1'] }], lessons: 'top1\ntop2' } };
  const r = w.collectLessons({ cwd: ROOT, sinceMs: T('2026-11-19T00:00:00Z'), untilMs: T('2026-11-26T00:00:00Z'), deps: ldeps(jobs, texts, so) });
  expect(r.lessons).toHaveLength(3);
  expect(r.lessons[0]).toMatchObject({ slug: 'p1', jobId: 'j1', source: 'dev-lead' });
  expect(r.lessons[0].lines).toHaveLength(3);
  expect(r.lessons[0].lines[1]).toHaveLength(200);
  expect(r.lessons[1]).toMatchObject({ slug: 'p2', source: 'validator', lines: ['top1', 'top2'] });
  expect(r.lessons[2]).toMatchObject({ slug: 'p9', lines: ['v1'] });
});

test('second run over the same week reads zero (consecutive windows)', () => {
  const jobs = [{ id: 'j1', slug: 'p1', cwd: ROOT, finishedAt: '2026-11-23T00:00:00Z', runId: 'r1' }];
  const d = ldeps(jobs, { '/runs/r1/p1.log': 'Lessons:\n- a' });
  const a = T('2026-11-16T00:00:00Z'); const b = T('2026-11-23T00:00:00Z'); const c = T('2026-11-30T00:00:00Z');
  expect(w.collectLessons({ cwd: ROOT, sinceMs: a, untilMs: b, deps: d }).lessons).toHaveLength(0);
  expect(w.collectLessons({ cwd: ROOT, sinceMs: b, untilMs: c, deps: d }).lessons).toHaveLength(1);
  expect(w.collectLessons({ cwd: ROOT, sinceMs: c, untilMs: c + 7 * 86400000, deps: d }).lessons).toHaveLength(0);
});

test('history-only job collected; live+history dedupe by id; logPath ignored', () => {
  const h = { id: 'h1', slug: 'ph', runId: 'rh', cwd: ROOT, finishedAt: '2026-11-22T00:00:00Z', logPath: 'bogus' };
  const dup = { ...h };
  const d = ldeps([dup], { '/runs/rh/ph.log': 'Lessons:\n- hist' }, {}, [h]);
  const r = w.collectLessons({ cwd: ROOT, sinceMs: T('2026-11-19T00:00:00Z'), untilMs: T('2026-11-26T00:00:00Z'), deps: d });
  expect(r.lessons).toHaveLength(1);
  expect(r.lessons[0]).toMatchObject({ slug: 'ph', jobId: 'h1', lines: ['hist'] });
});

test('dead epic + job worktrees of this project returned; other project not', () => {
  const E = '/s/session-manager-epic-worktrees/KEYA/e1';
  const J = '/s/session-manager-job-worktrees/KEYA/1-x';
  const X = '/s/session-manager-job-worktrees/KEYB/1-y';
  const files = {
    '-s-epic-worktrees-KEYA-e1/e.jsonl': { mtimeMs: 100, cwd: E },
    '-s-job-worktrees-KEYA-1-x/j.jsonl': { mtimeMs: 100, cwd: J },
    '-s-job-worktrees-KEYB-1-y/x.jsonl': { mtimeMs: 100, cwd: X },
  };
  const r = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 1000, deps: tdeps(files) });
  expect(r.transcripts.map((t) => t.sessionId).sort()).toEqual(['e', 'j']);
});

test('spread: 7 days x 300 transcripts keeps ~28-29 per day, newest first', () => {
  const DAY = 86400000;
  const files = {};
  for (let d = 0; d < 7; d++) for (let i = 0; i < 300; i++) files[`${own}/s${d}_${i}.jsonl`] = { mtimeMs: d * DAY + i * 1000 + 1, cwd: ROOT };
  const r = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 7 * DAY, deps: tdeps(files) });
  expect(r.transcripts).toHaveLength(200);
  expect(r.truncated).toBe(2100 - 200);
  expect(r.perDay).toHaveLength(7);
  for (const p of r.perDay) { expect(p.kept).toBeGreaterThanOrEqual(28); expect(p.kept).toBeLessThanOrEqual(29); expect(p.total).toBe(300); }
  expect(r.perDay.reduce((a, p) => a + p.kept, 0)).toBe(200);
  expect(r.transcripts[0].sessionId).toBe('s6_299');
});

test('spread: unused share passes to busy days', () => {
  const DAY = 86400000;
  const files = {};
  for (let i = 0; i < 5; i++) files[`${own}/a${i}.jsonl`] = { mtimeMs: 1 + i, cwd: ROOT };
  for (let i = 0; i < 300; i++) files[`${own}/b${i}.jsonl`] = { mtimeMs: DAY + 1 + i, cwd: ROOT };
  const r = w.listProjectTranscripts({ cwd: ROOT, sinceMs: 0, untilMs: 2 * DAY, deps: tdeps(files) });
  expect(r.transcripts).toHaveLength(200);
  expect(r.perDay.map((p) => p.kept).sort((a, b) => a - b)).toEqual([5, 195]);
});

test('history read backwards: 3,000 in-window rows, Lessons in the oldest; stops at pre-window row', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hist-'));
  const file = path.join(dir, 'history.jsonl');
  const base = T('2026-11-19T00:00:00Z');
  const rows = [{ id: 'old', slug: 'old', runId: 'ro', cwd: ROOT, finishedAt: new Date(base - 1000).toISOString() }];
  for (let i = 0; i < 3000; i++) rows.push({ id: `h${i}`, slug: `s${i}`, runId: `r${i}`, cwd: ROOT, finishedAt: new Date(base + i * 1000).toISOString(), pad: 'é'.repeat(100) });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const got = w.readHistorySince(file, base, 4096).rows;
  expect(got).toHaveLength(3000);
  expect(got[0].id).toBe('h2999');
  expect(got[2999].id).toBe('h0');
  const d = { ...ldeps([], { '/runs/r0/s0.log': 'Lessons:\n- oldest' }), readHistory: (c, since) => w.readHistorySince(file, since, 4096).rows };
  const r = w.collectLessons({ cwd: ROOT, sinceMs: base, untilMs: base + 86400000, deps: d });
  expect(r.lessons).toHaveLength(1);
  expect(r.lessons[0]).toMatchObject({ slug: 's0', lines: ['oldest'] });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('history: in-window row just behind a pre-window row is still collected; slack is bounded', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hist-'));
  const file = path.join(dir, 'history.jsonl');
  const base = T('2026-11-19T00:00:00Z');
  const row = (id, t) => JSON.stringify({ id, finishedAt: new Date(t).toISOString() });
  fs.writeFileSync(file, [row('late', base + 10), row('pre', base - 1000), row('behind', base + 5)].join('\n') + '\n');
  const r = w.readHistorySince(file, base, 64);
  expect(r.partial).toBe(false);
  expect(r.rows.map((x) => x.id)).toEqual(['behind', 'late']);
  // in-order: pre-window row at the head, nothing after it collected
  const lines = [row('old', base - 5)];
  for (let i = 0; i < w.HISTORY_SLACK_ROWS + 50; i++) lines.push(row(`far${i}`, base - 100000 + i));
  lines.push(row('in', base + 1));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  expect(w.readHistorySince(file, base, 64).rows.map((x) => x.id)).toEqual(['in']);
  expect(w.readHistorySince(path.join(dir, 'missing.jsonl'), base)).toEqual({ rows: [], partial: false });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('history: a mid-read error is flagged partial and reaches collectLessons', () => {
  const fs = require('node:fs');
  const orig = fs.readSync;
  const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hist-'));
  const file = path.join(dir, 'history.jsonl');
  fs.writeFileSync(file, 'x'.repeat(10));
  fs.readSync = () => { throw new Error('EIO'); };
  let r;
  try { r = w.readHistorySince(file, 0, 4); } finally { fs.readSync = orig; }
  expect(r.partial).toBe(true);
  const d = { ...ldeps([], {}), readHistory: () => ({ rows: [], partial: true }) };
  expect(w.collectLessons({ cwd: ROOT, sinceMs: 0, untilMs: 1, deps: d }).lessonsPartial).toBe(true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('history: an in-window row more than HISTORY_SLACK_ROWS behind the first pre-window row is not collected', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hist-'));
  const file = path.join(dir, 'history.jsonl');
  const base = T('2026-11-19T00:00:00Z');
  const row = (id, t) => JSON.stringify({ id, finishedAt: new Date(t).toISOString() });
  const lines = [row('tooFar', base + 2)];
  for (let i = 0; i < w.HISTORY_SLACK_ROWS + 50; i++) lines.push(row(`pre${i}`, base - 100000 + i));
  lines.push(row('in', base + 1));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  expect(w.readHistorySince(file, base, 64).rows.map((x) => x.id)).toEqual(['in']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('history: default readHistory wiring reads the project history shard and passes partial through', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const proj = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'proj-'));
  const { projectHistoryPath } = require('../../scheduler/queueStore.cjs');
  const file = projectHistoryPath(proj);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const base = T('2026-11-19T00:00:00Z');
  fs.writeFileSync(file, JSON.stringify({ id: 'h1', slug: 's', runId: 'r1', cwd: proj, agentType: 'dev-lead', status: 'completed', finishedAt: new Date(base + 10).toISOString() }) + '\n');
  const d = ldeps([], { [path.join('/runs', 'r1', 's.log')]: 'done\nLessons:\n- wiring works' });
  delete d.readHistory;
  const ok = w.collectLessons({ cwd: proj, sinceMs: base, untilMs: base + 1000, deps: d });
  expect(ok.lessonsPartial).toBeFalsy();
  expect(JSON.stringify(ok.lessons)).toContain('wiring works');
  const orig = fs.readSync;
  fs.readSync = () => { throw new Error('EIO'); };
  let bad;
  try { bad = w.collectLessons({ cwd: proj, sinceMs: base, untilMs: base + 1000, deps: d }); } finally { fs.readSync = orig; }
  expect(bad.lessonsPartial).toBe(true);
  fs.rmSync(proj, { recursive: true, force: true });
});
