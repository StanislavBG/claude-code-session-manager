'use strict';
// fb_mxtcnf36_lld8msfx: queued-record dedupe at any delay + short-quote opt-in via the real callers.
import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const { EventEmitter } = require('events');
const { z } = require('zod');
const ledger = require('../humanPromptLedger.cjs');
const { verifyAutoStart } = require('../crossProjectFeedback.cjs');
const { defineOp, registerAgentOpsRoutes } = require('../../agentOps/agentOps.cjs');

beforeEach(() => ledger._resetForTests());
afterEach(() => vi.useRealTimers());

test('queued then delivered 5 s later = one ledger entry', () => {
  vi.useFakeTimers();
  const text = 'please queue up this long request text';
  ledger.recordHumanPrompt('s1', text, Date.now(), undefined, { queued: true });
  vi.advanceTimersByTime(5000);
  ledger.recordHumanPrompt('s1', text, Date.now(), 'agent turn');
  // 9 more distinct prompts: with one entry (cap 10) the prompt survives; with two it would still,
  // so also check an 11th push evicts it — proving it occupied exactly one slot.
  for (let i = 0; i < 9; i++) ledger.recordHumanPrompt('s1', `filler prompt number ${i} here`, Date.now());
  expect(ledger.findHumanPromptContaining('s1', 'queue up this long request', Date.now())).not.toBeNull();
  ledger.recordHumanPrompt('s1', 'one more filler prompt here', Date.now());
  expect(ledger.findHumanPromptContaining('s1', 'queue up this long request', Date.now())).toBeNull();
  // A later, separate send of the same text after delivery is a new entry.
  ledger.recordHumanPrompt('s1', text, Date.now() + 10_000);
  expect(ledger.findHumanPromptContaining('s1', 'queue up this long request', Date.now() + 10_000)).not.toBeNull();
});

const SHORT = 'and setup all';

test('crossProjectFeedback.verifyAutoStart refuses a short whole human message', () => {
  ledger.recordHumanPrompt('s1', SHORT);
  const r = verifyAutoStart({ autoStart: true, humanRequestQuote: SHORT, toCwd: '/x/all' }, 's1');
  expect(r.granted).toBe(false);
  expect(r.reason).toMatch(/not found/);
});

test('agentOps (real ledger) accepts a short whole human message', async () => {
  ledger.recordHumanPrompt('epic-sess', SHORT);
  const routes = {};
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: [defineOp({ name: 'demo.write', kind: 'set', summary: 'w', args: z.object({}), run: () => 'done' })],
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    appendAuditEvent: () => {},
  });
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => { req.emit('data', Buffer.from(JSON.stringify({ op: 'demo.write', args: {}, originClaudeSessionId: 'epic-sess', humanRequestQuote: SHORT }))); req.emit('end'); });
  const res = { status: 0, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); } };
  await routes['/admin/ops/set'](req, res);
  expect(res.status).toBe(200);
});

test('queued then delivered = exactly one entry (count helper)', () => {
  vi.useFakeTimers();
  const text = 'please queue up this long request text';
  ledger.recordHumanPrompt('c1', text, Date.now(), undefined, { queued: true });
  vi.advanceTimersByTime(5000);
  ledger.recordHumanPrompt('c1', text, Date.now(), 'agent turn');
  expect(ledger.__entryCountForTest('c1')).toBe(1);
});

test('a queued flag expires after 10 minutes: a later fresh send is a new entry at the current time', () => {
  vi.useFakeTimers();
  const text = 'please queue up this long request text';
  const t0 = Date.now();
  ledger.recordHumanPrompt('e1', text, t0, undefined, { queued: true });
  vi.advanceTimersByTime(10 * 60 * 1000 + 1);
  const t1 = Date.now();
  ledger.recordHumanPrompt('e1', text, t1);
  expect(ledger.__entryCountForTest('e1')).toBe(2);
  expect(ledger.findHumanPromptContaining('e1', 'queue up this long request', t1).at).toBe(t1);
});

test('a removed queued prompt no longer absorbs a later fresh send', () => {
  vi.useFakeTimers();
  const text = 'please queue up this long request text';
  ledger.recordHumanPrompt('r1', text, Date.now(), undefined, { queued: true });
  vi.advanceTimersByTime(5000);
  ledger.removeQueuedPrompt('r1', text);
  const t1 = Date.now();
  ledger.recordHumanPrompt('r1', text, t1);
  expect(ledger.__entryCountForTest('r1')).toBe(2);
  expect(ledger.findHumanPromptContaining('r1', 'queue up this long request', t1).at).toBe(t1);
});
