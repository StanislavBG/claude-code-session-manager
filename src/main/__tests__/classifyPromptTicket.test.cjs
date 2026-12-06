/**
 * classifyPromptTicket.test.cjs — unit tests for the PromptTicket
 * inline-vs-develop classifier (PRD 749, rewired onto runClaudeP in PRD 5390).
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/classifyPromptTicket.test.cjs
 */

'use strict';

import { test, expect, vi } from 'vitest';
const {
  classifyPromptTicket,
  parseVerdict,
  CLASSIFY_PROMPT_PREFIX,
  CLASSIFY_TIMEOUT_MS,
  CLASSIFY_MODEL,
} = require('../lib/classifyPromptTicket.cjs');

function makeDeps({ token = 'tok-1', result = { ok: true, out: 'inline' }, throws = null } = {}) {
  const slots = { acquire: vi.fn(() => token), release: vi.fn(() => true) };
  const runClaudeP = vi.fn(async () => { if (throws) throw throws; return result; });
  return { slots, runClaudeP, deps: { sessionSlots: slots, runClaudeP } };
}

test('parseVerdict returns "develop" only when the raw text contains the word develop', () => {
  expect(parseVerdict('develop')).toBe('develop');
  expect(parseVerdict('  Develop  ')).toBe('develop');
  expect(parseVerdict('inline')).toBe('inline');
  expect(parseVerdict('')).toBe('inline');
  expect(parseVerdict(undefined)).toBe('inline');
});

test('resolves "develop" for a complex prompt and releases the slot', async () => {
  const { slots, deps } = makeDeps({ result: { ok: true, out: 'develop' } });
  expect(await classifyPromptTicket('Build a full multi-tab feature', {}, deps)).toBe('develop');
  expect(slots.acquire).toHaveBeenCalledWith('classify-ticket');
  expect(slots.release).toHaveBeenCalledWith('tok-1');
});

test('resolves "inline" for a quick prompt', async () => {
  const { slots, deps } = makeDeps({ result: { ok: true, out: 'inline' } });
  expect(await classifyPromptTicket('what time is it', {}, deps)).toBe('inline');
  expect(slots.release).toHaveBeenCalledTimes(1);
});

test('passes the exact runClaudeP options with a ledger when cwd is given', async () => {
  const { runClaudeP, deps } = makeDeps();
  await classifyPromptTicket('hello', { cwd: '/proj' }, deps);
  expect(runClaudeP).toHaveBeenCalledWith(`${CLASSIFY_PROMPT_PREFIX}hello`, {
    model: CLASSIFY_MODEL,
    tools: '',
    env: 'clean',
    timeoutMs: CLASSIFY_TIMEOUT_MS,
    ledger: { cwd: '/proj', step: 'classify-ticket' },
  });
  expect(CLASSIFY_MODEL).toBe('sonnet');
});

test('passes ledger with cwd null when cwd is absent (RULE-17)', async () => {
  const { runClaudeP, deps } = makeDeps();
  await classifyPromptTicket('hello', undefined, deps);
  const opts = runClaudeP.mock.calls[0][1];
  expect(opts.ledger).toEqual({ cwd: null, step: 'classify-ticket' });
});

test('no slot → "inline" and runClaudeP is never called', async () => {
  const { slots, runClaudeP, deps } = makeDeps({ token: null });
  expect(await classifyPromptTicket('x', { cwd: '/proj' }, deps)).toBe('inline');
  expect(runClaudeP).not.toHaveBeenCalled();
  expect(slots.release).not.toHaveBeenCalled();
});

test('a failed run → "inline" and the slot is released', async () => {
  const { slots, deps } = makeDeps({ result: { ok: false, out: 'develop', error: 'timeout' } });
  expect(await classifyPromptTicket('x', {}, deps)).toBe('inline');
  expect(slots.release).toHaveBeenCalledWith('tok-1');
});

test('a throwing run → "inline" and the slot is released', async () => {
  const { slots, deps } = makeDeps({ throws: new Error('boom') });
  expect(await classifyPromptTicket('x', {}, deps)).toBe('inline');
  expect(slots.release).toHaveBeenCalledWith('tok-1');
});

test('a 300 KB ticket goes to runClaudeP as the prompt (stdin), unchanged', async () => {
  const { runClaudeP, deps } = makeDeps();
  const text = 'x'.repeat(300 * 1024);
  await classifyPromptTicket(text, {}, deps);
  expect(runClaudeP.mock.calls[0][0]).toBe(`${CLASSIFY_PROMPT_PREFIX}${text}`);
});
