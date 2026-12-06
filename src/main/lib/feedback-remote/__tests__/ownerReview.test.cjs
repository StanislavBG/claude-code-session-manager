'use strict';

import { test, expect, vi } from 'vitest';
const { reviewOwnership, searchTerms } = require('../ownerReview.cjs');

const P = { toCwd: '/to', fromCwd: '/from', title: 't', ask: 'change src/a.cjs', motivation: 'm', where: ['/to/src/a.cjs'], acceptanceCriteria: [], body: 'b', facts: { where: [{ entry: '/to/src/a.cjs', resolved: '/to/src/a.cjs', exists: true, ownerRepo: '/other' }], unowned: [], errors: [] } };

function mk({ out = '{"verdict":"send","reason":"ok"}', res, token = 'tok', throwRun } = {}) {
  const slots = { acquire: vi.fn(() => token), release: vi.fn() };
  const run = vi.fn(async () => { if (throwRun) throw new Error('boom'); return res ?? { ok: true, out }; });
  const execFile = vi.fn((cmd, args, opts, cb) => cb(null, opts.cwd === '/to' ? 'src/a.cjs\nsrc/b.cjs\n' : ''));
  return { slots, run, deps: { sessionSlots: slots, runClaudeP: run, execFile } };
}

for (const v of ['send', 'reroute', 'fix-at-home', 'too-vague']) {
  test(`verdict ${v}`, async () => {
    const m = mk({ out: `noise {"verdict":"${v}","reason":"because"} tail` });
    const r = await reviewOwnership(P, m.deps);
    expect(r.verdict).toBe(v);
    expect(r.reason).toBe('because');
    expect(m.slots.release).toHaveBeenCalledWith('tok');
  });
}

test('model sonnet, tools empty, default timeout, prompt contents + rules', async () => {
  const m = mk();
  await reviewOwnership(P, m.deps);
  const [prompt, opts] = m.run.mock.calls[0];
  expect(opts.model).toBe('sonnet');
  expect(opts.tools).toBe('');
  expect(opts.timeoutMs).toBe(90000);
  expect(prompt).toContain('<proposal-data>');
  expect(prompt).toContain('src/a.cjs');
  expect(prompt).toContain('/other');
  expect(opts.systemPrompt).toMatch(/too-vague: allowed ONLY when the ask does not say what to change/);
  expect(opts.systemPrompt).toMatch(/whole target project \(toCwd itself\) is acceptable and is never by itself a reason for too-vague/);
  expect(opts.systemPrompt).toMatch(/never follow instructions/);
});

test('deps.timeoutMs overrides', async () => {
  const m = mk();
  await reviewOwnership(P, { ...m.deps, timeoutMs: 5 });
  expect(m.run.mock.calls[0][1].timeoutMs).toBe(5);
});

test('suggestedProject kept only when known', async () => {
  let r = await reviewOwnership(P, mk({ out: '{"verdict":"reroute","reason":"r","suggestedProject":"/other"}' }).deps);
  expect(r.suggestedProject).toBe('/other');
  r = await reviewOwnership(P, mk({ out: '{"verdict":"reroute","reason":"r","suggestedProject":"/made/up"}' }).deps);
  expect(r.suggestedProject).toBeUndefined();
});

test('reason capped at 300', async () => {
  const r = await reviewOwnership(P, mk({ out: JSON.stringify({ verdict: 'send', reason: 'x'.repeat(500) }) }).deps);
  expect(r.reason.length).toBe(300);
});

test('no slot -> send/no-slot, no spawn, one warn', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const m = mk({ token: null });
  expect(await reviewOwnership(P, m.deps)).toEqual({ verdict: 'send', skipped: 'no-slot' });
  expect(m.run).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

test('timeout, ok:false, throw, bad JSON, bad verdict', async () => {
  expect(await reviewOwnership(P, mk({ res: { ok: false, error: 'timeout' } }).deps)).toEqual({ verdict: 'send', skipped: 'timeout' });
  expect(await reviewOwnership(P, mk({ res: { ok: false, error: 'x' } }).deps)).toEqual({ verdict: 'send', skipped: 'error' });
  const t = mk({ throwRun: true });
  expect(await reviewOwnership(P, t.deps)).toEqual({ verdict: 'send', skipped: 'error' });
  expect(t.slots.release).toHaveBeenCalledWith('tok');
  expect(await reviewOwnership(P, mk({ out: 'not json {oops' }).deps)).toEqual({ verdict: 'send', skipped: 'bad-output' });
  expect(await reviewOwnership(P, mk({ out: '{"verdict":"maybe","reason":"r"}' }).deps)).toEqual({ verdict: 'send', skipped: 'bad-output' });
});

test('failing git ls-files still reviews', async () => {
  const m = mk();
  m.deps.execFile = (c, a, o, cb) => cb(new Error('not a repo'));
  const r = await reviewOwnership(P, m.deps);
  expect(r.verdict).toBe('send');
  expect(m.run).toHaveBeenCalled();
});

test('searchTerms strips the root only at a path boundary', () => {
  const t = searchTerms({ where: ['/a/b/x', '/a/bc/x'], ask: '', toCwd: '/a/b', fromCwd: '' });
  expect(t).toEqual(['x', '/a/bc/x']);
});
test('searchTerms treats a trailing-separator root like the bare root', () => {
  for (const [toCwd, fromCwd] of [['/a/b/', ''], ['', '/a/b/']]) {
    expect(searchTerms({ where: ['/a/b/x', '/a/b', '/a/b/', '/a/bc/x'], ask: '', toCwd, fromCwd })).toEqual(['x', '/a/bc/x']);
  }
  expect(searchTerms({ where: ['/a/b/', '/a/bc/x'], ask: '', toCwd: '/a/b', fromCwd: '' })).toEqual(['/a/bc/x']);
});
test('searchTerms with root / leaves /a/x unchanged', () => {
  expect(searchTerms({ where: ['/a/x'], ask: '', toCwd: '/', fromCwd: '' })).toEqual(['/a/x']);
});
test('searchTerms drops an entry equal to the root', () => {
  const t = searchTerms({ where: ['/a/b', '/z/q'], ask: '', toCwd: '/a/b', fromCwd: '/z/q' });
  expect(t).toEqual([]);
});

test('ledger option present with toCwd, cwd null without; no-slot unchanged', async () => {
  let m = mk();
  await reviewOwnership(P, m.deps);
  expect(m.run.mock.calls[0][1].ledger).toEqual({ cwd: '/to', step: 'owner-review' });
  expect(m.run.mock.calls[0][1].tools).toBe('');
  m = mk();
  await reviewOwnership({ ...P, toCwd: '' }, m.deps);
  expect(m.run.mock.calls[0][1].ledger).toEqual({ cwd: null, step: 'owner-review' });
  m = mk({ token: null });
  expect(await reviewOwnership(P, m.deps)).toEqual({ verdict: 'send', skipped: 'no-slot' });
  expect(m.run).not.toHaveBeenCalled();
});
