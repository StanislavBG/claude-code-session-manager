'use strict';
import { test, expect, vi } from 'vitest';
const { judgeTurn, buildPrompt } = require('../intent.cjs');

const slots = () => ({ acquire: vi.fn(() => 'tok'), release: vi.fn() });
const ok = (obj) => vi.fn(async () => ({ ok: true, out: typeof obj === 'string' ? obj : JSON.stringify(obj) }));
const input = { text: 'pause the scheduler', ops: [{ name: 'scheduler_pause', kind: 'set', summary: 'pause' }] };

test('valid op intent, call options, slot released once', async () => {
  const s = slots();
  const run = ok({ say: 'Pausing.', action: { kind: 'op', op: 'scheduler_pause', args: {} } });
  const r = await judgeTurn(input, { runClaudeP: run, sessionSlots: s });
  expect(r).toEqual({ say: 'Pausing.', action: { kind: 'op', op: 'scheduler_pause', args: {} } });
  expect(s.acquire).toHaveBeenCalledWith('ambient-intent');
  expect(s.release).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][1]).toEqual({ model: 'claude-haiku-5-5', timeoutMs: 20000, tools: '', env: 'clean', ledger: { cwd: null, step: 'ambient-intent' } });
});

test('empty text: intent-failed, no slot', async () => {
  const s = slots(); const run = ok({});
  const r = await judgeTurn({ text: '   ' }, { runClaudeP: run, sessionSlots: s });
  expect(r.error).toBe('intent-failed');
  expect(s.acquire).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});

test('no slot / throwing acquire', async () => {
  const run = ok({});
  for (const acquire of [() => null, () => { throw new Error('x'); }]) {
    const r = await judgeTurn(input, { runClaudeP: run, sessionSlots: { acquire, release: vi.fn() } });
    expect(r).toEqual({ say: "I'm busy right now, try again in a moment.", action: { kind: 'none' }, error: 'no-slot' });
  }
  expect(run).not.toHaveBeenCalled();
});

test('ok:false and throwing run release slot once', async () => {
  for (const run of [vi.fn(async () => ({ ok: false, error: 'timeout' })), vi.fn(async () => { throw new Error('boom'); })]) {
    const s = slots();
    const r = await judgeTurn(input, { runClaudeP: run, sessionSlots: s });
    expect(r).toEqual({ say: "Sorry, I couldn't reach the model.", action: { kind: 'none' }, error: 'intent-failed' });
    expect(s.release).toHaveBeenCalledTimes(1);
  }
});

test('abort resolves first; slot released when spawn ends', async () => {
  const s = slots(); let finish;
  const run = vi.fn(() => new Promise((res) => { finish = res; }));
  const ac = new AbortController();
  const p = judgeTurn(input, { runClaudeP: run, sessionSlots: s, signal: ac.signal });
  ac.abort();
  expect(await p).toEqual({ say: '', action: { kind: 'none' }, error: 'aborted' });
  expect(s.release).not.toHaveBeenCalled();
  finish({ ok: true, out: '{}' });
  await new Promise((r) => setTimeout(r, 0));
  expect(s.release).toHaveBeenCalledTimes(1);
});

test('invalid JSON and strict extra key → didn\'t catch', async () => {
  for (const out of ['not json', { say: 'hi', action: { kind: 'focus', epicId: 'e1', extra: 1 } }]) {
    const r = await judgeTurn(input, { runClaudeP: ok(out), sessionSlots: slots() });
    expect(r).toEqual({ say: "I didn't catch that.", action: { kind: 'none' }, error: 'intent-failed' });
  }
});

test('sonnet override is passed', async () => {
  const run = ok({ say: 'ok', action: { kind: 'none' } });
  await judgeTurn(input, { runClaudeP: run, sessionSlots: slots(), model: 'sonnet' });
  expect(run.mock.calls[0][1].model).toBe('sonnet');
});

test('prompt caps history and sessions', () => {
  const p = buildPrompt({ text: 'hi', history: Array.from({ length: 10 }, (_, i) => `h${i}`), sessions: Array.from({ length: 50 }, (_, i) => ({ id: `s${i}` })), ops: input.ops });
  expect(p).toContain('h9'); expect(p).not.toContain('"h3"');
  expect(p).toContain('s39'); expect(p).not.toContain('s40');
  expect(p).toMatch(/JSON only/); expect(p).toMatch(/Never invent an epicId or op name/);
  expect(p).toContain('scheduler_pause');
});
